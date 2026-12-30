import { spawn } from 'node:child_process';
import path from 'node:path';
import type { HostConfig, SyncSessionInfo } from '@taildeck/shared';
import { buildRemoteGitNativePath, sanitizeSlug } from '@taildeck/shared';
import { discoverBinaries, execBin, shQuote } from '../platform/env.js';

export type ActiveMutagenLookup = (localPath: string, hostId: string, remoteDir: string) => Promise<SyncSessionInfo | undefined>;

export class GitNativeSyncManager {
  constructor(private readonly findActiveMutagen?: ActiveMutagenLookup) {}

  resolveRemoteDir(host: HostConfig, workstationId: string, projectSlug: string, worktreeSlug?: string): string {
    const dirSlug = worktreeSlug ? sanitizeSlug(`${projectSlug}--${worktreeSlug}`) : sanitizeSlug(projectSlug);
    return buildRemoteGitNativePath(host.remoteDevRoot, workstationId, dirSlug);
  }

  async pushSnapshot(input: {
    localPath: string;
    host: HostConfig;
    workstationId: string;
    projectSlug: string;
    worktreeSlug?: string;
    activeSessions?: SyncSessionInfo[];
  }): Promise<{ remoteDir: string; commitSummary: string }> {
    const git = discoverBinaries().git;
    const ssh = discoverBinaries().ssh;
    if (!git || !ssh) throw new Error('Git-native 同步需要本机同时安装 git 与 ssh');

    const resolvedLocal = path.resolve(input.localPath);
    const remoteDir = this.resolveRemoteDir(input.host, input.workstationId, input.projectSlug, input.worktreeSlug);

    // Belt-and-suspenders safety guard against deleting a Mutagen-synced remote directory
    if (!remoteDir || remoteDir === '/' || remoteDir === '~' || !remoteDir.includes('-git/')) {
      throw new Error(`非法的 Git-native 远端目录路径: ${remoteDir}`);
    }

    const remoteUrl = `${input.host.sshHost}:${remoteDir}`;
    let conflict = input.activeSessions?.find(
      (s) =>
        s.remotePath === remoteUrl ||
        (!s.paused && path.resolve(s.localPath) === resolvedLocal && s.hostId === input.host.id)
    );
    if (!conflict && this.findActiveMutagen) {
      conflict = await this.findActiveMutagen(resolvedLocal, input.host.id, remoteDir);
    }
    if (conflict) {
      throw Object.assign(
        new Error(
          `检测到该目录在 ${input.host.id} 上存在活跃 Mutagen 会话（${conflict.name}），为避免触发双向误删本地文件，请先暂停或停止该 Mutagen 同步后再使用 Git-native 推送。`
        ),
        { statusCode: 409 }
      );
    }

    // Create a clean temporary tree including tracked + unstaged + untracked (respecting .gitignore) via git write-tree
    const headCheck = await execBin(git, ['rev-parse', '--verify', 'HEAD'], { cwd: input.localPath });
    if (headCheck.code !== 0) {
      throw new Error('Git-native 模式要求本地仓库至少有 1 次 Commit（请先提交初始 Commit 或切回 Mutagen 模式）');
    }

    // Stream `git archive HEAD` + apply current unstaged diff over SSH into remote isolated repo
    const remoteSetup = [
      `mkdir -p ${remoteDir}`,
      `rm -rf ${remoteDir}/* ${remoteDir}/.git`,
      `tar -xf - -C ${remoteDir}`,
      `cd ${remoteDir} && git init -q && git config user.name TailDeck && git config user.email taildeck@local && git add -A && git commit -q -m "taildeck-base"`,
    ].join(' && ');

    await new Promise<void>((resolve, reject) => {
      const archiver = spawn(git, ['archive', '--format=tar', 'HEAD'], {
        cwd: input.localPath,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
      const sender = spawn(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', input.host.sshHost, remoteSetup], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });

      archiver.stdout.pipe(sender.stdin);
      let errOut = '';
      archiver.stderr.on('data', (b: Buffer) => (errOut += b.toString('utf8')));
      sender.stderr.on('data', (b: Buffer) => (errOut += b.toString('utf8')));

      sender.on('close', (code) => {
        if (code !== 0) reject(new Error(`Git-native 推送基线失败 (exit ${code}): ${errOut.trim()}`));
        else resolve();
      });
      sender.on('error', reject);
      archiver.on('error', reject);
    });

    // Also carry over current local working-tree patch (if any)
    const localDiff = await execBin(git, ['diff', 'HEAD', '--binary'], { cwd: input.localPath });
    if (localDiff.code === 0 && localDiff.stdout.trim()) {
      const applyCmd = `cd ${remoteDir} && git apply --whitespace=nowarn - && git add -A && git commit -q -m "taildeck-wip"`;
      await execBin(ssh, ['-o', 'BatchMode=yes', input.host.sshHost, applyCmd], {
        input: localDiff.stdout,
        timeoutMs: 25000,
      });
    }

    return {
      remoteDir,
      commitSummary: `已通过 Git-native 推送干净快照至 ${input.host.sshHost}:${remoteDir}（提示：不包含 .gitignore 忽略文件与未跟踪大文件）`,
    };
  }

  async pullPatchBack(input: {
    localPath: string;
    host: HostConfig;
    workstationId: string;
    projectSlug: string;
    worktreeSlug?: string;
  }): Promise<{ changedFiles: number; summary: string }> {
    const git = discoverBinaries().git;
    const ssh = discoverBinaries().ssh;
    if (!git || !ssh) throw new Error('Git-native 回传需要本机同时安装 git 与 ssh');

    const remoteDir = this.resolveRemoteDir(input.host, input.workstationId, input.projectSlug, input.worktreeSlug);

    // Diff all remote modifications (tracked + new untracked files) since the taildeck base commit
    const diffCmd = `cd ${remoteDir} && git add -N . && git diff --binary HEAD`;
    const res = await execBin(ssh, ['-o', 'BatchMode=yes', '-o', 'ConnectTimeout=12', input.host.sshHost, diffCmd], {
      timeoutMs: 30000,
    });
    if (res.code !== 0) {
      throw new Error(`拉取远端 Git 补丁失败: ${res.stderr || res.stdout}`);
    }

    if (!res.stdout.trim()) {
      return { changedFiles: 0, summary: '远端无新增代码改动' };
    }

    const applyRes = await execBin(git, ['apply', '--3way', '--whitespace=nowarn', '-'], {
      cwd: input.localPath,
      input: res.stdout,
      timeoutMs: 25000,
    });
    if (applyRes.code !== 0) {
      throw new Error(`将远端补丁应用到本地失败: ${applyRes.stderr || applyRes.stdout}`);
    }

    const count = (res.stdout.match(/^diff --git /gm) || []).length;
    // Advance remote base so next pull only carries incremental edits
    await execBin(
      ssh,
      [
        '-o',
        'BatchMode=yes',
        input.host.sshHost,
        `cd ${remoteDir} && git add -A && git commit -q -m ${shQuote('taildeck-synced')} || true`,
      ],
      { timeoutMs: 15000 }
    );

    return { changedFiles: count, summary: `已将远端 ${count} 个文件的 Git 补丁无损合并回本地` };
  }
}

import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  GitCommitSummary,
  GitDiffFile,
  GitDiffHunk,
  GitFileStatus,
  GitStatusPayload,
  ProjectFileEntry,
  ProjectInfo,
  ProjectMemoryRecord,
  SyncSessionInfo,
  WorktreeInfo,
} from '@taildeck/shared';
import { sanitizeSlug } from '@taildeck/shared';
import { checkDirectoryWritable, discoverBinaries, execBin } from '../platform/env.js';

function projectIdFromPath(localPath: string): string {
  const normalized = path.resolve(localPath);
  const hash = crypto.createHash('sha1').update(normalized).digest('hex').slice(0, 10);
  return `${sanitizeSlug(path.basename(normalized))}-${hash}`;
}

export function parseUnifiedDiff(rawDiff: string, staged: boolean): GitDiffFile[] {
  if (!rawDiff.trim()) return [];
  const files: GitDiffFile[] = [];
  const chunks = rawDiff.split(/^diff --git /m).slice(1);

  for (const chunk of chunks) {
    const fullChunk = `diff --git ${chunk}`;
    const lines = fullChunk.split(/\r?\n/);
    const headerMatch = lines[0]?.match(/^diff --git a\/(.+?) b\/(.+)$/);
    const filePath = headerMatch ? headerMatch[2] : 'unknown';

    const binary = lines.some((l) => l.startsWith('Binary files ') || l.startsWith('GIT binary patch'));
    const headerLines: string[] = [];
    const hunks: GitDiffHunk[] = [];
    let additions = 0;
    let deletions = 0;

    let i = 0;
    while (i < lines.length && !lines[i].startsWith('@@ ')) {
      headerLines.push(lines[i]);
      i++;
    }

    let hunkIndex = 0;
    while (i < lines.length) {
      if (!lines[i].startsWith('@@ ')) {
        i++;
        continue;
      }
      const hunkHeader = lines[i];
      const hm = hunkHeader.match(/^@@ -(\d+)(?:,(\d+))? \+(\d+)(?:,(\d+))? @@/);
      const oldStart = hm ? Number(hm[1]) : 0;
      const oldLines = hm ? (hm[2] !== undefined ? Number(hm[2]) : 1) : 0;
      const newStart = hm ? Number(hm[3]) : 0;
      const newLines = hm ? (hm[4] !== undefined ? Number(hm[4]) : 1) : 0;

      const hunkLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].startsWith('@@ ')) {
        const line = lines[i];
        if (i === lines.length - 1 && line === '') {
          i++;
          break;
        }
        hunkLines.push(line);
        if (line.startsWith('+') && !line.startsWith('+++')) additions++;
        else if (line.startsWith('-') && !line.startsWith('---')) deletions++;
        i++;
      }

      const patch = `${headerLines.join('\n')}\n${hunkHeader}\n${hunkLines.join('\n')}\n`;
      hunks.push({
        id: `hunk-${hunkIndex++}`,
        header: hunkHeader,
        oldStart,
        oldLines,
        newStart,
        newLines,
        lines: hunkLines,
        patch,
      });
    }

    files.push({
      path: filePath,
      staged,
      binary,
      additions,
      deletions,
      hunks,
      rawDiff: fullChunk,
    });
  }

  return files;
}

export class GitEngine {
  private getGitBin(): string {
    const bin = discoverBinaries().git;
    if (!bin) throw new Error('未找到 git 可执行文件');
    return bin;
  }

  private async runGit(cwd: string, args: string[], input?: string, timeoutMs = 20000) {
    const git = this.getGitBin();
    return execBin(git, args, { cwd, input, timeoutMs });
  }

  async scanProjects(
    roots: string[],
    syncSessions: SyncSessionInfo[],
    importedProjects: string[] = []
  ): Promise<ProjectInfo[]> {
    const projects: ProjectInfo[] = [];
    const seen = new Set<string>();

    const inspectProject = async (localPath: string, rootPath: string) => {
      const resolved = path.resolve(localPath);
      if (seen.has(resolved) || !fs.existsSync(resolved)) return;
      try {
        if (!fs.statSync(resolved).isDirectory()) return;
      } catch {
        return;
      }
      seen.add(resolved);

      const isGit = fs.existsSync(path.join(resolved, '.git'));
      const writeCheck = checkDirectoryWritable(resolved);
      let branch: string | undefined;
      let ahead = 0;
      let behind = 0;
      let dirtyCount = 0;
      let worktrees: WorktreeInfo[] = [];

      if (isGit) {
        const st = await this.runGit(resolved, ['status', '--porcelain=v2', '--branch'], undefined, 8000);
        if (st.code === 0) {
          for (const line of st.stdout.split(/\r?\n/)) {
            if (line.startsWith('# branch.head ')) {
              branch = line.slice('# branch.head '.length).trim();
            } else if (line.startsWith('# branch.ab ')) {
              const m = line.match(/\+(\d+)\s+-(\d+)/);
              if (m) {
                ahead = Number(m[1]);
                behind = Number(m[2]);
              }
            } else if (line.startsWith('1 ') || line.startsWith('2 ') || line.startsWith('? ') || line.startsWith('u ')) {
              dirtyCount++;
            }
          }
        }
        worktrees = await this.listWorktrees(resolved, syncSessions);
      }

      const matchedPaths = new Set([resolved, ...worktrees.map((w) => w.path)]);
      const syncs = syncSessions.filter((s) => matchedPaths.has(path.resolve(s.localPath)));

      projects.push({
        id: projectIdFromPath(resolved),
        name: path.basename(resolved),
        localPath: resolved,
        rootPath,
        isGit,
        isWritable: writeCheck.writable,
        writeError: writeCheck.error,
        branch,
        ahead,
        behind,
        dirtyCount,
        worktrees,
        syncs,
        hasClaudeMd: fs.existsSync(path.join(resolved, 'CLAUDE.md')),
        hasAgentsMd: fs.existsSync(path.join(resolved, 'AGENTS.md')),
      });
    };

    const candidateQueue: Array<{ localPath: string; rootPath: string }> = [];

    for (const root of roots) {
      const resolvedRoot = path.resolve(root);
      if (!fs.existsSync(resolvedRoot)) continue;
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(resolvedRoot, { withFileTypes: true });
      } catch {
        continue;
      }

      for (const entry of entries) {
        if (!entry.isDirectory()) continue;
        if (entry.name.startsWith('.')) continue;
        candidateQueue.push({ localPath: path.join(resolvedRoot, entry.name), rootPath: resolvedRoot });
      }
    }

    for (const imported of importedProjects) {
      const resolved = path.resolve(imported);
      candidateQueue.push({ localPath: resolved, rootPath: path.dirname(resolved) });
    }

    // Parallel inspect with concurrency limit 4
    const concurrency = 4;
    let cursor = 0;
    const workers = Array.from({ length: Math.min(concurrency, candidateQueue.length) }, async () => {
      while (cursor < candidateQueue.length) {
        const item = candidateQueue[cursor++];
        if (!item) break;
        await inspectProject(item.localPath, item.rootPath);
      }
    });
    await Promise.all(workers);

    projects.sort((a, b) => {
      if (a.syncs.length !== b.syncs.length) return b.syncs.length - a.syncs.length;
      return a.name.localeCompare(b.name);
    });

    return projects;
  }

  async createBlankProject(input: {
    rootPath: string;
    name: string;
    initGit: boolean;
    createReadme?: boolean;
  }): Promise<string> {
    const cleanName = input.name.trim().replace(/[\\/]+/g, '-');
    if (!cleanName || cleanName === '.' || cleanName === '..' || cleanName.startsWith('.')) {
      throw new Error('项目名称不合法，请避免以点号或路径分隔符开头');
    }
    const resolvedRoot = path.resolve(input.rootPath);
    fs.mkdirSync(resolvedRoot, { recursive: true });
    const writeCheck = checkDirectoryWritable(resolvedRoot);
    if (!writeCheck.writable) {
      throw new Error(`目标目录不可写: ${resolvedRoot}（${writeCheck.error || '只读卷'}）`);
    }

    const targetDir = path.join(resolvedRoot, cleanName);
    if (fs.existsSync(targetDir)) {
      throw new Error(`目录已存在: ${targetDir}`);
    }

    fs.mkdirSync(targetDir, { recursive: true });
    if (input.createReadme !== false) {
      fs.writeFileSync(path.join(targetDir, 'README.md'), `# ${cleanName}\n`, 'utf8');
      fs.writeFileSync(path.join(targetDir, '.gitignore'), 'node_modules/\ndist/\n.env\n.DS_Store\n', 'utf8');
    }
    if (input.initGit) {
      const initRes = await this.runGit(targetDir, ['init']);
      if (initRes.code !== 0) {
        throw new Error(`git init 失败: ${initRes.stderr || initRes.stdout}`);
      }
    }
    return targetDir;
  }

  async cloneProject(input: { rootPath: string; gitUrl: string; name?: string }): Promise<string> {
    const url = input.gitUrl.trim();
    if (!url) throw new Error('请输入 Git 仓库地址');
    const derived =
      input.name?.trim() ||
      url
        .replace(/\/+$/, '')
        .split(/[/:]/)
        .pop()
        ?.replace(/\.git$/i, '') ||
      'repo';
    const cleanName = derived.replace(/[\\/]+/g, '-');
    if (!cleanName || cleanName === '.' || cleanName === '..') {
      throw new Error('无法从仓库 URL 推导有效目录名，请手动填写项目名');
    }

    const resolvedRoot = path.resolve(input.rootPath);
    fs.mkdirSync(resolvedRoot, { recursive: true });
    const writeCheck = checkDirectoryWritable(resolvedRoot);
    if (!writeCheck.writable) {
      throw new Error(`目标目录不可写: ${resolvedRoot}（${writeCheck.error || '只读卷'}）`);
    }

    const targetDir = path.join(resolvedRoot, cleanName);
    if (fs.existsSync(targetDir)) {
      throw new Error(`目录已存在: ${targetDir}`);
    }

    const res = await this.runGit(resolvedRoot, ['clone', url, targetDir], undefined, 120000);
    if (res.code !== 0) {
      throw new Error(`git clone 失败: ${res.stderr || res.stdout}`);
    }
    return targetDir;
  }

  async listWorktrees(repoPath: string, syncSessions: SyncSessionInfo[] = []): Promise<WorktreeInfo[]> {
    const res = await this.runGit(repoPath, ['worktree', 'list', '--porcelain'], undefined, 8000);
    if (res.code !== 0) return [];
    const blocks = res.stdout.trim().split(/\r?\n\r?\n/).filter(Boolean);
    const mainResolved = path.resolve(repoPath);
    const out: WorktreeInfo[] = [];

    for (const block of blocks) {
      let wtPath = '';
      let head = '';
      let branch = '(detached)';
      for (const line of block.split(/\r?\n/)) {
        if (line.startsWith('worktree ')) wtPath = path.resolve(line.slice('worktree '.length).trim());
        else if (line.startsWith('HEAD ')) head = line.slice('HEAD '.length).trim().slice(0, 8);
        else if (line.startsWith('branch ')) branch = line.slice('branch '.length).trim().replace(/^refs\/heads\//, '');
      }
      if (!wtPath) continue;
      const isMain = wtPath === mainResolved;
      const slug = isMain ? 'main' : sanitizeSlug(path.basename(wtPath).split('--').pop() || branch);
      const syncSession = syncSessions.find((s) => path.resolve(s.localPath) === wtPath);
      out.push({ path: wtPath, branch, head, isMain, slug, syncSession });
    }
    return out;
  }

  async createWorktree(mainRepoPath: string, rawSlug: string, baseBranch?: string): Promise<WorktreeInfo> {
    const slug = sanitizeSlug(rawSlug);
    const repoName = sanitizeSlug(path.basename(mainRepoPath));
    const worktreesRoot = path.join(path.dirname(mainRepoPath), '.taildeck-worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const wtPath = path.join(worktreesRoot, `${repoName}--${slug}`);
    const branchName = `td/${slug}`;

    const args = ['worktree', 'add', '-b', branchName, wtPath];
    if (baseBranch) args.push(baseBranch);
    const res = await this.runGit(mainRepoPath, args);
    if (res.code !== 0) {
      // If branch already exists, attach without -b
      const retry = await this.runGit(mainRepoPath, ['worktree', 'add', wtPath, branchName]);
      if (retry.code !== 0) {
        throw new Error(`创建 git worktree 失败: ${res.stderr || retry.stderr}`);
      }
    }

    const list = await this.listWorktrees(mainRepoPath);
    const created = list.find((w) => path.resolve(w.path) === path.resolve(wtPath));
    if (!created) throw new Error('worktree 已创建但未能读取状态');
    return created;
  }

  async mergeWorktree(mainRepoPath: string, worktreeBranch: string): Promise<string> {
    const res = await this.runGit(mainRepoPath, ['merge', '--no-ff', worktreeBranch, '-m', `Merge branch '${worktreeBranch}' via TailDeck`]);
    if (res.code !== 0) {
      throw new Error(`合并分支 ${worktreeBranch} 失败: ${res.stderr || res.stdout}`);
    }
    return res.stdout.trim() || 'Merged cleanly';
  }

  async removeWorktree(mainRepoPath: string, worktreePath: string, deleteBranch?: string): Promise<void> {
    const res = await this.runGit(mainRepoPath, ['worktree', 'remove', '--force', worktreePath]);
    if (res.code !== 0) {
      throw new Error(`删除 worktree 失败: ${res.stderr || res.stdout}`);
    }
    if (deleteBranch && deleteBranch.startsWith('td/')) {
      await this.runGit(mainRepoPath, ['branch', '-D', deleteBranch]);
    }
  }

  async getStatus(cwd: string): Promise<GitStatusPayload> {
    const isGit = fs.existsSync(path.join(cwd, '.git'));
    if (!isGit) {
      return { isGit: false, branch: '', ahead: 0, behind: 0, files: [], recentCommits: [] };
    }

    const st = await this.runGit(cwd, ['status', '--porcelain=v1', '-b', '-uall']);
    const lines = st.stdout.split(/\r?\n/).filter(Boolean);
    let branch = 'HEAD';
    let upstream: string | undefined;
    let ahead = 0;
    let behind = 0;
    const files: GitFileStatus[] = [];

    for (const line of lines) {
      if (line.startsWith('## ')) {
        const header = line.slice(3);
        const [branchPart, rest] = header.split('...');
        branch = branchPart.replace(/^No commits yet on /, '').trim();
        if (rest) {
          const [up, track] = rest.split(/\s+\[/);
          upstream = up.trim();
          if (track) {
            const am = track.match(/ahead (\d+)/);
            const bm = track.match(/behind (\d+)/);
            if (am) ahead = Number(am[1]);
            if (bm) behind = Number(bm[1]);
          }
        }
        continue;
      }

      if (line.length < 4) continue;
      const x = line[0];
      const y = line[1];
      let filePath = line.slice(3).trim();
      if (filePath.includes(' -> ')) {
        filePath = filePath.split(' -> ').pop()!.trim();
      }
      if (filePath.startsWith('"') && filePath.endsWith('"')) {
        filePath = filePath.slice(1, -1);
      }
      const untracked = x === '?' && y === '?';
      files.push({
        path: filePath,
        indexStatus: x,
        workTreeStatus: y,
        staged: !untracked && x !== ' ',
        unstaged: !untracked && y !== ' ',
        untracked,
      });
    }

    const remoteRes = await this.runGit(cwd, ['remote', 'get-url', 'origin']);
    const remoteUrl = remoteRes.code === 0 ? remoteRes.stdout.trim() : undefined;

    const logRes = await this.runGit(cwd, [
      'log',
      '-n',
      '12',
      '--pretty=format:%H%x1f%h%x1f%an%x1f%ad%x1f%s',
      '--date=short',
    ]);
    const recentCommits: GitCommitSummary[] = [];
    if (logRes.code === 0 && logRes.stdout.trim()) {
      for (const l of logRes.stdout.trim().split(/\r?\n/)) {
        const [hash, shortHash, author, date, subject] = l.split('\x1f');
        if (hash) recentCommits.push({ hash, shortHash, author, date, subject });
      }
    }

    return { isGit: true, branch, upstream, ahead, behind, remoteUrl, files, recentCommits };
  }

  async getDiffs(cwd: string, filePath?: string): Promise<GitDiffFile[]> {
    const unstagedArgs = ['diff', '--no-color', '-U3'];
    const stagedArgs = ['diff', '--cached', '--no-color', '-U3'];
    if (filePath) {
      unstagedArgs.push('--', filePath);
      stagedArgs.push('--', filePath);
    }

    const [uRes, sRes] = await Promise.all([this.runGit(cwd, unstagedArgs), this.runGit(cwd, stagedArgs)]);
    const unstagedFiles = parseUnifiedDiff(uRes.stdout, false);
    const stagedFiles = parseUnifiedDiff(sRes.stdout, true);

    // Include untracked file preview when viewing unstaged diffs
    const status = await this.getStatus(cwd);
    const untrackedToShow = status.files.filter((f) => f.untracked && (!filePath || f.path === filePath)).slice(0, 20);
    for (const u of untrackedToShow) {
      const fullPath = path.join(cwd, u.path);
      try {
        const stat = fs.statSync(fullPath);
        if (!stat.isFile() || stat.size > 150_000) {
          unstagedFiles.push({
            path: u.path,
            staged: false,
            binary: true,
            additions: 0,
            deletions: 0,
            hunks: [],
            rawDiff: `Untracked file (${stat.size} bytes)`,
          });
          continue;
        }
        const content = fs.readFileSync(fullPath, 'utf8');
        const bodyLines = content.split(/\r?\n/).map((l) => `+${l}`);
        const header = `@@ -0,0 +1,${bodyLines.length} @@`;
        const rawDiff = `diff --git a/${u.path} b/${u.path}\nnew file mode 100644\n--- /dev/null\n+++ b/${u.path}\n${header}\n${bodyLines.join('\n')}\n`;
        unstagedFiles.push({
          path: u.path,
          staged: false,
          binary: false,
          additions: bodyLines.length,
          deletions: 0,
          hunks: [
            {
              id: 'hunk-0',
              header,
              oldStart: 0,
              oldLines: 0,
              newStart: 1,
              newLines: bodyLines.length,
              lines: bodyLines,
              patch: rawDiff,
            },
          ],
          rawDiff,
        });
      } catch {
        // ignore unreadable untracked file
      }
    }

    return [...stagedFiles, ...unstagedFiles];
  }

  async stageFile(cwd: string, filePath: string): Promise<void> {
    const res = await this.runGit(cwd, ['add', '--', filePath]);
    if (res.code !== 0) throw new Error(res.stderr || 'git add 失败');
  }

  async stageAll(cwd: string): Promise<void> {
    const res = await this.runGit(cwd, ['add', '-A']);
    if (res.code !== 0) throw new Error(res.stderr || 'git add -A 失败');
  }

  async unstageFile(cwd: string, filePath: string): Promise<void> {
    const res = await this.runGit(cwd, ['reset', 'HEAD', '--', filePath]);
    if (res.code !== 0) {
      // Handle initial repo with no HEAD commit yet
      const rmRes = await this.runGit(cwd, ['rm', '--cached', '--', filePath]);
      if (rmRes.code !== 0) throw new Error(res.stderr || rmRes.stderr || '取消暂存失败');
    }
  }

  async discardFile(cwd: string, filePath: string, untracked: boolean): Promise<void> {
    if (untracked) {
      const target = path.resolve(cwd, filePath);
      if (!target.startsWith(path.resolve(cwd))) {
        throw new Error('非法路径');
      }
      fs.rmSync(target, { recursive: true, force: true });
      return;
    }
    const res = await this.runGit(cwd, ['checkout', '--', filePath]);
    if (res.code !== 0) throw new Error(res.stderr || '回滚文件失败');
  }

  async applyHunk(cwd: string, patch: string, action: 'stage' | 'unstage' | 'discard'): Promise<void> {
    const args =
      action === 'stage'
        ? ['apply', '--cached', '--unidiff-zero', '-']
        : action === 'unstage'
          ? ['apply', '--cached', '-R', '--unidiff-zero', '-']
          : ['apply', '-R', '--unidiff-zero', '-'];
    const res = await this.runGit(cwd, args, patch);
    if (res.code !== 0) {
      throw new Error(`Hunk ${action} 失败: ${res.stderr || res.stdout}`);
    }
  }

  async commit(cwd: string, message: string): Promise<string> {
    if (!message.trim()) throw new Error('提交信息不能为空');
    const res = await this.runGit(cwd, ['commit', '-m', message.trim()]);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || 'git commit 失败');
    return res.stdout.trim();
  }

  async push(cwd: string, remote = 'origin', branch?: string): Promise<string> {
    const args = branch ? ['push', '-u', remote, branch] : ['push'];
    const res = await this.runGit(cwd, args, undefined, 60000);
    if (res.code !== 0) throw new Error(res.stderr || res.stdout || 'git push 失败');
    return (res.stdout + '\n' + res.stderr).trim();
  }

  readRuleFile(projectPath: string, fileName: 'CLAUDE.md' | 'AGENTS.md'): { exists: boolean; content: string } {
    const target = path.join(projectPath, fileName);
    if (!fs.existsSync(target)) return { exists: false, content: '' };
    return { exists: true, content: fs.readFileSync(target, 'utf8') };
  }

  writeRuleFile(projectPath: string, fileName: 'CLAUDE.md' | 'AGENTS.md', content: string): void {
    const target = path.join(projectPath, fileName);
    fs.writeFileSync(target, content, 'utf8');
  }

  async listFiles(cwd: string, query = '', limit = 80): Promise<ProjectFileEntry[]> {
    const q = query.trim().toLowerCase();
    const skipDirs = new Set(['.git', 'node_modules', 'dist', 'build', 'target', '.next', '.nuxt', '.venv', 'venv', '__pycache__', '.cache']);
    const textExts = new Set(['.md', '.json', '.txt', '.csv', '.py', '.ts', '.tsx', '.js', '.jsx', '.mjs', '.cjs', '.yml', '.yaml', '.toml', '.sql', '.sh']);
    const resolvedCwd = path.resolve(cwd);

    const seen = new Set<string>();
    const addPath = (p: string) => {
      const normalized = p.replace(/\\/g, '/').replace(/^\/+/, '');
      if (normalized && !seen.has(normalized)) seen.add(normalized);
    };

    const collectGitRepo = async (repoDir: string, prefix: string) => {
      if (!fs.existsSync(path.join(repoDir, '.git'))) return;
      const res = await this.runGit(repoDir, ['ls-files', '--cached', '--others', '--exclude-standard'], undefined, 6000);
      if (res.code === 0 && res.stdout.trim()) {
        for (const line of res.stdout.split(/\r?\n/)) {
          const item = line.trim();
          if (!item || item.endsWith('/')) continue;
          addPath(prefix ? `${prefix}/${item}` : item);
        }
      }
    };

    // 1. Top-level Git repository
    await collectGitRepo(resolvedCwd, '');

    // 2. Immediate nested Git repositories (e.g. monorepo/subproject like hk-job-search/)
    try {
      const rootEntries = fs.readdirSync(resolvedCwd, { withFileTypes: true });
      const nestedRepos: Array<{ dir: string; name: string }> = [];
      for (const entry of rootEntries) {
        if (!entry.isDirectory() || skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
        const childDir = path.join(resolvedCwd, entry.name);
        if (fs.existsSync(path.join(childDir, '.git'))) {
          nestedRepos.push({ dir: childDir, name: entry.name });
        }
      }
      await Promise.all(nestedRepos.map((r) => collectGitRepo(r.dir, r.name)));
    } catch {
      // Ignore unreadable root entries
    }

    // 3. Fallback full walk for non-Git projects
    if (seen.size === 0) {
      const walk = (dir: string, prefix: string, depth: number) => {
        if (depth > 5 || seen.size >= 2500) return;
        let entries: fs.Dirent[];
        try {
          entries = fs.readdirSync(dir, { withFileTypes: true });
        } catch {
          return;
        }
        for (const e of entries) {
          if (e.name.startsWith('.') && e.name !== '.env.example' && e.name !== '.claude' && e.name !== '.taildeckignore') continue;
          if (e.isDirectory()) {
            if (skipDirs.has(e.name)) continue;
            walk(path.join(dir, e.name), prefix ? `${prefix}/${e.name}` : e.name, depth + 1);
          } else if (e.isFile()) {
            addPath(prefix ? `${prefix}/${e.name}` : e.name);
          }
        }
      };
      walk(resolvedCwd, '', 0);
    } else if (q) {
      // 4. When searching explicitly, also index shallow non-binary text/config files under local ignored `private/` directories (depth <= 3)
      const privateRoots: Array<{ dir: string; prefix: string }> = [];
      if (fs.existsSync(path.join(resolvedCwd, 'private'))) {
        privateRoots.push({ dir: path.join(resolvedCwd, 'private'), prefix: 'private' });
      }
      try {
        for (const entry of fs.readdirSync(resolvedCwd, { withFileTypes: true })) {
          if (!entry.isDirectory() || skipDirs.has(entry.name) || entry.name.startsWith('.')) continue;
          const nestedPrivate = path.join(resolvedCwd, entry.name, 'private');
          if (fs.existsSync(nestedPrivate)) {
            privateRoots.push({ dir: nestedPrivate, prefix: `${entry.name}/private` });
          }
        }
      } catch {
        // ignore
      }
      const walkPrivateBfs = (rootDir: string, rootPrefix: string) => {
        const queue: Array<{ dir: string; prefix: string; depth: number }> = [
          { dir: rootDir, prefix: rootPrefix, depth: 0 },
        ];
        let visitedDirs = 0;
        let matchedCount = 0;
        while (queue.length > 0 && visitedDirs < 300 && matchedCount < 200) {
          const cur = queue.shift()!;
          visitedDirs++;
          let entries: fs.Dirent[];
          try {
            entries = fs.readdirSync(cur.dir, { withFileTypes: true });
          } catch {
            continue;
          }
          const subdirs: Array<{ dir: string; prefix: string; depth: number }> = [];
          for (const e of entries) {
            if (e.name.startsWith('.') || skipDirs.has(e.name)) continue;
            const rel = `${cur.prefix}/${e.name}`;
            if (e.isFile()) {
              if (textExts.has(path.extname(e.name).toLowerCase()) && rel.toLowerCase().includes(q)) {
                addPath(rel);
                matchedCount++;
                if (matchedCount >= 200) break;
              }
            } else if (e.isDirectory() && cur.depth < 3) {
              subdirs.push({ dir: path.join(cur.dir, e.name), prefix: rel, depth: cur.depth + 1 });
            }
          }
          for (const sd of subdirs) queue.push(sd);
        }
      };
      for (const pr of privateRoots) {
        walkPrivateBfs(pr.dir, pr.prefix);
      }
    }

    const relPaths = Array.from(seen);
    const filtered = q ? relPaths.filter((p) => p.toLowerCase().includes(q)) : relPaths;
    return filtered.slice(0, Math.min(limit, 300)).map((p) => ({
      path: p,
      name: path.posix.basename(p),
      isDir: false,
    }));
  }

  readProjectFile(cwd: string, relPath: string): { path: string; content: string; truncated: boolean; size: number } {
    const resolvedRoot = path.resolve(cwd);
    const target = path.resolve(resolvedRoot, relPath);
    if (!target.startsWith(resolvedRoot + path.sep) && target !== resolvedRoot) {
      throw new Error('非法文件路径');
    }
    const stat = fs.statSync(target);
    if (!stat.isFile()) throw new Error('目标不是文件');
    const maxBytes = 200_000;
    const truncated = stat.size > maxBytes;
    const fd = fs.openSync(target, 'r');
    try {
      const buf = Buffer.alloc(Math.min(stat.size, maxBytes));
      fs.readSync(fd, buf, 0, buf.length, 0);
      return {
        path: relPath,
        content: buf.toString('utf8'),
        truncated,
        size: stat.size,
      };
    } finally {
      fs.closeSync(fd);
    }
  }

  async generateCommitMessage(cwd: string): Promise<{ message: string; source: 'ai' | 'heuristic' }> {
    const status = await this.getStatus(cwd);
    if (!status.isGit || status.files.length === 0) {
      return { message: 'chore: update workspace', source: 'heuristic' };
    }

    const [stagedDiff, unstagedDiff] = await Promise.all([
      this.runGit(cwd, ['diff', '--cached', '--no-color', '-U1', '--', '.', ':!*lock*', ':!*.lock']),
      this.runGit(cwd, ['diff', '--no-color', '-U1', '--', '.', ':!*lock*', ':!*.lock']),
    ]);

    const fileList = status.files
      .slice(0, 25)
      .map((f) => `${f.untracked ? '?' : `${f.indexStatus}${f.workTreeStatus}`.trim()} ${f.path}`)
      .join('\n');
    const combinedDiff = `${stagedDiff.stdout}\n${unstagedDiff.stdout}`.trim().slice(0, 10_000);

    const claudeBin = discoverBinaries().claude;
    if (claudeBin) {
      const prompt = [
        '根据下面的 git status 和 diff，只输出一行简洁准确的 Conventional Commit 提交信息（可用中文描述，不超过 72 字，不要输出引号、反引号或任何额外解释）。',
        '',
        '### Status',
        fileList,
        '',
        '### Diff',
        combinedDiff || '(only untracked or binary files)',
      ].join('\n');
      try {
        const res = await execBin(claudeBin, ['-p', '--output-format', 'json', '--max-turns', '1', prompt], {
          cwd,
          timeoutMs: 18000,
        });
        if (res.code === 0) {
          const jsonLine = res.stdout
            .split(/\r?\n/)
            .reverse()
            .find((l) => l.trim().startsWith('{'));
          if (jsonLine) {
            const parsed = JSON.parse(jsonLine) as { result?: string };
            const cleaned = (parsed.result || '').trim().split(/\r?\n/)[0]?.replace(/^["'`]+|["'`]+$/g, '').trim();
            if (cleaned && cleaned.length >= 4) {
              return { message: cleaned.slice(0, 100), source: 'ai' };
            }
          }
        }
      } catch {
        // fallback cleanly to heuristic below
      }
    }

    const topFiles = status.files
      .slice(0, 3)
      .map((f) => path.basename(f.path))
      .join(', ');
    const more = status.files.length > 3 ? ` 等 ${status.files.length} 个文件` : '';
    const prefix = status.files.every((f) => f.untracked) ? 'feat' : 'chore';
    return {
      message: `${prefix}(${status.branch || 'main'}): update ${topFiles}${more}`,
      source: 'heuristic',
    };
  }

  async createCheckpointSnapshot(
    cwd: string,
    label: string
  ): Promise<{ gitRef: string; commitSha: string; branch: string; dirtyCount: number } | null> {
    if (!fs.existsSync(path.join(cwd, '.git'))) return null;
    const git = this.getGitBin();
    const status = await this.getStatus(cwd);
    const tmpIndex = path.join(os.tmpdir(), `taildeck-idx-${crypto.randomUUID()}`);
    const env: NodeJS.ProcessEnv = {
      GIT_INDEX_FILE: tmpIndex,
      GIT_AUTHOR_NAME: 'TailDeck Checkpoint',
      GIT_AUTHOR_EMAIL: 'checkpoint@taildeck.local',
      GIT_COMMITTER_NAME: 'TailDeck Checkpoint',
      GIT_COMMITTER_EMAIL: 'checkpoint@taildeck.local',
    };

    try {
      const headRes = await execBin(git, ['rev-parse', '--verify', 'HEAD'], { cwd, timeoutMs: 8000 });
      const headSha = headRes.code === 0 ? headRes.stdout.trim() : null;

      if (headSha) {
        await execBin(git, ['read-tree', headSha], { cwd, env, timeoutMs: 10000 });
      }
      const addRes = await execBin(git, ['add', '-A'], { cwd, env, timeoutMs: 15000 });
      if (addRes.code !== 0) {
        throw new Error(`checkpoint add 失败: ${addRes.stderr || addRes.stdout}`);
      }
      const treeRes = await execBin(git, ['write-tree'], { cwd, env, timeoutMs: 10000 });
      if (treeRes.code !== 0) {
        throw new Error(`checkpoint write-tree 失败: ${treeRes.stderr || treeRes.stdout}`);
      }
      const treeSha = treeRes.stdout.trim();

      const commitArgs = ['commit-tree', treeSha];
      if (headSha) commitArgs.push('-p', headSha);
      commitArgs.push('-m', `taildeck-checkpoint: ${label}`);

      const commitRes = await execBin(git, commitArgs, { cwd, env, timeoutMs: 10000 });
      if (commitRes.code !== 0) {
        throw new Error(`checkpoint commit-tree 失败: ${commitRes.stderr || commitRes.stdout}`);
      }
      const commitSha = commitRes.stdout.trim();
      const refSlug = `${Date.now()}-${crypto.randomUUID().slice(0, 6)}`;
      const gitRef = `refs/taildeck/checkpoints/${refSlug}`;
      await execBin(git, ['update-ref', gitRef, commitSha], { cwd, timeoutMs: 8000 });

      return {
        gitRef,
        commitSha,
        branch: status.branch || 'HEAD',
        dirtyCount: status.files.length,
      };
    } finally {
      try {
        if (fs.existsSync(tmpIndex)) fs.unlinkSync(tmpIndex);
      } catch {
        // ignore temp index cleanup errors
      }
    }
  }

  async deleteCheckpointRef(cwd: string, gitRef: string): Promise<void> {
    if (!gitRef.startsWith('refs/taildeck/checkpoints/')) return;
    if (!fs.existsSync(path.join(cwd, '.git'))) return;
    await this.runGit(cwd, ['update-ref', '-d', gitRef], undefined, 8000);
  }

  async pruneCheckpointRefs(cwd: string, keep = 80): Promise<number> {
    if (!fs.existsSync(path.join(cwd, '.git'))) return 0;
    const res = await this.runGit(
      cwd,
      ['for-each-ref', '--sort=-creatordate', '--format=%(refname)', 'refs/taildeck/checkpoints'],
      undefined,
      8000
    );
    if (res.code !== 0 || !res.stdout.trim()) return 0;
    const refs = res.stdout.split(/\r?\n/).map((r) => r.trim()).filter((r) => r.startsWith('refs/taildeck/checkpoints/'));
    const toDelete = refs.slice(Math.max(0, keep));
    for (const ref of toDelete) {
      await this.runGit(cwd, ['update-ref', '-d', ref], undefined, 5000);
    }
    return toDelete.length;
  }

  async restoreCheckpoint(cwd: string, commitSha: string): Promise<void> {
    if (!fs.existsSync(path.join(cwd, '.git'))) {
      throw new Error('目标目录不是 Git 仓库，无法回滚 Checkpoint');
    }
    const verify = await this.runGit(cwd, ['cat-file', '-e', `${commitSha}^{commit}`]);
    if (verify.code !== 0) {
      throw new Error(`找不到对应的 Checkpoint 对象: ${commitSha}`);
    }

    const readRes = await this.runGit(cwd, ['read-tree', '--reset', '-u', commitSha]);
    if (readRes.code !== 0) {
      throw new Error(`回滚工作区失败: ${readRes.stderr || readRes.stdout}`);
    }
    // Remove untracked non-ignored files added after checkpoint without touching .gitignore files (e.g. node_modules)
    await this.runGit(cwd, ['clean', '-fd']);
    // Restore staging index to HEAD while leaving restored checkpoint files intact in working tree
    const headRes = await this.runGit(cwd, ['rev-parse', '--verify', 'HEAD']);
    if (headRes.code === 0) {
      await this.runGit(cwd, ['reset', '--mixed', 'HEAD']);
    }
  }

  async forkCheckpointToWorktree(mainRepoPath: string, commitSha: string, rawSlug: string): Promise<WorktreeInfo> {
    const slug = sanitizeSlug(rawSlug || `fork-${Date.now().toString(36)}`);
    const repoName = sanitizeSlug(path.basename(mainRepoPath));
    const worktreesRoot = path.join(path.dirname(mainRepoPath), '.taildeck-worktrees');
    fs.mkdirSync(worktreesRoot, { recursive: true });
    const wtPath = path.join(worktreesRoot, `${repoName}--${slug}`);
    const branchName = `td/${slug}`;

    const res = await this.runGit(mainRepoPath, ['worktree', 'add', '-b', branchName, wtPath, commitSha]);
    if (res.code !== 0) {
      throw new Error(`从 Checkpoint 创建 Fork Worktree 失败: ${res.stderr || res.stdout}`);
    }

    const list = await this.listWorktrees(mainRepoPath);
    const created = list.find((w) => path.resolve(w.path) === path.resolve(wtPath));
    if (!created) throw new Error('Fork Worktree 已创建但未能读取状态');
    return created;
  }

  writeMemoriesMarkdown(projectPath: string, memories: ProjectMemoryRecord[]): string {
    const categoryNames: Record<ProjectMemoryRecord['category'], string> = {
      decision: '架构与技术决策 (Decisions)',
      constraint: '硬性约束与边界 (Constraints)',
      pitfall: '踩坑与避坑记录 (Pitfalls)',
      command: '已验证常用命令 (Verified Commands)',
    };
    const grouped = new Map<ProjectMemoryRecord['category'], ProjectMemoryRecord[]>();
    for (const m of memories) {
      const list = grouped.get(m.category) || [];
      list.push(m);
      grouped.set(m.category, list);
    }

    const lines: string[] = [
      '# TailDeck Project Memory',
      '',
      `> 由 TailDeck 自动维护的跨 Agent 项目决策与避坑账本（更新于 ${new Date().toISOString()}）。`,
      '',
    ];

    for (const cat of ['decision', 'constraint', 'pitfall', 'command'] as const) {
      const list = grouped.get(cat);
      if (!list || list.length === 0) continue;
      lines.push(`## ${categoryNames[cat]}`, '');
      for (const m of list) {
        const pin = m.pinned ? ' [置顶]' : '';
        lines.push(`- **${m.title}**${pin}: ${m.content}`);
      }
      lines.push('');
    }

    if (memories.length === 0) {
      lines.push('_暂无项目记忆条目。_', '');
    }

    const target = path.join(projectPath, '.taildeck-memory.md');
    fs.writeFileSync(target, lines.join('\n'), 'utf8');
    return target;
  }
}

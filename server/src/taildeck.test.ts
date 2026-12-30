import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  buildRemoteDevPath,
  buildRemoteGitNativePath,
  parseAgentMention,
  sanitizeSlug,
  type HostConfig,
} from '@taildeck/shared';
import { AGENT_HARNESS_CATALOG, AgentHarnessManager, extractSemver, isNewerSemver } from './agents/catalog.js';
import {
  AgentDispatcher,
  buildClaudeRemoteCommand,
  buildCodexRemoteCommand,
  buildRemoteWalBootstrap,
  formatPermissionDenialsSummary,
  quoteRemotePath,
} from './agents/dispatcher.js';
import { assessToolRisk } from './agents/riskPolicy.js';
import { TailDeckStore } from './db/store.js';
import { GitEngine, parseUnifiedDiff } from './git/gitEngine.js';
import { extractListeningPorts } from './hosts/portForward.js';
import { ConfigManager } from './platform/config.js';
import { execBin, shQuote, streamFileToProcess } from './platform/env.js';
import { buildSshArgs, execSshControl } from './platform/ssh.js';
import { resolveSshConfig } from './platform/sshConfig.js';
import { createTailDeckServer } from './server.js';
import { GitNativeSyncManager } from './sync/gitNative.js';
import {
  DEFAULT_IGNORES,
  computeIgnoresHash,
  loadProjectIgnores,
  makeSyncSessionName,
  parseMutagenListOutput,
} from './sync/mutagen.js';

describe('shared helpers', () => {
  it('sanitizes slugs and builds workstation-scoped remote paths', () => {
    assert.equal(sanitizeSlug('My_Repo 01!'), 'my-repo-01');
    assert.equal(
      buildRemoteDevPath('~/dev-tmp/', 'My-Workstation', 'TailDeck App'),
      '~/dev-tmp/my-workstation/taildeck-app'
    );
    assert.equal(
      buildRemoteGitNativePath('~/dev-tmp/', 'My-Workstation', 'TailDeck App'),
      '~/dev-tmp-git/my-workstation/taildeck-app'
    );
    assert.equal(
      buildRemoteGitNativePath('~', 'ws', 'app'),
      '~/taildeck-git/ws/app'
    );
  });

  it('parses @host-engine mentions cleanly', () => {
    const hosts = [
      { id: 'dev-vps', alias: 'dev' },
      { id: 'prod-vps', alias: 'prod' },
    ];
    const m1 = parseAgentMention('@dev-claude fix the login bug', hosts);
    assert.deepEqual(m1, {
      hostId: 'dev-vps',
      engine: 'claude',
      cleanedPrompt: 'fix the login bug',
    });

    const m2 = parseAgentMention('please @prod-codex check logs', hosts);
    assert.deepEqual(m2, {
      hostId: 'prod-vps',
      engine: 'codex',
      cleanedPrompt: 'please check logs',
    });

    const m3 = parseAgentMention('@local-claude summarize diff', hosts);
    assert.deepEqual(m3, {
      hostId: 'local',
      engine: 'local-claude',
      cleanedPrompt: 'summarize diff',
    });

    const roles = [
      { id: 'role-reviewer', slug: 'reviewer', hostId: 'dev-vps', engine: 'codex' as const },
      { id: 'role-fast', slug: 'fast', hostId: 'local', engine: 'local-claude' as const },
    ];
    const m4 = parseAgentMention('@reviewer audit auth middleware', hosts, roles);
    assert.deepEqual(m4, {
      hostId: 'dev-vps',
      engine: 'codex',
      roleId: 'role-reviewer',
      cleanedPrompt: 'audit auth middleware',
    });
    const m5 = parseAgentMention('@fast explain regex', hosts, roles);
    assert.deepEqual(m5, {
      hostId: 'local',
      engine: 'local-claude',
      roleId: 'role-fast',
      cleanedPrompt: 'explain regex',
    });

    assert.equal(parseAgentMention('plain prompt without mention', hosts, roles), null);
  });
});

describe('v0.2 risk policy, catalog semver, and port extraction', () => {
  it('scores tool risk levels accurately across dev and prod hosts', () => {
    const safeRead = assessToolRisk({
      toolName: 'Read',
      toolInput: { file_path: 'src/index.ts' },
      hostRole: 'prod',
      policy: 'host-approve',
    });
    assert.equal(safeRead.level, 'low');
    assert.equal(safeRead.autoApproveAllowed, true);

    const prodEdit = assessToolRisk({
      toolName: 'Edit',
      toolInput: { file_path: 'src/app.ts' },
      hostRole: 'prod',
      policy: 'acceptEdits',
    });
    assert.equal(prodEdit.level, 'high');
    assert.equal(prodEdit.autoApproveAllowed, false);

    const criticalRm = assessToolRisk({
      toolName: 'Bash',
      toolInput: { command: 'rm -rf /tmp/foo' },
      hostRole: 'dev',
      policy: 'bypass',
    });
    assert.equal(criticalRm.level, 'critical');
    assert.equal(criticalRm.autoApproveAllowed, false);

    const secretRead = assessToolRisk({
      toolName: 'Read',
      toolInput: { file_path: '/app/.env.production' },
      hostRole: 'dev',
      policy: 'host-approve',
    });
    assert.equal(secretRead.level, 'high');
    assert.equal(secretRead.autoApproveAllowed, false);

    // P1-4: read-only shell command chaining / redirection / flag bypasses must NOT downgrade to low
    const pureLs = assessToolRisk({
      toolName: 'Bash',
      toolInput: { command: 'ls -la src' },
      hostRole: 'dev',
      policy: 'host-approve',
    });
    assert.equal(pureLs.level, 'low');
    assert.equal(pureLs.autoApproveAllowed, true);

    for (const bypassCmd of [
      'ls && echo hacked > app.ts',
      'cat foo | python3 evil.py',
      'ls; touch pwned',
      'git status $(whoami)',
      'find . -exec rm {} \\;',
      'find . -delete',
      'git branch -D main',
      'rg --pre evil foo',
      'ls\necho pwned',
    ]) {
      const res = assessToolRisk({
        toolName: 'Bash',
        toolInput: { command: bypassCmd },
        hostRole: 'dev',
        policy: 'host-approve',
      });
      assert.notEqual(res.level, 'low', `Expected ${bypassCmd} to NOT be low risk`);
      assert.equal(res.autoApproveAllowed, false, `Expected ${bypassCmd} to NOT auto-approve`);
    }

    // P1-4: workspaceRoot normalized boundary check (traversal & sibling prefix)
    const escapeTraversal = assessToolRisk({
      toolName: 'Read',
      toolInput: { file_path: '/srv/work/../etc/passwd' },
      hostRole: 'dev',
      policy: 'host-approve',
      workspaceRoot: '/srv/work',
    });
    assert.equal(escapeTraversal.level, 'high');
    assert.equal(escapeTraversal.autoApproveAllowed, false);

    const escapeSibling = assessToolRisk({
      toolName: 'Read',
      toolInput: { file_path: '/srv/work-other/secret.txt' },
      hostRole: 'dev',
      policy: 'host-approve',
      workspaceRoot: '/srv/work',
    });
    assert.equal(escapeSibling.level, 'high');

    const insideWorkspace = assessToolRisk({
      toolName: 'Read',
      toolInput: { file_path: '/srv/work/src/index.ts' },
      hostRole: 'dev',
      policy: 'host-approve',
      workspaceRoot: '/srv/work',
    });
    assert.equal(insideWorkspace.level, 'low');
    assert.equal(insideWorkspace.autoApproveAllowed, true);
  });

  it('extracts semver versions and detects upgrades cleanly', () => {
    assert.ok(AGENT_HARNESS_CATALOG.length >= 14);
    assert.equal(extractSemver('codex-cli 0.180.0'), '0.180.0');
    assert.equal(extractSemver('2.1.358 (Claude Code)'), '2.1.358');
    assert.equal(extractSemver('v0.18.1'), '0.18.1');
    assert.equal(extractSemver('v2.108.0'), '2.108.0');
    assert.equal(extractSemver('v1.106.7'), '1.106.7');
    assert.equal(extractSemver('tmux 3.6a'), '3.6a');
    assert.equal(isNewerSemver('2.1.358', '2.2.0'), true);
    assert.equal(isNewerSemver('0.18.1', '0.18.1'), false);
    assert.equal(isNewerSemver('0.180.0', '0.180.0'), false);
    assert.equal(isNewerSemver('1.0.2', '1.0.1'), false);
  });

  it('extracts listening dev server ports while excluding TailDeck & SSH ports', () => {
    const ports = extractListeningPorts(
      'Local: http://localhost:5173/ and API at http://127.0.0.1:8080 (ignore 127.0.0.1:4390 and 0.0.0.0:22)'
    );
    assert.deepEqual(ports.sort((a, b) => a - b), [5173, 8080]);
  });
});

describe('checkpoint snapshot and zero-pollution restore', () => {
  it('captures tracked + untracked changes without moving HEAD and restores cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cp-'));
    try {
      const gitEngine = new GitEngine();
      await execBin('git', ['init'], { cwd: tmp });
      await execBin('git', ['config', 'user.name', 'Test'], { cwd: tmp });
      await execBin('git', ['config', 'user.email', 'test@local'], { cwd: tmp });
      fs.writeFileSync(path.join(tmp, '.gitignore'), 'ignored.log\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'app.txt'), 'v1\n', 'utf8');
      await execBin('git', ['add', '-A'], { cwd: tmp });
      await execBin('git', ['commit', '-m', 'init'], { cwd: tmp });

      const headBefore = (await execBin('git', ['rev-parse', 'HEAD'], { cwd: tmp })).stdout.trim();
      fs.writeFileSync(path.join(tmp, 'app.txt'), 'v2\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'draft.txt'), 'keep-me\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'ignored.log'), 'do-not-delete\n', 'utf8');

      const snap = await gitEngine.createCheckpointSnapshot(tmp, 'before-agent');
      assert.ok(snap);
      assert.equal((await execBin('git', ['rev-parse', 'HEAD'], { cwd: tmp })).stdout.trim(), headBefore);

      // Simulate destructive agent edits + extra untracked junk file
      fs.writeFileSync(path.join(tmp, 'app.txt'), 'broken-v3\n', 'utf8');
      fs.writeFileSync(path.join(tmp, 'junk.txt'), 'remove-me\n', 'utf8');

      await gitEngine.restoreCheckpoint(tmp, snap.commitSha);
      assert.equal(fs.readFileSync(path.join(tmp, 'app.txt'), 'utf8'), 'v2\n');
      assert.equal(fs.readFileSync(path.join(tmp, 'draft.txt'), 'utf8'), 'keep-me\n');
      assert.equal(fs.existsSync(path.join(tmp, 'junk.txt')), false);
      assert.equal(fs.readFileSync(path.join(tmp, 'ignored.log'), 'utf8'), 'do-not-delete\n');
      assert.equal((await execBin('git', ['rev-parse', 'HEAD'], { cwd: tmp })).stdout.trim(), headBefore);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('mutagen parser', () => {
  it('parses mutagen sync list -l blocks accurately', () => {
    const sample = `
--------------------------------------------------------------------------------
Name: td-dev-workstation-taildeck
Identifier: sync_abc123
Labels:
	host: dev-vps
	managed: taildeck
	wt: feat-ui
Configuration:
	Ignore VCS mode: Propagate
Alpha:
	URL: /home/dev/projects/taildeck
	Connected: Yes
	Synchronizable contents:
		4 directories
		18 files (22 KB)
Beta:
	URL: dev-vps:~/dev-tmp/workstation/taildeck
	Connected: Yes
	Synchronizable contents:
		4 directories
		18 files (22 KB)
Status: Watching for changes
--------------------------------------------------------------------------------
`;
    const list = parseMutagenListOutput(sample);
    assert.equal(list.length, 1);
    assert.equal(list[0].name, 'td-dev-workstation-taildeck');
    assert.equal(list[0].hostId, 'dev-vps');
    assert.equal(list[0].connected, true);
    assert.equal(list[0].withGit, true);
    assert.equal(list[0].alphaFiles, 18);
    assert.equal(list[0].worktreeSlug, 'feat-ui');
    assert.equal(makeSyncSessionName('dev', 'winbox', 'MyProj'), 'td-dev-winbox-myproj');
  });

  it('parses Staging progress and Current file from mutagen output', () => {
    const staging = `
--------------------------------------------------------------------------------
Name: td-phoenix-mac-job
Identifier: sync_xyz789
Labels:
	host: oracle-phoenix
Alpha:
	URL: /Users/dev/Job application
	Connected: Yes
	Synchronizable contents:
		7600 directories
		13262 files (720 MB)
Beta:
	URL: phoenix:~/dev-tmp/mac/job
	Connected: Yes
Status: Staging files on beta
Staging progress: 2970/13262 - 172 MB/720 MB - 24%
Current file: hk-job-search/private/report.pdf
--------------------------------------------------------------------------------
`;
    const list = parseMutagenListOutput(staging);
    assert.equal(list.length, 1);
    assert.equal(list[0].status, 'Staging files on beta');
    assert.equal(list[0].stagingFilesDone, 2970);
    assert.equal(list[0].stagingFilesTotal, 13262);
    assert.equal(list[0].stagingBytesDone, '172 MB');
    assert.equal(list[0].stagingBytesTotal, '720 MB');
    assert.equal(list[0].progressPct, 24);
    assert.equal(list[0].currentFile, 'hk-job-search/private/report.pdf');
  });

  it('ignores SQLite WAL/SHM by default and loads .taildeckignore', () => {
    assert.ok(DEFAULT_IGNORES.includes('*.sqlite-wal'));
    assert.ok(DEFAULT_IGNORES.includes('*.sqlite-shm'));
    assert.ok(DEFAULT_IGNORES.includes('*.db-wal'));
    assert.ok(DEFAULT_IGNORES.includes('*.db-shm'));

    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-ign-'));
    try {
      fs.writeFileSync(
        path.join(tmp, '.taildeckignore'),
        '# comment line\n\narchive/\n*.sqlite\n*.sqlite-wal\n',
        'utf8'
      );
      const merged = loadProjectIgnores(tmp, ['tmp-cache', 'archive/']);
      assert.ok(merged.includes('archive/'));
      assert.ok(merged.includes('*.sqlite'));
      assert.ok(merged.includes('tmp-cache'));
      assert.equal(merged.filter((p) => p === 'archive/').length, 1);
      assert.equal(merged.filter((p) => p === '*.sqlite-wal').length, 1);
      assert.ok(!merged.some((p) => p.startsWith('#')));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('P0/P1/P2 regressions', () => {
  it('P0-1: remote WAL bootstrap falls back across writable directories and emits marker', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-wal-'));
    try {
      const fakeHome = path.join(tmp, 'home');
      const blockedState = path.join(fakeHome, '.local', 'state');
      fs.mkdirSync(blockedState, { recursive: true });
      fs.chmodSync(blockedState, 0o555);
      fs.mkdirSync(path.join(fakeHome, 'dev-tmp'), { recursive: true });

      const script = buildRemoteWalBootstrap('th_test123');
      const res = await execBin('bash', ['-c', script], {
        env: { HOME: fakeHome, XDG_STATE_HOME: blockedState },
      });
      // Restore perms before cleanup check
      fs.chmodSync(blockedState, 0o755);

      if (process.getuid?.() !== 0) {
        assert.equal(res.code, 0, res.stderr);
        assert.match(res.stderr, /__TAILDECK_WAL__:/);
        assert.ok(
          res.stderr.includes(path.join(fakeHome, '.taildeck', 'runs', 'th_test123.jsonl')),
          `Unexpected WAL path stderr: ${res.stderr}`
        );
      }

      // Preferred remoteStateRoot is attempted first
      const customRoot = path.join(tmp, 'custom-state');
      const script2 = buildRemoteWalBootstrap('th_custom', customRoot);
      const res2 = await execBin('bash', ['-c', script2], {
        env: { HOME: fakeHome, XDG_STATE_HOME: customRoot },
      });
      assert.equal(res2.code, 0, res2.stderr);
      assert.ok(res2.stderr.includes(path.join(customRoot, 'runs', 'th_custom.jsonl')));

      assert.equal(quoteRemotePath('$HOME/.taildeck/runs/a.jsonl'), '"$HOME/.taildeck/runs/a.jsonl"');
      assert.equal(quoteRemotePath("/tmp/my dir/a'b.jsonl"), `'/tmp/my dir/a'\\''b.jsonl'`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P0-2: buildCodexRemoteCommand omits -s workspace-write on resume across policies', () => {
    for (const policy of ['default', 'acceptEdits', 'bypass'] as const) {
      const first = buildCodexRemoteCommand({
        remoteDir: '~/dev-tmp/mac/proj',
        prompt: 'hello',
        resumeId: null,
        policy,
        threadId: 'th_1',
      });
      const resumed = buildCodexRemoteCommand({
        remoteDir: '~/dev-tmp/mac/proj',
        prompt: 'follow up',
        resumeId: '01a2c66b-63b5-7c80-ae49-e8434fe25d2c',
        policy,
        threadId: 'th_1',
      });

      assert.match(first, /codex exec -C "\$HOME\/dev-tmp\/mac\/proj"/);
      assert.match(resumed, /codex exec resume /);
      assert.ok(!resumed.includes(' -s workspace-write'), `resume should not pass -s for policy=${policy}: ${resumed}`);
      if (policy === 'bypass') {
        assert.match(first, /--dangerously-bypass-approvals-and-sandbox/);
        assert.match(resumed, /--dangerously-bypass-approvals-and-sandbox/);
      } else if (policy === 'acceptEdits') {
        assert.match(first, /-s workspace-write/);
        assert.match(first, /approval_policy="never"/);
        assert.match(resumed, /approval_policy="never"/);
      } else {
        assert.match(first, /-s workspace-write/);
        assert.match(first, /--approvals-reviewer auto-review/);
        assert.match(resumed, /--approvals-reviewer auto-review/);
      }
    }

    const claudeCmd = buildClaudeRemoteCommand({
      remoteDir: '~/dev-tmp/mac/proj',
      prompt: 'hi',
      resumeId: 'sid-123',
      policy: 'acceptEdits',
      threadId: 'th_c1',
    });
    assert.match(claudeCmd, /__TAILDECK_WAL__/);
    assert.match(claudeCmd, /__TAILDECK_CWD__/);
    assert.match(claudeCmd, /--resume/);
    assert.match(claudeCmd, /--permission-mode acceptEdits/);
  });

  it('P0-3: GitNativeSyncManager isolates remote dir and refuses active Mutagen collision', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-gn-'));
    try {
      const host = {
        id: 'oracle-phoenix',
        label: 'Phoenix',
        alias: 'phoenix',
        sshHost: 'phoenix',
        user: 'harvey',
        role: 'dev' as const,
        remoteDevRoot: '~/dev-tmp',
        defaultEngine: 'claude' as const,
        rexEnabled: true,
        opsCommands: [],
      };
      const gn = new GitNativeSyncManager(async (localPath, hostId) => ({
        name: 'td-active',
        identifier: 'sync_1',
        hostId,
        localPath,
        remotePath: 'phoenix:~/dev-tmp/mac/proj',
        status: 'Watching for changes',
        connected: true,
        paused: false,
        conflicts: 0,
        problems: [],
        withGit: false,
        alphaFiles: 10,
        betaFiles: 10,
      }));
      assert.equal(gn.resolveRemoteDir(host, 'mac', 'proj'), '~/dev-tmp-git/mac/proj');
      await assert.rejects(
        () => gn.pushSnapshot({ localPath: tmp, host, workstationId: 'mac', projectSlug: 'proj' }),
        (err: unknown) =>
          err instanceof Error &&
          /活跃 Mutagen 会话/.test(err.message) &&
          (err as { statusCode?: number }).statusCode === 409
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('P1-3: formatPermissionDenialsSummary surfaces denied tools and policy switch hints', () => {
    const text = formatPermissionDenialsSummary(
      [
        { tool_name: 'Bash', tool_input: { command: 'python3 verify.py' } },
        { tool_name: 'Bash', tool_input: { command: 'claude --version' } },
        { tool_name: 'WebSearch', tool_input: { query: 'acme funding' } },
      ],
      'acceptEdits'
    );
    assert.match(text, /3 次工具调用被拒绝/);
    assert.match(text, /Bash×2/);
    assert.match(text, /WebSearch×1/);
    assert.match(text, /host-approve/);
    assert.match(text, /bypass/);
  });

  it('P2-1: local tool scanner never reports authConfigured=true for uninstalled tools', async () => {
    const mgr = new AgentHarnessManager();
    const res = await mgr.scanLocal(false);
    for (const tool of res.tools) {
      if (!tool.installed) {
        assert.notEqual(tool.authConfigured, true, `Uninstalled tool ${tool.item.id} reported authConfigured=true`);
      }
    }
  });

  it('P2-2: deletes orphan checkpoint refs and DB rows cleanly', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-cp-del-'));
    const dbPath = path.join(tmp, 'td.sqlite');
    try {
      const gitEngine = new GitEngine();
      await execBin('git', ['init'], { cwd: tmp });
      await execBin('git', ['config', 'user.name', 'Test'], { cwd: tmp });
      await execBin('git', ['config', 'user.email', 'test@local'], { cwd: tmp });
      fs.writeFileSync(path.join(tmp, 'a.txt'), 'hi\n', 'utf8');
      await execBin('git', ['add', '-A'], { cwd: tmp });
      await execBin('git', ['commit', '-m', 'init'], { cwd: tmp });

      const snap = await gitEngine.createCheckpointSnapshot(tmp, 'orphan');
      assert.ok(snap);
      const store = new TailDeckStore(dbPath);
      const cp = store.addCheckpoint({
        threadId: 'th_1',
        projectId: 'p_1',
        projectPath: tmp,
        label: 'orphan',
        gitRef: snap.gitRef,
        commitSha: snap.commitSha,
        branch: snap.branch,
        dirtyCount: snap.dirtyCount,
      });
      await gitEngine.deleteCheckpointRef(tmp, snap.gitRef);
      store.deleteCheckpoint(cp.id);
      assert.equal(store.getCheckpoint(cp.id), null);
      const refCheck = await execBin('git', ['show-ref', snap.gitRef], { cwd: tmp });
      assert.notEqual(refCheck.code, 0);
      store.close();
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('unified diff parser', () => {
  it('extracts files, additions, deletions, and patchable hunks', () => {
    const raw = [
      'diff --git a/src/app.ts b/src/app.ts',
      'index 1111111..2222222 100644',
      '--- a/src/app.ts',
      '+++ b/src/app.ts',
      '@@ -1,3 +1,4 @@',
      ' const a = 1;',
      '-const b = 2;',
      '+const b = 3;',
      '+const c = 4;',
      ' export { a, b };',
      '',
    ].join('\n');

    const files = parseUnifiedDiff(raw, false);
    assert.equal(files.length, 1);
    assert.equal(files[0].path, 'src/app.ts');
    assert.equal(files[0].additions, 2);
    assert.equal(files[0].deletions, 1);
    assert.equal(files[0].hunks.length, 1);
    assert.match(files[0].hunks[0].patch, /@@ -1,3 \+1,4 @@/);
  });
});

describe('ssh config parser', () => {
  it('resolves HostName, User, Port, and IdentityFile across OSes', () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-ssh-'));
    const cfg = path.join(tmp, 'config');
    fs.writeFileSync(
      cfg,
      `
Host dev-vps my-vps
    HostName 100.64.0.10
    User devuser
    Port 2222
    IdentityFile ~/.ssh/dev-vps-ed25519
`,
      'utf8'
    );
    const resolved = resolveSshConfig('dev-vps', 'fallback', cfg);
    assert.equal(resolved.host, '100.64.0.10');
    assert.equal(resolved.username, 'devuser');
    assert.equal(resolved.port, 2222);
    assert.equal(resolved.identityFiles.length, 1);
    assert.ok(resolved.identityFiles[0].endsWith(path.join('.ssh', 'dev-vps-ed25519')));
    fs.rmSync(tmp, { recursive: true, force: true });
  });
});

describe('sqlite store, config manager, and Fastify API', () => {
  it('persists threads/messages/templates and enforces token auth', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'td-srv-'));
    const configPath = path.join(tmp, 'config.json');
    const dbPath = path.join(tmp, 'taildeck.sqlite');

    const cfgMgr = new ConfigManager(configPath);
    const token = cfgMgr.get().accessToken;
    assert.ok(token.length >= 32);

    const store = new TailDeckStore(dbPath);
    const t = store.createThread({
      projectId: 'proj-1',
      projectPath: tmp,
      title: 'Auth refactor',
      hostId: 'dev-vps',
      engine: 'claude',
    });
    store.addMessage({ threadId: t.id, role: 'user', kind: 'text', content: 'Refactor OAuth callback flow' });
    const hits = store.searchMessages('OAuth');
    assert.equal(hits.length, 1);
    assert.equal(hits[0].threadId, t.id);
    store.close();

    const ctx = await createTailDeckServer({ configPath, dbPath, webDistDir: path.join(tmp, 'empty-web') });
    try {
      const health = await ctx.app.inject({ method: 'GET', url: '/api/health' });
      assert.equal(health.statusCode, 200);

      const unauth = await ctx.app.inject({ method: 'GET', url: '/api/bootstrap' });
      assert.equal(unauth.statusCode, 401);

      const authed = await ctx.app.inject({
        method: 'GET',
        url: '/api/bootstrap',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(authed.statusCode, 200);
      const body = authed.json() as { config: { hosts: unknown[] }; templates: unknown[] };
      assert.ok(body.config.hosts.length >= 2);
      assert.ok(body.templates.length >= 4);

      const search = await ctx.app.inject({
        method: 'GET',
        url: '/api/search?q=OAuth',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(search.statusCode, 200);
      assert.equal((search.json() as { hits: unknown[] }).hits.length, 1);

      const createdProj = await ctx.app.inject({
        method: 'POST',
        url: '/api/projects',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        payload: JSON.stringify({
          mode: 'blank',
          rootPath: tmp,
          name: 'demo-app',
          initGit: true,
        }),
      });
      assert.equal(createdProj.statusCode, 200);
      const cpBody = createdProj.json() as { project?: { id: string; name: string; isGit: boolean } };
      assert.equal(cpBody.project?.name, 'demo-app');
      assert.equal(cpBody.project?.isGit, true);

      const filesRes = await ctx.app.inject({
        method: 'GET',
        url: `/api/projects/${cpBody.project!.id}/files`,
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(filesRes.statusCode, 200);
      const filesBody = filesRes.json() as { files: Array<{ path: string }> };
      assert.ok(filesBody.files.some((f) => f.path === 'README.md'));

      const exportRes = await ctx.app.inject({
        method: 'GET',
        url: `/api/threads/${t.id}/export?format=md`,
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(exportRes.statusCode, 200);
      assert.match(exportRes.body, /Auth refactor/);
      assert.match(exportRes.body, /Refactor OAuth callback flow/);

      // v0.2 Roles CRUD
      const rolesRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/roles',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(rolesRes.statusCode, 200);
      assert.ok((rolesRes.json() as { roles: unknown[] }).roles.length >= 4);

      const newRoleRes = await ctx.app.inject({
        method: 'POST',
        url: '/api/roles',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        payload: JSON.stringify({
          slug: 'sec-auditor',
          name: '安全审计员',
          hostId: 'dev-vps',
          engine: 'codex',
          systemPrompt: 'Focus on security vulnerabilities only.',
          color: 'rose',
        }),
      });
      assert.equal(newRoleRes.statusCode, 200);
      const createdRole = (newRoleRes.json() as { role: { id: string; slug: string } }).role;
      assert.equal(createdRole.slug, 'sec-auditor');

      // v0.2 Tools Catalog
      const catRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/tools/catalog',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(catRes.statusCode, 200);
      assert.ok((catRes.json() as { catalog: unknown[] }).catalog.length >= 14);

      // v0.2 Project Memory CRUD + Markdown export
      const memRes = await ctx.app.inject({
        method: 'POST',
        url: `/api/projects/${cpBody.project!.id}/memories`,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        payload: JSON.stringify({
          category: 'constraint',
          title: 'Zero native addons',
          content: 'Do not install better-sqlite3 or node-pty',
          pinned: true,
        }),
      });
      assert.equal(memRes.statusCode, 200);
      const expMem = await ctx.app.inject({
        method: 'POST',
        url: `/api/projects/${cpBody.project!.id}/memories/export-md`,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        payload: '{}',
      });
      assert.equal(expMem.statusCode, 200);
      const expPath = (expMem.json() as { filePath: string }).filePath;
      assert.ok(fs.existsSync(expPath));
      assert.match(fs.readFileSync(expPath, 'utf8'), /Zero native addons/);

      // v0.2 Usage Analytics & Audit Logs
      ctx.store.addUsageRecord({
        threadId: t.id,
        projectId: cpBody.project!.id,
        hostId: 'dev-vps',
        engine: 'claude',
        inputTokens: 1000,
        cachedTokens: 500,
        outputTokens: 250,
        costUsd: 0.012,
        durationMs: 3200,
        success: true,
      });
      ctx.store.addAuditLog({
        threadId: t.id,
        hostId: 'dev-vps',
        toolName: 'Read',
        summary: 'README.md',
        riskLevel: 'low',
        decision: 'auto_approved',
        reasons: ['只读工具调用'],
      });
      const usageRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/analytics/usage',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(usageRes.statusCode, 200);
      assert.equal((usageRes.json() as { analytics: { totalTurns: number } }).analytics.totalTurns, 1);

      const auditRes = await ctx.app.inject({
        method: 'GET',
        url: '/api/audit',
        headers: { Authorization: `Bearer ${token}` },
      });
      assert.equal(auditRes.statusCode, 200);
      assert.equal((auditRes.json() as { logs: unknown[] }).logs.length, 1);

      // v0.2 Image Upload
      const tinyPngB64 =
        'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==';
      const imgRes = await ctx.app.inject({
        method: 'POST',
        url: `/api/projects/${cpBody.project!.id}/upload-image`,
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        payload: JSON.stringify({ filename: 'ui.png', mimeType: 'image/png', base64: tinyPngB64 }),
      });
      assert.equal(imgRes.statusCode, 200);
      const uploadedPath = (imgRes.json() as { path: string }).path;
      assert.ok(fs.existsSync(uploadedPath));
      fs.unlinkSync(uploadedPath);

      // Theme persistence across config reload
      const patchTheme = await ctx.app.inject({
        method: 'PATCH',
        url: '/api/config',
        headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
        payload: JSON.stringify({
          theme: { id: 'ios-liquid-light', accentOverride: 'apple-blue', radiusOverride: 'pill', terminalFontSize: 14 },
        }),
      });
      assert.equal(patchTheme.statusCode, 200);
      const reloadedCfg = new ConfigManager(configPath).get();
      assert.equal(reloadedCfg.theme?.id, 'ios-liquid-light');
      assert.equal(reloadedCfg.theme?.terminalFontSize, 14);
    } finally {
      await ctx.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('v0.2.2 integration fixes (host-approve, nested repo file search, ignores hash)', () => {
  it('uses --permission-prompt-tool stdio for Claude host-approve and non-contradictory denial hint', () => {
    const cmd = buildClaudeRemoteCommand({
      remoteDir: '~/dev-tmp/mac/job-app',
      prompt: 'hi',
      resumeId: null,
      policy: 'host-approve',
      threadId: 'th_ha',
    });
    assert.ok(cmd.includes('--permission-prompt-tool stdio'), `Expected stdio prompt tool: ${cmd}`);
    assert.ok(!cmd.includes('--permission-prompts host'), `Deprecated flag must not appear: ${cmd}`);

    const haHint = formatPermissionDenialsSummary([{ tool_name: 'Bash', tool_input: { command: 'python3 hk.py' } }], 'host-approve');
    assert.ok(haHint.includes('交互审批'));
    assert.ok(!haHint.includes('请切换至 host-approve'));
  });

  it('indexes nested Git repositories and shallow private text files in GitEngine.listFiles', async () => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'taildeck-nested-files-'));
    try {
      const git = new GitEngine();
      await git.createBlankProject({ rootPath: tmp, name: 'parent-ws', initGit: true });
      const parentDir = path.join(tmp, 'parent-ws');
      const subDir = path.join(parentDir, 'hk-job-search');
      fs.mkdirSync(path.join(subDir, '.claude/commands'), { recursive: true });
      fs.mkdirSync(path.join(subDir, 'private'), { recursive: true });
      fs.writeFileSync(path.join(subDir, '.gitignore'), 'private/\n', 'utf8');
      fs.writeFileSync(path.join(subDir, '.claude/commands/hk.md'), '# HK workflow\n', 'utf8');
      fs.writeFileSync(path.join(subDir, 'private/profile.json'), '{"name":"Harvey"}\n', 'utf8');
      fs.writeFileSync(path.join(subDir, 'private/jobs.sqlite'), 'binary-db', 'utf8');
      await execBin('git', ['init'], { cwd: subDir });
      await execBin('git', ['config', 'user.email', 'test@taildeck.local'], { cwd: subDir });
      await execBin('git', ['config', 'user.name', 'TailDeck'], { cwd: subDir });
      await execBin('git', ['add', '.gitignore', '.claude/commands/hk.md'], { cwd: subDir });
      await execBin('git', ['commit', '-m', 'init nested'], { cwd: subDir });

      const hkMatches = await git.listFiles(parentDir, 'hk.md');
      assert.ok(hkMatches.some((f) => f.path === 'hk-job-search/.claude/commands/hk.md'));

      const profileMatches = await git.listFiles(parentDir, 'profile.json');
      assert.ok(profileMatches.some((f) => f.path === 'hk-job-search/private/profile.json'));

      const dbMatches = await git.listFiles(parentDir, 'jobs.sqlite');
      assert.equal(dbMatches.length, 0);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('computes deterministic ignores hash and parses ig label from mutagen list output', () => {
    const h1 = computeIgnoresHash(['b', 'a', 'a']);
    const h2 = computeIgnoresHash(['a', 'b']);
    assert.equal(h1, h2);
    assert.equal(h1.length, 10);

    const parsed = parseMutagenListOutput(`
--------------------------------------------------------------------------------
Name: td-phoenix-mac-proj
Identifier: sync_abc123
Labels:
\thost: oracle-phoenix
\tig: ${h1}
Alpha:
\tURL: /tmp/proj
\tConnected: Yes
Beta:
\tURL: oracle-phoenix:~/dev-tmp/mac/proj
\tConnected: Yes
Status: Watching for changes
--------------------------------------------------------------------------------
`);
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0].ignoresHash, h1);
  });

  it('passes validated --model and --effort to Claude and Codex commands and fixes Codex resume arg order', () => {
    const claudeCmd = buildClaudeRemoteCommand({
      remoteDir: '~/dev-tmp/mac/sanguo',
      prompt: 'optimize combat',
      resumeId: null,
      policy: 'acceptEdits',
      threadId: 'th_m1',
      model: 'claude-opus-5-6',
      effort: 'medium',
    });
    assert.ok(claudeCmd.includes('claude-opus-5-6') && claudeCmd.includes('--model'));
    assert.ok(claudeCmd.includes('medium') && claudeCmd.includes('--effort'));
    assert.match(claudeCmd, /cd "\$HOME\/dev-tmp\/mac\/sanguo"/);

    const codexNew = buildCodexRemoteCommand({
      remoteDir: '~/dev-tmp/mac/sanguo',
      prompt: 'review physics',
      resumeId: null,
      policy: 'acceptEdits',
      threadId: 'th_m2',
      model: 'gpt-6.3-astra',
      effort: 'medium',
    });
    assert.ok(codexNew.includes('gpt-6.3-astra') && codexNew.includes(' -m '));
    assert.ok(codexNew.includes('medium') && codexNew.includes('--effort'));

    const codexResume = buildCodexRemoteCommand({
      remoteDir: '~/dev-tmp/mac/sanguo',
      prompt: 'follow up',
      resumeId: 'sess_abc',
      policy: 'acceptEdits',
      threadId: 'th_m3',
      model: 'gpt-6.3-astra',
      effort: 'medium',
    });
    const idxFlags = codexResume.indexOf('--effort');
    const idxSess = codexResume.indexOf('sess_abc');
    const idxPrompt = codexResume.indexOf('follow up');
    assert.ok(idxFlags > 0 && idxSess > idxFlags && idxPrompt > idxSess, `expected flags before session before prompt: ${codexResume}`);
  });
});

// --- v0.3 SSH multiplexing, streaming uploads & raw binary image API ---

function makeShortTmp(prefix: string): string {
  // Keep HOME short so ControlPath stays under OpenSSH's 100-byte socket limit.
  const base = process.platform === 'win32' ? os.tmpdir() : '/tmp';
  return fs.mkdtempSync(path.join(base, prefix));
}

async function withEnv<T>(vars: Record<string, string | undefined>, fn: () => Promise<T> | T): Promise<T> {
  const prev: Record<string, string | undefined> = {};
  for (const key of Object.keys(vars)) {
    prev[key] = process.env[key];
    if (vars[key] === undefined) delete process.env[key];
    else process.env[key] = vars[key];
  }
  try {
    return await fn();
  } finally {
    for (const key of Object.keys(vars)) {
      if (prev[key] === undefined) delete process.env[key];
      else process.env[key] = prev[key];
    }
  }
}

const MOCK_SSH_SCRIPT = `#!/usr/bin/env node
const fs = require("node:fs");
const { spawn } = require("node:child_process");

const rawArgs = process.argv.slice(2);
let controlMaster;
let controlPath;
let compression;
const rest = [];
for (let i = 0; i < rawArgs.length; i++) {
  const a = rawArgs[i];
  if (a === "-o") {
    const v = rawArgs[++i] || "";
    if (v.startsWith("ControlMaster=")) controlMaster = v.slice("ControlMaster=".length);
    else if (v.startsWith("ControlPath=")) controlPath = v.slice("ControlPath=".length);
    else if (v.startsWith("Compression=")) compression = v.slice("Compression=".length);
  } else if (a === "-O") {
    i++;
  } else if (a.startsWith("-")) {
    // other option flag
  } else {
    rest.push(a);
  }
}
const host = rest[0] || "";
const cmd = rest[1] || "";
let mode = "control";
if (controlMaster === "no") mode = compression === "no" ? "bulk" : "stream";
else if (controlMaster === "auto") mode = "control";
else mode = "legacy";

const logPath = process.env.MOCK_SSH_LOG;
const log = (phase, extra) => {
  if (!logPath) return;
  fs.appendFileSync(
    logPath,
    JSON.stringify({ phase, mode, host, cmd, args: rawArgs, ts: Date.now(), ...(extra || {}) }) + "\\n"
  );
};

log("start");
if (mode === "control" && process.env.MOCK_SSH_FAIL_FIRST_CONTROL_FILE) {
  const flag = process.env.MOCK_SSH_FAIL_FIRST_CONTROL_FILE;
  if (!fs.existsSync(flag)) {
    fs.writeFileSync(flag, "1");
    log("end", { exitCode: 255 });
    process.exit(255);
  }
}
if (process.env.MOCK_SSH_FAIL_BULK === "1" && mode === "bulk") {
  log("end", { exitCode: 1 });
  process.exit(1);
}

(async () => {
  const delayMs = mode === "bulk" ? process.env.MOCK_SSH_DELAY_BULK_MS : undefined;
  if (delayMs) await new Promise((r) => setTimeout(r, Number(delayMs)));
  if (!cmd) {
    log("end", { exitCode: 0 });
    process.exit(0);
  }
  const runCmd =
    process.env.MOCK_SSH_FAIL_AFTER_WRITE === "1" && mode === "bulk"
      ? cmd.replace("mv -f ", "false ")
      : cmd;
  const child = spawn("/bin/sh", ["-c", runCmd], { stdio: ["inherit", "inherit", "inherit"] });
  for (const sig of ["SIGTERM", "SIGINT"]) {
    process.on(sig, () => {
      try {
        child.kill(sig);
      } catch {
        // ignore
      }
      process.exit(128);
    });
  }
  child.on("error", () => {
    log("end", { exitCode: 127 });
    process.exit(127);
  });
  child.on("close", (code) => {
    const exitCode = code === null ? 1 : code;
    log("end", { exitCode });
    process.exit(exitCode);
  });
})();
`;

function createMockSsh(dir: string): string {
  const file = path.join(dir, 'mock-ssh.cjs');
  const script = MOCK_SSH_SCRIPT.replace(/^#!.*/, `#!${process.execPath}`);
  fs.writeFileSync(file, script, { mode: 0o755 });
  fs.chmodSync(file, 0o755);
  return file;
}

interface MockSshLogRecord {
  phase: string;
  mode: string;
  host: string;
  cmd: string;
  args: string[];
  ts: number;
  exitCode?: number;
}

function readMockSshLog(logPath: string): MockSshLogRecord[] {
  if (!fs.existsSync(logPath)) return [];
  return fs
    .readFileSync(logPath, 'utf8')
    .split('\n')
    .filter(Boolean)
    .map((line) => JSON.parse(line) as MockSshLogRecord);
}

function remoteImageNameFor(imgPath: string): string {
  const data = fs.readFileSync(imgPath);
  const hash12 = crypto.createHash('sha256').update(data).digest('hex').slice(0, 12);
  const rawExt = path.extname(imgPath).toLowerCase();
  const ext = /^\.[a-z0-9]+$/.test(rawExt) ? rawExt : '.png';
  const rawStem = path.basename(imgPath, path.extname(imgPath));
  const slug =
    rawStem
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, '-')
      .replace(/^-+|-+$/g, '') || 'image';
  return `${hash12}-${slug}${ext}`;
}

type TransferImagesFn = (
  host: HostConfig,
  remoteDir: string,
  localImages: string[],
  options?: { signal?: AbortSignal }
) => Promise<string[]>;

function makeTransferHarness(): {
  host: HostConfig;
  transfer: TransferImagesFn;
} {
  const dispatcher = new AgentDispatcher({} as never, {} as never, {} as never, {} as never, {} as never, () => undefined);
  const transfer = (
    dispatcher as unknown as { transferImagesToRemote: TransferImagesFn }
  ).transferImagesToRemote.bind(dispatcher);
  const host = {
    id: 'mock-host',
    label: 'Mock Host',
    alias: 'mock',
    sshHost: 'mock-host',
    user: 'tester',
    role: 'dev',
    remoteDevRoot: '~/dev-tmp',
  } as unknown as HostConfig;
  return { host, transfer };
}

describe('v0.3 platform ssh args and control multiplexing', () => {
  it('builds control, bulk, and stream SSH args with ControlPath safeguards', async () => {
    const tmp = makeShortTmp('td-ssh-');
    try {
      await withEnv({ HOME: tmp, TAILDECK_DISABLE_SSH_MUX: undefined }, () => {
        const control = buildSshArgs('dev-vps', 'echo ok', { mode: 'control', connectTimeoutSec: 9 });
        assert.ok(control.includes('BatchMode=yes'));
        assert.ok(control.includes('ConnectTimeout=9'));
        assert.ok(control.includes('ControlMaster=auto'));
        assert.ok(control.includes('ControlPersist=10m'));
        assert.ok(control.includes('ServerAliveInterval=30'));
        const controlPathArg = control.find((a) => a.startsWith('ControlPath='));
        assert.ok(controlPathArg, 'expected ControlPath in control mode');
        const expectedDir =
          process.platform === 'darwin'
            ? path.join(tmp, 'Library', 'Caches', 'TailDeck', 'ssh')
            : path.join(tmp, '.cache', 'taildeck', 'ssh');
        assert.equal(controlPathArg, `ControlPath=${path.join(expectedDir, '%C')}`);
        assert.equal(fs.statSync(expectedDir).mode & 0o777, 0o700);
        assert.equal(control[control.length - 2], 'dev-vps');
        assert.equal(control[control.length - 1], 'echo ok');
      });

      await withEnv({ HOME: tmp, TAILDECK_DISABLE_SSH_MUX: '1' }, () => {
        const disabled = buildSshArgs('dev-vps', 'echo ok', { mode: 'control' });
        assert.ok(!disabled.some((a) => a.startsWith('ControlMaster=')));
        assert.ok(!disabled.some((a) => a.startsWith('ControlPath=')));
      });

      const longHome = path.join(tmp, 'x'.repeat(90));
      await withEnv({ HOME: longHome, TAILDECK_DISABLE_SSH_MUX: undefined }, () => {
        const tooLong = buildSshArgs('dev-vps', 'echo ok', { mode: 'control' });
        assert.ok(!tooLong.some((a) => a.startsWith('ControlMaster=')));
        assert.ok(!tooLong.some((a) => a.startsWith('ControlPath=')));
        assert.ok(!fs.existsSync(path.join(longHome, 'Library', 'Caches', 'TailDeck', 'ssh')));
      });

      const bulk = buildSshArgs('dev-vps', 'cat', { mode: 'bulk' });
      assert.ok(bulk.includes('ControlMaster=no'));
      assert.ok(bulk.includes('ControlPath=none'));
      assert.ok(bulk.includes('Compression=no'));
      assert.ok(!bulk.includes('ControlMaster=auto'));

      const stream = buildSshArgs('dev-vps', 'claude', { mode: 'stream' });
      assert.ok(stream.includes('ControlMaster=no'));
      assert.ok(stream.includes('ControlPath=none'));
      assert.ok(!stream.includes('Compression=no'));
      assert.ok(!stream.includes('ServerAliveInterval=30'));

      const extra = buildSshArgs('dev-vps', 'cmd', { mode: 'stream', extraArgs: ['-p', '2222'] });
      assert.deepEqual(extra.slice(-4), ['-p', '2222', 'dev-vps', 'cmd']);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('retries control SSH over a fresh stream connection after exit 255 and clears the control socket', async () => {
    const tmp = makeShortTmp('td-ssh-retry-');
    try {
      const mock = createMockSsh(tmp);
      const logPath = path.join(tmp, 'ssh.log');
      const flag = path.join(tmp, 'failed-once');
      await withEnv(
        {
          HOME: tmp,
          MOCK_SSH_LOG: logPath,
          MOCK_SSH_FAIL_FIRST_CONTROL_FILE: flag,
          TAILDECK_DISABLE_SSH_MUX: undefined,
        },
        async () => {
          const res = await execSshControl(mock, 'mock-host', 'printf hello', { timeoutMs: 10000 });
          assert.equal(res.code, 0);
          assert.equal(res.stdout, 'hello');
        }
      );
      const starts = readMockSshLog(logPath).filter((r) => r.phase === 'start');
      assert.equal(starts.length, 3);
      assert.equal(starts[0].mode, 'control');
      assert.ok(starts[1].args.includes('-O') && starts[1].args.includes('exit'));
      assert.equal(starts[2].mode, 'stream');
      assert.equal(starts[2].cmd, 'printf hello');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('v0.3 streamFileToProcess', () => {
  it('streams binary Buffer and file inputs with backpressure and bounds stderr tail', async () => {
    const tmp = makeShortTmp('td-stream-');
    try {
      const out1 = path.join(tmp, 'out-buffer.bin');
      const input = crypto.randomBytes(96 * 1024);
      const res1 = await streamFileToProcess(
        '/bin/sh',
        ['-c', `cat > ${shQuote(out1)}`],
        { input, timeoutMs: 5000 }
      );
      assert.equal(res1.code, 0);
      assert.equal(res1.bytesWritten, input.length);
      assert.deepEqual(fs.readFileSync(out1), input);

      const src = path.join(tmp, 'src.bin');
      const out2 = path.join(tmp, 'out-file.bin');
      const fileBytes = crypto.randomBytes(128 * 1024);
      fs.writeFileSync(src, fileBytes);
      const res2 = await streamFileToProcess(
        '/bin/sh',
        ['-c', `cat > ${shQuote(out2)}`],
        { filePath: src, timeoutMs: 5000 }
      );
      assert.equal(res2.code, 0);
      assert.equal(res2.bytesWritten, fileBytes.length);
      assert.deepEqual(fs.readFileSync(out2), fileBytes);

      const errRes = await streamFileToProcess(
        '/bin/sh',
        ['-c', 'printf 0123456789 >&2; printf TAIL >&2; exit 3'],
        { maxStderrBytes: 8, timeoutMs: 5000 }
      );
      assert.equal(errRes.code, 3);
      assert.equal(errRes.stderr, '6789TAIL');
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('enforces idle-progress and total timeouts', async () => {
    const idleStart = Date.now();
    const idle = await streamFileToProcess('/bin/sleep', ['5'], { idleTimeoutMs: 150, timeoutMs: 5000 });
    assert.equal(idle.code, 124);
    assert.equal(idle.idleTimedOut, true);
    assert.ok(Date.now() - idleStart < 3000, 'idle timeout should fire quickly');

    const total = await streamFileToProcess('/bin/sleep', ['5'], { timeoutMs: 150 });
    assert.equal(total.code, 124);
    assert.equal(total.timedOut, true);
    assert.equal(total.idleTimedOut, false);
  });
});

describe('v0.3 raw binary image upload API', () => {
  it('accepts PNG/WebP raw uploads with magic validation and keeps legacy base64 endpoint', async () => {
    const tmp = makeShortTmp('td-img-api-');
    const dataDir = path.join(tmp, 'data');
    try {
      await withEnv({ TAILDECK_DATA_DIR: dataDir }, async () => {
        const configPath = path.join(tmp, 'config.json');
        const dbPath = path.join(tmp, 'taildeck.sqlite');
        const token = new ConfigManager(configPath).get().accessToken;
        const ctx = await createTailDeckServer({
          configPath,
          dbPath,
          webDistDir: path.join(tmp, 'empty-web'),
        });
        try {
          const auth = { Authorization: `Bearer ${token}` };
          const tinyPng = Buffer.from(
            'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==',
            'base64'
          );
          const pngRes = await ctx.app.inject({
            method: 'POST',
            url: '/api/projects/proj-1/images?filename=My%20Screenshot%20(1).png',
            headers: { ...auth, 'Content-Type': 'image/png' },
            payload: tinyPng,
          });
          assert.equal(pngRes.statusCode, 200);
          const pngBody = pngRes.json() as {
            path: string;
            fileName: string;
            size: number;
            mimeType: string;
            sha256: string;
          };
          assert.equal(pngBody.size, tinyPng.length);
          assert.equal(pngBody.mimeType, 'image/png');
          assert.equal(pngBody.sha256, crypto.createHash('sha256').update(tinyPng).digest('hex'));
          assert.match(pngBody.fileName, /-my-screenshot-1\.png$/);
          assert.deepEqual(fs.readFileSync(pngBody.path), tinyPng);
          assert.ok(!fs.existsSync(`${pngBody.path}.part`));

          const webp = Buffer.concat([
            Buffer.from('RIFF'),
            Buffer.from([0x10, 0x00, 0x00, 0x00]),
            Buffer.from('WEBP'),
            Buffer.from('VP8 '),
            Buffer.alloc(8),
          ]);
          const webpRes = await ctx.app.inject({
            method: 'POST',
            url: '/api/projects/proj-1/images?filename=clip.dat',
            headers: { ...auth, 'Content-Type': 'application/octet-stream' },
            payload: webp,
          });
          assert.equal(webpRes.statusCode, 200);
          const webpBody = webpRes.json() as { path: string; fileName: string; mimeType: string };
          assert.equal(webpBody.mimeType, 'image/webp');
          assert.match(webpBody.fileName, /\.webp$/);
          assert.deepEqual(fs.readFileSync(webpBody.path), webp);

          const badRes = await ctx.app.inject({
            method: 'POST',
            url: '/api/projects/proj-1/images?filename=bad.png',
            headers: { ...auth, 'Content-Type': 'image/png' },
            payload: Buffer.from('definitely not an image'),
          });
          assert.equal(badRes.statusCode, 400);

          const legacyRes = await ctx.app.inject({
            method: 'POST',
            url: '/api/projects/proj-1/upload-image',
            headers: { ...auth, 'Content-Type': 'application/json' },
            payload: JSON.stringify({
              filename: 'old.png',
              mimeType: 'image/png',
              base64: tinyPng.toString('base64'),
            }),
          });
          assert.equal(legacyRes.statusCode, 200);
          const legacyPath = (legacyRes.json() as { path: string }).path;
          assert.ok(fs.existsSync(legacyPath));

          const uploadsDir = path.join(dataDir, 'uploads');
          const leftovers = fs.readdirSync(uploadsDir).filter((f) => f.endsWith('.part'));
          assert.deepEqual(leftovers, []);
        } finally {
          await ctx.close();
        }
      });
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

describe('v0.3 dispatcher remote image transfer', () => {
  it('streams raw bytes over bulk SSH, dedups by content hash, and quotes special filenames', async () => {
    const tmp = makeShortTmp('td-img-xfer-');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const mock = createMockSsh(tmp);
    const logPath = path.join(tmp, 'ssh.log');
    const localDir = path.join(tmp, 'local');
    const remoteDir = path.join(tmp, 'remote', 'proj');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(remoteDir, { recursive: true });
    try {
      const aBytes = Buffer.concat([
        Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
        crypto.randomBytes(4096),
      ]);
      const bBytes = crypto.randomBytes(2048);
      const aPath = path.join(localDir, "Shot $HOME; 'quoted' (1).png");
      const bPath = path.join(localDir, 'photo two.webp');
      fs.writeFileSync(aPath, aBytes);
      fs.writeFileSync(bPath, bBytes);
      const { host, transfer } = makeTransferHarness();

      await withEnv(
        {
          HOME: home,
          TAILDECK_SSH_BIN: mock,
          MOCK_SSH_LOG: logPath,
          TAILDECK_LEGACY_IMAGE_UPLOAD: undefined,
        },
        async () => {
          const first = await transfer(host, remoteDir, [aPath, bPath]);
          const imagesDir = path.join(remoteDir, '.taildeck-images');
          const expectedA = path.join(imagesDir, remoteImageNameFor(aPath));
          const expectedB = path.join(imagesDir, remoteImageNameFor(bPath));
          assert.deepEqual(first, [expectedA, expectedB]);
          assert.deepEqual(fs.readFileSync(expectedA), aBytes);
          assert.deepEqual(fs.readFileSync(expectedB), bBytes);
          assert.match(path.basename(expectedA), /^[0-9a-f]{12}-shot-home-quoted-1\.png$/);
          assert.ok(!fs.existsSync(path.join(remoteDir, 'hacked')));
          assert.ok(!fs.existsSync(path.join(tmp, 'hacked')));

          const starts1 = readMockSshLog(logPath).filter((r) => r.phase === 'start');
          const controlChecks = starts1.filter((r) => r.mode === 'control');
          assert.equal(controlChecks.length, 1);
          assert.ok(controlChecks[0].cmd.includes('mkdir -p'));
          assert.ok(controlChecks[0].cmd.includes('EXISTS'));
          const bulkUploads = starts1.filter((r) => r.mode === 'bulk');
          assert.equal(bulkUploads.length, 2);
          for (const record of bulkUploads) {
            assert.ok(!record.cmd.includes('base64'), `unexpected base64 upload: ${record.cmd}`);
            assert.ok(record.cmd.includes('cat >'));
            assert.ok(record.cmd.includes('mv -f'));
            assert.ok(record.args.includes('ControlMaster=no'));
            assert.ok(record.args.includes('ControlPath=none'));
            assert.ok(record.args.includes('Compression=no'));
          }
          assert.deepEqual(fs.readdirSync(imagesDir).filter((f) => f.endsWith('.part')), []);

          // Second call: content hash dedup skips both uploads.
          fs.writeFileSync(logPath, '');
          const second = await transfer(host, remoteDir, [aPath, bPath]);
          assert.deepEqual(second, first);
          const starts2 = readMockSshLog(logPath).filter((r) => r.phase === 'start');
          assert.equal(starts2.filter((r) => r.mode === 'control').length, 1);
          assert.equal(starts2.filter((r) => r.mode === 'bulk').length, 0);
        }
      );
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('cleans up partial temp files and never returns failed paths', async () => {
    const tmp = makeShortTmp('td-img-fail-');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const mock = createMockSsh(tmp);
    const logPath = path.join(tmp, 'ssh.log');
    const localDir = path.join(tmp, 'local');
    const remoteDir = path.join(tmp, 'remote', 'proj');
    const imagesDir = path.join(remoteDir, '.taildeck-images');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(imagesDir, { recursive: true });
    try {
      const imgPath = path.join(localDir, 'broken.png');
      fs.writeFileSync(imgPath, crypto.randomBytes(1024));
      const expectedRemote = path.join(imagesDir, remoteImageNameFor(imgPath));
      const { host, transfer } = makeTransferHarness();

      // Simulate a failure after `cat` wrote the temp file but before atomic rename.
      await withEnv(
        {
          HOME: home,
          TAILDECK_SSH_BIN: mock,
          MOCK_SSH_LOG: logPath,
          MOCK_SSH_FAIL_AFTER_WRITE: '1',
          TAILDECK_LEGACY_IMAGE_UPLOAD: undefined,
        },
        async () => {
          const result = await transfer(host, remoteDir, [imgPath]);
          assert.deepEqual(result, []);
        }
      );
      assert.deepEqual(fs.readdirSync(imagesDir).filter((f) => f.endsWith('.part')), []);
      assert.ok(!fs.existsSync(expectedRemote));

      const img2 = path.join(localDir, 'ssh-fail.png');
      fs.writeFileSync(img2, crypto.randomBytes(512));
      await withEnv(
        {
          HOME: home,
          TAILDECK_SSH_BIN: mock,
          MOCK_SSH_LOG: logPath,
          MOCK_SSH_FAIL_BULK: '1',
          TAILDECK_LEGACY_IMAGE_UPLOAD: undefined,
        },
        async () => {
          const result = await transfer(host, remoteDir, [img2]);
          assert.deepEqual(result, []);
        }
      );
      assert.deepEqual(fs.readdirSync(imagesDir).filter((f) => f.endsWith('.part')), []);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('limits per-host bulk upload concurrency to 3', async () => {
    const tmp = makeShortTmp('td-img-conc-');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const mock = createMockSsh(tmp);
    const logPath = path.join(tmp, 'ssh.log');
    const localDir = path.join(tmp, 'local');
    const remoteDir = path.join(tmp, 'remote', 'proj');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(remoteDir, { recursive: true });
    try {
      const images = Array.from({ length: 6 }, (_, i) => {
        const p = path.join(localDir, `img-${i}.png`);
        fs.writeFileSync(p, crypto.randomBytes(512 + i));
        return p;
      });
      const { host, transfer } = makeTransferHarness();
      await withEnv(
        {
          HOME: home,
          TAILDECK_SSH_BIN: mock,
          MOCK_SSH_LOG: logPath,
          MOCK_SSH_DELAY_BULK_MS: '250',
          TAILDECK_LEGACY_IMAGE_UPLOAD: undefined,
        },
        async () => {
          const result = await transfer(host, remoteDir, images);
          assert.equal(result.length, 6);
        }
      );
      const events = readMockSshLog(logPath).filter(
        (r) => r.mode === 'bulk' && (r.phase === 'start' || r.phase === 'end')
      );
      let active = 0;
      let maxActive = 0;
      for (const event of events) {
        if (event.phase === 'start') {
          active++;
          maxActive = Math.max(maxActive, active);
        } else {
          active--;
        }
      }
      assert.ok(maxActive <= 3, `max concurrent bulk uploads was ${maxActive}`);
      assert.ok(maxActive >= 2, `expected parallel uploads, got ${maxActive}`);
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });

  it('supports TAILDECK_LEGACY_IMAGE_UPLOAD=1 base64 fallback', async () => {
    const tmp = makeShortTmp('td-img-legacy-');
    const home = path.join(tmp, 'home');
    fs.mkdirSync(home, { recursive: true });
    const mock = createMockSsh(tmp);
    const logPath = path.join(tmp, 'ssh.log');
    const localDir = path.join(tmp, 'local');
    const remoteDir = path.join(tmp, 'remote', 'proj');
    fs.mkdirSync(localDir, { recursive: true });
    fs.mkdirSync(remoteDir, { recursive: true });
    try {
      const bytes = crypto.randomBytes(1024);
      const imgPath = path.join(localDir, 'legacy.png');
      fs.writeFileSync(imgPath, bytes);
      const { host, transfer } = makeTransferHarness();
      await withEnv(
        {
          HOME: home,
          TAILDECK_SSH_BIN: mock,
          MOCK_SSH_LOG: logPath,
          TAILDECK_LEGACY_IMAGE_UPLOAD: '1',
        },
        async () => {
          const result = await transfer(host, remoteDir, [imgPath]);
          assert.equal(result.length, 1);
          assert.match(path.basename(result[0]), /^\d+-legacy\.png$/);
          assert.deepEqual(fs.readFileSync(result[0]), bytes);
        }
      );
      const starts = readMockSshLog(logPath).filter((r) => r.phase === 'start');
      assert.equal(starts.length, 1);
      assert.equal(starts[0].mode, 'legacy');
      assert.ok(starts[0].cmd.includes('base64 -d >'));
      assert.ok(starts[0].cmd.includes('mkdir -p'));
      assert.ok(!starts[0].args.includes('ControlMaster=no'));
    } finally {
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

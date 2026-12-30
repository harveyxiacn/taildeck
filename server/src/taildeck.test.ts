import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildRemoteDevPath, parseAgentMention, sanitizeSlug } from '@taildeck/shared';
import { AGENT_HARNESS_CATALOG, extractSemver, isNewerSemver } from './agents/catalog.js';
import { assessToolRisk } from './agents/riskPolicy.js';
import { TailDeckStore } from './db/store.js';
import { GitEngine, parseUnifiedDiff } from './git/gitEngine.js';
import { extractListeningPorts } from './hosts/portForward.js';
import { ConfigManager } from './platform/config.js';
import { execBin } from './platform/env.js';
import { resolveSshConfig } from './platform/sshConfig.js';
import { createTailDeckServer } from './server.js';
import { makeSyncSessionName, parseMutagenListOutput } from './sync/mutagen.js';

describe('shared helpers', () => {
  it('sanitizes slugs and builds workstation-scoped remote paths', () => {
    assert.equal(sanitizeSlug('My_Repo 01!'), 'my-repo-01');
    assert.equal(
      buildRemoteDevPath('~/dev-tmp/', 'My-Workstation', 'TailDeck App'),
      '~/dev-tmp/my-workstation/taildeck-app'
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

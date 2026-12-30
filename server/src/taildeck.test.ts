import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { buildRemoteDevPath, parseAgentMention, sanitizeSlug } from '@taildeck/shared';
import { TailDeckStore } from './db/store.js';
import { parseUnifiedDiff } from './git/gitEngine.js';
import { ConfigManager } from './platform/config.js';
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

    assert.equal(parseAgentMention('plain prompt without mention', hosts), null);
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
    } finally {
      await ctx.close();
      fs.rmSync(tmp, { recursive: true, force: true });
    }
  });
});

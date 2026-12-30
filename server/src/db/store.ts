import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentEngine,
  MessageKind,
  MessageRecord,
  PermissionPolicy,
  PromptTemplate,
  SearchHit,
  ThreadRecord,
} from '@taildeck/shared';
import { getAppDataDir } from '../platform/env.js';

export function getDbFilePath(): string {
  return path.join(getAppDataDir(), 'taildeck.sqlite');
}

export class TailDeckStore {
  private readonly dbPath: string;
  private readonly db: DatabaseSync;

  constructor(dbPath = getDbFilePath()) {
    this.dbPath = dbPath;
    fs.mkdirSync(path.dirname(dbPath), { recursive: true });
    this.db = new DatabaseSync(dbPath);
    this.db.exec('PRAGMA journal_mode = WAL;');
    this.db.exec('PRAGMA foreign_keys = ON;');
    this.initSchema();
    this.seedTemplates();
  }

  getPath(): string {
    return this.dbPath;
  }

  close(): void {
    this.db.close();
  }

  private initSchema(): void {
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS threads (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        worktree_slug TEXT,
        title TEXT NOT NULL,
        host_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        remote_session_id TEXT,
        permission_policy TEXT NOT NULL DEFAULT 'acceptEdits',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE INDEX IF NOT EXISTS idx_threads_project ON threads(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS messages (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        role TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        meta_json TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (thread_id) REFERENCES threads(id) ON DELETE CASCADE
      );

      CREATE INDEX IF NOT EXISTS idx_messages_thread ON messages(thread_id, created_at ASC);

      CREATE TABLE IF NOT EXISTS prompt_templates (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        category TEXT NOT NULL,
        agent_mention TEXT,
        body TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
    `);

    // Additive migration for pinned threads
    try {
      this.db.exec('ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;');
    } catch {
      // column already exists
    }
  }

  private seedTemplates(): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM prompt_templates').get() as { c: number };
    if (countRow.c > 0) return;

    const now = new Date().toISOString();
    const defaults: Array<Omit<PromptTemplate, 'createdAt'>> = [
      {
        id: 'tpl-review',
        name: '审查当前改动并找 Bug',
        category: '审查',
        agentMention: '@dev-codex',
        body: '请通读当前工作区最近修改的代码，指出潜在 Bug、边界条件、安全问题和性能隐患，按严重程度排序并给出最小修复建议。',
      },
      {
        id: 'tpl-implement',
        name: '按需求实现并补齐测试',
        category: '开发',
        agentMention: '@dev-claude',
        body: '请先阅读项目结构与相关文件，提出简洁实现方案后直接落地代码，补充关键单元测试并运行测试验证全部通过。',
      },
      {
        id: 'tpl-refactor',
        name: '重构清理与类型加固',
        category: '重构',
        agentMention: '@dev-claude',
        body: '请在不改变外部行为的前提下清理重复逻辑、消除隐式 any/类型漏洞，并验证编译与测试通过。',
      },
      {
        id: 'tpl-ops-check',
        name: '生产主机只读健康巡检',
        category: '运维',
        agentMention: '@prod-claude',
        body: '只读检查关键 systemd 服务状态、磁盘剩余空间、最新错误日志与备份文件是否正常，不要修改生产配置。',
      },
    ];

    const stmt = this.db.prepare(
      'INSERT INTO prompt_templates (id, name, category, agent_mention, body, created_at) VALUES (?, ?, ?, ?, ?, ?)'
    );
    for (const tpl of defaults) {
      stmt.run(tpl.id, tpl.name, tpl.category, tpl.agentMention || null, tpl.body, now);
    }
  }

  listThreads(projectId?: string): ThreadRecord[] {
    const rows = (
      projectId
        ? this.db
            .prepare('SELECT * FROM threads WHERE project_id = ? ORDER BY pinned DESC, updated_at DESC')
            .all(projectId)
        : this.db.prepare('SELECT * FROM threads ORDER BY pinned DESC, updated_at DESC LIMIT 120').all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => this.mapThread(r));
  }

  getThread(id: string): ThreadRecord | null {
    const row = this.db.prepare('SELECT * FROM threads WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    return row ? this.mapThread(row) : null;
  }

  createThread(input: {
    projectId: string;
    projectPath: string;
    worktreeSlug?: string | null;
    title: string;
    hostId: string;
    engine: AgentEngine;
    permissionPolicy?: PermissionPolicy;
  }): ThreadRecord {
    const id = `th_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    const policy = input.permissionPolicy || 'acceptEdits';
    this.db
      .prepare(
        `INSERT INTO threads (id, project_id, project_path, worktree_slug, title, host_id, engine, remote_session_id, permission_policy, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.projectPath,
        input.worktreeSlug || null,
        input.title,
        input.hostId,
        input.engine,
        policy,
        now,
        now
      );

    return this.getThread(id)!;
  }

  updateThread(
    id: string,
    patch: Partial<{
      title: string;
      hostId: string;
      engine: AgentEngine;
      remoteSessionId: string | null;
      permissionPolicy: PermissionPolicy;
      pinned: boolean;
      worktreeSlug: string | null;
      projectPath: string;
    }>
  ): ThreadRecord | null {
    const current = this.getThread(id);
    if (!current) return null;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE threads
         SET title = ?, host_id = ?, engine = ?, remote_session_id = ?, permission_policy = ?, pinned = ?, worktree_slug = ?, project_path = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title ?? current.title,
        patch.hostId ?? current.hostId,
        patch.engine ?? current.engine,
        patch.remoteSessionId !== undefined ? patch.remoteSessionId : current.remoteSessionId ?? null,
        patch.permissionPolicy ?? current.permissionPolicy,
        (patch.pinned ?? current.pinned) ? 1 : 0,
        patch.worktreeSlug !== undefined ? patch.worktreeSlug : current.worktreeSlug ?? null,
        patch.projectPath ?? current.projectPath,
        now,
        id
      );
    return this.getThread(id);
  }

  deleteThread(id: string): void {
    this.db.prepare('DELETE FROM threads WHERE id = ?').run(id);
  }

  addMessage(input: {
    threadId: string;
    role: 'user' | 'assistant' | 'system';
    kind: MessageKind;
    content: string;
    meta?: Record<string, unknown>;
  }): MessageRecord {
    const id = `msg_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        'INSERT INTO messages (id, thread_id, role, kind, content, meta_json, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
      )
      .run(id, input.threadId, input.role, input.kind, input.content, input.meta ? JSON.stringify(input.meta) : null, now);
    this.db.prepare('UPDATE threads SET updated_at = ? WHERE id = ?').run(now, input.threadId);
    return {
      id,
      threadId: input.threadId,
      role: input.role,
      kind: input.kind,
      content: input.content,
      meta: input.meta,
      createdAt: now,
    };
  }

  listMessages(threadId: string, options: { limit?: number; before?: string } = {}): MessageRecord[] {
    const limit = options.limit && options.limit > 0 ? Math.min(options.limit, 500) : 250;
    const rows = (
      options.before
        ? this.db
            .prepare(
              `SELECT * FROM (
                 SELECT rowid AS _rid, * FROM messages WHERE thread_id = ? AND created_at < ? ORDER BY created_at DESC, rowid DESC LIMIT ?
               ) ORDER BY created_at ASC, _rid ASC`
            )
            .all(threadId, options.before, limit)
        : this.db
            .prepare(
              `SELECT * FROM (
                 SELECT rowid AS _rid, * FROM messages WHERE thread_id = ? ORDER BY created_at DESC, rowid DESC LIMIT ?
               ) ORDER BY created_at ASC, _rid ASC`
            )
            .all(threadId, limit)
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      role: r.role as 'user' | 'assistant' | 'system',
      kind: r.kind as MessageKind,
      content: String(r.content),
      meta: typeof r.meta_json === 'string' ? (JSON.parse(r.meta_json) as Record<string, unknown>) : undefined,
      createdAt: String(r.created_at),
    }));
  }

  exportThreadMarkdown(threadId: string): string | null {
    const thread = this.getThread(threadId);
    if (!thread) return null;
    const messages = this.listMessages(threadId, { limit: 500 });
    const lines: string[] = [
      `# ${thread.title}`,
      '',
      `- **Project**: \`${thread.projectPath}\``,
      `- **Target**: \`${thread.hostId}\` / \`${thread.engine}\``,
      `- **Created**: ${thread.createdAt}`,
      thread.remoteSessionId ? `- **Remote Session**: \`${thread.remoteSessionId}\`` : '',
      '',
      '---',
      '',
    ].filter((l) => l !== '');

    for (const m of messages) {
      if (m.role === 'user') {
        lines.push(`## User (${m.createdAt})`, '', m.content, '');
      } else if (m.kind === 'thinking') {
        lines.push('<details><summary>Thinking</summary>', '', m.content, '', '</details>', '');
      } else if (m.kind === 'tool_use') {
        lines.push(`**Tool**: \`${m.content}\``, '```json', JSON.stringify(m.meta?.input ?? {}, null, 2), '```', '');
      } else if (m.kind === 'tool_result') {
        lines.push('<details><summary>Tool Output</summary>', '', '```text', m.content, '```', '</details>', '');
      } else if (m.kind === 'text') {
        lines.push(`## Assistant (${m.createdAt})`, '', m.content, '');
      } else {
        lines.push(`> [${m.kind}] ${m.content}`, '');
      }
    }
    return `${lines.join('\n')}\n`;
  }

  searchMessages(query: string, limit = 30): SearchHit[] {
    const q = query.trim();
    if (!q) return [];
    const like = `%${q}%`;
    const rows = this.db
      .prepare(
        `SELECT m.id as message_id, m.thread_id, m.content, m.created_at,
                t.title as thread_title, t.project_id, t.host_id, t.engine
         FROM messages m
         JOIN threads t ON t.id = m.thread_id
         WHERE m.content LIKE ? OR t.title LIKE ?
         ORDER BY m.created_at DESC
         LIMIT ?`
      )
      .all(like, like, limit) as Array<Record<string, unknown>>;

    return rows.map((r) => {
      const content = String(r.content);
      const idx = content.toLowerCase().indexOf(q.toLowerCase());
      const start = Math.max(0, idx - 60);
      const snippet = idx >= 0 ? content.slice(start, start + 180) : content.slice(0, 180);
      return {
        threadId: String(r.thread_id),
        threadTitle: String(r.thread_title),
        projectId: String(r.project_id),
        hostId: String(r.host_id),
        engine: r.engine as AgentEngine,
        messageId: String(r.message_id),
        snippet,
        createdAt: String(r.created_at),
      };
    });
  }

  listTemplates(): PromptTemplate[] {
    const rows = this.db
      .prepare('SELECT * FROM prompt_templates ORDER BY created_at ASC')
      .all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      name: String(r.name),
      category: String(r.category),
      agentMention: typeof r.agent_mention === 'string' ? r.agent_mention : undefined,
      body: String(r.body),
      createdAt: String(r.created_at),
    }));
  }

  upsertTemplate(input: {
    id?: string;
    name: string;
    category: string;
    agentMention?: string;
    body: string;
  }): PromptTemplate {
    const id = input.id || `tpl_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO prompt_templates (id, name, category, agent_mention, body, created_at)
         VALUES (?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET name = excluded.name, category = excluded.category, agent_mention = excluded.agent_mention, body = excluded.body`
      )
      .run(id, input.name, input.category, input.agentMention || null, input.body, now);

    return this.listTemplates().find((t) => t.id === id)!;
  }

  deleteTemplate(id: string): void {
    this.db.prepare('DELETE FROM prompt_templates WHERE id = ?').run(id);
  }

  private mapThread(r: Record<string, unknown>): ThreadRecord {
    return {
      id: String(r.id),
      projectId: String(r.project_id),
      projectPath: String(r.project_path),
      worktreeSlug: typeof r.worktree_slug === 'string' ? r.worktree_slug : null,
      title: String(r.title),
      hostId: String(r.host_id),
      engine: r.engine as AgentEngine,
      remoteSessionId: typeof r.remote_session_id === 'string' ? r.remote_session_id : null,
      permissionPolicy: (r.permission_policy as PermissionPolicy) || 'acceptEdits',
      pinned: Boolean(r.pinned),
      running: false,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}

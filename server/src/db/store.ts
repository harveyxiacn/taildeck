import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import type {
  AgentEngine,
  AgentRoleConfig,
  AuditLogRecord,
  CheckpointRecord,
  MessageKind,
  MessageRecord,
  PermissionPolicy,
  PipelineRunRecord,
  PipelineRunStep,
  ProjectMemoryRecord,
  PromptTemplate,
  ReasoningEffort,
  RiskLevel,
  SearchHit,
  ThreadRecord,
  UsageAnalyticsSummary,
  UsageRecord,
} from '@taildeck/shared';
import { getAppDataDir } from '../platform/env.js';

function toLocalDateKey(date: Date): string {
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${date.getFullYear()}-${month}-${day}`;
}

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

      CREATE TABLE IF NOT EXISTS checkpoints (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        label TEXT NOT NULL,
        git_ref TEXT NOT NULL,
        commit_sha TEXT NOT NULL,
        branch TEXT NOT NULL,
        dirty_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_checkpoints_thread ON checkpoints(thread_id, created_at DESC);

      CREATE TABLE IF NOT EXISTS usage_records (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        project_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        model TEXT,
        input_tokens INTEGER NOT NULL DEFAULT 0,
        cached_tokens INTEGER NOT NULL DEFAULT 0,
        output_tokens INTEGER NOT NULL DEFAULT 0,
        cost_usd REAL NOT NULL DEFAULT 0,
        duration_ms INTEGER NOT NULL DEFAULT 0,
        success INTEGER NOT NULL DEFAULT 1,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_usage_created ON usage_records(created_at DESC);

      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        thread_id TEXT NOT NULL,
        host_id TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        summary TEXT NOT NULL,
        risk_level TEXT NOT NULL,
        decision TEXT NOT NULL,
        reasons_json TEXT NOT NULL,
        created_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_audit_created ON audit_logs(created_at DESC);

      CREATE TABLE IF NOT EXISTS project_memories (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        category TEXT NOT NULL,
        title TEXT NOT NULL,
        content TEXT NOT NULL,
        source_thread_id TEXT,
        confidence REAL NOT NULL DEFAULT 0.9,
        pinned INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_memories_project ON project_memories(project_id, pinned DESC, updated_at DESC);

      CREATE TABLE IF NOT EXISTS pipelines (
        id TEXT PRIMARY KEY,
        project_id TEXT NOT NULL,
        project_path TEXT NOT NULL,
        name TEXT NOT NULL,
        user_goal TEXT NOT NULL,
        status TEXT NOT NULL,
        steps_json TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
      CREATE INDEX IF NOT EXISTS idx_pipelines_project ON pipelines(project_id, updated_at DESC);

      CREATE TABLE IF NOT EXISTS remote_runs (
        thread_id TEXT PRIMARY KEY,
        host_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        remote_log_path TEXT NOT NULL,
        byte_offset INTEGER NOT NULL DEFAULT 0,
        status TEXT NOT NULL DEFAULT 'running',
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS agent_roles (
        id TEXT PRIMARY KEY,
        slug TEXT NOT NULL UNIQUE,
        name TEXT NOT NULL,
        description TEXT NOT NULL,
        host_id TEXT NOT NULL,
        engine TEXT NOT NULL,
        system_prompt TEXT NOT NULL,
        permission_policy TEXT NOT NULL DEFAULT 'acceptEdits',
        color TEXT NOT NULL DEFAULT 'sky',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Additive migrations for pinned, model, and effort columns
    for (const ddl of [
      'ALTER TABLE threads ADD COLUMN pinned INTEGER NOT NULL DEFAULT 0;',
      'ALTER TABLE threads ADD COLUMN model TEXT;',
      'ALTER TABLE threads ADD COLUMN effort TEXT;',
      'ALTER TABLE agent_roles ADD COLUMN model TEXT;',
      'ALTER TABLE agent_roles ADD COLUMN effort TEXT;',
    ]) {
      try {
        this.db.exec(ddl);
      } catch {
        // column already exists
      }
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
    model?: string | null;
    effort?: ReasoningEffort | null;
    permissionPolicy?: PermissionPolicy;
  }): ThreadRecord {
    const id = `th_${crypto.randomUUID().replace(/-/g, '').slice(0, 16)}`;
    const now = new Date().toISOString();
    const policy = input.permissionPolicy || 'acceptEdits';
    this.db
      .prepare(
        `INSERT INTO threads (id, project_id, project_path, worktree_slug, title, host_id, engine, model, effort, remote_session_id, permission_policy, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?)`
      )
      .run(
        id,
        input.projectId,
        input.projectPath,
        input.worktreeSlug || null,
        input.title,
        input.hostId,
        input.engine,
        input.model || null,
        input.effort || null,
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
      model: string | null;
      effort: ReasoningEffort | null;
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
         SET title = ?, host_id = ?, engine = ?, model = ?, effort = ?, remote_session_id = ?, permission_policy = ?, pinned = ?, worktree_slug = ?, project_path = ?, updated_at = ?
         WHERE id = ?`
      )
      .run(
        patch.title ?? current.title,
        patch.hostId ?? current.hostId,
        patch.engine ?? current.engine,
        patch.model !== undefined ? patch.model : current.model ?? null,
        patch.effort !== undefined ? patch.effort : current.effort ?? null,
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

  // --- Checkpoints ---
  addCheckpoint(input: Omit<CheckpointRecord, 'id' | 'createdAt'>): CheckpointRecord {
    const id = `cp_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO checkpoints (id, thread_id, project_id, project_path, label, git_ref, commit_sha, branch, dirty_count, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.threadId,
        input.projectId,
        input.projectPath,
        input.label,
        input.gitRef,
        input.commitSha,
        input.branch,
        input.dirtyCount,
        now
      );
    return { ...input, id, createdAt: now };
  }

  listCheckpoints(filter: { threadId?: string; projectId?: string }): CheckpointRecord[] {
    const rows = (
      filter.threadId
        ? this.db.prepare('SELECT * FROM checkpoints WHERE thread_id = ? ORDER BY created_at DESC LIMIT 60').all(filter.threadId)
        : filter.projectId
          ? this.db.prepare('SELECT * FROM checkpoints WHERE project_id = ? ORDER BY created_at DESC LIMIT 60').all(filter.projectId)
          : this.db.prepare('SELECT * FROM checkpoints ORDER BY created_at DESC LIMIT 60').all()
    ) as Array<Record<string, unknown>>;

    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      projectId: String(r.project_id),
      projectPath: String(r.project_path),
      label: String(r.label),
      gitRef: String(r.git_ref),
      commitSha: String(r.commit_sha),
      branch: String(r.branch),
      dirtyCount: Number(r.dirty_count) || 0,
      createdAt: String(r.created_at),
    }));
  }

  getCheckpoint(id: string): CheckpointRecord | null {
    const r = this.db.prepare('SELECT * FROM checkpoints WHERE id = ?').get(id) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      id: String(r.id),
      threadId: String(r.thread_id),
      projectId: String(r.project_id),
      projectPath: String(r.project_path),
      label: String(r.label),
      gitRef: String(r.git_ref),
      commitSha: String(r.commit_sha),
      branch: String(r.branch),
      dirtyCount: Number(r.dirty_count) || 0,
      createdAt: String(r.created_at),
    };
  }

  deleteCheckpoint(id: string): void {
    this.db.prepare('DELETE FROM checkpoints WHERE id = ?').run(id);
  }

  // --- Usage Analytics ---
  addUsageRecord(input: Omit<UsageRecord, 'id' | 'createdAt'>): UsageRecord {
    const id = `use_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO usage_records (id, thread_id, project_id, host_id, engine, model, input_tokens, cached_tokens, output_tokens, cost_usd, duration_ms, success, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.threadId,
        input.projectId,
        input.hostId,
        input.engine,
        input.model || null,
        input.inputTokens,
        input.cachedTokens,
        input.outputTokens,
        input.costUsd,
        input.durationMs,
        input.success ? 1 : 0,
        now
      );
    return { ...input, id, createdAt: now };
  }

  getUsageAnalytics(): UsageAnalyticsSummary {
    const rows = this.db
      .prepare('SELECT * FROM usage_records ORDER BY created_at DESC LIMIT 500')
      .all() as Array<Record<string, unknown>>;

    const records: UsageRecord[] = rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      projectId: String(r.project_id),
      hostId: String(r.host_id),
      engine: r.engine as AgentEngine,
      model: typeof r.model === 'string' ? r.model : undefined,
      inputTokens: Number(r.input_tokens) || 0,
      cachedTokens: Number(r.cached_tokens) || 0,
      outputTokens: Number(r.output_tokens) || 0,
      costUsd: Number(r.cost_usd) || 0,
      durationMs: Number(r.duration_ms) || 0,
      success: Boolean(r.success),
      createdAt: String(r.created_at),
    }));

    const now = new Date();
    const today = toLocalDateKey(now);
    const byDay = Array.from({ length: 7 }, (_, i) => {
      const date = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6 + i);
      return { date: toLocalDateKey(date), turns: 0, costUsd: 0, tokens: 0 };
    });
    const days = new Map(byDay.map((day) => [day.date, day]));
    const byModelMap = new Map<string, NonNullable<UsageAnalyticsSummary['byModel']>[number]>();
    const byHostMap = new Map<string, { hostId: string; turns: number; costUsd: number; tokens: number; durSum: number }>();
    const byEngineMap = new Map<string, { engine: string; turns: number; costUsd: number; tokens: number }>();
    const byProjMap = new Map<string, { projectId: string; turns: number; costUsd: number; tokens: number }>();

    let totalInput = 0;
    let totalCached = 0;
    let totalOutput = 0;
    let totalCost = 0;
    let totalDur = 0;

    for (const r of records) {
      totalInput += r.inputTokens;
      totalCached += r.cachedTokens;
      totalOutput += r.outputTokens;
      totalCost += r.costUsd;
      totalDur += r.durationMs;
      const toks = r.inputTokens + r.cachedTokens + r.outputTokens;

      const model = r.model || r.engine;
      const m = byModelMap.get(model) ?? { model, engine: r.engine, turns: 0, costUsd: 0, tokens: 0 };
      m.turns++;
      m.costUsd += r.costUsd;
      m.tokens += toks;
      byModelMap.set(model, m);

      const day = days.get(toLocalDateKey(new Date(r.createdAt)));
      if (day) {
        day.turns++;
        day.costUsd += r.costUsd;
        day.tokens += toks;
      }

      const h = byHostMap.get(r.hostId) || { hostId: r.hostId, turns: 0, costUsd: 0, tokens: 0, durSum: 0 };
      h.turns++;
      h.costUsd += r.costUsd;
      h.tokens += toks;
      h.durSum += r.durationMs;
      byHostMap.set(r.hostId, h);

      const e = byEngineMap.get(r.engine) || { engine: r.engine, turns: 0, costUsd: 0, tokens: 0 };
      e.turns++;
      e.costUsd += r.costUsd;
      e.tokens += toks;
      byEngineMap.set(r.engine, e);

      const p = byProjMap.get(r.projectId) || { projectId: r.projectId, turns: 0, costUsd: 0, tokens: 0 };
      p.turns++;
      p.costUsd += r.costUsd;
      p.tokens += toks;
      byProjMap.set(r.projectId, p);
    }

    // Keep the existing 500-turn summary window, but count full local days.
    if (records.length === 500) {
      const start = new Date(now.getFullYear(), now.getMonth(), now.getDate() - 6);
      const older = this.db.prepare(`
        SELECT created_at, cost_usd, input_tokens + cached_tokens + output_tokens AS tokens
        FROM usage_records WHERE created_at >= ? ORDER BY created_at DESC LIMIT -1 OFFSET 500
      `).iterate(start.toISOString());
      for (const row of older) {
        const day = days.get(toLocalDateKey(new Date(String(row.created_at))));
        if (!day) continue;
        day.turns++;
        day.costUsd += Number(row.cost_usd) || 0;
        day.tokens += Number(row.tokens) || 0;
      }
    }

    return {
      todayCostUsd: days.get(today)!.costUsd,
      byDay,
      byModel: [...byModelMap.values()].sort((a, b) => b.costUsd - a.costUsd || b.turns - a.turns),
      totalTurns: records.length,
      totalInputTokens: totalInput,
      totalCachedTokens: totalCached,
      totalOutputTokens: totalOutput,
      totalCostUsd: totalCost,
      avgDurationMs: records.length > 0 ? Math.round(totalDur / records.length) : 0,
      byHost: Array.from(byHostMap.values()).map((h) => ({
        hostId: h.hostId,
        turns: h.turns,
        costUsd: h.costUsd,
        tokens: h.tokens,
        avgDurationMs: h.turns > 0 ? Math.round(h.durSum / h.turns) : 0,
      })),
      byEngine: Array.from(byEngineMap.values()),
      byProject: Array.from(byProjMap.values()),
      recent: records.slice(0, 30),
    };
  }

  // --- Audit Logs ---
  addAuditLog(input: Omit<AuditLogRecord, 'id' | 'createdAt'>): AuditLogRecord {
    const id = `aud_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO audit_logs (id, thread_id, host_id, tool_name, summary, risk_level, decision, reasons_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
      )
      .run(
        id,
        input.threadId,
        input.hostId,
        input.toolName,
        input.summary,
        input.riskLevel,
        input.decision,
        JSON.stringify(input.reasons),
        now
      );
    return { ...input, id, createdAt: now };
  }

  listAuditLogs(limit = 80): AuditLogRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM audit_logs ORDER BY created_at DESC LIMIT ?')
      .all(limit) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      threadId: String(r.thread_id),
      hostId: String(r.host_id),
      toolName: String(r.tool_name),
      summary: String(r.summary),
      riskLevel: r.risk_level as RiskLevel,
      decision: r.decision as AuditLogRecord['decision'],
      reasons: typeof r.reasons_json === 'string' ? (JSON.parse(r.reasons_json) as string[]) : [],
      createdAt: String(r.created_at),
    }));
  }

  // --- Project Memory ---
  listMemories(projectId: string): ProjectMemoryRecord[] {
    const rows = this.db
      .prepare('SELECT * FROM project_memories WHERE project_id = ? ORDER BY pinned DESC, updated_at DESC')
      .all(projectId) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      category: r.category as ProjectMemoryRecord['category'],
      title: String(r.title),
      content: String(r.content),
      sourceThreadId: typeof r.source_thread_id === 'string' ? r.source_thread_id : null,
      confidence: Number(r.confidence) || 0.9,
      pinned: Boolean(r.pinned),
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertMemory(input: {
    id?: string;
    projectId: string;
    category: ProjectMemoryRecord['category'];
    title: string;
    content: string;
    sourceThreadId?: string | null;
    confidence?: number;
    pinned?: boolean;
  }): ProjectMemoryRecord {
    const id = input.id || `mem_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`;
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO project_memories (id, project_id, category, title, content, source_thread_id, confidence, pinned, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET category = excluded.category, title = excluded.title, content = excluded.content, pinned = excluded.pinned, updated_at = excluded.updated_at`
      )
      .run(
        id,
        input.projectId,
        input.category,
        input.title,
        input.content,
        input.sourceThreadId || null,
        input.confidence ?? 0.9,
        input.pinned ? 1 : 0,
        now,
        now
      );
    return this.listMemories(input.projectId).find((m) => m.id === id)!;
  }

  deleteMemory(id: string): void {
    this.db.prepare('DELETE FROM project_memories WHERE id = ?').run(id);
  }

  // --- Pipelines (Mission Control) ---
  savePipeline(p: PipelineRunRecord): void {
    this.db
      .prepare(
        `INSERT INTO pipelines (id, project_id, project_path, name, user_goal, status, steps_json, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET status = excluded.status, steps_json = excluded.steps_json, updated_at = excluded.updated_at`
      )
      .run(p.id, p.projectId, p.projectPath, p.name, p.userGoal, p.status, JSON.stringify(p.steps), p.createdAt, p.updatedAt);
  }

  listPipelines(projectId?: string): PipelineRunRecord[] {
    const rows = (
      projectId
        ? this.db.prepare('SELECT * FROM pipelines WHERE project_id = ? ORDER BY updated_at DESC LIMIT 30').all(projectId)
        : this.db.prepare('SELECT * FROM pipelines ORDER BY updated_at DESC LIMIT 30').all()
    ) as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      projectId: String(r.project_id),
      projectPath: String(r.project_path),
      name: String(r.name),
      userGoal: String(r.user_goal),
      status: r.status as PipelineRunRecord['status'],
      steps: typeof r.steps_json === 'string' ? (JSON.parse(r.steps_json) as PipelineRunStep[]) : [],
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  // --- Remote WAL runs for reconnect resilience ---
  upsertRemoteRun(input: {
    threadId: string;
    hostId: string;
    engine: string;
    remoteLogPath: string;
    byteOffset: number;
    status: 'running' | 'done';
  }): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO remote_runs (thread_id, host_id, engine, remote_log_path, byte_offset, status, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(thread_id) DO UPDATE SET remote_log_path = excluded.remote_log_path, byte_offset = excluded.byte_offset, status = excluded.status, updated_at = excluded.updated_at`
      )
      .run(input.threadId, input.hostId, input.engine, input.remoteLogPath, input.byteOffset, input.status, now);
  }

  getRemoteRun(threadId: string): {
    threadId: string;
    hostId: string;
    engine: string;
    remoteLogPath: string;
    byteOffset: number;
    status: string;
  } | null {
    const r = this.db.prepare('SELECT * FROM remote_runs WHERE thread_id = ?').get(threadId) as Record<string, unknown> | undefined;
    if (!r) return null;
    return {
      threadId: String(r.thread_id),
      hostId: String(r.host_id),
      engine: String(r.engine),
      remoteLogPath: String(r.remote_log_path),
      byteOffset: Number(r.byte_offset) || 0,
      status: String(r.status),
    };
  }

  seedDefaultRoles(defaultHostId: string): void {
    const countRow = this.db.prepare('SELECT COUNT(*) as c FROM agent_roles').get() as { c: number };
    if (countRow.c > 0) return;
    const now = new Date().toISOString();
    const defaults: Array<Omit<AgentRoleConfig, 'createdAt' | 'updatedAt'>> = [
      {
        id: 'role-architect',
        slug: 'architect',
        name: '架构师',
        description: '负责方案拆解、接口设计与边界评估，不盲目大改代码',
        hostId: defaultHostId,
        engine: 'claude',
        systemPrompt: '你现在担任系统架构师。先阅读现有代码并梳理边界条件、风险点与清晰的分步实现方案，给出简洁可落地的架构建议。',
        permissionPolicy: 'default',
        color: 'violet',
      },
      {
        id: 'role-coder',
        slug: 'coder',
        name: '主力开发',
        description: '负责直接落地功能代码与单元测试',
        hostId: defaultHostId,
        engine: 'claude',
        systemPrompt: '你现在担任主力开发工程师。请直接写出整洁、类型安全、可维护的代码，补充必要单元测试并验证编译与测试通过。',
        permissionPolicy: 'acceptEdits',
        color: 'sky',
      },
      {
        id: 'role-reviewer',
        slug: 'reviewer',
        name: '代码审查员',
        description: '专门挑 Bug、安全漏洞、竞态条件和性能瓶颈',
        hostId: defaultHostId,
        engine: 'codex',
        systemPrompt: '你现在担任严格的代码审查员。专注发现真实 Bug、安全隐患、边界条件、性能问题与可维护性缺陷，按严重程度排序给出精准修复建议。',
        permissionPolicy: 'default',
        color: 'emerald',
      },
      {
        id: 'role-fast',
        slug: 'fast',
        name: '本机极速助手',
        description: '在本机直接响应快速问答、文档整理与小改动（免同步）',
        hostId: 'local',
        engine: 'local-claude',
        systemPrompt: '你现在担任本机极速开发助手，优先给出精炼直接的回答和最小化精准改动。',
        permissionPolicy: 'acceptEdits',
        color: 'amber',
      },
    ];
    const stmt = this.db.prepare(
      `INSERT INTO agent_roles (id, slug, name, description, host_id, engine, system_prompt, permission_policy, color, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    );
    for (const r of defaults) {
      stmt.run(r.id, r.slug, r.name, r.description, r.hostId, r.engine, r.systemPrompt, r.permissionPolicy, r.color, now, now);
    }
  }

  listRoles(): AgentRoleConfig[] {
    const rows = this.db.prepare('SELECT * FROM agent_roles ORDER BY created_at ASC').all() as Array<Record<string, unknown>>;
    return rows.map((r) => ({
      id: String(r.id),
      slug: String(r.slug),
      name: String(r.name),
      description: String(r.description),
      hostId: String(r.host_id),
      engine: r.engine as AgentEngine,
      model: typeof r.model === 'string' && r.model ? r.model : undefined,
      effort: typeof r.effort === 'string' && r.effort ? (r.effort as ReasoningEffort) : undefined,
      systemPrompt: String(r.system_prompt),
      permissionPolicy: (r.permission_policy as PermissionPolicy) || 'acceptEdits',
      color: (r.color as AgentRoleConfig['color']) || 'sky',
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    }));
  }

  upsertRole(input: {
    id?: string;
    slug: string;
    name: string;
    description?: string;
    hostId: string;
    engine: AgentEngine;
    model?: string;
    effort?: ReasoningEffort;
    systemPrompt: string;
    permissionPolicy?: PermissionPolicy;
    color?: AgentRoleConfig['color'];
  }): AgentRoleConfig {
    const id = input.id || `role_${crypto.randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const slug = input.slug
      .toLowerCase()
      .replace(/[^a-z0-9_-]+/g, '-')
      .replace(/^-+|-+$/g, '');
    if (!slug) throw new Error('角色代号不能为空（仅支持字母、数字、下划线或连字符）');
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO agent_roles (id, slug, name, description, host_id, engine, model, effort, system_prompt, permission_policy, color, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           slug = excluded.slug,
           name = excluded.name,
           description = excluded.description,
           host_id = excluded.host_id,
           engine = excluded.engine,
           model = excluded.model,
           effort = excluded.effort,
           system_prompt = excluded.system_prompt,
           permission_policy = excluded.permission_policy,
           color = excluded.color,
           updated_at = excluded.updated_at`
      )
      .run(
        id,
        slug,
        input.name.trim(),
        (input.description || '').trim(),
        input.hostId,
        input.engine,
        input.model?.trim() || null,
        input.effort || null,
        input.systemPrompt.trim(),
        input.permissionPolicy || 'acceptEdits',
        input.color || 'sky',
        now,
        now
      );
    return this.listRoles().find((r) => r.id === id)!;
  }

  deleteRole(id: string): void {
    this.db.prepare('DELETE FROM agent_roles WHERE id = ?').run(id);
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
      model: typeof r.model === 'string' && r.model ? r.model : null,
      effort: typeof r.effort === 'string' && r.effort ? (r.effort as ReasoningEffort) : null,
      remoteSessionId: typeof r.remote_session_id === 'string' ? r.remote_session_id : null,
      permissionPolicy: (r.permission_policy as PermissionPolicy) || 'acceptEdits',
      pinned: Boolean(r.pinned),
      running: false,
      createdAt: String(r.created_at),
      updatedAt: String(r.updated_at),
    };
  }
}

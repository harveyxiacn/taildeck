import crypto from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type {
  PipelineRunRecord,
  PipelineRunStep,
  PipelineStepSpec,
  WsServerEvent,
} from '@taildeck/shared';
import type { TailDeckStore } from '../db/store.js';
import type { ConfigManager } from '../platform/config.js';
import type { AgentDispatcher } from './dispatcher.js';

interface RunState {
  aborted: boolean;
  activeThreadIds: Set<string>;
}

function batches(steps: PipelineRunStep[]): PipelineRunStep[][] {
  const result: PipelineRunStep[][] = [];
  for (const step of steps) {
    const last = result.at(-1);
    if (step.parallelGroup && last?.[0].parallelGroup === step.parallelGroup) last.push(step);
    else result.push([step]);
  }
  return result;
}

export class PipelineRunner {
  private readonly activeAbort = new Map<string, RunState>();

  constructor(
    private readonly configManager: ConfigManager,
    private readonly store: TailDeckStore,
    private readonly dispatcher: AgentDispatcher,
    private readonly broadcast: (event: WsServerEvent) => void
  ) {}

  start(input: {
    projectId: string;
    projectPath: string;
    name: string;
    userGoal: string;
    steps: PipelineStepSpec[];
    injectMemory?: boolean;
  }): PipelineRunRecord {
    if (!input.steps.length) throw new Error('流水线至少需要 1 个步骤');
    if (!input.userGoal.trim()) throw new Error('请输入流水线任务目标');

    const roles = this.store.listRoles();
    const defaultHostId = this.configManager.get().hosts[0]?.id || 'local';
    const now = new Date().toISOString();

    const resolvedSteps: PipelineRunStep[] = input.steps.map((s, idx) => {
      const role = s.roleId ? roles.find((r) => r.id === s.roleId) : undefined;
      return {
        id: s.id || `step-${idx + 1}`,
        label: s.label?.trim() || role?.name || `步骤 ${idx + 1}`,
        roleId: role?.id || s.roleId,
        hostId: role ? role.hostId : s.hostId || defaultHostId,
        engine: role ? role.engine : s.engine,
        model: s.model || role?.model,
        effort: s.effort || role?.effort,
        parallelGroup: s.parallelGroup?.trim() || undefined,
        promptTemplate: s.promptTemplate || '{{goal}}',
        permissionPolicy: s.permissionPolicy || role?.permissionPolicy,
        ...(input.injectMemory === false ? { injectMemory: false } : {}),
        status: 'pending',
      };
    });

    if (new Set(resolvedSteps.map((step) => step.id)).size !== resolvedSteps.length) {
      throw new Error('流水线步骤 ID 不能重复');
    }

    const record: PipelineRunRecord = {
      id: `pipe_${crypto.randomUUID().replace(/-/g, '').slice(0, 14)}`,
      projectId: input.projectId,
      projectPath: input.projectPath,
      name: input.name.trim() || '多 Agent 协作流水线',
      userGoal: input.userGoal.trim(),
      status: 'running',
      steps: resolvedSteps,
      createdAt: now,
      updatedAt: now,
    };

    return this.launch(record, input.injectMemory !== false);
  }

  private findRun(pipelineId: string): PipelineRunRecord | null | undefined {
    const store: TailDeckStore & { getPipeline?: (id: string) => PipelineRunRecord | null | undefined } = this.store;
    if (store.getPipeline) return store.getPipeline(pipelineId);
    const recent = store.listPipelines();
    const found = recent.find((run) => run.id === pipelineId);
    // listPipelines is capped at 30. Older records still need to be retryable.
    if (found || recent.length < 30 || store.getPath() === ':memory:') return found;
    const db = new DatabaseSync(store.getPath(), { readOnly: true });
    try {
      const row = db.prepare(`
        SELECT id, project_id AS projectId, project_path AS projectPath, name,
               user_goal AS userGoal, status, steps_json AS steps,
               created_at AS createdAt, updated_at AS updatedAt
        FROM pipelines WHERE id = ?
      `).get(pipelineId);
      if (!row) return undefined;
      return { ...row, steps: JSON.parse(String(row.steps)) } as PipelineRunRecord;
    } finally {
      db.close();
    }
  }

  retry(pipelineId: string): PipelineRunRecord {
    if (this.activeAbort.has(pipelineId)) throw new Error('流水线正在运行中');
    const record = this.findRun(pipelineId);
    if (!record) throw new Error('流水线记录不存在');
    if (record.status === 'running') throw new Error('流水线正在运行中');
    if (record.status !== 'failed' && record.status !== 'aborted') {
      throw new Error('只能重试失败或已中止的流水线');
    }
    record.steps = record.steps.map((step) => {
      if (step.status === 'done') return step;
      const { threadId, outputSummary, startedAt, finishedAt, durationMs, ...spec } = step;
      return { ...spec, status: 'pending' };
    });
    record.status = 'running';
    // steps_json is the persisted portion of the run that can carry this opt-out.
    const first: (PipelineRunStep & { injectMemory?: boolean }) | undefined = record.steps[0];
    return this.launch(record, first?.injectMemory !== false);
  }

  private launch(record: PipelineRunRecord, injectMemory: boolean): PipelineRunRecord {
    const state: RunState = { aborted: false, activeThreadIds: new Set() };
    this.persist(record);
    this.activeAbort.set(record.id, state);
    void this.execute(record, state, injectMemory);
    return record;
  }

  abort(pipelineId: string): boolean {
    const state = this.activeAbort.get(pipelineId);
    if (!state) return false;
    state.aborted = true;
    for (const id of state.activeThreadIds) this.dispatcher.abort(id);
    return true;
  }

  private persist(record: PipelineRunRecord): void {
    record.updatedAt = new Date().toISOString();
    this.store.savePipeline(record);
    this.broadcast({ type: 'pipeline_updated', pipeline: { ...record, steps: record.steps.map((s) => ({ ...s })) } });
  }

  private readOutput(threadId: string) {
    const messages = [...this.store.listMessages(threadId, { limit: 60 })].reverse();
    return {
      text: messages.find((m) => m.role === 'assistant' && m.kind === 'text')?.content,
      error: messages.find((m) => m.kind === 'error'),
    };
  }

  private async runStep(
    record: PipelineRunRecord,
    state: RunState,
    step: PipelineRunStep,
    prompt: string,
    injectMemory: boolean
  ): Promise<string> {
    const start = Date.now();
    step.status = 'running';
    step.startedAt = new Date(start).toISOString();
    try {
      const thread = this.store.createThread({
        projectId: record.projectId,
        projectPath: record.projectPath,
        title: `[流水线] ${record.name} · ${step.label}`.slice(0, 48),
        hostId: step.hostId,
        engine: step.engine,
        model: step.model || null,
        effort: step.effort || null,
        permissionPolicy: step.permissionPolicy || 'acceptEdits',
      });
      step.threadId = thread.id;
      state.activeThreadIds.add(thread.id);
      this.broadcast({ type: 'thread_updated', thread });
      this.persist(record);

      await this.dispatcher.sendPrompt({
        threadId: thread.id,
        prompt,
        overrideHostId: step.hostId,
        overrideEngine: step.engine,
        overrideModel: step.model,
        overrideEffort: step.effort,
        overridePolicy: step.permissionPolicy,
        roleId: step.roleId,
        injectMemory,
      });
      await this.dispatcher.waitForCompletion(thread.id);
      if (state.aborted) {
        step.status = 'skipped';
        return '';
      }
      const { text, error } = this.readOutput(thread.id);
      if (error) throw new Error(error.content || '步骤执行出错');
      step.status = 'done';
      step.outputSummary = text?.slice(0, 260) || '已完成';
      return text || '';
    } catch (err) {
      step.status = state.aborted ? 'skipped' : 'failed';
      step.outputSummary = err instanceof Error ? err.message : String(err);
      return '';
    } finally {
      if (step.threadId) state.activeThreadIds.delete(step.threadId);
      const end = Date.now();
      step.finishedAt = new Date(end).toISOString();
      step.durationMs = Math.max(0, end - start);
      this.persist(record);
    }
  }

  private async execute(record: PipelineRunRecord, state: RunState, injectMemory: boolean): Promise<void> {
    const outputs = new Map<string, string>();
    const sections: string[] = [];
    let previous = '';
    try {
      for (const batch of batches(record.steps)) {
        if (state.aborted) break;
        // Publish outputs only after the barrier, in specification order, including on retry.
        const all = sections.join('\n\n');
        const results = await Promise.all(batch.map(async (step) => {
          if (step.status === 'done') {
            return (step.threadId && this.readOutput(step.threadId).text) ?? step.outputSummary ?? '';
          }
          const prompt = step.promptTemplate.replace(
            /\{\{(goal|prev_output|all_outputs|step_([^{}]+)_output)\}\}/g,
            (_, key: string, id: string) => {
              if (key === 'goal') return record.userGoal;
              if (key === 'prev_output') return previous || '(上一步无输出)';
              if (key === 'all_outputs') return all;
              return outputs.get(id) ?? '';
            }
          );
          return this.runStep(record, state, step, prompt, injectMemory);
        }));
        if (state.aborted || batch.some((step) => step.status !== 'done')) break;
        const formatted = batch.map((step, i) => {
          outputs.set(step.id, results[i]);
          return `### [${step.label}]\n${results[i]}`;
        });
        sections.push(...formatted);
        previous = batch.length === 1 ? results[0] : formatted.join('\n\n');
      }
      if (state.aborted) {
        for (const step of record.steps) if (step.status === 'pending') step.status = 'skipped';
      }
      record.status = state.aborted ? 'aborted' : record.steps.every((s) => s.status === 'done') ? 'done' : 'failed';
      this.persist(record);
      this.broadcast({
        type: 'notification',
        title: `TailDeck 流水线 · ${record.status === 'done' ? '全部完成' : state.aborted ? '已中止' : '执行失败'}`,
        body: record.name,
        level: record.status === 'done' ? 'success' : 'warn',
      });
    } finally {
      this.activeAbort.delete(record.id);
    }
  }
}

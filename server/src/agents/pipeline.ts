import crypto from 'node:crypto';
import type {
  PipelineRunRecord,
  PipelineRunStep,
  PipelineStepSpec,
  WsServerEvent,
} from '@taildeck/shared';
import type { TailDeckStore } from '../db/store.js';
import type { ConfigManager } from '../platform/config.js';
import type { AgentDispatcher } from './dispatcher.js';

export class PipelineRunner {
  private readonly activeAbort = new Map<string, { aborted: boolean; activeThreadId?: string }>();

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
        promptTemplate: s.promptTemplate || '{{goal}}',
        permissionPolicy: s.permissionPolicy || role?.permissionPolicy,
        status: 'pending',
      };
    });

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

    this.store.savePipeline(record);
    this.broadcast({ type: 'pipeline_updated', pipeline: record });

    const state = { aborted: false, activeThreadId: undefined as string | undefined };
    this.activeAbort.set(record.id, state);
    void this.execute(record, state, input.injectMemory !== false);
    return record;
  }

  abort(pipelineId: string): boolean {
    const state = this.activeAbort.get(pipelineId);
    if (!state) return false;
    state.aborted = true;
    if (state.activeThreadId) {
      this.dispatcher.abort(state.activeThreadId);
    }
    return true;
  }

  private persist(record: PipelineRunRecord): void {
    record.updatedAt = new Date().toISOString();
    this.store.savePipeline(record);
    this.broadcast({ type: 'pipeline_updated', pipeline: { ...record, steps: record.steps.map((s) => ({ ...s })) } });
  }

  private async execute(
    record: PipelineRunRecord,
    state: { aborted: boolean; activeThreadId?: string },
    injectMemory: boolean
  ): Promise<void> {
    let prevOutput = '';
    try {
      for (const step of record.steps) {
        if (state.aborted) {
          step.status = 'skipped';
          continue;
        }

        step.status = 'running';
        step.startedAt = new Date().toISOString();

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
        state.activeThreadId = thread.id;
        this.broadcast({ type: 'thread_updated', thread });
        this.persist(record);

        const renderedPrompt = step.promptTemplate
          .replace(/\{\{goal\}\}/g, record.userGoal)
          .replace(/\{\{prev_output\}\}/g, prevOutput || '(上一步无输出)');

        try {
          await this.dispatcher.sendPrompt({
            threadId: thread.id,
            prompt: renderedPrompt,
            overrideHostId: step.hostId,
            overrideEngine: step.engine,
            overrideModel: step.model,
            overrideEffort: step.effort,
            overridePolicy: step.permissionPolicy,
            roleId: step.roleId,
            injectMemory,
          });
          await this.dispatcher.waitForCompletion(thread.id);
        } catch (err) {
          step.status = 'failed';
          step.outputSummary = err instanceof Error ? err.message : String(err);
          step.finishedAt = new Date().toISOString();
          record.status = state.aborted ? 'aborted' : 'failed';
          this.persist(record);
          return;
        }

        const msgs = this.store.listMessages(thread.id, { limit: 60 });
        const hasError = msgs.some((m) => m.kind === 'error');
        const lastText = [...msgs].reverse().find((m) => m.role === 'assistant' && m.kind === 'text');
        prevOutput = lastText?.content || '';
        step.outputSummary = prevOutput ? prevOutput.slice(0, 260) : hasError ? '步骤执行出错' : '已完成';
        step.finishedAt = new Date().toISOString();

        if (state.aborted) {
          step.status = 'skipped';
          record.status = 'aborted';
          this.persist(record);
          return;
        }

        if (hasError && !prevOutput) {
          step.status = 'failed';
          record.status = 'failed';
          this.persist(record);
          return;
        }

        step.status = 'done';
        this.persist(record);
      }

      record.status = state.aborted ? 'aborted' : 'done';
      this.persist(record);
      this.broadcast({
        type: 'notification',
        title: `TailDeck 流水线 · ${record.status === 'done' ? '全部完成' : '已中止'}`,
        body: record.name,
        level: record.status === 'done' ? 'success' : 'warn',
      });
    } finally {
      this.activeAbort.delete(record.id);
    }
  }
}

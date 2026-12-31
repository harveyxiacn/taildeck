import React, { useCallback, useEffect, useMemo, useState } from 'react';
import {
  AlertCircle,
  ArrowRight,
  Brain,
  CheckCircle2,
  Clock,
  ExternalLink,
  FileDown,
  GitFork,
  Layers,
  Pin,
  Play,
  Plus,
  RotateCcw,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  AgentEngine,
  AgentRoleConfig,
  HostConfig,
  PipelineRunRecord,
  PipelineStepSpec,
  ProjectInfo,
  ProjectMemoryRecord,
  ReasoningEffort,
} from '@taildeck/shared';
import { api } from '../api';

const EFFORT_OPTIONS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];
const DEFAULT_PARALLEL_GROUP = 'council';

type PipelinePreset = 'arch-code-review' | 'code-review-fix' | 'quick-check' | 'council';

interface ParallelInfo {
  group: string;
  isFirst: boolean;
  size: number;
}

/** Only consecutive steps sharing a group run together, so sizes are counted per contiguous run. */
function getParallelInfo(steps: PipelineStepSpec[]): ParallelInfo[] {
  const groups = steps.map((s) => s.parallelGroup?.trim() || '');
  return groups.map((group, idx) => {
    if (!group) return { group, isFirst: false, size: 0 };
    let start = idx;
    while (start > 0 && groups[start - 1] === group) start--;
    let end = idx;
    while (end < groups.length - 1 && groups[end + 1] === group) end++;
    return { group, isFirst: start === idx, size: end - start + 1 };
  });
}

/** Step ids back the {{step_<id>_output}} placeholder, so they must stay unique after deletions. */
function nextStepId(steps: PipelineStepSpec[]): string {
  const used = new Set(steps.map((s) => s.id));
  let n = steps.length + 1;
  while (used.has(`step-${n}`)) n++;
  return `step-${n}`;
}

function formatStepDuration(ms: number): string {
  const seconds = ms / 1000;
  if (seconds < 60) return `${seconds.toFixed(1)}s`;
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}m ${total % 60}s`;
}

export interface MissionControlModalProps {
  open: boolean;
  initialTab?: 'pipelines' | 'memory';
  onClose: () => void;
  project: ProjectInfo;
  activeWorktreePath?: string;
  activeThreadId: string | null;
  hosts: HostConfig[];
  roles: AgentRoleConfig[];
  pipelines: PipelineRunRecord[];
  onPipelineCreated: (pipeline: PipelineRunRecord) => void;
  onOpenThread: (threadId: string) => void;
  onToast: (msg: string, level?: 'info' | 'success' | 'error') => void;
}

const MEMORY_CATEGORY_META: Record<
  ProjectMemoryRecord['category'],
  { label: string; badge: string }
> = {
  decision: { label: '架构决策', badge: 'bg-sky-500/20 text-sky-300 border-sky-500/35' },
  constraint: { label: '硬性约束', badge: 'bg-amber-500/20 text-amber-300 border-amber-500/35' },
  pitfall: { label: '踩坑避坑', badge: 'bg-rose-500/20 text-rose-300 border-rose-500/35' },
  command: { label: '常用命令', badge: 'bg-emerald-500/20 text-emerald-300 border-emerald-500/35' },
};

export const MissionControlModal: React.FC<MissionControlModalProps> = ({
  open,
  initialTab = 'pipelines',
  onClose,
  project,
  activeWorktreePath,
  activeThreadId,
  hosts,
  roles,
  pipelines,
  onPipelineCreated,
  onOpenThread,
  onToast,
}) => {
  const [tab, setTab] = useState<'pipelines' | 'memory'>(initialTab);

  // Pipeline Builder state
  const defaultHostId = hosts[0]?.id || 'local';
  const findRoleBySlug = useCallback(
    (slug: string) => roles.find((r) => r.slug.toLowerCase() === slug),
    [roles]
  );

  const buildPresetSteps = useCallback(
    (preset: PipelinePreset): PipelineStepSpec[] => {
      const archRole = findRoleBySlug('architect');
      const coderRole = findRoleBySlug('coder');
      const reviewerRole = findRoleBySlug('reviewer');
      const fastRole = findRoleBySlug('fast');

      if (preset === 'arch-code-review') {
        return [
          {
            id: 'step-1',
            label: archRole ? `${archRole.name}拆解方案` : '架构方案拆解',
            roleId: archRole?.id,
            hostId: archRole?.hostId || defaultHostId,
            engine: archRole?.engine || 'claude',
            promptTemplate: '请针对以下目标调研代码并给出清晰的分步实现方案与改动清单：\n\n{{goal}}',
            permissionPolicy: archRole?.permissionPolicy || 'default',
          },
          {
            id: 'step-2',
            label: coderRole ? `${coderRole.name}落地代码` : '代码实现与测试',
            roleId: coderRole?.id,
            hostId: coderRole?.hostId || defaultHostId,
            engine: coderRole?.engine || 'claude',
            promptTemplate:
              '请依据下方架构方案落地实现并运行测试验证：\n\n【总目标】\n{{goal}}\n\n【架构方案】\n{{prev_output}}',
            permissionPolicy: coderRole?.permissionPolicy || 'acceptEdits',
          },
          {
            id: 'step-3',
            label: reviewerRole ? `${reviewerRole.name}异构复核` : '异构代码审查',
            roleId: reviewerRole?.id,
            hostId: reviewerRole?.hostId || defaultHostId,
            engine: reviewerRole?.engine || 'codex',
            promptTemplate:
              '请严格审查刚刚针对「{{goal}}」所做的改动，找出潜在 Bug、安全漏洞、类型问题和边界缺陷，并按严重程度给出最小修复建议。\n\n【实现总结】\n{{prev_output}}',
            permissionPolicy: reviewerRole?.permissionPolicy || 'default',
          },
        ];
      }

      if (preset === 'code-review-fix') {
        return [
          {
            id: 'step-1',
            label: coderRole ? `${coderRole.name}实现` : '功能开发',
            roleId: coderRole?.id,
            hostId: coderRole?.hostId || defaultHostId,
            engine: coderRole?.engine || 'claude',
            promptTemplate: '请直接实现以下需求并运行编译/测试检查：\n\n{{goal}}',
            permissionPolicy: coderRole?.permissionPolicy || 'acceptEdits',
          },
          {
            id: 'step-2',
            label: reviewerRole ? `${reviewerRole.name}找 Bug` : '异构审查',
            roleId: reviewerRole?.id,
            hostId: reviewerRole?.hostId || defaultHostId,
            engine: reviewerRole?.engine || 'codex',
            promptTemplate:
              '请通读当前项目近期修改，针对需求「{{goal}}」排查所有潜在 Bug 与边界漏洞。\n\n【开发说明】\n{{prev_output}}',
            permissionPolicy: reviewerRole?.permissionPolicy || 'default',
          },
          {
            id: 'step-3',
            label: coderRole ? `${coderRole.name}修复闭环` : '修复审查问题',
            roleId: coderRole?.id,
            hostId: coderRole?.hostId || defaultHostId,
            engine: coderRole?.engine || 'claude',
            promptTemplate:
              '请根据下方审查报告逐项修复确实存在的问题，然后运行完整测试确认全部通过：\n\n【审查报告】\n{{prev_output}}',
            permissionPolicy: coderRole?.permissionPolicy || 'acceptEdits',
          },
        ];
      }

      if (preset === 'council') {
        const readOnly = '本步骤与其他评审并行执行，只输出结论，不要修改任何文件。';
        return [
          {
            id: 'step-1',
            label: '架构与体验审视',
            roleId: archRole?.id,
            hostId: archRole?.hostId || defaultHostId,
            engine: archRole?.engine || 'claude',
            parallelGroup: DEFAULT_PARALLEL_GROUP,
            promptTemplate: `请从整体架构、模块边界与用户体验角度审视以下目标，给出推荐方案、取舍理由与改动清单。${readOnly}\n\n{{goal}}`,
            permissionPolicy: 'default',
          },
          {
            id: 'step-2',
            label: '底层与边界审视',
            roleId: reviewerRole?.id,
            hostId: reviewerRole?.hostId || defaultHostId,
            engine: reviewerRole?.engine || 'codex',
            parallelGroup: DEFAULT_PARALLEL_GROUP,
            promptTemplate: `请从底层实现、并发、错误处理、安全与边界条件角度审视以下目标，列出风险点与对应的最小处理方案。${readOnly}\n\n{{goal}}`,
            permissionPolicy: 'default',
          },
          {
            id: 'step-3',
            label: '本机 Claude 方案核对',
            hostId: 'local',
            engine: 'local-claude',
            parallelGroup: DEFAULT_PARALLEL_GROUP,
            promptTemplate: `请对照当前代码核对以下目标的可行性，指出现有实现中可复用的部分、容易遗漏的改动点与验证方法。${readOnly}\n\n{{goal}}`,
            permissionPolicy: 'default',
          },
          {
            id: 'step-4',
            label: '汇总结论并落地',
            roleId: coderRole?.id,
            hostId: coderRole?.hostId || defaultHostId,
            engine: coderRole?.engine || 'claude',
            promptTemplate:
              '请综合下方各方评审意见：先说明采纳与舍弃的要点及理由，再落地实现并运行编译/测试验证。\n\n【总目标】\n{{goal}}\n\n【各方评审】\n{{all_outputs}}',
            permissionPolicy: coderRole?.permissionPolicy || 'acceptEdits',
          },
        ];
      }

      return [
        {
          id: 'step-1',
          label: fastRole? `${fastRole.name}速查` : '单步快速验证',
          roleId: fastRole?.id,
          hostId: fastRole?.hostId || defaultHostId,
          engine: fastRole?.engine || 'claude',
          promptTemplate: '{{goal}}',
          permissionPolicy: fastRole?.permissionPolicy || 'acceptEdits',
        },
      ];
    },
    [defaultHostId, findRoleBySlug]
  );

  const [pipeName, setPipeName] = useState('开发 → 异构审查 → 修复');
  const [userGoal, setUserGoal] = useState('');
  const [injectMemory, setInjectMemory] = useState(true);
  const [steps, setSteps] = useState<PipelineStepSpec[]>(() => buildPresetSteps('code-review-fix'));
  const [startingPipe, setStartingPipe] = useState(false);
  const [retryingId, setRetryingId] = useState<string | null>(null);
  const parallelInfo = useMemo(() => getParallelInfo(steps), [steps]);

  // Project Memory state
  const [memories, setMemories] = useState<ProjectMemoryRecord[]>([]);
  const [memFilter, setMemFilter] = useState<'all' | ProjectMemoryRecord['category']>('all');
  const [memEditingId, setMemEditingId] = useState<string | null>(null);
  const [memCategory, setMemCategory] = useState<ProjectMemoryRecord['category']>('decision');
  const [memTitle, setMemTitle] = useState('');
  const [memContent, setMemContent] = useState('');
  const [memPinned, setMemPinned] = useState(false);
  const [extracting, setExtracting] = useState(false);
  const [exporting, setExporting] = useState(false);

  useEffect(() => {
    if (open) setTab(initialTab);
  }, [open, initialTab]);

  const loadMemories = useCallback(async () => {
    try {
      const res = await api.listMemories(project.id);
      setMemories(res.memories);
    } catch {
      setMemories([]);
    }
  }, [project.id]);

  useEffect(() => {
    if (open && tab === 'memory') {
      void loadMemories();
    }
  }, [open, tab, loadMemories]);

  const projectPipelines = useMemo(
    () => pipelines.filter((p) => p.projectId === project.id),
    [pipelines, project.id]
  );

  const filteredMemories = useMemo(
    () => (memFilter === 'all' ? memories : memories.filter((m) => m.category === memFilter)),
    [memories, memFilter]
  );

  if (!open) return null;

  const updateStep = (index: number, patch: Partial<PipelineStepSpec>) => {
    setSteps((prev) => prev.map((s, i) => (i === index ? { ...s, ...patch } : s)));
  };

  const handleRoleSelectForStep = (index: number, roleId: string) => {
    if (!roleId) {
      updateStep(index, { roleId: undefined });
      return;
    }
    const role = roles.find((r) => r.id === roleId);
    if (!role) return;
    updateStep(index, {
      roleId: role.id,
      label: role.name,
      hostId: role.hostId,
      engine: role.engine,
      permissionPolicy: role.permissionPolicy,
      // Model names are engine-specific, so drop an override that no longer applies.
      ...(steps[index].engine !== role.engine ? { model: undefined } : {}),
    });
  };

  const toggleParallel = (index: number) => {
    if (parallelInfo[index].group) {
      updateStep(index, { parallelGroup: undefined });
      return;
    }
    const neighbour = parallelInfo[index - 1]?.group || parallelInfo[index + 1]?.group;
    updateStep(index, { parallelGroup: neighbour || DEFAULT_PARALLEL_GROUP });
  };

  const inheritedModelSettings = (step: PipelineStepSpec): { model?: string; effort?: ReasoningEffort } => {
    const role = step.roleId ? roles.find((r) => r.id === step.roleId) : undefined;
    const host = hosts.find((h) => h.id === step.hostId);
    const hostModel = step.engine === 'claude' ? host?.claudeModel : step.engine === 'codex' ? host?.codexModel : undefined;
    const hostEffort =
      step.engine === 'claude' ? host?.claudeEffort : step.engine === 'codex' ? host?.codexEffort : undefined;
    return { model: role?.model || hostModel, effort: role?.effort || hostEffort };
  };

  const handleRetryPipeline = async (pipeline: PipelineRunRecord) => {
    setRetryingId(pipeline.id);
    try {
      const res = await api.retryPipeline(pipeline.id);
      onPipelineCreated(res.pipeline);
      onToast(`流水线「${res.pipeline.name}」已从中断处续跑`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '续跑流水线失败', 'error');
    } finally {
      setRetryingId(null);
    }
  };

  const handleRunPipeline = async () => {
    if (!userGoal.trim() || steps.length === 0) return;
    setStartingPipe(true);
    try {
      const res = await api.runPipeline({
        projectId: project.id,
        worktreePath: activeWorktreePath,
        name: pipeName.trim() || '多 Agent 协作流水线',
        userGoal: userGoal.trim(),
        steps: steps.map((s) => ({
          ...s,
          parallelGroup: s.parallelGroup?.trim() || undefined,
          model: s.model?.trim() || undefined,
        })),
        injectMemory,
      });
      onPipelineCreated(res.pipeline);
      setUserGoal('');
      onToast(`流水线「${res.pipeline.name}」已启动`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '启动流水线失败', 'error');
    } finally {
      setStartingPipe(false);
    }
  };

  const handleSaveMemory = async () => {
    if (!memTitle.trim() || !memContent.trim()) return;
    try {
      const res = await api.upsertMemory(project.id, {
        id: memEditingId || undefined,
        category: memCategory,
        title: memTitle.trim(),
        content: memContent.trim(),
        pinned: memPinned,
      });
      setMemories(res.memories);
      setMemEditingId(null);
      setMemTitle('');
      setMemContent('');
      setMemPinned(false);
      onToast('项目记忆已保存', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '保存失败', 'error');
    }
  };

  const handleExtractMemories = async () => {
    if (!activeThreadId) return;
    setExtracting(true);
    try {
      const res = await api.extractMemories(project.id, activeThreadId);
      setMemories(res.memories);
      onToast(
        res.created.length > 0
          ? `已${res.source === 'ai' ? '由本机 AI ' : ''}提炼 ${res.created.length} 条项目记忆`
          : '当前会话暂无可提炼的新决策',
        'success'
      );
    } catch (err) {
      onToast(err instanceof Error ? err.message : '提取失败', 'error');
    } finally {
      setExtracting(false);
    }
  };

  const handleExportMemoryMd = async () => {
    setExporting(true);
    try {
      const res = await api.exportMemoriesMd(project.id);
      onToast(`已将 ${res.count} 条记忆导出至 .taildeck-memory.md`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : '导出失败', 'error');
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-5xl flex-col overflow-hidden rounded-2xl border border-slate-800 bg-[#0d121c] text-slate-100 shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 bg-[#101725] px-5 py-3.5">
          <div className="flex items-center gap-3">
            <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-violet-500/20 text-violet-300">
              <Layers className="h-4 w-4" />
            </div>
            <div>
              <h2 className="text-sm font-semibold text-white">Mission Control · {project.name}</h2>
              <p className="text-[11px] text-slate-400">
                用你定义的 Agent 角色编排串行 / 并行协作流水线，并用 Project Memory 跨会话持久化项目决策
              </p>
            </div>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1.5 text-slate-400 hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Tabs */}
        <div className="flex items-center gap-1 border-b border-slate-800 bg-[#0e1420] px-5 py-2 text-xs">
          <button
            onClick={() => setTab('pipelines')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'pipelines'
                ? 'bg-violet-600/25 text-violet-200 ring-1 ring-violet-500/40'
                : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
            }`}
          >
            <Layers className="h-3.5 w-3.5" />
            多 Agent 流水线 ({projectPipelines.length})
          </button>
          <button
            onClick={() => setTab('memory')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 font-medium transition ${
              tab === 'memory'
                ? 'bg-sky-600/25 text-sky-200 ring-1 ring-sky-500/40'
                : 'text-slate-400 hover:bg-slate-800/70 hover:text-slate-200'
            }`}
          >
            <Brain className="h-3.5 w-3.5" />
            Project Memory 决策账本 ({memories.length})
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-5 text-xs">
          {tab === 'pipelines' ? (
            <div className="grid gap-5 lg:grid-cols-12">
              {/* Left: Builder */}
              <div className="space-y-3 lg:col-span-7">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="text-[11px] text-slate-400">快捷编排预设：</span>
                  <button
                    onClick={() => {
                      setPipeName('架构 → 开发 → 审查');
                      setSteps(buildPresetSteps('arch-code-review'));
                    }}
                    className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:border-violet-500"
                  >
                    架构 → 开发 → 审查
                  </button>
                  <button
                    onClick={() => {
                      setPipeName('开发 → 异构审查 → 修复');
                      setSteps(buildPresetSteps('code-review-fix'));
                    }}
                    className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:border-violet-500"
                  >
                    开发 → 异构审查 → 修复
                  </button>
                  <button
                    onClick={() => {
                      setPipeName('单步快速验证');
                      setSteps(buildPresetSteps('quick-check'));
                    }}
                    className="rounded-md border border-slate-700 bg-slate-900 px-2.5 py-1 text-[11px] text-slate-200 hover:border-violet-500"
                  >
                    单步速查
                  </button>
                  <button
                    onClick={() => {
                      setPipeName('三方并行评审 → 汇总落地');
                      setSteps(buildPresetSteps('council'));
                    }}
                    className="inline-flex items-center gap-1 rounded-md border border-cyan-500/40 bg-cyan-500/10 px-2.5 py-1 text-[11px] text-cyan-200 hover:border-cyan-400"
                  >
                    <GitFork className="h-3 w-3" />
                    三方并行评审 → 汇总落地
                  </button>
                </div>

                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5 space-y-3">
                  <div className="grid gap-2 sm:grid-cols-2">
                    <div>
                      <label className="mb-1 block text-[11px] text-slate-400">流水线名称</label>
                      <input
                        value={pipeName}
                        onChange={(e) => setPipeName(e.target.value)}
                        className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 focus:border-violet-500 focus:outline-none"
                      />
                    </div>
                    <div className="flex items-end">
                      <label className="flex items-center gap-1.5 pb-1.5 text-slate-300">
                        <input
                          type="checkbox"
                          checked={injectMemory}
                          onChange={(e) => setInjectMemory(e.target.checked)}
                        />
                        每步自动注入 Project Memory
                      </label>
                    </div>
                  </div>

                  <div>
                    <label className="mb-1 block text-[11px] text-slate-400">
                      总任务目标 <code className="text-violet-300">{'{{goal}}'}</code>
                    </label>
                    <textarea
                      rows={3}
                      value={userGoal}
                      onChange={(e) => setUserGoal(e.target.value)}
                      placeholder="描述你希望多个角色依次完成的完整工程目标，例如：为支付模块增加幂等重试机制并补齐单元测试..."
                      className="w-full resize-none rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 text-slate-100 placeholder:text-slate-500 focus:border-violet-500 focus:outline-none"
                    />
                  </div>

                  <div className="space-y-2.5">
                    <div className="flex items-center justify-between">
                      <span className="font-medium text-slate-300">执行步骤（按用户自定义角色接力）</span>
                      <button
                        onClick={() =>
                          setSteps((prev) => [
                            ...prev,
                            {
                              id: nextStepId(prev),
                              label: `步骤 ${prev.length + 1}`,
                              hostId: defaultHostId,
                              engine: 'claude',
                              promptTemplate: '基于上一步结果继续推进目标「{{goal}}」：\n\n{{prev_output}}',
                              permissionPolicy: 'acceptEdits',
                            },
                          ])
                        }
                        className="inline-flex items-center gap-1 rounded bg-slate-800 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-700"
                      >
                        <Plus className="h-3 w-3" />
                        增加步骤
                      </button>
                    </div>

                    <div className="text-[11px] leading-5 text-slate-400">
                      提示词占位符：<code className="text-violet-300">{'{{goal}}'}</code> 总目标、
                      <code className="text-violet-300">{'{{prev_output}}'}</code> 上一步输出、
                      <code className="text-violet-300">{'{{all_outputs}}'}</code> 此前全部输出、
                      <code className="text-violet-300">{'{{step_<id>_output}}'}</code> 指定步骤输出。
                      相邻且并行组同名的步骤会同时执行，组内互相看不到输出。
                    </div>

                    {steps.map((step, idx) => (
                      <div
                        key={step.id}
                        className={`rounded-lg border border-slate-800 bg-[#0b101b] p-2.5 space-y-2 ${
                          parallelInfo[idx].group ? 'border-l-4 border-l-cyan-500' : ''
                        }`}
                      >
                        {parallelInfo[idx].isFirst && (
                          <div className="flex flex-wrap items-center gap-1.5 text-[10px]">
                            <span className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 font-medium text-cyan-200">
                              <GitFork className="h-3 w-3" />
                              并行组: {parallelInfo[idx].group}
                            </span>
                            {parallelInfo[idx].size > 1 ? (
                              <span className="text-slate-400">{parallelInfo[idx].size} 个步骤同时执行</span>
                            ) : (
                              <span className="text-amber-300">组内仅 1 步，等同串行；请让相邻步骤加入同名组</span>
                            )}
                          </div>
                        )}
                        <div className="flex flex-wrap items-center gap-2">
                          <span className="flex h-5 w-5 items-center justify-center rounded-full bg-violet-500/20 font-mono text-[10px] font-bold text-violet-300">
                            {idx + 1}
                          </span>
                          <input
                            value={step.label}
                            onChange={(e) => updateStep(idx, { label: e.target.value })}
                            placeholder="步骤名"
                            className="w-32 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-100"
                          />
                          <select
                            value={step.roleId || ''}
                            onChange={(e) => handleRoleSelectForStep(idx, e.target.value)}
                            className="flex-1 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-violet-200"
                          >
                            <option value="">自定义主机与引擎（不绑定角色）</option>
                            {roles.map((r) => (
                              <option key={r.id} value={r.id}>
                                @{r.slug} · {r.name} ({r.hostId === 'local' ? '本机' : r.hostId}/{r.engine})
                              </option>
                            ))}
                          </select>
                          {steps.length > 1 && (
                            <button
                              onClick={() => setSteps((prev) => prev.filter((_, i) => i !== idx))}
                              className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>

                        {!step.roleId && (
                          <div className="grid grid-cols-2 gap-2">
                            <select
                              value={step.hostId}
                              onChange={(e) => updateStep(idx, { hostId: e.target.value })}
                              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-200"
                            >
                              <option value="local">local (本机)</option>
                              {hosts.map((h) => (
                                <option key={h.id} value={h.id}>
                                  {h.label} ({h.alias})
                                </option>
                              ))}
                            </select>
                            <select
                              value={step.engine}
                              onChange={(e) =>
                                updateStep(idx, { engine: e.target.value as AgentEngine, model: undefined })
                              }
                              className="rounded border border-slate-700 bg-slate-950 px-2 py-1 text-slate-200"
                            >
                              <option value="claude">claude</option>
                              <option value="codex">codex</option>
                              <option value="local-claude">local-claude</option>
                            </select>
                          </div>
                        )}

                        <div className="grid grid-cols-2 gap-2 sm:grid-cols-[minmax(0,1.2fr)_minmax(0,1.4fr)_auto]">
                          <div className="col-span-2 flex min-w-0 sm:col-span-1">
                            <input
                              value={step.parallelGroup || ''}
                              onChange={(e) => updateStep(idx, { parallelGroup: e.target.value || undefined })}
                              placeholder="并行组（空=串行）"
                              aria-label={`步骤 ${idx + 1} 并行组`}
                              autoCapitalize="none"
                              spellCheck={false}
                              className="w-full min-w-0 rounded-l border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-cyan-200 placeholder:text-slate-500 focus:border-cyan-500 focus:outline-none"
                            />
                            <button
                              type="button"
                              onClick={() => toggleParallel(idx)}
                              className={`shrink-0 rounded-r border border-l-0 border-slate-700 px-2 py-1 text-[11px] ${
                                parallelInfo[idx].group
                                  ? 'bg-slate-800 text-slate-300 hover:bg-slate-700'
                                  : 'bg-cyan-500/10 text-cyan-300 hover:bg-cyan-500/20'
                              }`}
                            >
                              {parallelInfo[idx].group ? '改为串行' : '加入并行组'}
                            </button>
                          </div>
                          <input
                            value={step.model || ''}
                            onChange={(e) => updateStep(idx, { model: e.target.value || undefined })}
                            placeholder={`模型: ${inheritedModelSettings(step).model || '继承默认'}`}
                            title="模型覆盖，留空继承角色 / 主机默认"
                            aria-label={`步骤 ${idx + 1} 模型覆盖`}
                            autoCapitalize="none"
                            autoCorrect="off"
                            spellCheck={false}
                            className="min-w-0 rounded border border-slate-700 bg-slate-950 px-2 py-1 font-mono text-[11px] text-slate-100 placeholder:text-slate-500 focus:border-violet-500 focus:outline-none"
                          />
                          <select
                            value={step.effort || ''}
                            onChange={(e) =>
                              updateStep(idx, { effort: (e.target.value as ReasoningEffort | '') || undefined })
                            }
                            title="思考强度"
                            aria-label={`步骤 ${idx + 1} 思考强度`}
                            className="min-w-0 rounded border border-slate-700 bg-slate-950 px-2 py-1 text-[11px] text-slate-200"
                          >
                            <option value="">
                              {inheritedModelSettings(step).effort
                                ? `默认 (${inheritedModelSettings(step).effort})`
                                : '默认'}
                            </option>
                            {EFFORT_OPTIONS.map((level) => (
                              <option key={level} value={level}>
                                {level}
                              </option>
                            ))}
                          </select>
                        </div>

                        <div className="text-[10px] text-slate-500">
                          后续步骤引用本步输出：
                          <code className="select-all break-all text-slate-400">{`{{step_${step.id}_output}}`}</code>
                        </div>

                        <textarea
                          rows={2}
                          value={step.promptTemplate}
                          onChange={(e) => updateStep(idx, { promptTemplate: e.target.value })}
                          placeholder="支持 {{goal}}、{{prev_output}}、{{all_outputs}}、{{step_<id>_output}} 占位符"
                          className="w-full resize-none rounded border border-slate-800 bg-slate-950 px-2 py-1.5 font-mono text-[11px] text-slate-300 focus:border-violet-500 focus:outline-none"
                        />
                      </div>
                    ))}
                  </div>

                  <button
                    disabled={startingPipe || !userGoal.trim() || steps.length === 0}
                    onClick={() => void handleRunPipeline()}
                    className="inline-flex w-full items-center justify-center gap-1.5 rounded-lg bg-violet-600 py-2 text-xs font-semibold text-white hover:bg-violet-500 disabled:opacity-40"
                  >
                    <Play className="h-3.5 w-3.5" />
                    {startingPipe ? '正在启动流水线...' : '启动多 Agent 接力流水线'}
                  </button>
                </div>
              </div>

              {/* Right: Live Runs History */}
              <div className="space-y-3 lg:col-span-5">
                <div className="font-medium text-slate-300">本项目流水线执行记录</div>
                {projectPipelines.length === 0 ? (
                  <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-slate-500">
                    尚未运行流水线。在左侧填写目标并启动后，可实时查看每个角色的接力进度。
                  </div>
                ) : (
                  <div className="space-y-3">
                    {projectPipelines.map((p) => (
                      <div key={p.id} className="rounded-xl border border-slate-800 bg-[#111827] p-3">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex items-center gap-1.5">
                              <span className="truncate font-semibold text-white">{p.name}</span>
                              <span
                                className={`rounded px-1.5 py-0.5 font-mono text-[10px] ${
                                  p.status === 'running'
                                    ? 'bg-sky-500/20 text-sky-300'
                                    : p.status === 'done'
                                      ? 'bg-emerald-500/20 text-emerald-300'
                                      : p.status === 'aborted'
                                        ? 'bg-amber-500/20 text-amber-300'
                                        : 'bg-rose-500/20 text-rose-300'
                                }`}
                              >
                                {p.status}
                              </span>
                            </div>
                            <p className="mt-1 line-clamp-2 text-[11px] text-slate-400">{p.userGoal}</p>
                          </div>
                          {p.status === 'running' && (
                            <button
                              onClick={() => void api.abortPipeline(p.id)}
                              className="inline-flex shrink-0 items-center gap-1 rounded bg-rose-600/85 px-2 py-1 text-[10px] text-white hover:bg-rose-500"
                            >
                              <Square className="h-2.5 w-2.5" />
                              中止
                            </button>
                          )}
                          {(p.status === 'failed' || p.status === 'aborted') && (
                            <button
                              type="button"
                              disabled={retryingId !== null}
                              onClick={() => void handleRetryPipeline(p)}
                              className="inline-flex shrink-0 items-center gap-1 rounded bg-violet-600 px-2 py-1 text-[10px] font-medium text-white hover:bg-violet-500 disabled:opacity-50"
                            >
                              <RotateCcw className={`h-2.5 w-2.5 ${retryingId === p.id ? 'animate-spin' : ''}`} />
                              {retryingId === p.id ? '续跑中...' : '从中断处续跑'}
                            </button>
                          )}
                        </div>

                        <div className="mt-2.5 space-y-1.5">
                          {p.steps.map((st, sIdx) => (
                            <div
                              key={st.id}
                              className={`rounded-lg border border-slate-800/80 bg-[#0b101b] px-2.5 py-2 ${
                                st.parallelGroup ? 'border-l-4 border-l-cyan-500' : ''
                              }`}
                            >
                              <div className="flex items-center justify-between gap-2">
                                <div className="flex min-w-0 items-center gap-1.5">
                                  {st.status === 'done' ? (
                                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-400" />
                                  ) : st.status === 'running' ? (
                                    <Clock className="h-3.5 w-3.5 shrink-0 animate-spin text-sky-400" />
                                  ) : st.status === 'failed' ? (
                                    <AlertCircle className="h-3.5 w-3.5 shrink-0 text-rose-400" />
                                  ) : (
                                    <ArrowRight className="h-3.5 w-3.5 shrink-0 text-slate-500" />
                                  )}
                                  <span className="truncate font-medium text-slate-200">
                                    {sIdx + 1}. {st.label}
                                  </span>
                                  <span className="font-mono text-[10px] text-slate-500">
                                    {st.hostId}/{st.engine}
                                  </span>
                                </div>
                                {st.threadId && (
                                  <button
                                    onClick={() => {
                                      onOpenThread(st.threadId!);
                                      onClose();
                                    }}
                                    className="inline-flex shrink-0 items-center gap-0.5 text-[10px] text-sky-400 hover:underline"
                                  >
                                    查看会话
                                    <ExternalLink className="h-2.5 w-2.5" />
                                  </button>
                                )}
                              </div>
                              {(st.parallelGroup || st.model || st.effort || st.durationMs !== undefined) && (
                                <div className="mt-1 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                                  {st.parallelGroup && (
                                    <span className="inline-flex items-center gap-1 rounded border border-cyan-500/40 bg-cyan-500/15 px-1.5 py-0.5 text-cyan-200">
                                      <GitFork className="h-2.5 w-2.5" />
                                      并行组: {st.parallelGroup}
                                    </span>
                                  )}
                                  {(st.model || st.effort) && (
                                    <span className="break-all rounded border border-violet-500/35 bg-violet-500/10 px-1.5 py-0.5 text-violet-300">
                                      {[st.model, st.effort].filter(Boolean).join(' · ')}
                                    </span>
                                  )}
                                  {st.durationMs !== undefined && (
                                    <span className="inline-flex items-center gap-1 text-slate-400">
                                      <Clock className="h-2.5 w-2.5" />
                                      {formatStepDuration(st.durationMs)}
                                    </span>
                                  )}
                                </div>
                              )}
                              {st.outputSummary && (
                                <div className="mt-1 line-clamp-2 text-[11px] text-slate-400">{st.outputSummary}</div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                )}
              </div>
            </div>
          ) : (
            /* TAB 2: PROJECT MEMORY */
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-800 bg-[#111827] p-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  {(['all', 'decision', 'constraint', 'pitfall', 'command'] as const).map((cat) => (
                    <button
                      key={cat}
                      onClick={() => setMemFilter(cat)}
                      className={`rounded-md px-2.5 py-1 text-[11px] transition ${
                        memFilter === cat
                          ? 'bg-sky-600 text-white'
                          : 'bg-slate-900 text-slate-400 hover:bg-slate-800 hover:text-slate-200'
                      }`}
                    >
                      {cat === 'all' ? '全部' : MEMORY_CATEGORY_META[cat].label}
                    </button>
                  ))}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    disabled={!activeThreadId || extracting}
                    onClick={() => void handleExtractMemories()}
                    className="inline-flex items-center gap-1 rounded-lg bg-indigo-600/90 px-3 py-1.5 font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                    title="调用本机 DeepSeek Flash 从当前打开的会话提炼项目决策与避坑记忆"
                  >
                    <Sparkles className={`h-3.5 w-3.5 ${extracting ? 'animate-spin' : ''}`} />
                    {extracting ? '提炼中...' : 'AI 从当前会话提取记忆'}
                  </button>
                  <button
                    disabled={exporting}
                    onClick={() => void handleExportMemoryMd()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-700 bg-slate-900 px-3 py-1.5 text-slate-200 hover:bg-slate-800 disabled:opacity-40"
                  >
                    <FileDown className="h-3.5 w-3.5 text-emerald-400" />
                    同步导出 .taildeck-memory.md
                  </button>
                </div>
              </div>

              <div className="grid gap-4 lg:grid-cols-12">
                {/* Memory Editor */}
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5 space-y-2.5 lg:col-span-5">
                  <div className="font-semibold text-slate-200">
                    {memEditingId ? '编辑项目记忆' : '新增项目记忆'}
                  </div>
                  <select
                    value={memCategory}
                    onChange={(e) => setMemCategory(e.target.value as ProjectMemoryRecord['category'])}
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
                  >
                    <option value="decision">架构决策 (decision)</option>
                    <option value="constraint">硬性约束 (constraint)</option>
                    <option value="pitfall">踩坑避坑 (pitfall)</option>
                    <option value="command">已验证命令 (command)</option>
                  </select>
                  <input
                    value={memTitle}
                    onChange={(e) => setMemTitle(e.target.value)}
                    placeholder="记忆标题（如：禁止安装原生 C++ npm 依赖）"
                    className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                  />
                  <textarea
                    rows={4}
                    value={memContent}
                    onChange={(e) => setMemContent(e.target.value)}
                    placeholder="详细结论、原因、命令或避坑说明..."
                    className="w-full resize-none rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100"
                  />
                  <label className="flex items-center gap-1.5 text-slate-300">
                    <input
                      type="checkbox"
                      checked={memPinned}
                      onChange={(e) => setMemPinned(e.target.checked)}
                    />
                    置顶（优先注入每次 Agent 任务上下文）
                  </label>
                  <div className="flex gap-2">
                    <button
                      disabled={!memTitle.trim() || !memContent.trim()}
                      onClick={() => void handleSaveMemory()}
                      className="flex-1 rounded-lg bg-sky-600 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-40"
                    >
                      {memEditingId ? '保存修改' : '添加记忆'}
                    </button>
                    {memEditingId && (
                      <button
                        onClick={() => {
                          setMemEditingId(null);
                          setMemTitle('');
                          setMemContent('');
                          setMemPinned(false);
                        }}
                        className="rounded-lg border border-slate-700 px-3 py-1.5 text-slate-300 hover:bg-slate-800"
                      >
                        取消
                      </button>
                    )}
                  </div>
                </div>

                {/* Memory List */}
                <div className="space-y-2 lg:col-span-7">
                  {filteredMemories.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-slate-800 p-6 text-center text-slate-500">
                      暂无项目记忆条目。点击上方「AI 从当前会话提取记忆」或左侧手动录入，所有 VPS 与本机 Agent 均可共享。
                    </div>
                  ) : (
                    filteredMemories.map((m) => {
                      const meta = MEMORY_CATEGORY_META[m.category] || MEMORY_CATEGORY_META.decision;
                      return (
                        <div key={m.id} className="rounded-xl border border-slate-800 bg-[#111827] p-3">
                          <div className="flex items-start justify-between gap-2">
                            <div className="min-w-0 flex-1">
                              <div className="flex flex-wrap items-center gap-1.5">
                                <span className={`rounded border px-1.5 py-0.5 text-[10px] ${meta.badge}`}>
                                  {meta.label}
                                </span>
                                <span className="font-semibold text-slate-100">{m.title}</span>
                                {m.pinned && <Pin className="h-3 w-3 text-amber-400" />}
                              </div>
                              <p className="mt-1.5 whitespace-pre-wrap text-[11px] leading-5 text-slate-300">
                                {m.content}
                              </p>
                            </div>
                            <div className="flex shrink-0 items-center gap-1">
                              <button
                                onClick={async () => {
                                  const res = await api.upsertMemory(project.id, { ...m, pinned: !m.pinned });
                                  setMemories(res.memories);
                                }}
                                className={`rounded p-1 hover:bg-slate-800 ${
                                  m.pinned ? 'text-amber-400' : 'text-slate-500'
                                }`}
                                title={m.pinned ? '取消置顶' : '置顶记忆'}
                              >
                                <Pin className="h-3.5 w-3.5" />
                              </button>
                              <button
                                onClick={() => {
                                  setMemEditingId(m.id);
                                  setMemCategory(m.category);
                                  setMemTitle(m.title);
                                  setMemContent(m.content);
                                  setMemPinned(m.pinned);
                                }}
                                className="rounded px-1.5 py-0.5 text-[10px] text-sky-300 hover:bg-slate-800"
                              >
                                编辑
                              </button>
                              <button
                                onClick={async () => {
                                  await api.deleteMemory(m.id);
                                  setMemories((prev) => prev.filter((x) => x.id !== m.id));
                                }}
                                className="rounded p-1 text-slate-500 hover:bg-rose-500/20 hover:text-rose-300"
                              >
                                <Trash2 className="h-3.5 w-3.5" />
                              </button>
                            </div>
                          </div>
                        </div>
                      );
                    })
                  )}
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

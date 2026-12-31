import React, { useState } from 'react';
import {
  Activity,
  AlertTriangle,
  ChevronDown,
  ChevronUp,
  Copy,
  Cpu,
  FolderPlus,
  HardDrive,
  Plus,
  RefreshCw,
  Server,
  ShieldAlert,
  ShieldCheck,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type {
  HostConfig,
  HostMetrics,
  PlatformInfo,
  ReasoningEffort,
  RemoteAgentProcess,
  RemoteProcessKillResult,
  TailDeckConfig,
} from '@taildeck/shared';
import { api } from '../api';

const EFFORT_OPTIONS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function describeKillResult(hostLabel: string, result: RemoteProcessKillResult): string {
  const parts = [`[${hostLabel}] 已结束 ${result.killed.length} 个进程`];
  if (result.skipped.length > 0) {
    parts.push(`跳过 ${result.skipped.length} 个（${result.skipped.map((s) => `PID ${s.pid}: ${s.reason}`).join('；')}）`);
  }
  return parts.join('，');
}

interface AgentProcessGuardProps {
  hostId: string;
  processes: RemoteAgentProcess[] | undefined;
  killingKey: string | null;
  onKill: (proc: RemoteAgentProcess) => void;
  onKillOrphans: (count: number) => void;
}

const AgentProcessGuard: React.FC<AgentProcessGuardProps> = ({ hostId, processes, killingKey, onKill, onKillOrphans }) => {
  const list = [...(processes ?? [])].sort((a, b) => Number(b.orphan) - Number(a.orphan));
  const orphanCount = list.filter((p) => p.orphan).length;

  return (
    <div
      className={`mt-2 rounded border bg-[#0b101b] p-2 ${orphanCount > 0 ? 'border-rose-500/50' : 'border-slate-800/90'}`}
    >
      <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
        <span className="inline-flex items-center gap-1 font-medium text-slate-300">
          <Cpu className={`h-3.5 w-3.5 ${orphanCount > 0 ? 'text-rose-400' : 'text-sky-400'}`} />
          远端 Agent 进程守卫（防白烧额度）
        </span>
        {orphanCount > 0 ? (
          <button
            type="button"
            disabled={killingKey !== null}
            onClick={() => onKillOrphans(orphanCount)}
            className="inline-flex items-center gap-1 rounded bg-rose-600 px-2 py-1 text-[11px] font-medium text-white hover:bg-rose-500 disabled:opacity-50"
          >
            <ShieldAlert className="h-3 w-3" />
            {killingKey === `${hostId}:orphans` ? '清理中...' : `一键清理孤儿 (${orphanCount})`}
          </button>
        ) : (
          list.length > 0 && <span className="text-[10px] text-emerald-300">未发现孤儿进程</span>
        )}
      </div>

      {processes === undefined ? (
        <div className="text-slate-500">尚无进程数据，请重新巡检</div>
      ) : list.length === 0 ? (
        <div className="inline-flex items-center gap-1 text-emerald-300/90">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0" />
          无残留 claude / codex 进程（额度安全）
        </div>
      ) : (
        <div className="max-h-64 space-y-1 overflow-y-auto">
          {list.map((proc) => (
            <div
              key={proc.pid}
              className={`rounded border px-2 py-1.5 ${
                proc.orphan ? 'border-rose-500/40 bg-rose-500/10' : 'border-transparent bg-slate-900/80'
              }`}
            >
              <div className="flex items-start justify-between gap-2">
                <div className="flex min-w-0 flex-wrap items-center gap-1.5 text-[10px]">
                  <span
                    className={`rounded px-1.5 py-0.5 font-mono ${
                      proc.engine === 'claude' ? 'bg-amber-500/15 text-amber-200' : 'bg-sky-500/15 text-sky-300'
                    }`}
                  >
                    {proc.engine}
                  </span>
                  {proc.orphan ? (
                    <span className="inline-flex items-center gap-1 rounded border border-rose-500/60 bg-rose-500/25 px-1.5 py-0.5 font-semibold text-rose-200">
                      <AlertTriangle className="h-3 w-3" />
                      疑似孤儿
                    </span>
                  ) : proc.managedByTailDeck ? (
                    <span className="rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-emerald-300">
                      TailDeck 托管
                    </span>
                  ) : (
                    <span className="rounded border border-slate-700 bg-slate-800 px-1.5 py-0.5 text-slate-300">
                      外部会话
                    </span>
                  )}
                  <span className="font-mono text-slate-300">PID {proc.pid}</span>
                </div>
                <button
                  type="button"
                  disabled={killingKey !== null}
                  onClick={() => onKill(proc)}
                  aria-label={`结束进程 ${proc.pid}`}
                  className="inline-flex shrink-0 items-center gap-1 rounded border border-rose-500/40 px-2 py-1 text-[11px] text-rose-300 hover:bg-rose-500/20 disabled:opacity-50"
                >
                  <Square className="h-2.5 w-2.5" />
                  {killingKey === `${hostId}:${proc.pid}` ? '结束中...' : '结束'}
                </button>
              </div>
              <div className="mt-1 flex flex-wrap gap-x-3 font-mono text-[10px] text-slate-400">
                <span>已运行 {proc.elapsed}</span>
                <span>CPU {proc.cpuPct.toFixed(1)}%</span>
                <span>内存 {proc.memPct.toFixed(1)}%</span>
              </div>
              <div className="mt-0.5 truncate font-mono text-[10px] text-slate-400" title={proc.command}>
                {proc.command}
              </div>
            </div>
          ))}
        </div>
      )}
    </div>
  );
};

interface HostModelEditorProps {
  host: HostConfig;
  onSave: (host: HostConfig) => Promise<void>;
  onCancel: () => void;
}

const HostModelEditor: React.FC<HostModelEditorProps> = ({ host, onSave, onCancel }) => {
  const [claudeModel, setClaudeModel] = useState(host.claudeModel ?? '');
  const [claudeEffort, setClaudeEffort] = useState<ReasoningEffort | ''>(host.claudeEffort ?? '');
  const [codexModel, setCodexModel] = useState(host.codexModel ?? '');
  const [codexEffort, setCodexEffort] = useState<ReasoningEffort | ''>(host.codexEffort ?? '');
  const [saving, setSaving] = useState(false);

  const handleSave = async () => {
    setSaving(true);
    try {
      await onSave({
        ...host,
        claudeModel: claudeModel.trim() || undefined,
        claudeEffort: claudeEffort || undefined,
        codexModel: codexModel.trim() || undefined,
        codexEffort: codexEffort || undefined,
      });
    } finally {
      setSaving(false);
    }
  };

  const rows = [
    {
      name: 'Claude',
      model: claudeModel,
      setModel: setClaudeModel,
      effort: claudeEffort,
      setEffort: setClaudeEffort,
      placeholder: '如 claude-opus-5-6，留空用 CLI 默认',
    },
    {
      name: 'Codex',
      model: codexModel,
      setModel: setCodexModel,
      effort: codexEffort,
      setEffort: setCodexEffort,
      placeholder: '如 gpt-6.3-astra，留空用 CLI 默认',
    },
  ];

  return (
    <div className="mt-2 space-y-2 border-t border-slate-800 pt-2.5">
      <div className="grid gap-2.5 sm:grid-cols-2">
        {rows.map((row) => (
          <div key={row.name} className="grid grid-cols-[minmax(0,1fr)_auto] gap-1.5">
            <label className="min-w-0">
              <span className="mb-1 block text-[11px] text-slate-400">{row.name} 默认模型</span>
              <input
                value={row.model}
                onChange={(e) => row.setModel(e.target.value)}
                placeholder={row.placeholder}
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                className="w-full rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
              />
            </label>
            <label>
              <span className="mb-1 block text-[11px] text-slate-400">思考强度</span>
              <select
                value={row.effort}
                onChange={(e) => row.setEffort(e.target.value as ReasoningEffort | '')}
                className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200 focus:border-sky-500 focus:outline-none"
              >
                <option value="">默认</option>
                {EFFORT_OPTIONS.map((level) => (
                  <option key={level} value={level}>
                    {level}
                  </option>
                ))}
              </select>
            </label>
          </div>
        ))}
      </div>
      <div className="flex justify-end gap-2">
        <button
          type="button"
          disabled={saving}
          onClick={onCancel}
          className="rounded border border-slate-700 px-3 py-1.5 text-slate-300 hover:bg-slate-800 disabled:opacity-50"
        >
          取消
        </button>
        <button
          type="button"
          disabled={saving}
          onClick={() => void handleSave()}
          className="rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
        >
          {saving ? '保存中...' : '保存模型配置'}
        </button>
      </div>
    </div>
  );
};

function formatModelSummary(model?: string, effort?: ReasoningEffort): string {
  return `${model || '默认'}${effort ? ` · ${effort}` : ''}`;
}

interface OpsModalProps {
  open: boolean;
  onClose: () => void;
  platform: PlatformInfo;
  config: TailDeckConfig;
  tailscaleUrl: string | null;
  metrics: HostMetrics[];
  onRefreshMetrics: () => Promise<void>;
  onConfigUpdated: (cfg: TailDeckConfig) => void;
  onRefreshProjects: () => Promise<void>;
  onToast: (msg: string, level?: 'info' | 'success' | 'error') => void;
}

export const OpsModal: React.FC<OpsModalProps> = ({
  open,
  onClose,
  platform,
  config,
  tailscaleUrl,
  metrics,
  onRefreshMetrics,
  onConfigUpdated,
  onRefreshProjects,
  onToast,
}) => {
  const [tab, setTab] = useState<'ops' | 'settings'>('ops');
  const [probing, setProbing] = useState(false);
  const [opsOutput, setOpsOutput] = useState<string>('');
  const [runningOpsId, setRunningOpsId] = useState<string | null>(null);
  const [killingKey, setKillingKey] = useState<string | null>(null);
  const [modelEditHostId, setModelEditHostId] = useState<string | null>(null);

  // Settings form state
  const [newRoot, setNewRoot] = useState('');
  const [newHostLabel, setNewHostLabel] = useState('');
  const [newHostAlias, setNewHostAlias] = useState('');
  const [newHostSsh, setNewHostSsh] = useState('');
  const [newHostUser, setNewHostUser] = useState('ubuntu');
  const [newHostRole, setNewHostRole] = useState<'dev' | 'prod'>('dev');
  const [hubUrl, setHubUrl] = useState(config.hub?.url || '');
  const [hubSecret, setHubSecret] = useState(config.hub?.secret || '');
  const [hubNodeId, setHubNodeId] = useState(config.hub?.nodeId || '');
  const [hubAutoRegister, setHubAutoRegister] = useState(config.hub?.autoRegister !== false);
  const [savingHub, setSavingHub] = useState(false);

  if (!open) return null;

  const handleProbe = async () => {
    setProbing(true);
    try {
      await onRefreshMetrics();
    } finally {
      setProbing(false);
    }
  };

  const handleRunOps = async (host: HostConfig, commandId: string, dangerous?: boolean, label?: string) => {
    if (dangerous && !window.confirm(`确认在 ${host.label} 执行敏感操作「${label}」？`)) {
      return;
    }
    setRunningOpsId(`${host.id}:${commandId}`);
    try {
      const res = await api.runOps(host.id, { commandId });
      setOpsOutput(`# [${host.label}] ${label || commandId} (exit ${res.code})\n${res.stdout}${res.stderr ? `\n--- stderr ---\n${res.stderr}` : ''}`);
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setRunningOpsId(null);
    }
  };

  const runKill = async (host: HostConfig, key: string, body: { pids?: number[]; killOrphansOnly?: boolean }) => {
    setKillingKey(`${host.id}:${key}`);
    try {
      const { result } = await api.killHostProcesses(host.id, body);
      const level = result.killed.length > 0 ? 'success' : result.skipped.length > 0 ? 'error' : 'info';
      onToast(describeKillResult(host.label, result), level);
    } catch (err) {
      onToast(`结束进程失败：${errorText(err)}`, 'error');
    }
    // Refresh even after a failure: the list may be stale (e.g. the process already exited).
    try {
      await onRefreshMetrics();
    } catch (err) {
      onToast(`刷新巡检数据失败：${errorText(err)}`, 'error');
    } finally {
      setKillingKey(null);
    }
  };

  const handleKillProcess = (host: HostConfig, proc: RemoteAgentProcess) => {
    const warning = proc.orphan
      ? '它不是由 TailDeck 当前任务启动的，也可能是你手动打开的终端会话。'
      : '它可能正在执行任务，结束会中断该任务。';
    if (!window.confirm(`确认结束 ${host.label} 上的 ${proc.engine} 进程（PID ${proc.pid}）？\n${warning}`)) return;
    void runKill(host, String(proc.pid), { pids: [proc.pid] });
  };

  const handleKillOrphans = (host: HostConfig, count: number) => {
    if (
      !window.confirm(
        `确认清理 ${host.label} 上的 ${count} 个疑似孤儿 claude / codex 进程？\n仅会结束无控制终端（headless/detached）且非 TailDeck 当前托管的进程，交互终端中的会话会被保留。`
      )
    ) {
      return;
    }
    void runKill(host, 'orphans', { killOrphansOnly: true });
  };

  const handleSaveHostModels = async (next: HostConfig) => {
    try {
      const res = await api.upsertHost(next);
      onConfigUpdated({ ...config, hosts: res.hosts });
      setModelEditHostId(null);
      onToast(`已保存 ${next.label} 的默认模型配置`, 'success');
    } catch (err) {
      onToast(`保存模型配置失败：${errorText(err)}`, 'error');
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="flex max-h-[88vh] w-full max-w-4xl flex-col overflow-hidden rounded-xl border border-slate-700/80 bg-[#0e1420] shadow-2xl">
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-3">
            <Server className="h-4 w-4 text-sky-400" />
            <span className="font-semibold text-slate-100">VPS 空间守护、运维巡检与跨平台配置</span>
            <div className="flex rounded-lg border border-slate-700/80 bg-slate-950 p-0.5 text-xs">
              <button
                onClick={() => setTab('ops')}
                className={`rounded px-2.5 py-1 ${tab === 'ops' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
              >
                VPS 空间与运维
              </button>
              <button
                onClick={() => setTab('settings')}
                className={`rounded px-2.5 py-1 ${tab === 'settings' ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'}`}
              >
                主机 / 根目录 / 移动端
              </button>
            </div>
          </div>
          <button onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
          {tab === 'ops' && (
            <div className="space-y-4">
              <div className="flex items-center justify-between">
                <div className="text-slate-400">
                  实时监控各远端 VPS 剩余硬盘与各本地开发机在 <code className="text-sky-300">~/dev-tmp/</code> 留下的临时目录，一键清理守住磁盘空间。
                </div>
                <button
                  disabled={probing}
                  onClick={() => void handleProbe()}
                  className="inline-flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${probing ? 'animate-spin' : ''}`} />
                  立即巡检全部 VPS
                </button>
              </div>

              <div className="grid gap-3 md:grid-cols-2">
                {config.hosts.map((host) => {
                  const m = metrics.find((x) => x.hostId === host.id);
                  return (
                    <div key={host.id} className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                      <div className="flex items-start justify-between gap-2">
                        <div>
                          <div className="flex items-center gap-2">
                            <span
                              className={`h-2 w-2 rounded-full ${
                                m ? (m.online ? 'bg-emerald-400' : 'bg-rose-400') : 'bg-slate-500'
                              }`}
                            />
                            <span className="font-semibold text-slate-100">{host.label}</span>
                            <span
                              className={`rounded px-1.5 py-0.5 text-[10px] ${
                                host.role === 'prod'
                                  ? 'bg-amber-500/20 text-amber-300'
                                  : 'bg-emerald-500/15 text-emerald-300'
                              }`}
                            >
                              {host.role === 'prod' ? '生产机' : '开发机'}
                            </span>
                          </div>
                          <div className="mt-1 font-mono text-[11px] text-slate-400">
                            {host.user}@{host.sshHost} · @{host.alias}-claude / @{host.alias}-codex
                          </div>
                        </div>
                        {m?.rexReachable !== undefined && (
                          <span
                            className={`rounded px-1.5 py-0.5 text-[10px] ${
                              m.rexReachable ? 'bg-sky-500/15 text-sky-300' : 'bg-slate-800 text-slate-400'
                            }`}
                          >
                            Rex {m.rexReachable ? '在线' : '离线'}
                          </span>
                        )}
                      </div>

                      {m?.online ? (
                        <div className="mt-3 space-y-2">
                          <div className="flex items-center justify-between text-[11px]">
                            <span className="inline-flex items-center gap-1 text-slate-300">
                              <HardDrive className="h-3.5 w-3.5 text-sky-400" />
                              磁盘：{m.diskUsed} / {m.diskTotal}（剩 <strong className="text-emerald-300">{m.diskAvail}</strong>）
                            </span>
                            <span className="font-mono text-slate-400">{m.diskPct ?? 0}%</span>
                          </div>
                          <div className="h-1.5 w-full overflow-hidden rounded-full bg-slate-800">
                            <div
                              className={`h-full rounded-full ${
                                (m.diskPct || 0) > 85 ? 'bg-rose-500' : (m.diskPct || 0) > 70 ? 'bg-amber-400' : 'bg-emerald-400'
                              }`}
                              style={{ width: `${Math.min(100, m.diskPct || 0)}%` }}
                            />
                          </div>
                          <div className="flex flex-wrap gap-x-3 gap-y-1 font-mono text-[10px] text-slate-400">
                            <span>{m.osPretty} ({m.arch})</span>
                            <span>Load: {m.loadAvg}</span>
                          </div>
                          <div className="flex flex-wrap gap-2 font-mono text-[10px] text-slate-300">
                            <span className="rounded bg-slate-800/90 px-1.5 py-0.5">Claude: {m.claudeVersion || '未装'}</span>
                            <span className="rounded bg-slate-800/90 px-1.5 py-0.5">Codex: {m.codexVersion || '未装'}</span>
                          </div>

                          <AgentProcessGuard
                            hostId={host.id}
                            processes={m.agentProcesses}
                            killingKey={killingKey}
                            onKill={(proc) => handleKillProcess(host, proc)}
                            onKillOrphans={(count) => handleKillOrphans(host, count)}
                          />

                          {/* Remote ~/dev-tmp breakdown */}
                          <div className="mt-2 rounded border border-slate-800/90 bg-[#0b101b] p-2">
                            <div className="mb-1.5 font-medium text-slate-300">远端临时同步目录 ({host.remoteDevRoot})</div>
                            {m.remoteWorkspaces.length === 0 ? (
                              <div className="text-slate-500">干净，当前占用 0 MB</div>
                            ) : (
                              <div className="space-y-1">
                                {m.remoteWorkspaces.map((ws) => (
                                  <div
                                    key={ws.remotePath}
                                    className="flex items-center justify-between gap-2 rounded bg-slate-900/80 px-2 py-1"
                                  >
                                    <span className="truncate font-mono text-[11px] text-slate-200">
                                      <span className="text-sky-400">{ws.machine}</span>/{ws.project}
                                    </span>
                                    <div className="flex shrink-0 items-center gap-2">
                                      <span className="font-mono text-[10px] text-amber-300">{ws.sizeHuman}</span>
                                      <button
                                        onClick={async () => {
                                          if (!window.confirm(`删除远端临时目录 ${host.sshHost}:${ws.remotePath}？`)) return;
                                          try {
                                            await api.deleteRemoteWorkspace(host.id, ws.machine, ws.project);
                                            onToast(`已清理 ${ws.remotePath}`, 'success');
                                          } catch (err) {
                                            onToast(err instanceof Error ? err.message : String(err), 'error');
                                          }
                                        }}
                                        className="rounded p-1 text-rose-400 hover:bg-rose-500/20"
                                        title="删除远端缓存目录"
                                      >
                                        <Trash2 className="h-3 w-3" />
                                      </button>
                                    </div>
                                  </div>
                                ))}
                              </div>
                            )}
                          </div>
                        </div>
                      ) : (
                        <div className="mt-2 text-rose-400">{m?.error || '尚未巡检，点击右上角「立即巡检全部 VPS」'}</div>
                      )}

                      {/* Ops buttons */}
                      {host.opsCommands.length > 0 && (
                        <div className="mt-3 flex flex-wrap gap-1.5 border-t border-slate-800/80 pt-2.5">
                          {host.opsCommands.map((cmd) => (
                            <button
                              key={cmd.id}
                              disabled={runningOpsId !== null}
                              onClick={() => void handleRunOps(host, cmd.id, cmd.dangerous, cmd.label)}
                              title={cmd.description || cmd.command}
                              className={`inline-flex items-center gap-1 rounded px-2 py-1 text-[11px] transition ${
                                cmd.dangerous
                                  ? 'border border-amber-500/40 bg-amber-500/10 text-amber-300 hover:bg-amber-500/20'
                                  : 'bg-slate-800 text-slate-200 hover:bg-slate-700'
                              }`}
                            >
                              {cmd.dangerous ? <ShieldAlert className="h-3 w-3" /> : <Activity className="h-3 w-3 text-sky-400" />}
                              {runningOpsId === `${host.id}:${cmd.id}` ? '执行中...' : cmd.label}
                            </button>
                          ))}
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>

              {opsOutput && (
                <div className="rounded-lg border border-slate-800 bg-[#080c14] p-3">
                  <div className="mb-1 flex items-center justify-between text-[11px] text-slate-400">
                    <span>运维命令输出</span>
                    <button onClick={() => setOpsOutput('')} className="hover:text-slate-200">
                      清空
                    </button>
                  </div>
                  <pre className="max-h-56 overflow-auto whitespace-pre-wrap font-mono text-[11px] text-slate-200">
                    {opsOutput}
                  </pre>
                </div>
              )}
            </div>
          )}

          {tab === 'settings' && (
            <div className="space-y-4">
              {/* Platform & Mobile Tailscale URL */}
              <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                <div className="mb-2 font-semibold text-slate-100">本机运行环境与 Tailscale 手机直连</div>
                <div className="grid gap-2 font-mono text-[11px] text-slate-300 sm:grid-cols-2">
                  <div>OS / Arch: {platform.os} / {platform.arch}</div>
                  <div>Workstation ID: {platform.workstationId}</div>
                  <div>Node: {platform.nodeVersion}</div>
                  <div>Tailscale IP: {platform.tailscaleIp || '未检测到 100.x'}</div>
                  <div>Git: {platform.binaries.git || '未找到'}</div>
                  <div>Mutagen: {platform.binaries.mutagen || '未找到'}</div>
                </div>
                {tailscaleUrl && (
                  <div className="mt-3 flex items-center justify-between gap-2 rounded border border-sky-500/30 bg-sky-500/10 px-3 py-2">
                    <div className="min-w-0">
                      <div className="text-[10px] text-sky-300">同 Tailscale 内网手机 / 平板 / 另一台电脑直连地址（零中转）：</div>
                      <div className="truncate font-mono text-[11px] text-slate-100">{tailscaleUrl}</div>
                    </div>
                    <button
                      onClick={() => {
                        void navigator.clipboard.writeText(tailscaleUrl);
                        onToast('已复制 Tailscale 直连地址（含令牌）', 'success');
                      }}
                      className="inline-flex shrink-0 items-center gap-1 rounded bg-sky-600 px-2.5 py-1 text-white hover:bg-sky-500"
                    >
                      <Copy className="h-3.5 w-3.5" />
                      复制
                    </button>
                  </div>
                )}
                <div className="mt-3 flex flex-wrap gap-4">
                  <label className="flex items-center gap-2 text-slate-300">
                    <input
                      type="checkbox"
                      checked={config.notifyOnComplete}
                      onChange={async (e) => {
                        const res = await api.updateConfig({ notifyOnComplete: e.target.checked });
                        onConfigUpdated(res.config);
                      }}
                    />
                    任务完成 / 待审批时发送系统桌面通知
                  </label>
                  <label className="flex items-center gap-2 text-slate-300">
                    <input
                      type="checkbox"
                      checked={config.defaultWithGit}
                      onChange={async (e) => {
                        const res = await api.updateConfig({ defaultWithGit: e.target.checked });
                        onConfigUpdated(res.config);
                      }}
                    />
                    新建同步默认携带 .git（方便远端 Agent 看 git diff）
                  </label>
                </div>
              </div>

              {/* Self-hosted TailDeck Hub remote gateway config */}
              <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                <div className="mb-1.5 font-semibold text-slate-100">自建 TailDeck Hub 远程网关（外网手机 APK 访问）</div>
                <div className="mb-3 text-[11px] text-slate-400">
                  在任意你自己的 VPS 上部署 <code className="text-sky-300">taildeck-hub</code> 并绑定你自己的域名后，在此填入地址与管理员密钥，本机 TailDeck 将每 30 秒自动向你的 Hub 注册在线状态与令牌，出门在外用手机 APK 无需开启手机 Tailscale 即可直连本工作站。
                </div>
                <div className="grid gap-2 sm:grid-cols-3">
                  <input
                    value={hubUrl}
                    onChange={(e) => setHubUrl(e.target.value)}
                    placeholder="Hub 域名 (如 https://taildeck.example.com)"
                    className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100"
                  />
                  <input
                    type="password"
                    value={hubSecret}
                    onChange={(e) => setHubSecret(e.target.value)}
                    placeholder="Hub Admin Secret"
                    className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100"
                  />
                  <input
                    value={hubNodeId}
                    onChange={(e) => setHubNodeId(e.target.value)}
                    placeholder={`节点名 (可选，默认 ${platform.workstationId})`}
                    className="rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100"
                  />
                </div>
                <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2">
                  <label className="flex items-center gap-2 text-slate-300">
                    <input
                      type="checkbox"
                      checked={hubAutoRegister}
                      onChange={(e) => setHubAutoRegister(e.target.checked)}
                    />
                    启动后自动向我的 Hub 心跳注册
                  </label>
                  <button
                    disabled={savingHub}
                    onClick={async () => {
                      setSavingHub(true);
                      try {
                        const cleanUrl = hubUrl.trim().replace(/\/+$/, '');
                        const cleanSecret = hubSecret.trim();
                        const res = await api.updateConfig({
                          hub:
                            cleanUrl && cleanSecret
                              ? {
                                  url: cleanUrl,
                                  secret: cleanSecret,
                                  autoRegister: hubAutoRegister,
                                  nodeId: hubNodeId.trim() || undefined,
                                }
                              : undefined,
                        });
                        onConfigUpdated(res.config);
                        onToast(cleanUrl && cleanSecret ? '已保存 Hub 自动注册配置（重启或等待 30s 生效）' : '已清除 Hub 配置', 'success');
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : '保存失败', 'error');
                      } finally {
                        setSavingHub(false);
                      }
                    }}
                    className="rounded bg-sky-600 px-3 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
                  >
                    {savingHub ? '保存中...' : '保存 Hub 配置'}
                  </button>
                </div>
              </div>

              {/* Workspace roots */}
              <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                <div className="mb-2 font-semibold text-slate-100">本地代码根目录（支持 macOS / Windows / Linux 多路径）</div>
                <div className="space-y-1.5">
                  {config.workspaceRoots.map((root) => (
                    <div key={root} className="flex items-center justify-between rounded bg-slate-900 px-2.5 py-1.5 font-mono">
                      <span>{root}</span>
                      {config.workspaceRoots.length > 1 && (
                        <button
                          onClick={async () => {
                            const res = await api.updateConfig({
                              workspaceRoots: config.workspaceRoots.filter((r) => r !== root),
                            });
                            onConfigUpdated(res.config);
                            await onRefreshProjects();
                          }}
                          className="text-rose-400 hover:text-rose-300"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      )}
                    </div>
                  ))}
                </div>
                <div className="mt-2 flex gap-2">
                  <input
                    value={newRoot}
                    onChange={(e) => setNewRoot(e.target.value)}
                    placeholder="添加路径，例如 ~/Projects 或 E:\\Project 或 /mnt/work"
                    className="flex-1 rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100"
                  />
                  <button
                    type="button"
                    onClick={async () => {
                      try {
                        const res = await api.pickFolder('选择本地项目根目录');
                        if (res.path) setNewRoot(res.path);
                      } catch (err) {
                        onToast(err instanceof Error ? err.message : '无法打开系统文件夹选择器', 'error');
                      }
                    }}
                    className="rounded border border-slate-700 bg-slate-800 px-2.5 py-1.5 text-slate-200 hover:bg-slate-700"
                  >
                    浏览...
                  </button>
                  <button
                    disabled={!newRoot.trim()}
                    onClick={async () => {
                      const res = await api.updateConfig({
                        workspaceRoots: [...config.workspaceRoots, newRoot.trim()],
                      });
                      onConfigUpdated(res.config);
                      setNewRoot('');
                      await onRefreshProjects();
                      onToast('已添加本地项目根目录', 'success');
                    }}
                    className="inline-flex items-center gap-1 rounded bg-sky-600 px-3 py-1.5 text-white hover:bg-sky-500 disabled:opacity-40"
                  >
                    <FolderPlus className="h-3.5 w-3.5" />
                    添加目录
                  </button>
                </div>
              </div>

              {/* Dynamic VPS host management */}
              <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                <div className="mb-2 font-semibold text-slate-100">动态管理远端 VPS 节点（任意 Tailscale Linux 服务器）</div>
                <div className="mb-3 space-y-1.5">
                  {config.hosts.map((h) => (
                    <div key={h.id} className="rounded bg-slate-900 px-2.5 py-2">
                      <div className="flex flex-wrap items-center justify-between gap-2">
                        <div className="min-w-0">
                          <span className="font-medium text-slate-100">{h.label}</span>
                          <span className="ml-2 break-all font-mono text-slate-400">
                            @{h.alias}-claude / {h.user}@{h.sshHost}
                          </span>
                          <div className="mt-1 flex flex-wrap gap-1.5 font-mono text-[10px] text-slate-300">
                            <span className="break-all rounded bg-slate-800 px-1.5 py-0.5">
                              Claude: {formatModelSummary(h.claudeModel, h.claudeEffort)}
                            </span>
                            <span className="break-all rounded bg-slate-800 px-1.5 py-0.5">
                              Codex: {formatModelSummary(h.codexModel, h.codexEffort)}
                            </span>
                          </div>
                        </div>
                        <div className="flex shrink-0 items-center gap-2">
                          <button
                            type="button"
                            aria-expanded={modelEditHostId === h.id}
                            onClick={() => setModelEditHostId((cur) => (cur === h.id ? null : h.id))}
                            className="inline-flex items-center gap-1 rounded border border-slate-700 px-2 py-1 text-[11px] text-sky-300 hover:bg-slate-800"
                          >
                            模型配置
                            {modelEditHostId === h.id ? (
                              <ChevronUp className="h-3 w-3" />
                            ) : (
                              <ChevronDown className="h-3 w-3" />
                            )}
                          </button>
                          {config.hosts.length > 1 && (
                            <button
                              onClick={async () => {
                                if (!window.confirm(`确认移除主机 ${h.label}？`)) return;
                                const res = await api.deleteHost(h.id);
                                onConfigUpdated({ ...config, hosts: res.hosts });
                              }}
                              className="p-1 text-rose-400 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          )}
                        </div>
                      </div>
                      {modelEditHostId === h.id && (
                        <HostModelEditor
                          host={h}
                          onSave={handleSaveHostModels}
                          onCancel={() => setModelEditHostId(null)}
                        />
                      )}
                    </div>
                  ))}
                </div>
                <div className="grid gap-2 sm:grid-cols-5">
                  <input
                    value={newHostLabel}
                    onChange={(e) => setNewHostLabel(e.target.value)}
                    placeholder="显示名 (如 Tokyo VPS)"
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-100"
                  />
                  <input
                    value={newHostAlias}
                    onChange={(e) => setNewHostAlias(e.target.value)}
                    placeholder="@别名 (如 tokyo)"
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100"
                  />
                  <input
                    value={newHostSsh}
                    onChange={(e) => setNewHostSsh(e.target.value)}
                    placeholder="SSH Host (如 oracle-tokyo)"
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100"
                  />
                  <input
                    value={newHostUser}
                    onChange={(e) => setNewHostUser(e.target.value)}
                    placeholder="远端用户 (如 ubuntu)"
                    className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100"
                  />
                  <div className="flex gap-1.5">
                    <select
                      value={newHostRole}
                      onChange={(e) => setNewHostRole(e.target.value as 'dev' | 'prod')}
                      className="rounded border border-slate-700 bg-slate-950 px-2 py-1.5 text-slate-200"
                    >
                      <option value="dev">开发机</option>
                      <option value="prod">生产机</option>
                    </select>
                    <button
                      disabled={!newHostLabel.trim() || !newHostSsh.trim()}
                      onClick={async () => {
                        const res = await api.upsertHost({
                          label: newHostLabel,
                          alias: newHostAlias || newHostSsh,
                          sshHost: newHostSsh,
                          user: newHostUser,
                          role: newHostRole,
                        });
                        onConfigUpdated({ ...config, hosts: res.hosts });
                        setNewHostLabel('');
                        setNewHostAlias('');
                        setNewHostSsh('');
                        onToast('已新增远端 VPS 节点', 'success');
                      }}
                      className="inline-flex flex-1 items-center justify-center gap-1 rounded bg-emerald-600 px-2 py-1.5 text-white hover:bg-emerald-500 disabled:opacity-40"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      新增
                    </button>
                  </div>
                </div>
                <div className="mt-2 flex items-center gap-1.5 text-[11px] text-slate-500">
                  <AlertTriangle className="h-3.5 w-3.5 text-amber-400" />
                  新增节点需先在本机 ~/.ssh/config 配通免密 SSH（经 Tailscale 内网）。
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

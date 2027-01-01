import React, { useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowUpCircle,
  BarChart3,
  CheckCircle2,
  Cpu,
  Download,
  Edit3,
  ExternalLink,
  Plus,
  RefreshCw,
  ShieldAlert,
  Sparkles,
  Trash2,
  Wrench,
  X,
} from 'lucide-react';
import type {
  AgentEngine,
  AgentRoleConfig,
  AuditLogRecord,
  HostConfig,
  MachineToolScanResult,
  PermissionPolicy,
  ReasoningEffort,
  ScannedToolStatus,
  UsageAnalyticsSummary,
} from '@taildeck/shared';
import { api } from '../api';

export interface AgentHubModalProps {
  open: boolean;
  initialTab?: 'tools' | 'roles' | 'analytics';
  onClose: () => void;
  hosts: HostConfig[];
  roles: AgentRoleConfig[];
  localClaudeAvailable?: boolean;
  onRolesChanged: (roles: AgentRoleConfig[]) => void;
  onToast: (msg: string, level?: 'info' | 'success' | 'error') => void;
  /** Daily spend alert threshold in USD; undefined or 0 means no budget. */
  dailyBudgetUsd?: number;
  /** Persists the budget. Receives undefined when the user clears it. */
  onUpdateDailyBudget?: (usd: number | undefined) => Promise<void>;
}

type HubTab = 'tools' | 'roles' | 'analytics';
type ToolCategory = 'all' | 'agent' | 'harness';
type RoleColor = AgentRoleConfig['color'];

interface ActionLogState {
  toolName: string;
  action: 'install' | 'upgrade';
  targetLabel: string;
  command: string;
  code: number | null;
  stdout: string;
  stderr: string;
  running: boolean;
  expanded: boolean;
}

interface RoleFormState {
  name: string;
  slug: string;
  description: string;
  engine: AgentEngine;
  hostId: string;
  model: string;
  effort: ReasoningEffort | '';
  permissionPolicy: PermissionPolicy;
  color: RoleColor;
  systemPrompt: string;
}

const EFFORT_OPTIONS: ReasoningEffort[] = ['low', 'medium', 'high', 'xhigh', 'max'];

const ROLE_COLOR_OPTIONS: Array<{ value: RoleColor; label: string; badge: string; dot: string }> = [
  { value: 'sky', label: '天蓝', badge: 'border-sky-500/40 bg-sky-500/15 text-sky-300', dot: 'bg-sky-400' },
  { value: 'emerald', label: '翠绿', badge: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300', dot: 'bg-emerald-400' },
  { value: 'amber', label: '琥珀', badge: 'border-amber-500/40 bg-amber-500/15 text-amber-300', dot: 'bg-amber-400' },
  { value: 'violet', label: '紫罗兰', badge: 'border-violet-500/40 bg-violet-500/15 text-violet-300', dot: 'bg-violet-400' },
  { value: 'rose', label: '玫红', badge: 'border-rose-500/40 bg-rose-500/15 text-rose-300', dot: 'bg-rose-400' },
];

function roleColorClasses(color: RoleColor): { badge: string; dot: string } {
  return ROLE_COLOR_OPTIONS.find((c) => c.value === color) ?? ROLE_COLOR_OPTIONS[0];
}

const PERMISSION_OPTIONS: Array<{ value: PermissionPolicy; label: string }> = [
  { value: 'acceptEdits', label: '自动接受编辑 (acceptEdits)' },
  { value: 'host-approve', label: '主机审批 (host-approve)' },
  { value: 'default', label: '默认确认 (default)' },
  { value: 'bypass', label: '跳过确认 (bypass)' },
];

function permissionLabel(policy: PermissionPolicy): string {
  return PERMISSION_OPTIONS.find((p) => p.value === policy)?.label ?? policy;
}

const ENGINE_OPTIONS: Array<{ value: AgentEngine; label: string }> = [
  { value: 'claude', label: 'Claude Code' },
  { value: 'codex', label: 'Codex' },
  { value: 'local-claude', label: '本机 Claude (local-claude)' },
];

function engineLabel(engine: string): string {
  return ENGINE_OPTIONS.find((e) => e.value === engine)?.label ?? engine;
}

const RISK_LABEL: Record<AuditLogRecord['riskLevel'], string> = {
  low: '低',
  medium: '中',
  high: '高',
  critical: '严重',
};

const RISK_BADGE: Record<AuditLogRecord['riskLevel'], string> = {
  low: 'border-slate-600/60 bg-slate-700/40 text-slate-300',
  medium: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  high: 'border-orange-500/40 bg-rose-500/15 text-rose-300',
  critical: 'border-red-500/50 bg-red-500/25 text-red-300',
};

const DECISION_LABEL: Record<AuditLogRecord['decision'], string> = {
  auto_approved: '自动批准',
  user_approved: '用户批准',
  user_denied: '用户拒绝',
  blocked: '已拦截',
};

const DECISION_BADGE: Record<AuditLogRecord['decision'], string> = {
  auto_approved: 'border-emerald-500/40 bg-emerald-500/15 text-emerald-300',
  user_approved: 'border-sky-500/40 bg-sky-500/15 text-sky-300',
  user_denied: 'border-amber-500/40 bg-amber-500/15 text-amber-300',
  blocked: 'border-rose-500/50 bg-rose-500/20 text-rose-300',
};

function detectPlatformKey(osName?: string): 'linux' | 'darwin' | 'win32' {
  const os = (osName || '').toLowerCase();
  if (os.startsWith('darwin') || os.includes('mac')) return 'darwin';
  if (os.startsWith('win') || os.includes('windows')) return 'win32';
  if (os) return 'linux';
  if (typeof navigator !== 'undefined') {
    const p = navigator.platform.toLowerCase();
    if (p.includes('mac')) return 'darwin';
    if (p.includes('win')) return 'win32';
  }
  return 'linux';
}

function previewCommand(tool: ScannedToolStatus['item'], action: 'install' | 'upgrade', osName?: string): string {
  const key = detectPlatformKey(osName);
  return action === 'upgrade' ? tool.upgradeCommands[key] : tool.installCommands[key];
}

function formatTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(1)}K`;
  return String(n);
}

function formatCost(usd: number): string {
  if (!Number.isFinite(usd)) return '$0.00';
  return `$${usd.toFixed(usd > 0 && usd < 1 ? 4 : 2)}`;
}

function localDateKey(d = new Date()): string {
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

type DayUsage = NonNullable<UsageAnalyticsSummary['byDay']>[number];

/** Seven consecutive days ending today, with zero rows for days the server omitted. */
function buildLast7Days(rows: DayUsage[]): DayUsage[] {
  const byDate = new Map<string, DayUsage>();
  for (const row of rows) {
    const key = row.date.slice(0, 10);
    if (/^\d{4}-\d{2}-\d{2}$/.test(key)) byDate.set(key, row);
  }
  // The server may be in a timezone that is already on the next day.
  const end = [localDateKey(), ...byDate.keys()].sort().at(-1) ?? localDateKey();
  const [y, m, d] = end.split('-').map(Number);
  return Array.from({ length: 7 }, (_, i) => {
    const date = new Date(Date.UTC(y, m - 1, d - 6 + i)).toISOString().slice(0, 10);
    const row = byDate.get(date);
    return { date, turns: row?.turns ?? 0, costUsd: row?.costUsd ?? 0, tokens: row?.tokens ?? 0 };
  });
}

function formatBarCost(usd: number): string {
  if (usd <= 0) return '';
  if (usd < 0.01) return '<.01';
  return usd >= 100 ? usd.toFixed(0) : usd.toFixed(2);
}

function budgetTone(pct: number): { bar: string; text: string; card: string } {
  if (pct >= 95) return { bar: 'bg-rose-500', text: 'text-rose-300', card: 'border-rose-500/50 bg-rose-500/10' };
  if (pct >= 70) return { bar: 'bg-amber-400', text: 'text-amber-300', card: 'border-amber-500/40 bg-[#111827]' };
  return { bar: 'bg-emerald-500', text: 'text-emerald-300', card: 'border-slate-800 bg-[#111827]' };
}

function formatDuration(ms: number): string {
  if (!Number.isFinite(ms) || ms <= 0) return '0.0s';
  return `${(ms / 1000).toFixed(1)}s`;
}

function formatTime(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return iso;
  return d.toLocaleString('zh-CN', {
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    second: '2-digit',
    hour12: false,
  });
}

function makeEmptyRoleForm(hosts: HostConfig[]): RoleFormState {
  return {
    name: '',
    slug: '',
    description: '',
    engine: 'claude',
    hostId: hosts[0]?.id ?? 'local',
    model: '',
    effort: '',
    permissionPolicy: 'acceptEdits',
    color: 'sky',
    systemPrompt: '',
  };
}

export const AgentHubModal: React.FC<AgentHubModalProps> = ({
  open,
  initialTab,
  onClose,
  hosts,
  roles,
  localClaudeAvailable,
  onRolesChanged,
  onToast,
  dailyBudgetUsd,
  onUpdateDailyBudget,
}) => {
  const [activeTab, setActiveTab] = useState<HubTab>(initialTab ?? 'tools');

  // --- Tools tab state ---
  const [target, setTarget] = useState<string>('local');
  const [scanResult, setScanResult] = useState<MachineToolScanResult | null>(null);
  const [scanning, setScanning] = useState<'scan' | 'update' | null>(null);
  const [category, setCategory] = useState<ToolCategory>('all');
  const [actionBusy, setActionBusy] = useState<string | null>(null);
  const [actionLog, setActionLog] = useState<ActionLogState | null>(null);
  const scanSeq = useRef(0);

  // --- Roles tab state ---
  const [roleForm, setRoleForm] = useState<RoleFormState>(() => makeEmptyRoleForm(hosts));
  const [editingRoleId, setEditingRoleId] = useState<string | null>(null);
  const [showRoleForm, setShowRoleForm] = useState(false);
  const [roleSaving, setRoleSaving] = useState(false);

  // --- Analytics tab state ---
  const [analytics, setAnalytics] = useState<UsageAnalyticsSummary | null>(null);
  const [auditLogs, setAuditLogs] = useState<AuditLogRecord[]>([]);
  const [analyticsLoading, setAnalyticsLoading] = useState(false);
  const analyticsSeq = useRef(0);
  const [budgetEditing, setBudgetEditing] = useState(false);
  const [budgetDraft, setBudgetDraft] = useState('');
  const [budgetSaving, setBudgetSaving] = useState(false);

  const activeHost = hosts.find((h) => h.id === target);
  const targetLabel = target === 'local' ? '本机' : activeHost ? activeHost.label : target;

  function hostLabel(hostId: string): string {
    if (hostId === 'local') return '本机';
    return hosts.find((h) => h.id === hostId)?.label ?? hostId;
  }

  async function performScan(checkUpdates: boolean): Promise<void> {
    const seq = ++scanSeq.current;
    setScanning(checkUpdates ? 'update' : 'scan');
    try {
      const res = await api.scanTools(target, checkUpdates);
      if (seq !== scanSeq.current) return;
      const result = res.result ?? res.results?.[0] ?? null;
      setScanResult(result);
      if (result?.error) {
        onToast(`扫描「${targetLabel}」失败：${result.error}`, 'error');
      }
    } catch (err) {
      if (seq !== scanSeq.current) return;
      setScanResult(null);
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (seq === scanSeq.current) setScanning(null);
    }
  }

  async function loadAnalytics(): Promise<void> {
    const seq = ++analyticsSeq.current;
    setAnalyticsLoading(true);
    try {
      const [usageRes, auditRes] = await Promise.all([api.getUsageAnalytics(), api.listAuditLogs(80)]);
      if (seq !== analyticsSeq.current) return;
      setAnalytics(usageRes.analytics);
      setAuditLogs(auditRes.logs);
    } catch (err) {
      if (seq !== analyticsSeq.current) return;
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      if (seq === analyticsSeq.current) setAnalyticsLoading(false);
    }
  }

  useEffect(() => {
    if (open) setActiveTab(initialTab ?? 'tools');
  }, [open, initialTab]);

  useEffect(() => {
    if (!open || activeTab !== 'tools') return;
    void performScan(false);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTab, target]);

  useEffect(() => {
    if (!open || activeTab !== 'analytics') return;
    void loadAnalytics();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, activeTab]);

  if (!open) return null;

  const tools = scanResult?.tools ?? [];
  const filteredTools = tools.filter((t) => category === 'all' || t.item.kind === category);
  const installedCount = tools.filter((t) => t.installed).length;
  const updatableCount = tools.filter((t) => t.updateAvailable).length;

  function handleTargetChange(next: string) {
    if (next === target) return;
    setTarget(next);
    setScanResult(null);
    setActionLog(null);
  }

  async function handleToolAction(tool: ScannedToolStatus, action: 'install' | 'upgrade') {
    if (actionBusy) return;
    const command = previewCommand(tool.item, action, scanResult?.os);
    const verb = action === 'install' ? '安装' : '升级';
    if (!window.confirm(`确认在「${targetLabel}」${verb} ${tool.item.name}？\n\n将执行命令：\n${command}`)) {
      return;
    }
    setActionBusy(tool.item.id);
    setActionLog({
      toolName: tool.item.name,
      action,
      targetLabel,
      command,
      code: null,
      stdout: '',
      stderr: '',
      running: true,
      expanded: true,
    });
    try {
      const res = await api.runToolAction({ targetId: target, toolId: tool.item.id, action });
      setActionLog({
        toolName: tool.item.name,
        action,
        targetLabel,
        command: res.command || command,
        code: res.code,
        stdout: res.stdout,
        stderr: res.stderr,
        running: false,
        expanded: true,
      });
      if (res.code === 0) {
        onToast(`${tool.item.name} ${verb}成功`, 'success');
      } else {
        onToast(`${tool.item.name} ${verb}结束（退出码 ${res.code ?? '未知'}）`, 'error');
      }
      await performScan(false);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setActionLog((prev) =>
        prev ? { ...prev, running: false, stderr: prev.stderr ? `${prev.stderr}\n${msg}` : msg } : prev
      );
      onToast(msg, 'error');
    } finally {
      setActionBusy(null);
    }
  }

  function startCreateRole() {
    setEditingRoleId(null);
    setRoleForm(makeEmptyRoleForm(hosts));
    setShowRoleForm(true);
  }

  function startEditRole(role: AgentRoleConfig) {
    setEditingRoleId(role.id);
    setRoleForm({
      name: role.name,
      slug: role.slug,
      description: role.description,
      engine: role.engine,
      hostId: role.engine === 'local-claude' ? 'local' : role.hostId,
      model: role.model ?? '',
      effort: role.effort ?? '',
      permissionPolicy: role.permissionPolicy,
      color: role.color,
      systemPrompt: role.systemPrompt,
    });
    setShowRoleForm(true);
  }

  function cancelRoleForm() {
    setEditingRoleId(null);
    setRoleForm(makeEmptyRoleForm(hosts));
    setShowRoleForm(false);
  }

  async function handleSaveRole() {
    const name = roleForm.name.trim();
    const slug = roleForm.slug.trim().toLowerCase();
    const systemPrompt = roleForm.systemPrompt.trim();
    if (!name || !slug || !systemPrompt) {
      onToast('请填写角色名称、代号与系统提示词', 'error');
      return;
    }
    if (!/^[a-z0-9_-]+$/.test(slug)) {
      onToast('角色代号仅允许小写字母、数字、下划线和连字符', 'error');
      return;
    }
    setRoleSaving(true);
    try {
      const res = await api.upsertRole({
        ...(editingRoleId ? { id: editingRoleId } : {}),
        name,
        slug,
        description: roleForm.description.trim(),
        engine: roleForm.engine,
        hostId: roleForm.engine === 'local-claude' ? 'local' : roleForm.hostId,
        model: roleForm.model.trim() || undefined,
        effort: roleForm.effort || undefined,
        permissionPolicy: roleForm.permissionPolicy,
        color: roleForm.color,
        systemPrompt,
      });
      onRolesChanged(res.roles);
      onToast(editingRoleId ? `已更新角色 @${slug}` : `已创建角色 @${slug}`, 'success');
      cancelRoleForm();
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setRoleSaving(false);
    }
  }

  async function handleDeleteRole(role: AgentRoleConfig) {
    if (!window.confirm(`确认删除角色 @${role.slug}（${role.name}）？`)) return;
    try {
      const res = await api.deleteRole(role.id);
      onRolesChanged(res.roles);
      if (editingRoleId === role.id) cancelRoleForm();
      onToast(`已删除角色 @${role.slug}`, 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    }
  }

  function startEditBudget() {
    setBudgetDraft(dailyBudgetUsd ? String(dailyBudgetUsd) : '');
    setBudgetEditing(true);
  }

  async function handleSaveBudget() {
    if (!onUpdateDailyBudget || budgetSaving) return;
    const raw = budgetDraft.trim();
    const value = raw === '' ? 0 : Number(raw);
    if (!Number.isFinite(value) || value < 0) {
      onToast('请输入有效的预算金额（美元），留空或 0 表示清除', 'error');
      return;
    }
    setBudgetSaving(true);
    try {
      await onUpdateDailyBudget(value > 0 ? value : undefined);
      setBudgetEditing(false);
      onToast(value > 0 ? `每日预算已设为 ${formatCost(value)}` : '已清除每日预算', 'success');
    } catch (err) {
      onToast(err instanceof Error ? err.message : String(err), 'error');
    } finally {
      setBudgetSaving(false);
    }
  }

  const budget = dailyBudgetUsd && dailyBudgetUsd > 0 ? dailyBudgetUsd : undefined;
  const todayCost =
    analytics?.todayCostUsd ?? analytics?.byDay?.find((r) => r.date.slice(0, 10) === localDateKey())?.costUsd;
  const budgetPct = budget !== undefined && todayCost !== undefined ? (todayCost / budget) * 100 : undefined;
  const tone = budgetTone(budgetPct ?? 0);

  // Some engines report tokens but no price; fall back to token share when nothing has a cost.
  const modelRows = analytics?.byModel ?? [];
  const modelCostTotal = modelRows.reduce((sum, r) => sum + r.costUsd, 0);
  const modelTokenTotal = modelRows.reduce((sum, r) => sum + r.tokens, 0);
  const modelShareByCost = modelCostTotal > 0;
  const modelStats = modelRows
    .map((row) => ({
      ...row,
      share: modelShareByCost
        ? (row.costUsd / modelCostTotal) * 100
        : modelTokenTotal > 0
          ? (row.tokens / modelTokenTotal) * 100
          : 0,
    }))
    .sort((a, b) => b.share - a.share || b.tokens - a.tokens);

  const dayStats = analytics?.byDay ? buildLast7Days(analytics.byDay) : [];
  const maxDayCost = Math.max(0, ...dayStats.map((r) => r.costUsd));
  const weekCost = dayStats.reduce((sum, r) => sum + r.costUsd, 0);

  const totalTokens = analytics
    ? analytics.totalInputTokens + analytics.totalCachedTokens + analytics.totalOutputTokens
    : 0;
  const roleHostSelectDisabled = roleForm.engine === 'local-claude';

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="flex max-h-[90vh] w-full max-w-6xl flex-col overflow-hidden rounded-xl border border-slate-800 bg-[#0d121c] shadow-2xl">
        {/* Header */}
        <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-800 px-4 py-3">
          <div className="flex flex-wrap items-center gap-3">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 text-sky-400" />
              <span className="text-sm font-semibold text-slate-100">Agent Hub 中心</span>
            </div>
            <div className="flex rounded-lg border border-slate-800 bg-[#111827] p-0.5 text-xs">
              <button
                type="button"
                onClick={() => setActiveTab('tools')}
                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                  activeTab === 'tools' ? 'bg-sky-500 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Wrench className="h-3.5 w-3.5" />
                Agent & Harness
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('roles')}
                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                  activeTab === 'roles' ? 'bg-sky-500 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <Sparkles className="h-3.5 w-3.5" />
                自定义角色
              </button>
              <button
                type="button"
                onClick={() => setActiveTab('analytics')}
                className={`inline-flex items-center gap-1.5 rounded px-2.5 py-1 transition ${
                  activeTab === 'analytics' ? 'bg-sky-500 text-white' : 'text-slate-400 hover:text-slate-200'
                }`}
              >
                <BarChart3 className="h-3.5 w-3.5" />
                用量与审计
              </button>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            className="rounded p-1 text-slate-400 transition hover:bg-slate-800 hover:text-white"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="min-h-0 flex-1 overflow-y-auto p-4 text-xs">
          {/* ============================ TOOLS TAB ============================ */}
          {activeTab === 'tools' && (
            <div className="space-y-4">
              {/* Target selector + actions */}
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div className="flex flex-wrap items-center gap-1.5">
                  <span className="mr-1 inline-flex items-center gap-1 text-slate-400">
                    <Cpu className="h-3.5 w-3.5 text-sky-400" />
                    目标主机
                  </span>
                  <button
                    type="button"
                    onClick={() => handleTargetChange('local')}
                    className={`rounded-md border px-2.5 py-1 transition ${
                      target === 'local'
                        ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                        : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-slate-600'
                    }`}
                  >
                    本机
                  </button>
                  {hosts.map((host) => (
                    <button
                      key={host.id}
                      type="button"
                      onClick={() => handleTargetChange(host.id)}
                      className={`rounded-md border px-2.5 py-1 transition ${
                        target === host.id
                          ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                          : 'border-slate-700 bg-[#111827] text-slate-300 hover:border-slate-600'
                      }`}
                    >
                      {host.label}
                      <span className="ml-1 font-mono text-[10px] opacity-60">@{host.alias}</span>
                    </button>
                  ))}
                </div>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    disabled={scanning !== null || actionBusy !== null}
                    onClick={() => void performScan(false)}
                    className="inline-flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1.5 font-medium text-white transition hover:bg-sky-500 disabled:opacity-50"
                  >
                    <RefreshCw className={`h-3.5 w-3.5 ${scanning === 'scan' ? 'animate-spin' : ''}`} />
                    扫描已安装
                  </button>
                  <button
                    type="button"
                    disabled={scanning !== null || actionBusy !== null}
                    onClick={() => void performScan(true)}
                    className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#111827] px-3 py-1.5 font-medium text-slate-200 transition hover:border-sky-500/50 hover:text-sky-200 disabled:opacity-50"
                  >
                    <Download className={`h-3.5 w-3.5 ${scanning === 'update' ? 'animate-pulse' : ''}`} />
                    检查最新版本
                  </button>
                </div>
              </div>

              {/* Summary + category chips */}
              <div className="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-slate-800 bg-[#111827] px-3.5 py-2.5">
                <div className="flex flex-wrap items-center gap-x-4 gap-y-1 text-slate-300">
                  <span>
                    系统：<span className="font-mono text-slate-100">{scanResult ? `${scanResult.os} / ${scanResult.arch}` : '—'}</span>
                  </span>
                  <span>
                    已安装：<span className="font-semibold text-emerald-400">{installedCount}</span>
                    <span className="text-slate-500"> / {tools.length}</span>
                  </span>
                  <span>
                    可升级：<span className="font-semibold text-amber-400">{updatableCount}</span>
                  </span>
                  {scanning !== null && (
                    <span className="text-sky-300">{scanning === 'update' ? '正在检查最新版本…' : '正在扫描…'}</span>
                  )}
                </div>
                <div className="flex items-center gap-1.5">
                  {(
                    [
                      { value: 'all', label: '全部' },
                      { value: 'agent', label: 'AI Agents' },
                      { value: 'harness', label: 'Harnesses' },
                    ] as Array<{ value: ToolCategory; label: string }>
                  ).map((chip) => (
                    <button
                      key={chip.value}
                      type="button"
                      onClick={() => setCategory(chip.value)}
                      className={`rounded-full border px-2.5 py-1 text-[11px] transition ${
                        category === chip.value
                          ? 'border-sky-500/60 bg-sky-500/20 text-sky-200'
                          : 'border-slate-700 bg-slate-900 text-slate-400 hover:text-slate-200'
                      }`}
                    >
                      {chip.label}
                    </button>
                  ))}
                </div>
              </div>

              {scanResult?.error && (
                <div className="flex items-center gap-2 rounded-lg border border-rose-500/40 bg-rose-500/10 px-3 py-2 text-rose-300">
                  <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                  <span>{scanResult.error}</span>
                </div>
              )}

              {/* Tool cards */}
              {filteredTools.length === 0 ? (
                <div className="rounded-xl border border-slate-800 bg-[#111827] px-4 py-8 text-center text-slate-500">
                  {scanning !== null ? '正在扫描工具…' : '未找到匹配的工具，请尝试重新扫描。'}
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  {filteredTools.map((tool) => {
                    const item = tool.item;
                    const colorSet = roleColorClasses(
                      item.kind === 'agent' ? 'sky' : 'violet'
                    );
                    const busy = actionBusy === item.id;
                    return (
                      <div
                        key={item.id}
                        className="flex flex-col rounded-xl border border-slate-800 bg-[#111827] p-3.5"
                      >
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-1.5">
                              <span className="text-sm font-semibold text-slate-100">{item.name}</span>
                              <span className={`rounded border px-1.5 py-0.5 text-[10px] ${colorSet.badge}`}>
                                {item.kind === 'agent' ? 'AI Agent' : 'Harness'}
                              </span>
                              <span className="text-[10px] text-slate-400">{item.vendor}</span>
                            </div>
                            <div className="mt-1 text-[11px] leading-relaxed text-slate-400">{item.description}</div>
                          </div>
                          <div className="flex shrink-0 flex-col items-end gap-1">
                            {tool.installed ? (
                              <span className="inline-flex items-center gap-1 rounded border border-emerald-500/40 bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
                                <CheckCircle2 className="h-3 w-3" />
                                已安装
                              </span>
                            ) : (
                              <span className="rounded border border-slate-700 bg-slate-800/80 px-1.5 py-0.5 text-[10px] text-slate-400">
                                未安装
                              </span>
                            )}
                            {tool.updateAvailable && (
                              <span className="inline-flex items-center gap-1 rounded border border-amber-500/50 bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-medium text-amber-300">
                                <ArrowUpCircle className="h-3 w-3" />
                                可升级
                              </span>
                            )}
                            {tool.authConfigured !== undefined && (
                              <span
                                className={`rounded border px-1.5 py-0.5 text-[10px] ${
                                  tool.authConfigured
                                    ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-300'
                                    : 'border-amber-500/40 bg-amber-500/10 text-amber-300'
                                }`}
                              >
                                {tool.authConfigured ? '已配置凭据' : '未配置'}
                              </span>
                            )}
                          </div>
                        </div>

                        <div className="mt-2 space-y-1 rounded-lg border border-slate-800/80 bg-[#0b101b] p-2 font-mono text-[10px] text-slate-400">
                          {tool.binaryPath && (
                            <div className="truncate" title={tool.binaryPath}>
                              路径：<span className="text-slate-200">{tool.binaryPath}</span>
                            </div>
                          )}
                          <div>
                            已装版本：<span className="text-slate-200">{tool.installedVersion || '—'}</span>
                            {tool.latestVersion && (
                              <>
                                {' '}· 最新版本：<span className={tool.updateAvailable ? 'text-amber-300' : 'text-emerald-300'}>{tool.latestVersion}</span>
                              </>
                            )}
                          </div>
                          {tool.note && <div className="text-slate-500">{tool.note}</div>}
                        </div>

                        <div className="mt-3 flex items-center justify-between gap-2 border-t border-slate-800/80 pt-2.5">
                          {item.homepage ? (
                            <a
                              href={item.homepage}
                              target="_blank"
                              rel="noreferrer"
                              className="inline-flex items-center gap-1 text-[11px] text-sky-400 hover:text-sky-300"
                            >
                              <ExternalLink className="h-3 w-3" />
                              官网
                            </a>
                          ) : (
                            <span />
                          )}
                          {tool.installed ? (
                            <button
                              type="button"
                              disabled={actionBusy !== null || scanning !== null}
                              onClick={() => void handleToolAction(tool, 'upgrade')}
                              className={`inline-flex items-center gap-1 rounded px-2.5 py-1 text-[11px] font-medium transition disabled:opacity-50 ${
                                tool.updateAvailable
                                  ? 'bg-amber-500/90 text-slate-950 hover:bg-amber-400'
                                  : 'border border-slate-700 bg-slate-800 text-slate-200 hover:bg-slate-700'
                              }`}
                            >
                              <ArrowUpCircle className="h-3.5 w-3.5" />
                              {busy ? '执行中…' : '升级'}
                            </button>
                          ) : (
                            <button
                              type="button"
                              disabled={actionBusy !== null || scanning !== null}
                              onClick={() => void handleToolAction(tool, 'install')}
                              className="inline-flex items-center gap-1 rounded bg-emerald-600 px-2.5 py-1 text-[11px] font-medium text-white transition hover:bg-emerald-500 disabled:opacity-50"
                            >
                              <Download className="h-3.5 w-3.5" />
                              {busy ? '执行中…' : '安装'}
                            </button>
                          )}
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}

              {/* Command output log */}
              {actionLog && (
                <div className="rounded-xl border border-slate-800 bg-[#080c14]">
                  <button
                    type="button"
                    onClick={() => setActionLog((prev) => (prev ? { ...prev, expanded: !prev.expanded } : prev))}
                    className="flex w-full items-center justify-between gap-2 px-3 py-2 text-left"
                  >
                    <span className="inline-flex items-center gap-2 text-[11px] text-slate-300">
                      {actionLog.running ? (
                        <RefreshCw className="h-3.5 w-3.5 animate-spin text-sky-400" />
                      ) : actionLog.code === 0 ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-emerald-400" />
                      ) : (
                        <AlertTriangle className="h-3.5 w-3.5 text-rose-400" />
                      )}
                      命令输出 · [{actionLog.targetLabel}] {actionLog.toolName}{' '}
                      {actionLog.action === 'install' ? '安装' : '升级'}
                      {actionLog.running
                        ? ' · 执行中…'
                        : ` · 退出码 ${actionLog.code ?? '未知'}`}
                    </span>
                    <span className="text-[10px] text-slate-500">{actionLog.expanded ? '收起' : '展开'}</span>
                  </button>
                  {actionLog.expanded && (
                    <div className="border-t border-slate-800 px-3 py-2">
                      <pre className="max-h-56 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-slate-200">
                        {`$ ${actionLog.command}\n${actionLog.stdout}${actionLog.stderr ? `${actionLog.stdout ? '\n' : ''}--- stderr ---\n${actionLog.stderr}` : ''}${actionLog.running ? '\n…' : ''}`}
                      </pre>
                    </div>
                  )}
                </div>
              )}
            </div>
          )}

          {/* ============================ ROLES TAB ============================ */}
          {activeTab === 'roles' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-start justify-between gap-3 rounded-xl border border-slate-800 bg-[#111827] px-3.5 py-3">
                <div className="max-w-3xl space-y-1 text-[11px] leading-relaxed text-slate-400">
                  <div className="text-sm font-semibold text-slate-100">完全自定义专属 Agent 角色</div>
                  <div>
                    你可自由定义角色代号、系统提示词、引擎、目标主机与权限策略。在聊天框中输入{' '}
                    <code className="rounded bg-slate-800 px-1 py-0.5 font-mono text-sky-300">@&lt;slug&gt;</code>{' '}
                    即可召唤对应角色，也可在 Mission Control 流水线中编排组合多个角色协作完成任务。
                  </div>
                  {localClaudeAvailable === false && (
                    <div className="inline-flex items-center gap-1 text-amber-300">
                      <AlertTriangle className="h-3 w-3" />
                      尚未检测到本机 Claude（local-claude 引擎可能不可用）。
                    </div>
                  )}
                </div>
                <button
                  type="button"
                  onClick={startCreateRole}
                  className="inline-flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1.5 font-medium text-white transition hover:bg-sky-500"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建角色
                </button>
              </div>

              {/* Create / Edit form */}
              {showRoleForm && (
                <div className="rounded-xl border border-sky-500/30 bg-[#111827] p-3.5">
                  <div className="mb-3 flex items-center justify-between">
                    <div className="flex items-center gap-2 text-sm font-semibold text-slate-100">
                      <Edit3 className="h-4 w-4 text-sky-400" />
                      {editingRoleId ? `编辑角色 @${roleForm.slug || '...'}` : '创建新角色'}
                    </div>
                  </div>
                  <div className="grid gap-3 md:grid-cols-2">
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">名称</span>
                      <input
                        value={roleForm.name}
                        onChange={(e) => setRoleForm((f) => ({ ...f, name: e.target.value }))}
                        placeholder="例如：代码审查员"
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">
                        角色代号（小写字母 / 数字 / _ / -，聊天中用 @slug 召唤）
                      </span>
                      <input
                        value={roleForm.slug}
                        onChange={(e) =>
                          setRoleForm((f) => ({
                            ...f,
                            slug: e.target.value.toLowerCase().replace(/[^a-z0-9_-]/g, ''),
                          }))
                        }
                        placeholder="例如：reviewer"
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-sky-500"
                      />
                    </label>
                    <label className="space-y-1 md:col-span-2">
                      <span className="block text-[11px] text-slate-400">简介</span>
                      <input
                        value={roleForm.description}
                        onChange={(e) => setRoleForm((f) => ({ ...f, description: e.target.value }))}
                        placeholder="一句话说明该角色的职责"
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">引擎</span>
                      <select
                        value={roleForm.engine}
                        onChange={(e) => {
                          const engine = e.target.value as AgentEngine;
                          setRoleForm((f) => ({
                            ...f,
                            engine,
                            // Model names are engine-specific; a stale one would fail at launch.
                            model: engine === f.engine ? f.model : '',
                            hostId:
                              engine === 'local-claude'
                                ? 'local'
                                : f.hostId === 'local' && hosts.length > 0
                                  ? hosts[0].id
                                  : f.hostId,
                          }));
                        }}
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                      >
                        {ENGINE_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">目标主机</span>
                      {roleHostSelectDisabled || hosts.length === 0 ? (
                        <select
                          disabled
                          value="local"
                          className="w-full rounded border border-slate-800 bg-slate-900 px-2.5 py-1.5 text-slate-400"
                        >
                          <option value="local">本机</option>
                        </select>
                      ) : (
                        <select
                          value={roleForm.hostId === 'local' ? hosts[0].id : roleForm.hostId}
                          onChange={(e) => setRoleForm((f) => ({ ...f, hostId: e.target.value }))}
                          className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                        >
                          {hosts.map((h) => (
                            <option key={h.id} value={h.id}>
                              {h.label} (@{h.alias})
                            </option>
                          ))}
                        </select>
                      )}
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">指定模型 (model，可选)</span>
                      <input
                        value={roleForm.model}
                        onChange={(e) => setRoleForm((f) => ({ ...f, model: e.target.value }))}
                        placeholder="claude-opus-5-6 / gpt-6.3-astra，留空继承主机默认"
                        autoCapitalize="none"
                        autoCorrect="off"
                        spellCheck={false}
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-sky-500"
                      />
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">思考强度 (effort)</span>
                      <select
                        value={roleForm.effort}
                        onChange={(e) =>
                          setRoleForm((f) => ({ ...f, effort: e.target.value as ReasoningEffort | '' }))
                        }
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                      >
                        <option value="">继承默认</option>
                        {EFFORT_OPTIONS.map((level) => (
                          <option key={level} value={level}>
                            {level}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">权限策略</span>
                      <select
                        value={roleForm.permissionPolicy}
                        onChange={(e) =>
                          setRoleForm((f) => ({ ...f, permissionPolicy: e.target.value as PermissionPolicy }))
                        }
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                      >
                        {PERMISSION_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label}
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1">
                      <span className="block text-[11px] text-slate-400">主题色</span>
                      <select
                        value={roleForm.color}
                        onChange={(e) => setRoleForm((f) => ({ ...f, color: e.target.value as RoleColor }))}
                        className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-100 outline-none focus:border-sky-500"
                      >
                        {ROLE_COLOR_OPTIONS.map((opt) => (
                          <option key={opt.value} value={opt.value}>
                            {opt.label} ({opt.value})
                          </option>
                        ))}
                      </select>
                    </label>
                    <label className="space-y-1 md:col-span-2">
                      <span className="block text-[11px] text-slate-400">系统提示词 (systemPrompt)</span>
                      <textarea
                        value={roleForm.systemPrompt}
                        onChange={(e) => setRoleForm((f) => ({ ...f, systemPrompt: e.target.value }))}
                        rows={5}
                        placeholder="描述该角色的身份、工作方式、约束与输出要求…"
                        className="w-full resize-y rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 font-mono text-slate-100 outline-none focus:border-sky-500"
                      />
                    </label>
                  </div>
                  <div className="mt-3 flex items-center justify-end gap-2">
                    <button
                      type="button"
                      onClick={cancelRoleForm}
                      className="rounded border border-slate-700 bg-slate-900 px-3 py-1.5 text-slate-300 transition hover:bg-slate-800"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={roleSaving}
                      onClick={() => void handleSaveRole()}
                      className="inline-flex items-center gap-1.5 rounded bg-sky-600 px-3 py-1.5 font-medium text-white transition hover:bg-sky-500 disabled:opacity-50"
                    >
                      <CheckCircle2 className="h-3.5 w-3.5" />
                      {roleSaving ? '保存中…' : editingRoleId ? '保存修改' : '创建角色'}
                    </button>
                  </div>
                </div>
              )}

              {/* Role cards */}
              {roles.length === 0 ? (
                <div className="rounded-xl border border-slate-800 bg-[#111827] px-4 py-8 text-center text-slate-500">
                  还没有自定义角色，点击右上角「新建角色」开始定义。
                </div>
              ) : (
                <div className="grid gap-3 md:grid-cols-2">
                  {roles.map((role) => {
                    const colorSet = roleColorClasses(role.color);
                    return (
                      <div key={role.id} className="flex flex-col rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                        <div className="flex items-start justify-between gap-2">
                          <div className="min-w-0">
                            <div className="flex flex-wrap items-center gap-2">
                              <span className={`inline-flex items-center gap-1 rounded border px-1.5 py-0.5 font-mono text-[11px] ${colorSet.badge}`}>
                                <span className={`h-1.5 w-1.5 rounded-full ${colorSet.dot}`} />
                                @{role.slug}
                              </span>
                              <span className="text-sm font-semibold text-slate-100">{role.name}</span>
                            </div>
                            <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-[10px] text-slate-400">
                              <span>
                                主机：<span className="text-slate-200">{hostLabel(role.hostId)}</span>
                              </span>
                              <span>·</span>
                              <span>
                                引擎：<span className="text-slate-200">{engineLabel(role.engine)}</span>
                              </span>
                              <span>·</span>
                              <span>
                                权限：<span className="text-slate-200">{permissionLabel(role.permissionPolicy)}</span>
                              </span>
                            </div>
                            <div className="mt-1.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                              <span
                                className={`max-w-full break-all rounded border px-1.5 py-0.5 ${
                                  role.model
                                    ? 'border-sky-500/35 bg-sky-500/10 text-sky-300'
                                    : 'border-slate-700 bg-slate-800/60 text-slate-400'
                                }`}
                              >
                                model: {role.model || '继承默认'}
                              </span>
                              <span
                                className={`rounded border px-1.5 py-0.5 ${
                                  role.effort
                                    ? 'border-violet-500/35 bg-violet-500/10 text-violet-300'
                                    : 'border-slate-700 bg-slate-800/60 text-slate-400'
                                }`}
                              >
                                effort: {role.effort || '继承默认'}
                              </span>
                            </div>
                          </div>
                          <div className="flex shrink-0 items-center gap-1">
                            <button
                              type="button"
                              onClick={() => startEditRole(role)}
                              title="编辑角色"
                              className="rounded p-1.5 text-slate-400 transition hover:bg-slate-800 hover:text-sky-300"
                            >
                              <Edit3 className="h-3.5 w-3.5" />
                            </button>
                            <button
                              type="button"
                              onClick={() => void handleDeleteRole(role)}
                              title="删除角色"
                              className="rounded p-1.5 text-slate-400 transition hover:bg-rose-500/20 hover:text-rose-300"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        </div>
                        {role.description && (
                          <div className="mt-2 text-[11px] leading-relaxed text-slate-300">{role.description}</div>
                        )}
                        <div className="mt-2 rounded-lg border border-slate-800/80 bg-[#0b101b] p-2">
                          <div className="mb-1 text-[10px] uppercase tracking-wide text-slate-500">系统提示词预览</div>
                          <div className="line-clamp-3 whitespace-pre-wrap font-mono text-[10px] leading-relaxed text-slate-400">
                            {role.systemPrompt}
                          </div>
                        </div>
                      </div>
                    );
                  })}
                </div>
              )}
            </div>
          )}

          {/* ============================ ANALYTICS TAB ============================ */}
          {activeTab === 'analytics' && (
            <div className="space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="text-[11px] text-slate-400">
                  统计所有 Agent 对话的轮次、Token、费用与耗时，并查看安全策略审计记录。
                </div>
                <button
                  type="button"
                  disabled={analyticsLoading}
                  onClick={() => void loadAnalytics()}
                  className="inline-flex items-center gap-1.5 rounded border border-slate-700 bg-[#111827] px-3 py-1.5 text-slate-200 transition hover:border-sky-500/50 hover:text-sky-200 disabled:opacity-50"
                >
                  <RefreshCw className={`h-3.5 w-3.5 ${analyticsLoading ? 'animate-spin' : ''}`} />
                  刷新
                </button>
              </div>

              {/* Daily budget guard */}
              <div className={`rounded-xl border p-3.5 ${tone.card}`}>
                <div className="flex flex-wrap items-end justify-between gap-3">
                  <div>
                    <div className="text-[11px] text-slate-400">今日花费</div>
                    <div className={`mt-1 text-2xl font-semibold ${budgetPct !== undefined ? tone.text : 'text-slate-100'}`}>
                      {todayCost !== undefined ? formatCost(todayCost) : '—'}
                    </div>
                  </div>
                  {budgetEditing ? (
                    <form
                      className="flex flex-wrap items-center gap-1.5"
                      onSubmit={(e) => {
                        e.preventDefault();
                        void handleSaveBudget();
                      }}
                    >
                      <label className="flex items-center gap-1.5 text-[11px] text-slate-400">
                        每日预算 $
                        <input
                          autoFocus
                          type="text"
                          inputMode="decimal"
                          value={budgetDraft}
                          onChange={(e) => setBudgetDraft(e.target.value)}
                          onKeyDown={(e) => {
                            if (e.key === 'Escape') {
                              e.stopPropagation();
                              setBudgetEditing(false);
                            }
                          }}
                          placeholder="留空清除"
                          className="w-24 rounded border border-slate-700 bg-slate-950 px-2 py-1.5 font-mono text-slate-100 outline-none focus:border-sky-500"
                        />
                      </label>
                      <button
                        type="submit"
                        disabled={budgetSaving}
                        className="rounded bg-sky-600 px-2.5 py-1.5 font-medium text-white transition hover:bg-sky-500 disabled:opacity-50"
                      >
                        {budgetSaving ? '保存中…' : '保存'}
                      </button>
                      <button
                        type="button"
                        disabled={budgetSaving}
                        onClick={() => setBudgetEditing(false)}
                        className="rounded border border-slate-700 bg-slate-900 px-2.5 py-1.5 text-slate-300 transition hover:bg-slate-800 disabled:opacity-50"
                      >
                        取消
                      </button>
                    </form>
                  ) : (
                    <div className="flex items-center gap-2 text-[11px] text-slate-400">
                      <span>
                        每日预算{' '}
                        <span className="font-mono text-slate-100">{budget !== undefined ? formatCost(budget) : '未设置'}</span>
                      </span>
                      {onUpdateDailyBudget && (
                        <button
                          type="button"
                          onClick={startEditBudget}
                          className="inline-flex items-center gap-1 rounded border border-slate-700 bg-slate-900 px-2 py-1 text-slate-200 transition hover:border-sky-500/50 hover:text-sky-200"
                        >
                          <Edit3 className="h-3 w-3" />
                          {budget !== undefined ? '修改' : '设置预算'}
                        </button>
                      )}
                    </div>
                  )}
                </div>
                {budget !== undefined && budgetPct !== undefined && todayCost !== undefined && (
                  <div className="mt-3">
                    <div
                      role="progressbar"
                      aria-label="今日预算使用率"
                      aria-valuemin={0}
                      aria-valuemax={100}
                      aria-valuenow={Math.min(100, Math.round(budgetPct))}
                      className="h-2 overflow-hidden rounded-full bg-slate-800"
                    >
                      <div
                        className={`h-full rounded-full transition-[width] duration-300 ${tone.bar}`}
                        style={{ width: `${Math.min(100, Math.max(0, budgetPct))}%` }}
                      />
                    </div>
                    <div className={`mt-1.5 flex flex-wrap items-center justify-between gap-2 text-[11px] ${tone.text}`}>
                      <span className="font-mono">{budgetPct.toFixed(1)}%</span>
                      {budgetPct >= 95 ? (
                        <span className="inline-flex items-center gap-1 font-medium">
                          <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                          {todayCost > budget
                            ? `已超出今日预算 ${formatCost(todayCost - budget)}`
                            : `即将用尽，仅剩 ${formatCost(budget - todayCost)}`}
                        </span>
                      ) : (
                        <span>剩余 {formatCost(budget - todayCost)}</span>
                      )}
                    </div>
                  </div>
                )}
              </div>

              {/* Metric cards */}
              <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="text-[11px] text-slate-400">总轮次</div>
                  <div className="mt-1 text-2xl font-semibold text-sky-400">{analytics?.totalTurns ?? 0}</div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="text-[11px] text-slate-400">总 Tokens</div>
                  <div className="mt-1 text-2xl font-semibold text-violet-400">{formatTokens(totalTokens)}</div>
                  {analytics && (
                    <div className="mt-1 font-mono text-[10px] text-slate-500">
                      输入 {formatTokens(analytics.totalInputTokens)} · 缓存 {formatTokens(analytics.totalCachedTokens)} · 输出{' '}
                      {formatTokens(analytics.totalOutputTokens)}
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="text-[11px] text-slate-400">累计费用</div>
                  <div className="mt-1 text-2xl font-semibold text-emerald-400">
                    {formatCost(analytics?.totalCostUsd ?? 0)}
                  </div>
                </div>
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="text-[11px] text-slate-400">平均耗时</div>
                  <div className="mt-1 text-2xl font-semibold text-amber-400">
                    {formatDuration(analytics?.avgDurationMs ?? 0)}
                  </div>
                </div>
              </div>

              {/* Model distribution & 7-day trend */}
              <div className="grid gap-3 lg:grid-cols-2">
                <div className="min-w-0 rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="mb-2 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-slate-200">按模型统计</span>
                    {modelStats.length > 0 && (
                      <span className="text-[10px] text-slate-500">占比按{modelShareByCost ? '花费' : ' Token '}计算</span>
                    )}
                  </div>
                  {modelStats.length === 0 ? (
                    <div className="text-[11px] text-slate-500">暂无数据</div>
                  ) : (
                    <div className="max-h-64 space-y-1.5 overflow-y-auto">
                      {modelStats.map((row) => (
                        <div key={`${row.engine}:${row.model}`} className="rounded-lg bg-slate-900/70 px-2.5 py-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-slate-200" title={row.model}>
                              {row.model || '默认模型'}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] text-emerald-300">{formatCost(row.costUsd)}</span>
                          </div>
                          <div className="mt-0.5 flex items-center justify-between gap-2 font-mono text-[10px] text-slate-400">
                            <span className="truncate">
                              {engineLabel(row.engine)} · {row.turns} 轮 · {formatTokens(row.tokens)} tokens
                            </span>
                            <span className="shrink-0">{row.share.toFixed(1)}%</span>
                          </div>
                          <div className="mt-1 h-1 overflow-hidden rounded-full bg-slate-800">
                            <div className="h-full rounded-full bg-sky-500" style={{ width: `${row.share}%` }} />
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>

                <div className="flex min-w-0 flex-col rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="mb-8 flex items-center justify-between gap-2">
                    <span className="text-[11px] font-semibold text-slate-200">近 7 天花费趋势</span>
                    {dayStats.length > 0 && (
                      <span className="font-mono text-[10px] text-slate-400">合计 {formatCost(weekCost)}</span>
                    )}
                  </div>
                  {dayStats.length === 0 ? (
                    <div className="text-[11px] text-slate-500">暂无数据</div>
                  ) : (
                    <div className="mt-auto flex gap-1.5">
                      {dayStats.map((row, idx) => (
                        <button
                          key={row.date}
                          type="button"
                          aria-label={`${row.date}，花费 ${formatCost(row.costUsd)}，${row.turns} 轮`}
                          className="group relative min-w-0 flex-1 cursor-default rounded outline-none focus-visible:ring-1 focus-visible:ring-sky-500"
                        >
                          <div
                            className={`pointer-events-none absolute bottom-full z-10 mb-1 hidden whitespace-nowrap rounded border border-slate-700 bg-slate-950 px-2 py-1 text-left font-mono text-[10px] text-slate-200 shadow-lg group-hover:block group-focus:block ${
                              idx < 2 ? 'left-0' : idx > 4 ? 'right-0' : 'left-1/2 -translate-x-1/2'
                            }`}
                          >
                            {row.date.slice(5)} · <span className="text-emerald-300">{formatCost(row.costUsd)}</span> · {row.turns} 轮
                          </div>
                          <div className="h-4 text-center font-mono text-[9px] leading-4 text-slate-400">
                            {formatBarCost(row.costUsd)}
                          </div>
                          <div className="flex h-24 items-end justify-center border-b border-slate-700">
                            <div
                              className="w-full max-w-8 rounded-t bg-sky-500/80 transition-colors group-hover:bg-sky-400 group-focus:bg-sky-400"
                              style={{
                                height: maxDayCost > 0 ? `${(row.costUsd / maxDayCost) * 100}%` : 0,
                                minHeight: row.costUsd > 0 ? 2 : 0,
                              }}
                            />
                          </div>
                          <div className="mt-1 text-center font-mono text-[10px] text-slate-400">{row.date.slice(5)}</div>
                        </button>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Breakdowns */}
              <div className="grid gap-3 lg:grid-cols-3">
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="mb-2 text-[11px] font-semibold text-slate-200">按主机统计</div>
                  {!analytics || analytics.byHost.length === 0 ? (
                    <div className="text-[11px] text-slate-500">暂无数据</div>
                  ) : (
                    <div className="space-y-1.5">
                      {analytics.byHost.map((row) => (
                        <div key={row.hostId} className="rounded-lg bg-slate-900/70 px-2.5 py-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-slate-200">{hostLabel(row.hostId)}</span>
                            <span className="shrink-0 font-mono text-[11px] text-emerald-300">{formatCost(row.costUsd)}</span>
                          </div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                            {row.turns} 轮 · {formatTokens(row.tokens)} tokens · 平均 {formatDuration(row.avgDurationMs)}
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="mb-2 text-[11px] font-semibold text-slate-200">按引擎统计</div>
                  {!analytics || analytics.byEngine.length === 0 ? (
                    <div className="text-[11px] text-slate-500">暂无数据</div>
                  ) : (
                    <div className="space-y-1.5">
                      {analytics.byEngine.map((row) => (
                        <div key={row.engine} className="rounded-lg bg-slate-900/70 px-2.5 py-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate text-slate-200">{engineLabel(row.engine)}</span>
                            <span className="shrink-0 font-mono text-[11px] text-emerald-300">{formatCost(row.costUsd)}</span>
                          </div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                            {row.turns} 轮 · {formatTokens(row.tokens)} tokens
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
                <div className="rounded-xl border border-slate-800 bg-[#111827] p-3.5">
                  <div className="mb-2 text-[11px] font-semibold text-slate-200">按项目统计</div>
                  {!analytics || analytics.byProject.length === 0 ? (
                    <div className="text-[11px] text-slate-500">暂无数据</div>
                  ) : (
                    <div className="space-y-1.5">
                      {analytics.byProject.map((row) => (
                        <div key={row.projectId} className="rounded-lg bg-slate-900/70 px-2.5 py-1.5">
                          <div className="flex items-center justify-between gap-2">
                            <span className="truncate font-mono text-slate-200" title={row.projectId}>
                              {row.projectId}
                            </span>
                            <span className="shrink-0 font-mono text-[11px] text-emerald-300">{formatCost(row.costUsd)}</span>
                          </div>
                          <div className="mt-0.5 font-mono text-[10px] text-slate-400">
                            {row.turns} 轮 · {formatTokens(row.tokens)} tokens
                          </div>
                        </div>
                      ))}
                    </div>
                  )}
                </div>
              </div>

              {/* Audit logs */}
              <div className="rounded-xl border border-slate-800 bg-[#111827]">
                <div className="flex items-center justify-between border-b border-slate-800 px-3.5 py-2.5">
                  <div className="inline-flex items-center gap-2 text-[11px] font-semibold text-slate-200">
                    <ShieldAlert className="h-3.5 w-3.5 text-rose-400" />
                    安全审计日志（最近 {auditLogs.length} 条）
                  </div>
                </div>
                {auditLogs.length === 0 ? (
                  <div className="px-3.5 py-8 text-center text-[11px] text-slate-500">暂无审计记录</div>
                ) : (
                  <div className="max-h-80 overflow-auto">
                    <table className="w-full min-w-[760px] border-collapse text-left text-[11px]">
                      <thead className="sticky top-0 bg-[#0d121c] text-[10px] text-slate-400">
                        <tr>
                          <th className="px-3 py-2 font-medium">时间</th>
                          <th className="px-3 py-2 font-medium">风险</th>
                          <th className="px-3 py-2 font-medium">决策</th>
                          <th className="px-3 py-2 font-medium">主机</th>
                          <th className="px-3 py-2 font-medium">工具</th>
                          <th className="px-3 py-2 font-medium">摘要</th>
                          <th className="px-3 py-2 font-medium">原因</th>
                        </tr>
                      </thead>
                      <tbody>
                        {auditLogs.map((log) => (
                          <tr key={log.id} className="border-t border-slate-800/70 align-top">
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-[10px] text-slate-400">
                              {formatTime(log.createdAt)}
                            </td>
                            <td className="whitespace-nowrap px-3 py-2">
                              <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] ${RISK_BADGE[log.riskLevel]}`}>
                                {RISK_LABEL[log.riskLevel]}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2">
                              <span className={`inline-block rounded border px-1.5 py-0.5 text-[10px] ${DECISION_BADGE[log.decision]}`}>
                                {DECISION_LABEL[log.decision]}
                              </span>
                            </td>
                            <td className="whitespace-nowrap px-3 py-2 text-slate-300">{hostLabel(log.hostId)}</td>
                            <td className="whitespace-nowrap px-3 py-2 font-mono text-sky-300">{log.toolName}</td>
                            <td className="px-3 py-2 text-slate-300">
                              <div className="max-w-[220px] break-words">{log.summary}</div>
                            </td>
                            <td className="px-3 py-2 text-slate-400">
                              <div className="max-w-[240px] break-words">
                                {log.reasons.length > 0 ? log.reasons.join('；') : '—'}
                              </div>
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};

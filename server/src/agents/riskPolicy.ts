import path from 'node:path';
import type { HostRole, PermissionPolicy, RiskAssessment, RiskLevel } from '@taildeck/shared';

const CRITICAL_CMD_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f|\brm\s+-[a-zA-Z]*f[a-zA-Z]*r/i, reason: '包含强制递归删除命令 (rm -rf)' },
  { re: /\b(mkfs|dd\s+if=|shutdown|reboot|poweroff|halt)\b/i, reason: '包含系统级破坏性/关机命令' },
  { re: /\b(curl|wget)\b[^|]*\|\s*(ba)?sh\b/i, reason: '从网络直接管道执行远程脚本 (curl|sh)' },
  { re: /\bchmod\s+(-R\s+)?777\b/i, reason: '赋予危险的全局可写权限 (chmod 777)' },
];

const HIGH_CMD_PATTERNS: Array<{ re: RegExp; reason: string }> = [
  { re: /\bsudo\b/i, reason: '尝试以 sudo 提权执行' },
  { re: /\bsystemctl\s+(stop|restart|disable|mask|reload)\b/i, reason: '修改系统服务运行状态' },
  { re: /\bgit\s+push\b/i, reason: '尝试从远端直接推送 Git（应由本地推送）' },
  { re: /(\.env(\.|$)|\.ssh\/|id_ed25519|id_rsa|\/etc\/shadow|credentials|secret)/i, reason: '涉及敏感凭据或密钥路径' },
];

const READ_ONLY_TOOLS = new Set(['Read', 'Glob', 'Grep', 'LS', 'WebSearch', 'WebFetch', 'TodoRead']);
const WRITE_TOOLS = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit']);

function maxRisk(current: RiskLevel, target: RiskLevel): RiskLevel {
  const order: Record<RiskLevel, number> = { low: 0, medium: 1, high: 2, critical: 3 };
  return order[target] > order[current] ? target : current;
}

export function assessToolRisk(input: {
  toolName: string;
  toolInput: Record<string, unknown>;
  hostRole: HostRole;
  policy: PermissionPolicy;
  workspaceRoot?: string;
}): RiskAssessment {
  const { toolName, toolInput, hostRole, policy, workspaceRoot } = input;
  const reasons: string[] = [];
  let level: RiskLevel = 'low';

  const filePath =
    typeof toolInput.file_path === 'string'
      ? toolInput.file_path
      : typeof toolInput.path === 'string'
        ? toolInput.path
        : '';
  const command = typeof toolInput.command === 'string' ? toolInput.command : '';

  // Sensitive file check across all tools
  if (filePath && /(\.env(\.|$)|\.ssh\/|id_ed25519|id_rsa|authorized_keys|\/etc\/)/i.test(filePath)) {
    level = maxRisk(level, 'high');
    reasons.push(`访问敏感路径：${filePath}`);
  }

  // Path escape check (normalized to prevent ../ traversal and sibling-prefix bypass)
  if (filePath && workspaceRoot && !workspaceRoot.startsWith('~')) {
    const normRoot = path.posix.normalize(workspaceRoot).replace(/\/+$/, '');
    const resolvedTarget = filePath.startsWith('/')
      ? path.posix.normalize(filePath)
      : path.posix.normalize(path.posix.join(normRoot, filePath));
    if (resolvedTarget !== normRoot && !resolvedTarget.startsWith(`${normRoot}/`)) {
      level = maxRisk(level, 'high');
      reasons.push(`目标路径超出当前临时工作区 (${normRoot})`);
    }
  }

  if (READ_ONLY_TOOLS.has(toolName)) {
    if (reasons.length === 0) {
      reasons.push('只读工具调用');
    }
  } else if (WRITE_TOOLS.has(toolName)) {
    level = maxRisk(level, 'medium');
    reasons.push('修改工作区文件');
  } else if (toolName === 'Bash' || command) {
    level = maxRisk(level, 'medium');
    for (const rule of CRITICAL_CMD_PATTERNS) {
      if (rule.re.test(command)) {
        level = maxRisk(level, 'critical');
        reasons.push(rule.reason);
      }
    }
    for (const rule of HIGH_CMD_PATTERNS) {
      if (rule.re.test(command)) {
        level = maxRisk(level, 'high');
        reasons.push(rule.reason);
      }
    }
    const hasShellMetachars = /[;&|`$<>()\r\n\0]/.test(command);
    const isSimpleReadOnlyCmd = /^\s*(ls|pwd|cat|head|tail|git\s+(status|diff|log|branch)|rg|grep|find|wc)\b/.test(command);
    const hasMutatingReadOnlyFlag =
      /^\s*find\b.*\s-(?:exec|execdir|ok|okdir|delete|fprint|fprintf)\b/.test(command) ||
      /^\s*rg\b.*\s--pre\b/.test(command) ||
      /^\s*git\s+branch\b.*\s(?:-[dDmMcCf]|--delete|--move|--copy|--force)\b/.test(command);
    if (!hasShellMetachars && isSimpleReadOnlyCmd && !hasMutatingReadOnlyFlag && level === 'medium') {
      level = 'low';
      reasons.push('只读 Shell 检查命令');
    }
  } else {
    level = maxRisk(level, 'medium');
    reasons.push(`调用外部工具 ${toolName}`);
  }

  // Production host escalation
  if (hostRole === 'prod' && level !== 'low') {
    level = maxRisk(level, 'high');
    reasons.push('目标为生产 VPS 主机，默认需要人工复核');
  }

  const autoApproveAllowed =
    policy === 'bypass'
      ? level !== 'critical'
      : policy === 'acceptEdits'
        ? level === 'low' || (level === 'medium' && hostRole !== 'prod')
        : level === 'low';

  const rollbackHint =
    level === 'low'
      ? '无写入影响'
      : WRITE_TOOLS.has(toolName)
        ? '可通过本轮自动生成的 Checkpoint 一键回滚'
        : 'Shell 副作用不可完全通过 Git 回滚，请仔细核对命令';

  return { level, reasons, autoApproveAllowed, rollbackHint };
}

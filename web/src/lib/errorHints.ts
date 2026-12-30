export function formatFriendlyError(raw: string): { message: string; hint?: string } {
  const lower = raw.toLowerCase();
  if (lower.includes('read-only') || raw.includes('只读')) {
    return {
      message: raw,
      hint: '建议把项目放在可写分区（例如 macOS APFS 盘 ~/Projects 或本地硬盘），不要放在只读 NTFS 挂载卷。',
    };
  }
  if (lower.includes('mutagen') && (lower.includes('未找到') || lower.includes('enoent'))) {
    return {
      message: raw,
      hint: '请将 mutagen 安装到 ~/.local/bin 或系统 PATH 后重试。',
    };
  }
  if (lower.includes('no upstream branch') || lower.includes('has no upstream')) {
    return {
      message: raw,
      hint: '该分支尚未绑定远端上游，可在终端执行一次 git push -u origin <branch> 或先配置 origin。',
    };
  }
  if (lower.includes('host key verification failed') || lower.includes('permission denied (publickey)')) {
    return {
      message: raw,
      hint: '请检查本机 ~/.ssh/config、私钥权限（0600）与 ~/.ssh/known_hosts 指纹。',
    };
  }
  if (lower.includes('could not resolve hostname') || lower.includes('connection timed out')) {
    return {
      message: raw,
      hint: '请确认本机 Tailscale 已登录且目标 VPS 在线（可在右上角「VPS 空间与设置」点击立即巡检）。',
    };
  }
  return { message: raw };
}

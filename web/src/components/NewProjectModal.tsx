import React, { useState } from 'react';
import { Cloud, FolderGit2, FolderOpen, FolderPlus, GitBranch, X } from 'lucide-react';
import type { HostConfig, ProjectInfo, SyncSessionInfo } from '@taildeck/shared';
import { api } from '../api';

interface NewProjectModalProps {
  open: boolean;
  onClose: () => void;
  workspaceRoots: string[];
  hosts: HostConfig[];
  onCreated: (project: ProjectInfo | undefined, projects: ProjectInfo[], syncs: SyncSessionInfo[]) => void;
  onToast: (msg: string, level?: 'info' | 'success' | 'error') => void;
}

export const NewProjectModal: React.FC<NewProjectModalProps> = ({
  open,
  onClose,
  workspaceRoots,
  hosts,
  onCreated,
  onToast,
}) => {
  const [mode, setMode] = useState<'blank' | 'clone' | 'import'>('blank');
  const [rootPath, setRootPath] = useState(workspaceRoots[0] || '');
  const [name, setName] = useState('');
  const [initGit, setInitGit] = useState(true);
  const [gitUrl, setGitUrl] = useState('');
  const [existingPath, setExistingPath] = useState('');
  const [syncHostId, setSyncHostId] = useState(hosts[0]?.id || '');
  const [withGit, setWithGit] = useState(false);
  const [busy, setBusy] = useState(false);

  if (!open) return null;

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setBusy(true);
    try {
      const res = await api.createProject({
        mode,
        rootPath: rootPath || workspaceRoots[0],
        name: name.trim() || undefined,
        initGit,
        gitUrl: gitUrl.trim() || undefined,
        existingPath: existingPath.trim() || undefined,
        syncHostId: syncHostId || undefined,
        withGit,
      });
      onCreated(res.project, res.projects, res.syncs);
      onToast(
        mode === 'blank'
          ? `已创建本地项目 ${res.project?.name || name}`
          : mode === 'clone'
            ? `已克隆项目 ${res.project?.name || ''}`
            : `已导入本地目录 ${res.project?.name || ''}`,
        'success'
      );
      setName('');
      setGitUrl('');
      setExistingPath('');
      onClose();
    } catch (err) {
      onToast(err instanceof Error ? err.message : '操作失败', 'error');
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-sm">
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-slate-700/80 bg-[#0e1420] shadow-2xl">
        <div className="flex items-center justify-between border-b border-slate-800 px-4 py-3">
          <div className="flex items-center gap-2 font-semibold text-slate-100">
            <FolderPlus className="h-4 w-4 text-sky-400" />
            新建或添加本地项目
          </div>
          <button onClick={onClose} className="rounded p-1 text-slate-400 hover:bg-slate-800 hover:text-white">
            <X className="h-4 w-4" />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="space-y-4 p-4 text-xs">
          {/* Mode selector */}
          <div className="grid grid-cols-3 gap-1.5 rounded-lg border border-slate-800 bg-slate-950 p-1">
            {[
              { id: 'blank', label: '新建空白项目', icon: FolderPlus },
              { id: 'clone', label: '从 GitHub 克隆', icon: GitBranch },
              { id: 'import', label: '导入已有目录', icon: FolderOpen },
            ].map((item) => {
              const Icon = item.icon;
              return (
                <button
                  type="button"
                  key={item.id}
                  onClick={() => setMode(item.id as typeof mode)}
                  className={`inline-flex items-center justify-center gap-1.5 rounded-md py-1.5 font-medium transition ${
                    mode === item.id ? 'bg-sky-600 text-white' : 'text-slate-400 hover:text-slate-200'
                  }`}
                >
                  <Icon className="h-3.5 w-3.5" />
                  {item.label}
                </button>
              );
            })}
          </div>

          {mode !== 'import' && (
            <div>
              <label className="mb-1 block text-slate-400">保存到本机根目录</label>
              <select
                value={rootPath || workspaceRoots[0]}
                onChange={(e) => setRootPath(e.target.value)}
                className="w-full rounded-lg border border-slate-700 bg-slate-950 px-2.5 py-2 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
              >
                {workspaceRoots.map((r) => (
                  <option key={r} value={r}>
                    {r}
                  </option>
                ))}
              </select>
            </div>
          )}

          {mode === 'blank' && (
            <>
              <div>
                <label className="mb-1 block text-slate-400">项目名称（将在上述目录下新建文件夹）</label>
                <input
                  required
                  autoFocus
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="例如 my-web-app"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <label className="flex items-center gap-2 text-slate-300">
                <input type="checkbox" checked={initGit} onChange={(e) => setInitGit(e.target.checked)} />
                自动执行 <code className="text-sky-300">git init</code> 并生成初始 README.md / .gitignore
              </label>
            </>
          )}

          {mode === 'clone' && (
            <>
              <div>
                <label className="mb-1 block text-slate-400">GitHub / Git 仓库地址（将在本机克隆）</label>
                <input
                  required
                  autoFocus
                  value={gitUrl}
                  onChange={(e) => setGitUrl(e.target.value)}
                  placeholder="https://github.com/user/repo.git 或 git@github.com:user/repo.git"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
              <div>
                <label className="mb-1 block text-slate-400">本地目录名（可选，留空自动从仓库名推导）</label>
                <input
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  placeholder="可选"
                  className="w-full rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
                />
              </div>
            </>
          )}

          {mode === 'import' && (
            <div>
              <label className="mb-1 block text-slate-400">本机已有项目绝对路径（支持 macOS / Windows / Linux）</label>
              <div className="flex gap-2">
                <input
                  required
                  autoFocus
                  value={existingPath}
                  onChange={(e) => setExistingPath(e.target.value)}
                  placeholder="例如 ~/Projects/my-app 或 E:\Project\my-app"
                  className="flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 py-2 font-mono text-slate-100 focus:border-sky-500 focus:outline-none"
                />
                <button
                  type="button"
                  onClick={async () => {
                    try {
                      const res = await api.pickFolder('选择要导入的本地项目目录');
                      if (res.path) setExistingPath(res.path);
                    } catch (err) {
                      onToast(err instanceof Error ? err.message : '无法打开系统文件夹选择器', 'error');
                    }
                  }}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-slate-700 bg-slate-800 px-3 py-2 text-slate-200 hover:bg-slate-700"
                >
                  <FolderOpen className="h-3.5 w-3.5 text-sky-400" />
                  浏览
                </button>
              </div>
            </div>
          )}

          {/* Optional immediate Mutagen sync */}
          <div className="rounded-lg border border-slate-800 bg-[#111827] p-3 space-y-2">
            <div className="flex items-center gap-1.5 font-medium text-slate-200">
              <Cloud className="h-3.5 w-3.5 text-emerald-400" />
              创建后自动同步到远端 VPS（可选）
            </div>
            <select
              value={syncHostId}
              onChange={(e) => setSyncHostId(e.target.value)}
              className="w-full rounded border border-slate-700 bg-slate-950 px-2.5 py-1.5 text-slate-200"
            >
              <option value="">暂不同步（发送第一条消息时再自动同步）</option>
              {hosts.map((h) => (
                <option key={h.id} value={h.id}>
                  立即同步到 {h.label} ({h.user}@{h.sshHost})
                </option>
              ))}
            </select>
            {syncHostId && (
              <label className="flex items-center gap-2 text-slate-400">
                <input type="checkbox" checked={withGit} onChange={(e) => setWithGit(e.target.checked)} />
                同时同步 .git 目录（让远端 Agent 可查 git diff，推送仍在本地）
              </label>
            )}
          </div>

          <div className="flex justify-end gap-2 pt-1">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-slate-700 px-3.5 py-1.5 text-slate-300 hover:bg-slate-800"
            >
              取消
            </button>
            <button
              type="submit"
              disabled={busy}
              className="inline-flex items-center gap-1.5 rounded-lg bg-sky-600 px-4 py-1.5 font-medium text-white hover:bg-sky-500 disabled:opacity-50"
            >
              <FolderGit2 className="h-3.5 w-3.5" />
              {busy ? '处理中...' : mode === 'blank' ? '创建项目' : mode === 'clone' ? '开始克隆' : '导入项目'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
};

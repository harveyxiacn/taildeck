import type { ProjectMemoryRecord } from '@taildeck/shared';
import type { TailDeckStore } from '../db/store.js';
import { discoverBinaries, execBin } from '../platform/env.js';

interface ExtractedItem {
  category?: string;
  title?: string;
  content?: string;
}

const VALID_CATEGORIES = new Set<ProjectMemoryRecord['category']>(['decision', 'constraint', 'pitfall', 'command']);

export async function extractMemoriesFromThread(
  store: TailDeckStore,
  threadId: string
): Promise<{ created: ProjectMemoryRecord[]; source: 'ai' | 'heuristic' }> {
  const thread = store.getThread(threadId);
  if (!thread) throw new Error('会话不存在');

  const messages = store
    .listMessages(threadId, { limit: 60 })
    .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.kind === 'text');

  if (messages.length === 0) {
    return { created: [], source: 'heuristic' };
  }

  const transcript = messages
    .map((m) => `${m.role === 'user' ? 'User' : 'Assistant'}: ${m.content.slice(0, 800)}`)
    .join('\n\n')
    .slice(0, 9000);

  const claudeBin = discoverBinaries().claude;
  if (claudeBin) {
    const prompt = [
      '请从下面这段软件工程对话中提炼 1~4 条值得长期复用的项目记忆（Project Memory），严格输出一个 JSON 数组，不要输出 Markdown 代码块或任何多余文字。',
      '每条对象格式：{"category": "decision"|"constraint"|"pitfall"|"command", "title": "简洁标题(<=30字)", "content": "具体结论或可复用命令(<=200字)"}。',
      '只保留高价值、确定性的决策、约束、踩坑经验或验证命令。',
      '',
      transcript,
    ].join('\n');

    try {
      const res = await execBin(claudeBin, ['-p', '--output-format', 'json', '--max-turns', '1', prompt], {
        cwd: thread.projectPath,
        timeoutMs: 25000,
      });
      if (res.code === 0) {
        const jsonLine = res.stdout
          .split(/\r?\n/)
          .reverse()
          .find((l) => l.trim().startsWith('{'));
        if (jsonLine) {
          const parsed = JSON.parse(jsonLine) as { result?: string };
          const text = (parsed.result || '').trim();
          const arrMatch = text.match(/\[[\s\S]*\]/);
          if (arrMatch) {
            const items = JSON.parse(arrMatch[0]) as ExtractedItem[];
            const created: ProjectMemoryRecord[] = [];
            for (const item of items.slice(0, 5)) {
              const title = (item.title || '').trim();
              const content = (item.content || '').trim();
              if (!title || !content) continue;
              const cat = VALID_CATEGORIES.has(item.category as ProjectMemoryRecord['category'])
                ? (item.category as ProjectMemoryRecord['category'])
                : 'decision';
              created.push(
                store.upsertMemory({
                  projectId: thread.projectId,
                  category: cat,
                  title: title.slice(0, 60),
                  content: content.slice(0, 400),
                  sourceThreadId: thread.id,
                  confidence: 0.9,
                  pinned: false,
                })
              );
            }
            if (created.length > 0) {
              return { created, source: 'ai' };
            }
          }
        }
      }
    } catch {
      // Fall back to deterministic summary below
    }
  }

  // Fallback heuristic: summarize last assistant answer as a decision memo
  const lastAssistant = [...messages].reverse().find((m) => m.role === 'assistant');
  if (!lastAssistant) return { created: [], source: 'heuristic' };
  const snippet = lastAssistant.content.trim().slice(0, 320);
  const created = store.upsertMemory({
    projectId: thread.projectId,
    category: 'decision',
    title: `会话结论：${thread.title.slice(0, 28)}`,
    content: snippet,
    sourceThreadId: thread.id,
    confidence: 0.65,
    pinned: false,
  });
  return { created: [created], source: 'heuristic' };
}

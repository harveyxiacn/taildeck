export * from './types.js';
import type { AgentEngine } from './types.js';

export function sanitizeSlug(input: string): string {
  const cleaned = input
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return cleaned || 'project';
}

export function buildRemoteDevPath(remoteDevRoot: string, workstationId: string, dirSlug: string): string {
  const base = remoteDevRoot.replace(/\/+$/, '');
  return `${base}/${sanitizeSlug(workstationId)}/${sanitizeSlug(dirSlug)}`;
}

export function parseAgentMention(
  text: string,
  hosts: Array<{ id: string; alias: string }>
): { hostId: string; engine: AgentEngine; cleanedPrompt: string } | null {
  const localMatch = text.match(/(?:^|\s)@local-claude\b/i);
  if (localMatch && localMatch.index !== undefined) {
    const start = localMatch.index;
    const end = start + localMatch[0].length;
    const cleaned = `${text.slice(0, start)} ${text.slice(end)}`.replace(/\s+/g, ' ').trim();
    return {
      hostId: 'local',
      engine: 'local-claude',
      cleanedPrompt: cleaned,
    };
  }

  const regex = /(?:^|\s)@([a-zA-Z0-9_-]+)-(claude|codex)\b/gi;
  let match: RegExpExecArray | null;
  while ((match = regex.exec(text)) !== null) {
    const hostToken = match[1].toLowerCase();
    const engine = match[2].toLowerCase() as 'claude' | 'codex';
    const host = hosts.find(
      (h) =>
        h.id.toLowerCase() === hostToken ||
        h.alias.toLowerCase() === hostToken ||
        h.id.toLowerCase().endsWith(`-${hostToken}`)
    );
    if (host) {
      const start = match.index;
      const end = start + match[0].length;
      const cleaned = `${text.slice(0, start)} ${text.slice(end)}`.replace(/\s+/g, ' ').trim();
      return { hostId: host.id, engine, cleanedPrompt: cleaned };
    }
  }
  return null;
}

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

export function buildRemoteGitNativePath(remoteDevRoot: string, workstationId: string, dirSlug: string): string {
  const base = remoteDevRoot.replace(/\/+$/, '');
  const gitBase = base === '~' ? '~/taildeck-git' : `${base}-git`;
  return `${gitBase}/${sanitizeSlug(workstationId)}/${sanitizeSlug(dirSlug)}`;
}

export function parseAgentMention(
  text: string,
  hosts: Array<{ id: string; alias: string }>,
  roles: Array<{ id: string; slug: string; hostId: string; engine: AgentEngine }> = []
): { hostId: string; engine: AgentEngine; roleId?: string; cleanedPrompt: string } | null {
  // 1. Check user-defined custom roles first (@architect, @coder, @reviewer, @fast, or any user slug)
  if (roles.length > 0) {
    const roleRegex = /(?:^|\s)@([a-zA-Z0-9_-]+)(?=\s|$)/g;
    let rm: RegExpExecArray | null;
    while ((rm = roleRegex.exec(text)) !== null) {
      const token = rm[1].toLowerCase();
      const matchedRole = roles.find((r) => r.slug.toLowerCase() === token);
      if (matchedRole) {
        const start = rm.index;
        const end = start + rm[0].length;
        const cleaned = `${text.slice(0, start)} ${text.slice(end)}`.replace(/\s+/g, ' ').trim();
        return {
          hostId: matchedRole.engine === 'local-claude' ? 'local' : matchedRole.hostId,
          engine: matchedRole.engine,
          roleId: matchedRole.id,
          cleanedPrompt: cleaned,
        };
      }
    }
  }

  // 2. Built-in @local-claude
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

  // 3. Built-in @<host>-claude / @<host>-codex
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

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expandHome } from './env.js';

export interface ResolvedSshTarget {
  host: string;
  port: number;
  username: string;
  identityFiles: string[];
}

function wildcardToRegex(pattern: string): RegExp {
  const escaped = pattern.replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*').replace(/\?/g, '.');
  return new RegExp(`^${escaped}$`, 'i');
}

function hostBlockMatches(patterns: string[], target: string): boolean {
  let matched = false;
  for (const pat of patterns) {
    if (pat.startsWith('!')) {
      if (wildcardToRegex(pat.slice(1)).test(target)) return false;
    } else if (wildcardToRegex(pat).test(target)) {
      matched = true;
    }
  }
  return matched;
}

export function resolveSshConfig(
  targetAlias: string,
  fallbackUser?: string,
  sshConfigPath = path.join(os.homedir(), '.ssh', 'config')
): ResolvedSshTarget {
  const result: ResolvedSshTarget = {
    host: targetAlias,
    port: 22,
    username: fallbackUser || os.userInfo().username,
    identityFiles: [],
  };

  if (!fs.existsSync(sshConfigPath)) {
    return result;
  }

  const lines = fs.readFileSync(sshConfigPath, 'utf8').split(/\r?\n/);
  let currentMatches = false;
  let hostNameSet = false;
  let userSet = false;
  let portSet = false;

  for (const rawLine of lines) {
    const line = rawLine.replace(/#.*$/, '').trim();
    if (!line) continue;
    const match = line.match(/^(\S+)\s*=?\s*(.+)$/);
    if (!match) continue;
    const key = match[1].toLowerCase();
    const val = match[2].trim().replace(/^"(.*)"$/, '$1');

    if (key === 'host') {
      const patterns = val.split(/\s+/).filter(Boolean);
      currentMatches = hostBlockMatches(patterns, targetAlias);
      continue;
    }
    if (!currentMatches) continue;

    if (key === 'hostname' && !hostNameSet) {
      result.host = val;
      hostNameSet = true;
    } else if (key === 'user' && !userSet) {
      result.username = val;
      userSet = true;
    } else if (key === 'port' && !portSet) {
      const p = Number(val);
      if (Number.isFinite(p) && p > 0) {
        result.port = p;
        portSet = true;
      }
    } else if (key === 'identityfile') {
      const resolved = path.resolve(expandHome(val));
      if (!result.identityFiles.includes(resolved)) {
        result.identityFiles.push(resolved);
      }
    }
  }

  return result;
}

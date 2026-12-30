import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HubDeviceRecord, HubPairingCode } from '@taildeck/shared';

export interface StoredHubDevice {
  id: string;
  name: string;
  platform: string;
  tokenHash: string;
  createdAt: string;
  lastUsedAt: string;
}

export interface StoredHubNodeOverride {
  label?: string;
  taildeckPort?: number;
  taildeckToken?: string;
  taildeckWorkstationId?: string;
  sshUser?: string;
  sshPort?: number;
  sshKeyPath?: string;
  tailscaleIp?: string;
  os?: string;
  hostname?: string;
  lastRegisteredAt?: string;
  runningThreads?: number;
  pendingApprovals?: number;
}

export interface HubConfigFile {
  port: number;
  host: string;
  publicUrl: string;
  adminSecret: string;
  defaultSshKeyPath?: string;
  devices: StoredHubDevice[];
  nodes: Record<string, StoredHubNodeOverride>;
}

interface PairingEntry {
  code: string;
  expiresAtMs: number;
}

interface RateBucket {
  failures: number;
  resetAtMs: number;
}

const PAIR_ALPHABET = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';

export function sha256Hex(value: string): string {
  return crypto.createHash('sha256').update(value, 'utf8').digest('hex');
}

export function safeTokenEqual(a: string, b: string): boolean {
  const bufA = Buffer.from(a, 'utf8');
  const bufB = Buffer.from(b, 'utf8');
  if (bufA.length !== bufB.length) return false;
  return crypto.timingSafeEqual(bufA, bufB);
}

export function getHubConfigDir(): string {
  if (process.env.TAILDECK_HUB_CONFIG_DIR) {
    return path.resolve(process.env.TAILDECK_HUB_CONFIG_DIR);
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(os.homedir(), '.config');
  return path.join(xdg, 'taildeck-hub');
}

export function getHubConfigPath(): string {
  return path.join(getHubConfigDir(), 'hub.json');
}

export function detectDefaultSshKeyPath(): string | undefined {
  const sshDir = path.join(os.homedir(), '.ssh');
  const candidates = [
    path.join(sshDir, 'taildeck_hub_ed25519'),
    path.join(sshDir, 'id_ed25519'),
    path.join(sshDir, 'id_rsa'),
  ];
  return candidates.find((p) => fs.existsSync(p));
}

export class HubConfigManager {
  private readonly filePath: string;
  private config: HubConfigFile;
  private readonly pairingCodes = new Map<string, PairingEntry>();
  private readonly rateBuckets = new Map<string, RateBucket>();

  constructor(filePath = getHubConfigPath()) {
    this.filePath = filePath;
    this.config = this.loadOrCreate();
  }

  getPath(): string {
    return this.filePath;
  }

  get(): HubConfigFile {
    return this.config;
  }

  private loadOrCreate(): HubConfigFile {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    if (!fs.existsSync(this.filePath)) {
      const fresh: HubConfigFile = {
        port: Number(process.env.TAILDECK_HUB_PORT || 4395),
        host: process.env.TAILDECK_HUB_HOST || '127.0.0.1',
        publicUrl: (process.env.TAILDECK_HUB_PUBLIC_URL || '').replace(/\/+$/, ''),
        adminSecret: crypto.randomBytes(24).toString('hex'),
        defaultSshKeyPath: detectDefaultSshKeyPath(),
        devices: [],
        nodes: {},
      };
      this.writeDisk(fresh);
      return fresh;
    }

    try {
      const parsed = JSON.parse(fs.readFileSync(this.filePath, 'utf8')) as Partial<HubConfigFile>;
      const merged: HubConfigFile = {
        port: typeof parsed.port === 'number' ? parsed.port : 4395,
        host: typeof parsed.host === 'string' && parsed.host ? parsed.host : '127.0.0.1',
        publicUrl:
          typeof parsed.publicUrl === 'string' && parsed.publicUrl
            ? parsed.publicUrl.replace(/\/+$/, '')
            : (process.env.TAILDECK_HUB_PUBLIC_URL || '').replace(/\/+$/, ''),
        adminSecret:
          typeof parsed.adminSecret === 'string' && parsed.adminSecret.length >= 16
            ? parsed.adminSecret
            : crypto.randomBytes(24).toString('hex'),
        defaultSshKeyPath:
          typeof parsed.defaultSshKeyPath === 'string' && parsed.defaultSshKeyPath
            ? parsed.defaultSshKeyPath
            : detectDefaultSshKeyPath(),
        devices: Array.isArray(parsed.devices) ? parsed.devices : [],
        nodes: parsed.nodes && typeof parsed.nodes === 'object' ? parsed.nodes : {},
      };
      return merged;
    } catch {
      const fresh: HubConfigFile = {
        port: Number(process.env.TAILDECK_HUB_PORT || 4395),
        host: process.env.TAILDECK_HUB_HOST || '127.0.0.1',
        publicUrl: (process.env.TAILDECK_HUB_PUBLIC_URL || '').replace(/\/+$/, ''),
        adminSecret: crypto.randomBytes(24).toString('hex'),
        defaultSshKeyPath: detectDefaultSshKeyPath(),
        devices: [],
        nodes: {},
      };
      this.writeDisk(fresh);
      return fresh;
    }
  }

  private writeDisk(cfg: HubConfigFile): void {
    const dir = path.dirname(this.filePath);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(this.filePath, `${JSON.stringify(cfg, null, 2)}\n`, {
      encoding: 'utf8',
      mode: 0o600,
    });
  }

  updatePublicUrl(publicUrl: string): void {
    this.config = { ...this.config, publicUrl: publicUrl.trim().replace(/\/+$/, '') };
    this.writeDisk(this.config);
  }

  setDefaultSshKeyPath(keyPath: string): void {
    this.config = { ...this.config, defaultSshKeyPath: keyPath };
    this.writeDisk(this.config);
  }

  upsertNode(nodeId: string, patch: Partial<StoredHubNodeOverride>): StoredHubNodeOverride {
    const existing = this.config.nodes[nodeId] || {};
    const merged: StoredHubNodeOverride = { ...existing, ...patch };
    if (patch.taildeckToken === '') {
      delete merged.taildeckToken;
    }
    this.config = {
      ...this.config,
      nodes: {
        ...this.config.nodes,
        [nodeId]: merged,
      },
    };
    this.writeDisk(this.config);
    return merged;
  }

  deleteNode(nodeId: string): boolean {
    if (!this.config.nodes[nodeId]) return false;
    const nextNodes = { ...this.config.nodes };
    delete nextNodes[nodeId];
    this.config = { ...this.config, nodes: nextNodes };
    this.writeDisk(this.config);
    return true;
  }

  findNodeOverride(nodeId: string, tailscaleIp?: string): { key: string; data: StoredHubNodeOverride } | null {
    if (this.config.nodes[nodeId]) {
      return { key: nodeId, data: this.config.nodes[nodeId] };
    }
    if (tailscaleIp) {
      for (const [k, v] of Object.entries(this.config.nodes)) {
        if (v.tailscaleIp && v.tailscaleIp === tailscaleIp) {
          return { key: k, data: v };
        }
      }
    }
    return null;
  }

  isAdminSecret(candidate: string): boolean {
    if (!candidate) return false;
    return safeTokenEqual(candidate.trim(), this.config.adminSecret);
  }

  issueDeviceToken(name: string, platform: string): { device: HubDeviceRecord; token: string } {
    const token = `tdh_${crypto.randomBytes(28).toString('hex')}`;
    const now = new Date().toISOString();
    const record: StoredHubDevice = {
      id: crypto.randomUUID(),
      name: (name || 'Mobile Device').trim().slice(0, 64),
      platform: (platform || 'android').trim().slice(0, 32),
      tokenHash: sha256Hex(token),
      createdAt: now,
      lastUsedAt: now,
    };
    this.config = {
      ...this.config,
      devices: [record, ...this.config.devices].slice(0, 50),
    };
    this.writeDisk(this.config);
    return {
      token,
      device: {
        id: record.id,
        name: record.name,
        platform: record.platform,
        createdAt: record.createdAt,
        lastUsedAt: record.lastUsedAt,
      },
    };
  }

  verifyAuthToken(token: string | undefined): { ok: boolean; isAdmin: boolean; deviceId?: string } {
    if (!token) return { ok: false, isAdmin: false };
    const trimmed = token.trim();
    if (!trimmed) return { ok: false, isAdmin: false };
    if (safeTokenEqual(trimmed, this.config.adminSecret)) {
      return { ok: true, isAdmin: true };
    }
    const hashed = sha256Hex(trimmed);
    const device = this.config.devices.find((d) => safeTokenEqual(d.tokenHash, hashed));
    if (!device) return { ok: false, isAdmin: false };
    // Touch lastUsedAt at most once per 5 minutes to avoid excessive disk writes
    const nowMs = Date.now();
    const prevMs = Date.parse(device.lastUsedAt) || 0;
    if (nowMs - prevMs > 5 * 60 * 1000) {
      device.lastUsedAt = new Date(nowMs).toISOString();
      this.writeDisk(this.config);
    }
    return { ok: true, isAdmin: false, deviceId: device.id };
  }

  listDevices(): HubDeviceRecord[] {
    return this.config.devices.map((d) => ({
      id: d.id,
      name: d.name,
      platform: d.platform,
      createdAt: d.createdAt,
      lastUsedAt: d.lastUsedAt,
    }));
  }

  revokeDevice(deviceId: string): boolean {
    const before = this.config.devices.length;
    this.config = {
      ...this.config,
      devices: this.config.devices.filter((d) => d.id !== deviceId),
    };
    if (this.config.devices.length !== before) {
      this.writeDisk(this.config);
      return true;
    }
    return false;
  }

  createPairingCode(ttlMs = 10 * 60 * 1000, resolvedHubUrl?: string): HubPairingCode {
    this.prunePairingCodes();
    const bytes = crypto.randomBytes(8);
    let raw = '';
    for (let i = 0; i < 8; i++) {
      raw += PAIR_ALPHABET[bytes[i] % PAIR_ALPHABET.length];
    }
    const code = `TD-${raw.slice(0, 4)}-${raw.slice(4)}`;
    const expiresAtMs = Date.now() + ttlMs;
    this.pairingCodes.set(code, { code, expiresAtMs });
    const hubUrl = (resolvedHubUrl || this.config.publicUrl || `http://${this.config.host}:${this.config.port}`).replace(/\/+$/, '');
    const pairUri = `taildeck://pair?hub=${encodeURIComponent(hubUrl)}&code=${encodeURIComponent(code)}`;
    return {
      code,
      expiresAt: new Date(expiresAtMs).toISOString(),
      hubUrl,
      pairUri,
    };
  }

  consumePairingCode(input: string): boolean {
    this.prunePairingCodes();
    const normalized = input.trim().toUpperCase().replace(/\s+/g, '');
    const entry = this.pairingCodes.get(normalized);
    if (!entry) return false;
    this.pairingCodes.delete(normalized);
    return Date.now() <= entry.expiresAtMs;
  }

  private prunePairingCodes(): void {
    const now = Date.now();
    for (const [k, v] of this.pairingCodes.entries()) {
      if (now > v.expiresAtMs) this.pairingCodes.delete(k);
    }
  }

  checkRateLimit(clientKey: string): { allowed: boolean; retryAfterSec?: number } {
    const now = Date.now();
    const bucket = this.rateBuckets.get(clientKey);
    if (!bucket || now > bucket.resetAtMs) {
      return { allowed: true };
    }
    if (bucket.failures >= 10) {
      return { allowed: false, retryAfterSec: Math.ceil((bucket.resetAtMs - now) / 1000) };
    }
    return { allowed: true };
  }

  recordAuthFailure(clientKey: string): void {
    const now = Date.now();
    const bucket = this.rateBuckets.get(clientKey);
    if (!bucket || now > bucket.resetAtMs) {
      this.rateBuckets.set(clientKey, { failures: 1, resetAtMs: now + 5 * 60 * 1000 });
    } else {
      bucket.failures += 1;
    }
  }

  clearAuthFailures(clientKey: string): void {
    this.rateBuckets.delete(clientKey);
  }
}

import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { createReadStream, createWriteStream } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { PassThrough, Readable, Transform, Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { Client as SshClient, type SFTPWrapper, type Stats } from 'ssh2';
import type {
  ChunkedUploadInitResult, FileBrowserEntry, FileBrowserNode, FileListResult,
  FilePreviewResult, FileTransferJob,
} from '@taildeck/shared';
import { request, type IncomingMessage } from 'node:http';
import { isIP } from 'node:net';
import type { HubNodeInfo } from '@taildeck/shared';
import { detectDefaultSshKeyPath, type HubConfigManager } from './config.js';
import type { HubNodeDiscovery } from './discovery.js';

function shQuote(value: string) {
  return "'" + value.replaceAll("'", "'\\''") + "'";
}

const CHUNK = 4 * 1024 * 1024;
const BLOCK = 64 * 1024;
const controls = /[\x00-\x1f\x7f-\x9f]/;
const now = () => new Date().toISOString();
const ignore = () => {};
const conflict = () => Object.assign(new Error('目标文件已存在，请勾选覆盖或重命名'), { statusCode: 409 });

export function validateHubSegmentName(name: string): string {
  if (typeof name !== 'string' || !name.trim() || name === '.' || name === '..' ||
      /[\\/]/.test(name) || controls.test(name)) throw new Error('文件名无效，不能包含路径分隔符或控制字符');
  return name;
}

function checkPath(value: string, windows = false) {
  if (typeof value !== 'string' || !value || controls.test(value)) throw new Error('文件路径无效');
  if (windows) {
    const rest = value.replace(/^[a-z]:[\\/]/i, '');
    if (/^[\\/]{2}/.test(value) || /[:*?"<>|]/.test(rest) ||
        rest.split(/[\\/]/).some(s => s !== '.' && s !== '..' &&
          (/[. ]$/.test(s) || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(s)))) {
      throw new Error('Windows 文件路径无效');
    }
  }
  return value;
}

function within(p: typeof path, parent: string, child: string) {
  const rel = p.relative(parent, child);
  return !rel || (rel !== '..' && !rel.startsWith('..' + p.sep) && !p.isAbsolute(rel));
}

export function isHubProtectedPath(targetPath: string, homePath: string): boolean {
  if (!targetPath || !homePath || controls.test(targetPath) || /^~[\\/]*$/.test(targetPath)) return true;
  const p = /^(?:[a-z]:|\\)/i.test(targetPath) ? path.win32 : path.posix;
  const target = p.resolve(homePath, targetPath.replace(/^~[\\/]+/, ''));
  return target === p.parse(target).root || within(p, target, p.resolve(homePath));
}

const mime = new Map<string, string>(Object.entries({
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif',
  svg: 'image/svg+xml', pdf: 'application/pdf', zip: 'application/zip', gz: 'application/gzip',
  tgz: 'application/gzip', tar: 'application/x-tar', mp3: 'audio/mpeg', mp4: 'video/mp4',
  wav: 'audio/wav', mov: 'video/quicktime', webm: 'video/webm', json: 'application/json',
  html: 'text/html', htm: 'text/html', css: 'text/css', js: 'text/javascript',
  xml: 'application/xml', csv: 'text/csv', md: 'text/markdown',
}));
const plain = new Set('txt log yaml yml toml conf config ini env properties ts tsx jsx mjs cjs mts cts py rb rs go java kt swift c h cpp hpp cs php lua sql sh zsh bash ps1 bat vue svelte scss less jsonc jsonl mdx rst diff patch lock gitignore dockerignore graphql gradle dart r pl ex erl tf tex'.split(' '));

function guessMimeType(fileName: string): string {
  const ext = fileName.toLowerCase().split('.').pop() || '';
  return mime.get(ext) ?? (plain.has(ext) || /^(dockerfile|makefile|license|readme|\.env(\..*)?)$/i.test(fileName)
    ? 'text/plain' : 'application/octet-stream');
}

type Target = { host: string; port: number; username: string; identityFiles: string[] };
type Link = { conn: SshClient; sftp: SFTPWrapper; home: string };
type Slot = { ready: Promise<Link>; users: number; timer?: NodeJS.Timeout; conn?: SshClient };
type Upload = Pick<ChunkedUploadInitResult, 'nodeId' | 'destDir' | 'fileName' | 'totalSize'> & { overwrite?: boolean };
type Copy = Pick<FileTransferJob, 'sourceNodeId' | 'sourcePath' | 'destNodeId' | 'destPath'> & { overwrite?: boolean };
type Completed = { ok: true; entry: FileBrowserEntry; path: string };
type Download = { stream: Readable; fileName: string; mimeType: string; size?: number; isDir: boolean; cleanup: () => void };
type Writer = {
  write(offset: number, data: Buffer): Promise<void>;
  complete(): Promise<Completed>;
  abort(): Promise<void>;
};
type Session = Writer & {
  size: number; offset: number; timer: NodeJS.Timeout; pending: Promise<void>; release(): void;
};

function call(run: (cb: (err?: Error | null) => void) => void): Promise<void>;
function call<T>(run: (cb: (err: Error | undefined | null, result: T) => void) => void): Promise<T>;
function call<T>(run: (cb: (err?: Error | null, result?: T) => void) => void) {
  return new Promise<T | undefined>((resolve, reject) => run((err, result) => err ? reject(err) : resolve(result)));
}

class SftpPool {
  private slots = new Map<string, Slot>();
  private closed = false;

  async acquire(target: Target) {
    if (this.closed) throw new Error('SSH 连接池已关闭');
    const key = JSON.stringify(target);
    let slot = this.slots.get(key);
    if (!slot) {
      const created: Slot = { users: 0, ready: Promise.resolve().then(() => this.connect(target, created, key)) };
      this.slots.set(key, created);
      slot = created;
    }
    clearTimeout(slot.timer);
    slot.users++;
    try {
      const link = await slot.ready;
      let held = true;
      return new Direct(link, () => {
        if (!held) return;
        held = false;
        if (--slot.users === 0 && this.slots.get(key) === slot) {
          slot.timer = setTimeout(() => this.drop(key, slot), 90_000).unref();
        }
      });
    } catch (err) {
      this.drop(key, slot);
      throw err;
    }
  }

  private drop(key: string, slot: Slot) {
    if (this.slots.get(key) !== slot) return;
    this.slots.delete(key);
    clearTimeout(slot.timer);
    slot.conn?.end();
  }

  private async connect(target: Target, slot: Slot, key: string): Promise<Link> {
    const { host, username, port, identityFiles } = target;
    let failure: unknown = new Error('未找到 SSH 私钥或代理');
    for (const file of [...new Set(identityFiles), undefined]) {
      const privateKey = file ? await fs.readFile(file).catch(() => undefined) : undefined;
      if (file ? !privateKey : !process.env.SSH_AUTH_SOCK) continue;
      if (this.closed) throw new Error('SSH 连接池已关闭');
      const conn = slot.conn = new SshClient();
      try {
        return await new Promise<Link>((resolve, reject) => {
          let ready = false;
          const lost = (err?: unknown) => {
            if (ready && slot.conn === conn) this.drop(key, slot);
            reject(err instanceof Error ? err : new Error('SSH 连接已断开'));
          };
          conn.on('error', lost).once('close', lost).once('end', lost);
          conn.once('ready', () => conn.sftp((err, sftp) => {
            if (err) return lost(err);
            sftp.on('error', lost).once('close', lost).once('end', lost);
            sftp.realpath('.', (error, home) => {
              if (error || !home?.startsWith('/')) return lost(error);
              ready = true;
              resolve({ conn, sftp, home });
            });
          }));
          conn.connect({ host, username, port, privateKey, agent: privateKey ? undefined : process.env.SSH_AUTH_SOCK,
            readyTimeout: 15_000, keepaliveInterval: 15_000 });
        });
      } catch (err) {
        conn.end();
        failure = err;
      }
    }
    throw failure;
  }

  close() {
    this.closed = true;
    for (const [key, slot] of this.slots) this.drop(key, slot);
  }
}

function entry(p: typeof path, file: string, s: Stats | Awaited<ReturnType<typeof fs.lstat>>): FileBrowserEntry {
  return {
    name: p.basename(file), path: file, size: Number(s.size),
    kind: s.isSymbolicLink() ? 'symlink' : s.isDirectory() ? 'dir' : s.isFile() ? 'file' : 'other',
    mtimeMs: 'mtimeMs' in s ? Number(s.mtimeMs) : s.mtime * 1000,
    mode: (Number(s.mode) & 0o7777).toString(8).padStart(4, '0'), isHidden: p.basename(file).startsWith('.'),
  };
}

type Command = { input: Writable; output: Readable; done: Promise<void>; stop(): void };

function monitor(input: Writable, output: Readable, stderr: Readable, stop: () => void,
  watch: (finish: (code: number | null) => void, fail: (err: Error) => void) => void): Command {
  let detail = '';
  stderr.on('data', data => { detail = (detail + data.toString()).slice(-2048); });
  const done = new Promise<void>((resolve, reject) => {
    input.on('error', reject);
    output.on('error', reject);
    stderr.on('error', reject);
    watch(code => code === 0 ? resolve() : reject(new Error(detail.trim() || '文件命令执行失败')), reject);
  });
  done.catch(ignore);
  return { input, output, done, stop };
}

class Direct {
  readonly p: typeof path;
  readonly home: string;
  readonly s?: SFTPWrapper;
  constructor(private readonly link?: Link, readonly release: () => void = ignore) {
    this.p = link ? path.posix : path;
    this.home = link?.home ?? os.homedir();
    this.s = link?.sftp;
  }

  resolve(value: string) {
    checkPath(value, this.p.sep === '\\');
    if (value === '~') return this.home;
    return this.p.resolve(this.home, value.startsWith('~/') || (this.p.sep === '\\' && value.startsWith('~\\')) ? value.slice(2) : value);
  }

  real(file: string) {
    return this.s ? call<string>(cb => this.s!.realpath(file, cb)) : fs.realpath(file);
  }

  async stat(file: string, follow = false) {
    const method = follow ? 'stat' : 'lstat';
    const stat = this.s ? await call<Stats>(cb => this.s![method](file, cb)) : await fs[method](file);
    return entry(this.p, file, stat);
  }

  async lookup(file: string) {
    try { return await this.stat(file); }
    catch (err) {
      const code = (err as { code?: unknown }).code;
      if (code !== 'ENOENT' && code !== 2) throw err;
    }
  }

  async list(nodeId: string, dir: string): Promise<FileListResult> {
    const entries: FileBrowserEntry[] = [];
    const s = this.s;
    const names = s ? await call<import('ssh2').FileEntryWithStats[]>(cb => s.readdir(dir, cb)) : await fs.readdir(dir);
    let index = 0;
    await Promise.all(Array.from({ length: Math.min(16, names.length) }, async () => {
      while (index < names.length) {
        const item = names[index++];
        const name = typeof item === 'string' ? item : item.filename;
        if (name === '.' || name === '..' || name.includes('/') || controls.test(name)) continue;
        const file = this.p.join(dir, name);
        const e = typeof item === 'string' ? await this.lookup(file) : entry(this.p, file, item.attrs);
        if (!e) continue;
        if (e.kind === 'symlink') {
          e.symlinkTarget = await (s ? call<string>(cb => s.readlink(file, cb)) : fs.readlink(file)).catch(() => undefined);
        }
        entries.push(e);
      }
    }));
    entries.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name));
    const parent = this.p.dirname(dir);
    const roots = this.p.sep === '\\' ? (await Promise.all(Array.from('ABCDEFGHIJKLMNOPQRSTUVWXYZ', async c => {
      const root = c + ':\\';
      return fs.access(root).then(() => root, () => '');
    }))).filter(Boolean) : undefined;
    return { nodeId, path: dir, homePath: this.home, parentPath: parent === dir ? null : parent, entries, roots };
  }

  read(file: string, end?: number): Readable {
    const options = { highWaterMark: BLOCK, ...(end === undefined ? {} : { start: 0, end }) };
    return this.s ? this.s.createReadStream(file, options) : createReadStream(file, options);
  }

  async preview(nodeId: string, file: string): Promise<FilePreviewResult> {
    const { kind, name, size } = await this.stat(file, true);
    if (kind !== 'file') throw new Error('只能预览普通文件');
    const mimeType = guessMimeType(name);
    const result: FilePreviewResult = { nodeId, path: file, name, size, mimeType, previewKind: 'binary' };
    const image = mimeType.startsWith('image/');
    if (image ? size > CHUNK : !/^(text\/|application\/(json|xml)$)/.test(mimeType)) return result;
    const limit = image ? CHUNK : 256 * 1024;
    const chunks: Buffer[] = [];
    let length = 0;
    for await (const buf of this.read(file, limit - 1)) {
      chunks.push(buf.subarray(0, limit - length));
      length += buf.length;
      if (length >= limit) break;
    }
    const data = Buffer.concat(chunks);
    if (image) return { ...result, previewKind: 'image', content: `data:${mimeType};base64,${data.toString('base64')}` };
    if (data.subarray(0, 4096).includes(0)) return result;
    return { ...result, previewKind: 'text', content: data.toString('utf8'), truncated: size > limit };
  }

  async command(bin: 'tar' | 'rm', args: string[]): Promise<Command> {
    if (!this.link) {
      const child = spawn(bin, args, { windowsHide: true });
      return monitor(child.stdin, child.stdout, child.stderr, () => child.kill(), (finish, fail) => {
        child.once('error', fail).once('close', finish);
      });
    }
    // A short command can exit in the same SSH packet as channel setup.
    const command = [bin, ...args.map(shQuote)].join(' ');
    return new Promise<Command>((resolve, reject) => {
      this.link!.conn.exec(command, (err, channel) => {
        if (err) return reject(err);
        resolve(monitor(channel, channel, channel.stderr, () => channel.close(), finish => {
          let status: number | null = null;
          channel.once('exit', code => { status = code; });
          channel.once('close', (code?: number) => finish(code ?? status));
        }));
      });
    });
  }

  async archive(file: string, gzip: boolean) {
    const base = validateHubSegmentName(this.p.basename(file));
    const proc = await this.command('tar', [gzip ? '-czf' : '-cf', '-', '-C', this.p.dirname(file), '--', base]);
    proc.input.end();
    // A successful EOF must also mean tar exited successfully.
    const stream = new PassThrough({ highWaterMark: BLOCK });
    stream.on('error', ignore);
    stream.once('close', proc.stop);
    void pipeline(proc.output, stream, { end: false }).then(() => proc.done)
      .then(() => stream.end(), err => stream.destroy(err));
    return stream;
  }

  async download(file: string, _signal?: AbortSignal): Promise<Download> {
    const { name, kind, size } = await this.stat(file, true);
    if (kind !== 'file' && kind !== 'dir') throw new Error('不支持下载特殊文件');
    const isDir = kind === 'dir';
    const stream = isDir ? await this.archive(file, true) : this.read(file);
    return { stream, isDir, size: isDir ? undefined : size, fileName: isDir ? name + '.tar.gz' : name,
      mimeType: isDir ? 'application/gzip' : guessMimeType(name), cleanup: () => { stream.destroy(); } };
  }

  async guard(file: string) {
    if (isHubProtectedPath(file, this.home)) throw new Error('禁止修改根目录、主目录或其父目录');
    const canonical = this.p.join(await this.real(this.p.dirname(file)), this.p.basename(file));
    const home = await this.real(this.home);
    // Resolve directory aliases (including alternate case on macOS) but
    // never dereference the final component of a symbolic link.
    const physical = (await this.stat(canonical)).kind === 'dir' ? await this.real(canonical) : canonical;
    if (isHubProtectedPath(canonical, home) || isHubProtectedPath(physical, home)) throw new Error('禁止修改受保护目录');
    return checkPath(canonical, this.p.sep === '\\');
  }

  async mkdir(file: string) {
    if (this.s) await call(cb => this.s!.mkdir(file, cb));
    else await fs.mkdir(file);
  }

  async unlink(file: string) {
    if (this.s) await call(cb => this.s!.unlink(file, cb));
    else await fs.unlink(file);
  }

  async remove(file: string) {
    const safe = await this.guard(file);
    const info = await this.stat(safe);
    if (info.kind !== 'dir') return this.unlink(safe);
    if (!this.s) return fs.rm(safe, { recursive: true, force: true });
    const proc = await this.command('rm', ['-rf', '--', safe]);
    proc.input.end();
    proc.output.resume();
    await proc.done;
  }

  async move(from: string, to: string) {
    if (this.s) await call(cb => this.s!.rename(from, to, cb));
    else await fs.rename(from, to);
  }

  async publish(temp: string, final: string, overwrite: boolean) {
    const existing = await this.lookup(final);
    if (existing && !overwrite) throw conflict();
    if (existing?.kind === 'dir') throw new Error('不能用文件覆盖目录');
    if (!this.s && !overwrite) {
      // Atomic no-clobber publication even if another upload wins the race.
      await fs.link(temp, final).catch(err => { throw err.code === 'EEXIST' ? conflict() : err; });
      await fs.unlink(temp);
      return;
    }
    if (this.s && existing) {
      try {
        await call(cb => this.s!.ext_openssh_rename(temp, final, cb));
        return;
      } catch (err) {
        if ((err as { code?: number }).code !== 8 && !/unsupported|not support/i.test(String(err))) throw err;
      }
      await this.unlink(final);
    }
    await this.move(temp, final);
  }

  async writer(temp: string, final: string, overwrite: boolean, _size: number): Promise<Writer> {
    const s = this.s;
    const handle = s ? await call<Buffer>(cb => s.open(temp, 'wx', 0o600, cb)) : await fs.open(temp, 'wx', 0o600);
    let closed = false;
    const close = async () => {
      if (closed) return;
      closed = true;
      if (Buffer.isBuffer(handle)) await call(cb => s!.close(handle, cb));
      else await handle.close();
    };
    return {
      async write(offset, data) {
        if (Buffer.isBuffer(handle)) {
          await call(cb => s!.write(handle, data, 0, data.length, offset, cb));
        } else {
          for (let pos = 0; pos < data.length;) {
            const { bytesWritten } = await handle.write(data, pos, data.length - pos, offset + pos);
            if (!bytesWritten) throw new Error('文件写入失败');
            pos += bytesWritten;
          }
        }
      },
      complete: async () => {
        await close();
        await this.publish(temp, final, overwrite);
        return { ok: true, entry: await this.stat(final), path: final };
      },
      abort: async () => {
        await close().catch(ignore);
        await this.unlink(temp).catch(ignore);
      },
    };
  }
}

// Bind the token and destination to one operation, including all upload chunks.
// node:http deliberately does not follow redirects carrying credentials.
class Workstation {
  readonly p: typeof path;
  readonly release = ignore;
  private home?: string;

  constructor(private readonly node: HubNodeInfo, private readonly token: string) {
    this.p = /^win/i.test(node.os) ? path.win32 : path.posix;
    if (!isIP(node.tailscaleIp)) throw new Error('工作站 IP 地址无效');
  }

  private async request(route: string, method = 'GET', body?: object, signal?: AbortSignal) {
    const raw = Buffer.isBuffer(body);
    const data = raw ? body : body && Buffer.from(JSON.stringify({ ...body, nodeId: 'local' }));
    const response = await new Promise<IncomingMessage>((resolve, reject) => {
      const req = request({
        hostname: this.node.tailscaleIp, port: this.node.taildeckPort || 4390, method, signal,
        path: '/api/files/' + route,
        headers: { Authorization: 'Bearer ' + this.token, ...(data && {
          'Content-Type': raw ? 'application/octet-stream' : 'application/json', 'Content-Length': data.length,
        }) },
      }, resolve);
      req.on('error', reject);
      req.setTimeout(90_000, () => req.destroy(new Error('工作站请求超时')));
      req.end(data);
    });
    if (response.statusCode && response.statusCode >= 200 && response.statusCode < 300) return response;
    const error = await this.parse<{ message?: string; error?: string }>(response).catch(() => undefined);
    throw Object.assign(new Error(error?.message || error?.error || '工作站文件请求失败'), { statusCode: response.statusCode });
  }

  private async parse<T>(res: IncomingMessage): Promise<T> {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const buf of res) {
      size += buf.length;
      if (size > 32 * 1024 * 1024) throw new Error('工作站元数据过大');
      parts.push(buf);
    }
    return JSON.parse(Buffer.concat(parts).toString('utf8'));
  }

  private async json<T>(route: string, method = 'GET', body?: object, signal?: AbortSignal) {
    return this.parse<T>(await this.request(route, method, body, signal));
  }

  resolve(value: string) {
    checkPath(value, this.p.sep === '\\');
    if (!this.home) return value;
    if (value === '~') return this.home;
    return this.p.resolve(this.home, /^~[\\/]/.test(value) ? value.slice(2) : value);
  }

  async list(nodeId: string, dir: string): Promise<FileListResult> {
    const result = await this.json<FileListResult>('list?' + new URLSearchParams({ nodeId: 'local', path: dir }));
    this.home = result.homePath;
    return { ...result, nodeId };
  }

  async real(file: string) {
    if (!this.home && !this.p.isAbsolute(file)) await this.list(this.node.id, '~');
    return this.resolve(file);
  }

  async lookup(value: string) {
    const file = await this.real(value);
    const dir = this.p.dirname(file);
    const result = await this.list(this.node.id, dir);
    if (dir === file) return { kind: 'dir' as const, name: '', size: 0 };
    return result.entries.find(e => !this.p.relative(e.path, file));
  }

  async stat(file: string) {
    const info = await this.lookup(file);
    if (!info) throw new Error('工作站源文件不存在');
    return info;
  }

  async guard(file: string) {
    const resolved = await this.real(file);
    if (!this.home) await this.list(this.node.id, '~');
    if (isHubProtectedPath(resolved, this.home!)) throw new Error('工作站路径受保护');
    return resolved;
  }

  async preview(nodeId: string, file: string) {
    const result = await this.json<FilePreviewResult>('preview?' + new URLSearchParams({ nodeId: 'local', path: file }));
    return { ...result, nodeId };
  }

  async download(file: string, signal?: AbortSignal): Promise<Download> {
    const stream = await this.request('download?' + new URLSearchParams({ nodeId: 'local', path: file }), 'GET', undefined, signal);
    stream.on('error', ignore);
    const mimeType = stream.headers['content-type']?.split(';')[0] || guessMimeType(file);
    const name = this.p.basename(file);
    const encoded = /filename\*=UTF-8''([^;]+)/i.exec(stream.headers['content-disposition'] || '');
    let fileName = name;
    try { if (encoded) fileName = validateHubSegmentName(decodeURIComponent(encoded[1])); } catch { /* use basename */ }
    const isDir = fileName === name + '.tar.gz' || (mimeType === 'application/gzip' && !stream.headers['content-length'] && !/\.(gz|tgz)$/i.test(name));
    return { stream, fileName: isDir ? name + '.tar.gz' : fileName, mimeType, isDir,
      size: stream.headers['content-length'] ? Number(stream.headers['content-length']) : undefined,
      cleanup: () => { stream.destroy(); } };
  }

  async mkdir(file: string) {
    await this.json('mkdir', 'POST', { parentPath: this.p.dirname(file), name: this.p.basename(file) });
  }

  async move(file: string, to: string) {
    if (this.p.dirname(file) !== this.p.dirname(to)) throw new Error('工作站仅支持同目录改名');
    await this.json('rename', 'POST', { path: file, newName: this.p.basename(to) });
  }

  delete(paths: string[]) {
    return this.json<{ ok: true; removed: string[] }>('delete', 'POST', { paths });
  }

  async remove(file: string) { await this.delete([file]); }

  async writer(_temp: string, final: string, overwrite: boolean, totalSize: number, signal?: AbortSignal): Promise<Writer> {
    const init = await this.json<ChunkedUploadInitResult>('upload/init', 'POST', {
      destDir: this.p.dirname(final), fileName: this.p.basename(final), totalSize, overwrite,
    }, signal);
    if (!/^[a-zA-Z0-9_-]+$/.test(init.uploadId)) throw new Error('工作站返回了无效的上传会话');
    const route = 'upload/' + init.uploadId;
    return {
      write: async (offset, data) => {
        const ack = await this.json<{ bytesReceived: number }>(route + '/chunk?offset=' + offset, 'PUT', data, signal);
        if (ack.bytesReceived !== offset + data.length) throw new Error('工作站确认的上传偏移不正确');
      },
      complete: () => this.json<Completed>(route + '/complete', 'POST', {}, signal),
      abort: async () => { await this.json(route, 'DELETE'); },
    };
  }
}

type Endpoint = Direct | Workstation;

function child(d: Endpoint, parent: string, name: string) {
  return d.resolve(d.p.join(parent, validateHubSegmentName(name)));
}

async function destination(d: Endpoint, value: string) {
  const file = d instanceof Workstation ? await d.real(value) : d.resolve(value);
  if (file === d.p.parse(file).root) return file;
  return child(d, await d.real(d.p.dirname(file)), d.p.basename(file));
}

export class HubFileService {
  constructor(private readonly configManager: HubConfigManager, private readonly discovery: HubNodeDiscovery) {}

  async listNodes(): Promise<FileBrowserNode[]> {
    return (await this.discovery.listNodes()).filter(n => n.isSelf || (n.online &&
      ((n.taildeckReachable && n.hasToken) || n.sshReachable))).map(n => {
      const home = n.isSelf ? os.homedir() : '~';
      return { id: n.id, label: n.name, os: n.os, online: true, defaultPath: home,
        kind: n.isSelf ? 'local' : n.taildeckReachable && n.hasToken ? 'workstation' : 'ssh',
        quickPaths: [{ label: '主目录', path: home }] };
    });
  }

  private async connect(id: string) {
    const node = await this.discovery.findNode(id);
    if (!node || (!node.isSelf && !node.online)) throw new Error('节点不存在或已离线');
    if (node.isSelf) return new Direct();
    const ov = this.configManager.findNodeOverride(node.id, node.tailscaleIp)?.data;
    if (node.taildeckReachable && node.hasToken) {
      if (!ov?.taildeckToken) throw new Error('工作站令牌未配置');
      return new Workstation(node, ov.taildeckToken);
    }
    if (!node.sshReachable) throw new Error('节点不可访问');
    const key = ov?.sshKeyPath || this.configManager.get().defaultSshKeyPath || detectDefaultSshKeyPath();
    if (!key) throw new Error('Hub 未配置 SSH 私钥');
    return this.pool.acquire({ host: node.tailscaleIp, username: node.sshUser || 'ubuntu',
      port: node.sshPort || 22, identityFiles: [key.replace(/^~\//, os.homedir() + '/')] });
  }

  private pool = new SftpPool();
  private uploads = new Map<string, Session>();
  private jobs: FileTransferJob[] = [];
  private active = new Map<string, { controller: AbortController; done: Promise<void> }>();
  private closed = false;

  private async acquire(id: string): Promise<Endpoint> {
    if (this.closed) throw new Error('文件服务已关闭');
    const endpoint = await this.connect(id);
    if (this.closed) {
      endpoint.release();
      throw new Error('文件服务已关闭');
    }
    return endpoint;
  }

  private async using<T>(id: string, run: (d: Endpoint) => Promise<T>) {
    const d = await this.acquire(id);
    try { return await run(d); } finally { d.release(); }
  }

  listDir(nodeId: string, dirPath?: string): Promise<FileListResult> {
    return this.using(nodeId, d => d.list(nodeId, d.resolve(dirPath || '~')));
  }

  previewFile(nodeId: string, filePath: string): Promise<FilePreviewResult> {
    return this.using(nodeId, d => d.preview(nodeId, d.resolve(filePath)));
  }

  async openDownload(nodeId: string, filePath: string): Promise<Download> {
    const d = await this.acquire(nodeId);
    try {
      const item = await d.download(d.resolve(filePath));
      const cleanup = () => { item.cleanup(); d.release(); };
      item.stream.once('close', d.release).once('end', d.release).once('error', d.release);
      return { ...item, cleanup };
    } catch (err) { d.release(); throw err; }
  }

  async mkdir(nodeId: string, parentPath: string, name: string) {
    return this.using(nodeId, async d => {
      const parent = d.resolve(parentPath);
      const file = child(d, d instanceof Workstation ? await d.real(parent) : parent, name);
      await d.mkdir(file);
      return { ok: true as const, path: file };
    });
  }

  async rename(nodeId: string, filePath: string, newName: string) {
    return this.using(nodeId, async d => {
      const file = d instanceof Workstation ? await d.real(d.resolve(filePath)) : d.resolve(filePath);
      const to = child(d, d.p.dirname(file), newName);
      if (d instanceof Direct) {
        await d.guard(file);
        if (await d.lookup(to)) throw conflict();
      }
      await d.move(file, to);
      return { ok: true as const, path: to };
    });
  }

  async remove(nodeId: string, paths: string[]) {
    if (!Array.isArray(paths)) throw new Error('删除列表无效');
    return this.using(nodeId, async d => {
      const removed = [...new Set(paths.map(value => d.resolve(value)))];
      if (d instanceof Workstation) return d.delete(removed);
      for (const file of removed) await d.guard(file);
      for (const file of removed) await d.remove(file);
      return { ok: true as const, removed };
    });
  }

  async initUpload(input: Upload): Promise<ChunkedUploadInitResult> {
    const { nodeId, totalSize, fileName } = input;
    validateHubSegmentName(fileName);
    if (!Number.isSafeInteger(totalSize) || totalSize < 0) throw new Error('文件大小无效');
    const d = await this.acquire(nodeId);
    try {
      const uploadId = randomUUID();
      const destDir = await d.real(d.resolve(input.destDir));
      const finalPath = child(d, destDir, fileName);
      const existing = d instanceof Workstation ? undefined : await d.lookup(finalPath);
      if (existing && input.overwrite !== true) throw conflict();
      if (existing?.kind === 'dir') throw new Error('目标为目录');
      const temp = child(d, destDir, '.taildeck-up-' + uploadId + '.part');
      const writer = await d.writer(temp, finalPath, input.overwrite === true, totalSize);
      if (this.closed) {
        await writer.abort();
        throw new Error('文件服务已关闭');
      }
      const timer = setTimeout(() => void this.abortUpload(uploadId), 30 * 60_000).unref();
      this.uploads.set(uploadId, { ...writer, timer, size: totalSize, offset: 0, pending: Promise.resolve(), release: d.release });
      return { nodeId, totalSize, fileName, uploadId, destDir, finalPath, chunkSize: CHUNK };
    } catch (err) { d.release(); throw err; }
  }

  // Serialize writes, completion and expiry for each handle independently.
  private async serial<T>(id: string, work: (s: Session) => Promise<T>): Promise<T> {
    const s = this.uploads.get(id);
    if (!s) throw new Error('上传会话不存在或已过期');
    const result = s.pending.then(() => {
      if (!this.uploads.has(id)) throw new Error('上传会话已关闭');
      return work(s);
    });
    s.pending = result.then(ignore, ignore);
    return result;
  }

  writeUploadChunk(uploadId: string, offset: number, chunk: Buffer) {
    return this.serial(uploadId, async s => {
      if (offset !== s.offset) throw Object.assign(new Error('分片偏移不连续'), { statusCode: 409, bytesReceived: s.offset });
      if (!Buffer.isBuffer(chunk) || chunk.length > CHUNK || offset + chunk.length > s.size + 64) {
        throw new Error('上传分片超出允许大小');
      }
      if (chunk.length) await s.write(offset, chunk);
      s.offset += chunk.length;
      s.timer.refresh();
      return { ok: true as const, bytesReceived: s.offset };
    });
  }

  private finish(id: string, s: Session) {
    clearTimeout(s.timer);
    this.uploads.delete(id);
    s.release();
  }

  completeUpload(uploadId: string): Promise<Completed> {
    return this.serial(uploadId, async s => {
      if (s.offset !== s.size) throw new Error('上传字节数与声明大小不一致');
      try { return await s.complete(); }
      catch (err) { await s.abort().catch(ignore); throw err; }
      finally { this.finish(uploadId, s); }
    });
  }

  async abortUpload(uploadId: string) {
    await this.serial(uploadId, async s => {
      try { await s.abort(); } finally { this.finish(uploadId, s); }
    }).catch(ignore);
    return { ok: true as const };
  }

  private emit(job: FileTransferJob) {
    job.updatedAt = now();
  }

  async startTransfer(input: Copy): Promise<FileTransferJob> {
    const { sourceNodeId, destNodeId } = input;
    const overwrite = input.overwrite === true;
    const src = await this.acquire(sourceNodeId);
    let dst: Endpoint | undefined;
    try {
      dst = sourceNodeId === destNodeId ? src : await this.acquire(destNodeId);
      const sourcePath = await src.real(src.resolve(input.sourcePath));
      const info = await src.stat(sourcePath);
      const isDir = info.kind === 'dir';
      if (!isDir && info.kind !== 'file') throw new Error('仅支持普通文件和目录');
      const fileName = validateHubSegmentName(src.p.basename(sourcePath));
      const requested = dst.resolve(input.destPath);
      let destPath = await destination(dst, requested);
      if ((await dst.lookup(destPath))?.kind === 'dir') {
        destPath = child(dst, await dst.real(destPath), fileName);
      }
      if (src === dst && (within(src.p, sourcePath, destPath) || within(src.p, destPath, sourcePath))) {
        throw new Error('源路径与目标路径不能相同或相互包含');
      }
      const existing = await dst.lookup(destPath);
      if (existing && !overwrite) throw conflict();
      if (existing && (existing.kind === 'dir') !== isDir) throw new Error('源与目标类型不匹配');
      if (existing) await dst.guard(destPath);
      if (this.closed) throw new Error('文件服务已关闭');
      const job: FileTransferJob = {
        id: randomUUID(), kind: 'copy', sourceNodeId, sourcePath, destNodeId, destPath, fileName, isDir,
        status: 'running', bytesTransferred: 0, totalBytes: isDir ? 0 : info.size,
        speedBps: 0, startedAt: now(), updatedAt: now(),
      };
      this.jobs.unshift(job);
      const controller = new AbortController();
      const done = this.run(job, src, dst, overwrite, controller.signal);
      this.active.set(job.id, { controller, done });
      this.emit(job);
      return { ...job };
    } catch (err) {
      src.release();
      if (dst !== src) dst?.release();
      throw err;
    }
  }

  private async run(job: FileTransferJob, src: Endpoint, dst: Endpoint, overwrite: boolean, signal: AbortSignal) {
    let time = Date.now();
    let count = 0;
    const meter = () => new Transform({
      transform: (data: Buffer, _, next) => {
        job.bytesTransferred += data.length;
        const at = Date.now();
        if (at - time >= 250) {
          job.speedBps = Math.round((job.bytesTransferred - count) * 1000 / (at - time));
          time = at;
          count = job.bytesTransferred;
          this.emit(job);
        }
        next(null, data);
      },
    });
    try {
      await Promise.resolve();
      signal.throwIfAborted();
      if (job.isDir) await this.copyDirectory(job, src, dst, overwrite, signal, meter);
      else await this.copyFile(src, dst, job.sourcePath, job.destPath, job.totalBytes, overwrite, signal, meter(), job.id);
      job.status = 'done';
    } catch (err) {
      job.status = signal.aborted ? 'aborted' : 'failed';
      if (!signal.aborted) job.error = err instanceof Error ? err.message : String(err);
    } finally {
      src.release();
      if (src !== dst) dst.release();
      job.finishedAt = now();
      job.speedBps = 0;
      this.active.delete(job.id);
      let finished = 0;
      this.jobs = this.jobs.filter(j => j.status === 'running' || ++finished <= 60);
      this.emit(job);
    }
  }

  private async copyFile(src: Endpoint, dst: Endpoint, from: string, to: string, size: number,
    overwrite: boolean, signal: AbortSignal, meter: Transform, id: string) {
    const temp = child(dst, dst.p.dirname(to), '.taildeck-copy-' + id + '.part');
    signal.throwIfAborted();
    const source = await src.download(from, signal);
    // Destination setup can await HTTP while the source is already opening.
    source.stream.on('error', ignore);
    try {
      signal.throwIfAborted();
      if (source.isDir) throw new Error('源文件类型已改变');
      if (dst instanceof Workstation) {
        const writer = await dst.writer(temp, to, overwrite, size, signal);
        try {
          await pipeline(source.stream, meter, async function (chunks) {
            const buffer = Buffer.allocUnsafe(Math.min(CHUNK, Math.max(size, 1)));
            let offset = 0;
            let used = 0;
            for await (const data of chunks) {
              if (offset + used + data.length > size) throw new Error('源文件大小已改变');
              for (let pos = 0; pos < data.length;) {
                const n = data.copy(buffer, used, pos);
                used += n;
                pos += n;
                if (used === buffer.length) {
                  await writer.write(offset, buffer);
                  offset += used;
                  used = 0;
                }
              }
            }
            if (offset + used !== size) throw new Error('传输大小不一致');
            if (used) await writer.write(offset, buffer.subarray(0, used));
          }, { signal });
          signal.throwIfAborted();
          await writer.complete();
        } catch (err) { await writer.abort().catch(ignore); throw err; }
        return;
      }
      const options = { flags: 'wx' as const, mode: 0o600, highWaterMark: BLOCK };
      const out = dst.s ? dst.s.createWriteStream(temp, options) : createWriteStream(temp, options);
      let opened = false;
      out.once('open', () => { opened = true; });
      try {
        await pipeline(source.stream, meter, out, { signal });
        if ((await dst.stat(temp)).size !== size) throw new Error('传输字节数与源文件不一致');
        signal.throwIfAborted();
        await dst.publish(temp, to, overwrite);
      } catch (err) {
        if (opened) await dst.unlink(temp).catch(ignore);
        throw err;
      }
    } finally { source.cleanup(); }
  }

  private async copyDirectory(job: FileTransferJob, src: Endpoint, dst: Endpoint, overwrite: boolean,
    signal: AbortSignal, meter: () => Transform) {
    const { sourcePath, destPath, id } = job;
    const parent = dst.p.dirname(destPath);
    const stage = child(dst, parent, '.taildeck-copy-' + id + '.part');
    const backup = child(dst, parent, '.taildeck-old-' + id);
    let staged = stage;
    await dst.mkdir(stage);
    try {
      signal.throwIfAborted();
      if (src instanceof Workstation || dst instanceof Workstation) {
        // The HTTP API has no untar operation. Preserve empty directories and
        // stream each regular file, without following links outside the tree.
        const walk = async (from: string, to: string): Promise<void> => {
          signal.throwIfAborted();
          for (const e of (await src.list(job.sourceNodeId, from)).entries) {
            signal.throwIfAborted();
            if (e.name === dst.p.basename(stage)) throw new Error('禁止将目录复制到自身内部');
            const target = child(dst, to, e.name);
            const source = child(src, from, e.name);
            if (e.kind === 'dir') {
              await dst.mkdir(target);
              await walk(source, target);
            } else if (e.kind === 'file') {
              await this.copyFile(src, dst, source, target, e.size, false, signal, meter(), randomUUID());
            } else throw new Error('工作站目录传输不支持符号链接或特殊文件');
          }
        };
        await walk(sourcePath, stage);
      } else {
        const stream = await src.archive(sourcePath, false);
        let tar: Command | undefined;
        try {
          tar = await dst.command('tar', ['-xf', '-', '-C', stage, '--strip-components=1']);
          tar.output.resume();
          const stop = tar.stop;
          signal.addEventListener('abort', stop, { once: true });
          try {
            signal.throwIfAborted();
            await pipeline(stream, meter(), tar.input, { signal });
            await tar.done;
          } finally { signal.removeEventListener('abort', stop); }
        } finally {
          stream.destroy();
          if (tar) {
            tar.stop();
            await tar.done.catch(ignore);
          }
        }
      }
      signal.throwIfAborted();
      const existing = await dst.lookup(destPath);
      if (existing) {
        if (!overwrite) throw conflict();
        if (existing.kind !== 'dir') throw new Error('目标类型已改变');
        await dst.guard(destPath);
        await dst.move(destPath, backup);
      }
      try { await dst.move(stage, destPath); }
      catch (err) {
        if (existing) await dst.move(backup, destPath);
        throw err;
      }
      staged = '';
      if (existing) await dst.remove(backup);
    } finally {
      if (staged) await dst.remove(stage).catch(ignore);
    }
  }

  listTransfers(): FileTransferJob[] {
    return this.jobs.map(job => ({ ...job }));
  }

  abortTransfer(jobId: string): boolean {
    const task = this.active.get(jobId);
    if (!task || task.controller.signal.aborted) return false;
    task.controller.abort();
    return true;
  }

  async close(): Promise<void> {
    this.closed = true;
    for (const task of this.active.values()) task.controller.abort();
    await Promise.all([...Array.from(this.active.values(), t => t.done), ...Array.from(this.uploads.keys(), id => this.abortUpload(id))]);
    this.pool.close();
  }
}

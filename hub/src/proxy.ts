import type { FastifyReply, FastifyRequest } from 'fastify';
import type { HubNodeInfo } from '@taildeck/shared';
import WebSocket from 'ws';
import { attachHubKeepalive } from './terminal.js';

function resolveUpstreamHost(node: HubNodeInfo): string {
  return node.isSelf ? '127.0.0.1' : node.tailscaleIp;
}

export async function proxyHttpToNode(
  req: FastifyRequest,
  reply: FastifyReply,
  node: HubNodeInfo,
  savedToken: string | undefined,
  subPath: string
): Promise<unknown> {
  const host = resolveUpstreamHost(node);
  const port = node.taildeckPort || 4390;

  // Preserve original query string from req.url
  const qIndex = req.url.indexOf('?');
  const rawQuery = qIndex >= 0 ? req.url.slice(qIndex) : '';
  const cleanSub = subPath.startsWith('/') ? subPath : `/${subPath}`;
  const targetUrl = `http://${host}:${port}/api${cleanSub}${rawQuery}`;

  const overrideHeader = req.headers['x-taildeck-node-token'];
  const nodeToken = (typeof overrideHeader === 'string' && overrideHeader.trim()) || savedToken || '';

  const headers: Record<string, string> = {};
  if (nodeToken) {
    headers.authorization = `Bearer ${nodeToken}`;
  }
  const contentType = req.headers['content-type'];
  if (typeof contentType === 'string' && contentType) {
    headers['content-type'] = contentType;
  }
  const accept = req.headers.accept;
  if (typeof accept === 'string' && accept) {
    headers.accept = accept;
  }

  let body: BodyInit | undefined;
  const method = req.method.toUpperCase();
  if (method !== 'GET' && method !== 'HEAD' && req.body !== undefined) {
    if (Buffer.isBuffer(req.body)) {
      body = new Uint8Array(req.body);
    } else if (typeof req.body === 'string') {
      body = req.body;
    } else {
      body = JSON.stringify(req.body);
      if (!headers['content-type']) {
        headers['content-type'] = 'application/json';
      }
    }
  }

  try {
    const upstream = await fetch(targetUrl, {
      method,
      headers,
      body,
      signal: AbortSignal.timeout(180000),
    });

    if (upstream.status === 401) {
      return reply.code(401).send({
        error: 'NODE_TOKEN_REQUIRED',
        nodeId: node.id,
        message: `目标节点 ${node.name} 的 TailDeck Token 未配置或已失效，请在节点设置中更新访问令牌`,
      });
    }

    const resContentType = upstream.headers.get('content-type');
    if (resContentType) {
      reply.header('content-type', resContentType);
    }
    const disposition = upstream.headers.get('content-disposition');
    if (disposition) {
      reply.header('content-disposition', disposition);
    }

    const buf = Buffer.from(await upstream.arrayBuffer());
    return reply.code(upstream.status).send(buf);
  } catch (err) {
    const msg = err instanceof Error ? err.message : String(err);
    return reply.code(502).send({
      error: 'NODE_UNREACHABLE',
      nodeId: node.id,
      message: `无法连接 ${node.name} (${host}:${port})，请确认该机器在线且 TailDeck 已启动（${msg}）`,
    });
  }
}

export function proxyWsToNode(
  clientWs: WebSocket,
  req: FastifyRequest,
  node: HubNodeInfo,
  savedToken: string | undefined,
  upstreamWsPath: '/ws' | '/ws/terminal'
): void {
  const host = resolveUpstreamHost(node);
  const port = node.taildeckPort || 4390;

  const qIndex = req.url.indexOf('?');
  const incomingParams = new URLSearchParams(qIndex >= 0 ? req.url.slice(qIndex + 1) : '');
  // Strip hub device token before forwarding to node, replace with node's TailDeck token
  incomingParams.delete('token');
  const nodeToken = incomingParams.get('nodeToken') || savedToken || '';
  incomingParams.delete('nodeToken');
  if (nodeToken) {
    incomingParams.set('token', nodeToken);
  }

  const qs = incomingParams.toString();
  const targetUrl = `ws://${host}:${port}${upstreamWsPath}${qs ? `?${qs}` : ''}`;

  const stopClientKeepalive = attachHubKeepalive(clientWs);
  const pendingFrames: Array<{ data: WebSocket.RawData; isBinary: boolean }> = [];

  const upstreamWs = new WebSocket(targetUrl, {
    handshakeTimeout: 12000,
    headers: nodeToken ? { Authorization: `Bearer ${nodeToken}` } : undefined,
  });

  const stopUpstreamKeepalive = attachHubKeepalive(upstreamWs);

  const cleanup = () => {
    stopClientKeepalive();
    stopUpstreamKeepalive();
    if (upstreamWs.readyState === WebSocket.OPEN || upstreamWs.readyState === WebSocket.CONNECTING) {
      try {
        upstreamWs.close();
      } catch {
        // ignore
      }
    }
    if (clientWs.readyState === WebSocket.OPEN) {
      try {
        clientWs.close();
      } catch {
        // ignore
      }
    }
  };

  upstreamWs.on('open', () => {
    for (const frame of pendingFrames) {
      upstreamWs.send(frame.data, { binary: frame.isBinary });
    }
    pendingFrames.length = 0;
  });

  upstreamWs.on('message', (data, isBinary) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      clientWs.send(data, { binary: isBinary });
    }
  });

  upstreamWs.on('close', (code, reason) => {
    stopClientKeepalive();
    stopUpstreamKeepalive();
    if (clientWs.readyState === WebSocket.OPEN) {
      const safeCode = code >= 1000 && code <= 4999 && code !== 1005 && code !== 1006 ? code : 1000;
      clientWs.close(safeCode, reason.toString('utf8').slice(0, 120));
    }
  });

  upstreamWs.on('error', (err) => {
    if (clientWs.readyState === WebSocket.OPEN) {
      if (upstreamWsPath === '/ws/terminal') {
        clientWs.send(JSON.stringify({ type: 'error', message: `无法连接节点 ${node.name} 终端: ${err.message}` }));
      }
      clientWs.close(1011, 'Upstream unavailable');
    }
    cleanup();
  });

  clientWs.on('message', (data, isBinary) => {
    if (upstreamWs.readyState === WebSocket.OPEN) {
      upstreamWs.send(data, { binary: isBinary });
    } else if (upstreamWs.readyState === WebSocket.CONNECTING && pendingFrames.length < 100) {
      pendingFrames.push({ data, isBinary });
    }
  });

  clientWs.on('close', cleanup);
  clientWs.on('error', cleanup);
}

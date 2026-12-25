import dns from 'node:dns/promises';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import type { WorkbenchNetworkMode } from './types.js';

export interface EgressProxyAuditEvent {
  allowed: boolean;
  host: string;
  port: number;
  method: string;
  reason?: string;
}

export interface WorkbenchEgressProxyOptions {
  socketPath: string;
  networkMode: WorkbenchNetworkMode;
  allowedDomains: string[];
  upstreamProxyUrl?: string;
  maxRequests?: number;
  maxBytes?: number;
  onAudit?: (evt: EgressProxyAuditEvent) => void;
}

const ALLOWED_PORTS = new Set([80, 443]);
const ALLOWED_HTTP_METHODS = new Set(['GET', 'HEAD']);

/**
 * 严格判定 IPv4 / IPv6 地址是否属于回环、私有内网、链路本地、云元数据、多播或保留地址。
 * 所有非公网单播地址一律拦截，防止沙箱内脚本通过任何方式访问宿主 127.0.0.1 / 内网 / 元数据。
 */
export function isBlockedIpAddress(rawIp: string): { blocked: boolean; reason?: string } {
  let ip = String(rawIp || '').trim().toLowerCase();
  if (!ip) return { blocked: true, reason: '空 IP 地址' };
  if (ip.startsWith('[') && ip.endsWith(']')) ip = ip.slice(1, -1);
  // 去掉 zone id (e.g. fe80::1%eth0)
  const zoneIdx = ip.indexOf('%');
  if (zoneIdx >= 0) ip = ip.slice(0, zoneIdx);

  // IPv4-mapped IPv6 (e.g. ::ffff:127.0.0.1 or ::ffff:7f00:1)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) {
      return isBlockedIpAddress(tail);
    }
    const hexParts = tail.split(':');
    if (hexParts.length === 2) {
      const hi = parseInt(hexParts[0], 16);
      const lo = parseInt(hexParts[1], 16);
      if (Number.isFinite(hi) && Number.isFinite(lo)) {
        const mapped = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
        return isBlockedIpAddress(mapped);
      }
    }
    return { blocked: true, reason: `禁止 IPv4 映射地址 (${ip})` };
  }

  if (net.isIPv4(ip)) {
    const parts = ip.split('.').map((n) => Number(n));
    if (parts.length !== 4 || parts.some((n) => !Number.isInteger(n) || n < 0 || n > 255)) {
      return { blocked: true, reason: `非法 IPv4 (${ip})` };
    }
    const [a, b, c] = parts;
    if (a === 0) return { blocked: true, reason: '禁止 0.0.0.0/8 保留网段' };
    if (a === 10) return { blocked: true, reason: '禁止 10.0.0.0/8 私有内网' };
    if (a === 100 && b >= 64 && b <= 127) return { blocked: true, reason: '禁止 100.64.0.0/10 CGNAT 内网' };
    if (a === 127) return { blocked: true, reason: '禁止 127.0.0.0/8 本机回环地址' };
    if (a === 169 && b === 254) return { blocked: true, reason: '禁止 169.254.0.0/16 链路本地/云元数据地址' };
    if (a === 172 && b >= 16 && b <= 31) return { blocked: true, reason: '禁止 172.16.0.0/12 私有内网' };
    if (a === 192 && b === 0 && c === 0) return { blocked: true, reason: '禁止 192.0.0.0/24 保留地址' };
    if (a === 192 && b === 0 && c === 2) return { blocked: true, reason: '禁止 TEST-NET-1' };
    if (a === 192 && b === 168) return { blocked: true, reason: '禁止 192.168.0.0/16 私有内网' };
    if (a === 198 && (b === 18 || b === 19)) return { blocked: true, reason: '禁止 198.18.0.0/15 基准测试网段' };
    if (a >= 224) return { blocked: true, reason: '禁止多播/保留地址段' };
    return { blocked: false };
  }

  if (net.isIPv6(ip)) {
    if (ip === '::' || ip === '::1') return { blocked: true, reason: '禁止 IPv6 未指定/回环地址' };
    const firstHex = ip.split(':')[0] || '0';
    const first = parseInt(firstHex, 16);
    if (!Number.isFinite(first)) return { blocked: true, reason: `非法 IPv6 (${ip})` };
    if ((first & 0xfe00) === 0xfc00) return { blocked: true, reason: '禁止 fc00::/7 IPv6 私有地址' };
    if ((first & 0xffc0) === 0xfe80) return { blocked: true, reason: '禁止 fe80::/10 IPv6 链路本地地址' };
    if ((first & 0xff00) === 0xff00) return { blocked: true, reason: '禁止 ff00::/8 IPv6 多播地址' };
    if (first === 0x0064 && ip.startsWith('64:ff9b:')) return { blocked: true, reason: '禁止 NAT64 前缀' };
    return { blocked: false };
  }

  return { blocked: true, reason: `无法识别的 IP (${ip})` };
}

export function isDomainAllowed(host: string, allowedDomains: string[]): boolean {
  const cleanHost = host.trim().toLowerCase().replace(/\.$/, '');
  for (const raw of allowedDomains) {
    const pattern = raw.trim().toLowerCase().replace(/^\*\./, '').replace(/^\./, '').replace(/\.$/, '');
    if (!pattern) continue;
    if (cleanHost === pattern || cleanHost.endsWith(`.${pattern}`)) {
      return true;
    }
  }
  return false;
}

export async function evaluateEgressTarget(
  rawHost: string,
  port: number,
  method: string,
  opts: {
    networkMode: WorkbenchNetworkMode;
    allowedDomains: string[];
    skipDnsLookup?: boolean;
  },
): Promise<{ allowed: boolean; resolvedIp?: string; reason?: string }> {
  const host = String(rawHost || '').trim().toLowerCase().replace(/^\[/, '').replace(/\]$/, '');
  if (!host || host.includes('/') || host.includes('\\') || host.includes('@') || /\s/.test(host)) {
    return { allowed: false, reason: `非法主机名 (${rawHost})` };
  }
  if (!ALLOWED_PORTS.has(port)) {
    return { allowed: false, reason: `禁止访问非 80/443 端口 (${port})` };
  }

  const upperMethod = method.toUpperCase();
  if (upperMethod !== 'CONNECT' && !ALLOWED_HTTP_METHODS.has(upperMethod)) {
    return { allowed: false, reason: `只读外网策略禁止 HTTP ${upperMethod} 请求` };
  }

  if (
    host === 'localhost' ||
    host.endsWith('.localhost') ||
    host.endsWith('.local') ||
    host.endsWith('.internal') ||
    host === 'metadata.google.internal' ||
    host === 'metadata'
  ) {
    return { allowed: false, reason: `禁止访问本机或内部域名 (${host})` };
  }

  if (opts.networkMode === 'allowlist') {
    if (!isDomainAllowed(host, opts.allowedDomains)) {
      return { allowed: false, reason: `域名不在受控外网白名单中 (${host})` };
    }
  }

  if (net.isIP(host)) {
    const check = isBlockedIpAddress(host);
    if (check.blocked) {
      return { allowed: false, reason: check.reason || `禁止 IP (${host})` };
    }
    return { allowed: true, resolvedIp: host };
  }

  if (opts.skipDnsLookup) {
    return { allowed: true };
  }

  try {
    const records = await dns.lookup(host, { all: true, verbatim: true });
    if (!records || records.length === 0) {
      return { allowed: false, reason: `域名 DNS 无解析结果 (${host})` };
    }
    for (const rec of records) {
      const check = isBlockedIpAddress(rec.address);
      if (check.blocked) {
        return {
          allowed: false,
          reason: `DNS 解析结果包含禁止地址 (${host} -> ${rec.address}: ${check.reason})`,
        };
      }
    }
    return { allowed: true, resolvedIp: records[0].address };
  } catch (err) {
    return { allowed: false, reason: `DNS 解析失败 (${host}): ${(err as Error).message}` };
  }
}

function parseUpstreamProxy(proxyUrl?: string): { host: string; port: number; authHeader?: string } | null {
  if (!proxyUrl || !proxyUrl.trim()) return null;
  try {
    const u = new URL(proxyUrl.trim());
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    const host = u.hostname;
    const port = Number(u.port || (u.protocol === 'https:' ? 443 : 80));
    if (!host || !Number.isFinite(port) || port <= 0) return null;
    const authHeader =
      u.username || u.password
        ? `Basic ${Buffer.from(`${decodeURIComponent(u.username)}:${decodeURIComponent(u.password)}`).toString('base64')}`
        : undefined;
    return { host, port, authHeader };
  } catch {
    return null;
  }
}

/**
 * 宿主侧 UDS 受控只读外网安检代理：
 * - 监听在单次会话的 Unix Domain Socket 上，供独立空网络命名空间（unshare -n）内的沙箱桥接调用
 * - 强制校验公网 IP、拒绝全部回环/私有/云元数据段、限制 80/443、明文 HTTP 仅允许 GET/HEAD
 * - 可选串联宿主机 mihomo 上游代理出网，同时在宿主侧限制总请求数与总流量
 */
export class WorkbenchEgressProxy {
  private readonly opts: WorkbenchEgressProxyOptions;
  private readonly maxRequests: number;
  private readonly maxBytes: number;
  private readonly upstream: { host: string; port: number; authHeader?: string } | null;
  private server: http.Server | null = null;
  private requestCount = 0;
  private transferredBytes = 0;
  private activeSockets = new Set<net.Socket>();

  constructor(opts: WorkbenchEgressProxyOptions) {
    this.opts = opts;
    this.maxRequests = Math.max(1, opts.maxRequests ?? 80);
    this.maxBytes = Math.max(1024 * 1024, opts.maxBytes ?? 60 * 1024 * 1024);
    this.upstream = parseUpstreamProxy(opts.upstreamProxyUrl);
  }

  async start(): Promise<string> {
    fs.mkdirSync(path.dirname(this.opts.socketPath), { recursive: true, mode: 0o700 });
    if (fs.existsSync(this.opts.socketPath)) {
      try {
        fs.unlinkSync(this.opts.socketPath);
      } catch {
        // ignore
      }
    }

    const server = http.createServer((req, res) => {
      void this.handleHttpRequest(req, res);
    });

    server.on('connect', (req, clientSocket, head) => {
      void this.handleConnect(req, clientSocket as net.Socket, head);
    });

    server.on('connection', (sock) => {
      this.activeSockets.add(sock);
      sock.on('close', () => this.activeSockets.delete(sock));
    });

    this.server = server;

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.opts.socketPath, () => {
        server.off('error', reject);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(this.opts.socketPath, 0o600);
          } catch {
            // ignore
          }
        }
        resolve();
      });
    });

    return this.opts.socketPath;
  }

  async close(): Promise<void> {
    for (const sock of this.activeSockets) {
      try {
        sock.destroy();
      } catch {
        // ignore
      }
    }
    this.activeSockets.clear();
    if (this.server) {
      const srv = this.server;
      this.server = null;
      await new Promise<void>((resolve) => srv.close(() => resolve()));
    }
    if (fs.existsSync(this.opts.socketPath)) {
      try {
        fs.unlinkSync(this.opts.socketPath);
      } catch {
        // ignore
      }
    }
  }

  private checkQuota(): string | null {
    if (this.requestCount >= this.maxRequests) {
      return `超出单次工作台外网请求次数上限 (${this.maxRequests})`;
    }
    if (this.transferredBytes >= this.maxBytes) {
      return `超出单次工作台外网流量上限 (${Math.round(this.maxBytes / (1024 * 1024))}MB)`;
    }
    return null;
  }

  private trackBytes(n: number, socketsToKill: net.Socket[]): void {
    this.transferredBytes += n;
    if (this.transferredBytes > this.maxBytes) {
      for (const s of socketsToKill) {
        try {
          s.destroy();
        } catch {
          // ignore
        }
      }
    }
  }

  private async handleHttpRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const method = (req.method || 'GET').toUpperCase();
    const rawUrl = req.url || '';
    let targetUrl: URL;
    try {
      targetUrl = new URL(rawUrl);
    } catch {
      res.writeHead(400, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Bad proxy URL');
      return;
    }

    if (targetUrl.protocol !== 'http:') {
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Only HTTP/HTTPS allowed');
      return;
    }

    const host = targetUrl.hostname;
    const port = Number(targetUrl.port || 80);

    const quotaErr = this.checkQuota();
    if (quotaErr) {
      this.opts.onAudit?.({ allowed: false, host, port, method, reason: quotaErr });
      res.writeHead(429, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(quotaErr);
      return;
    }

    const evalRes = await evaluateEgressTarget(host, port, method, {
      networkMode: this.opts.networkMode,
      allowedDomains: this.opts.allowedDomains,
    });
    if (!evalRes.allowed) {
      this.opts.onAudit?.({ allowed: false, host, port, method, reason: evalRes.reason });
      res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end(`Blocked by Workbench Egress Guard: ${evalRes.reason}`);
      return;
    }

    this.requestCount += 1;
    this.opts.onAudit?.({ allowed: true, host, port, method });

    const headers: http.OutgoingHttpHeaders = { ...req.headers };
    delete headers['proxy-connection'];
    delete headers['proxy-authorization'];

    const upstreamReq = this.upstream
      ? http.request({
          host: this.upstream.host,
          port: this.upstream.port,
          method,
          path: targetUrl.toString(),
          headers: {
            ...headers,
            ...(this.upstream.authHeader ? { 'Proxy-Authorization': this.upstream.authHeader } : {}),
          },
          timeout: 20000,
        })
      : http.request({
          host: evalRes.resolvedIp || host,
          port,
          method,
          path: `${targetUrl.pathname}${targetUrl.search}`,
          headers: {
            ...headers,
            host: targetUrl.host,
          },
          timeout: 20000,
        });

    upstreamReq.on('response', (upRes) => {
      res.writeHead(upRes.statusCode || 502, upRes.headers);
      upRes.on('data', (chunk: Buffer) => {
        this.transferredBytes += chunk.length;
        if (this.transferredBytes > this.maxBytes) {
          upstreamReq.destroy();
          res.destroy();
        }
      });
      upRes.pipe(res);
    });

    upstreamReq.on('error', (err) => {
      if (!res.headersSent) {
        res.writeHead(502, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end(`Upstream error: ${err.message}`);
    });

    upstreamReq.on('timeout', () => {
      upstreamReq.destroy();
      if (!res.headersSent) {
        res.writeHead(504, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Upstream timeout');
    });

    req.pipe(upstreamReq);
  }

  private async handleConnect(
    req: http.IncomingMessage,
    clientSocket: net.Socket,
    head: Buffer,
  ): Promise<void> {
    const rawAuthority = String(req.url || '').trim();
    const lastColon = rawAuthority.lastIndexOf(':');
    const host = lastColon > 0 ? rawAuthority.slice(0, lastColon) : rawAuthority;
    const port = lastColon > 0 ? Number(rawAuthority.slice(lastColon + 1)) : 443;

    const quotaErr = this.checkQuota();
    if (quotaErr) {
      this.opts.onAudit?.({ allowed: false, host, port, method: 'CONNECT', reason: quotaErr });
      clientSocket.end(`HTTP/1.1 429 Too Many Requests\r\n\r\n${quotaErr}`);
      return;
    }

    const evalRes = await evaluateEgressTarget(host, port, 'CONNECT', {
      networkMode: this.opts.networkMode,
      allowedDomains: this.opts.allowedDomains,
    });
    if (!evalRes.allowed) {
      this.opts.onAudit?.({ allowed: false, host, port, method: 'CONNECT', reason: evalRes.reason });
      clientSocket.end(`HTTP/1.1 403 Forbidden\r\n\r\nBlocked by Workbench Egress Guard: ${evalRes.reason}`);
      return;
    }

    this.requestCount += 1;
    this.opts.onAudit?.({ allowed: true, host, port, method: 'CONNECT' });

    const connectViaDirect = () => {
      const targetSocket = net.connect(port, evalRes.resolvedIp || host, () => {
        clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
        if (head.length > 0) {
          this.trackBytes(head.length, [clientSocket, targetSocket]);
          targetSocket.write(head);
        }
        clientSocket.on('data', (chunk) => this.trackBytes(chunk.length, [clientSocket, targetSocket]));
        targetSocket.on('data', (chunk) => this.trackBytes(chunk.length, [clientSocket, targetSocket]));
        targetSocket.pipe(clientSocket);
        clientSocket.pipe(targetSocket);
      });
      this.activeSockets.add(targetSocket);
      targetSocket.on('close', () => this.activeSockets.delete(targetSocket));
      targetSocket.on('error', () => {
        try {
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        } catch {
          // ignore
        }
      });
      clientSocket.on('error', () => targetSocket.destroy());
    };

    if (!this.upstream) {
      connectViaDirect();
      return;
    }

    // 通过上游 mihomo CONNECT 代理建立到已验证公网目标的隧道
    const upSocket = net.connect(this.upstream.port, this.upstream.host, () => {
      const lines = [
        `CONNECT ${host}:${port} HTTP/1.1`,
        `Host: ${host}:${port}`,
      ];
      if (this.upstream?.authHeader) {
        lines.push(`Proxy-Authorization: ${this.upstream.authHeader}`);
      }
      lines.push('', '');
      upSocket.write(lines.join('\r\n'));
    });
    this.activeSockets.add(upSocket);
    upSocket.on('close', () => this.activeSockets.delete(upSocket));

    let headerBuf = Buffer.alloc(0);
    let established = false;

    const onData = (chunk: Buffer) => {
      if (established) {
        this.trackBytes(chunk.length, [clientSocket, upSocket]);
        return;
      }
      headerBuf = Buffer.concat([headerBuf, chunk]);
      const markerIdx = headerBuf.indexOf('\r\n\r\n');
      if (markerIdx < 0) {
        if (headerBuf.length > 8192) {
          upSocket.destroy();
          clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
        }
        return;
      }
      const headerText = headerBuf.subarray(0, markerIdx).toString('utf-8');
      const remainder = headerBuf.subarray(markerIdx + 4);
      const statusLine = headerText.split('\r\n')[0] || '';
      if (!/HTTP\/1\.[01]\s+200/i.test(statusLine)) {
        upSocket.destroy();
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\nUpstream CONNECT rejected');
        return;
      }
      established = true;
      upSocket.off('data', onData);
      clientSocket.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (remainder.length > 0) {
        this.trackBytes(remainder.length, [clientSocket, upSocket]);
        clientSocket.write(remainder);
      }
      if (head.length > 0) {
        this.trackBytes(head.length, [clientSocket, upSocket]);
        upSocket.write(head);
      }
      clientSocket.on('data', (c) => this.trackBytes(c.length, [clientSocket, upSocket]));
      upSocket.on('data', (c) => this.trackBytes(c.length, [clientSocket, upSocket]));
      upSocket.pipe(clientSocket);
      clientSocket.pipe(upSocket);
    };

    upSocket.on('data', onData);
    upSocket.on('error', () => {
      try {
        clientSocket.end('HTTP/1.1 502 Bad Gateway\r\n\r\n');
      } catch {
        // ignore
      }
    });
    clientSocket.on('error', () => upSocket.destroy());
  }
}

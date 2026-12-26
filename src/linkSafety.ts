import { spawn } from 'node:child_process';
import dns from 'node:dns';
import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { domainToUnicode } from 'node:url';
import { ProxyAgent, fetch as undiciFetch } from 'undici';
import type { LogLevel, Settings } from './types.js';

const GROUNDING_PREFIX = 'https://vertexaisearch.cloud.google.com/grounding-api-redirect/';
const GROUNDING_HOST = 'vertexaisearch.cloud.google.com';
const GROUNDING_PATH_PREFIX = '/grounding-api-redirect/';
const CACHE_TTL_MS = 30 * 60 * 1000;
const MAX_CACHE_ENTRIES = 500;
const DNS_CACHE_TTL_MS = 10 * 60 * 1000;
const MAX_DNS_CACHE_ENTRIES = 500;

const CONFUSABLE_CHAR_MAP: Record<string, string> = {
  // Cyrillic lookalikes
  '\u0430': 'a', '\u0435': 'e', '\u0451': 'e', '\u0456': 'i', '\u0457': 'i',
  '\u0458': 'j', '\u043e': 'o', '\u0440': 'p', '\u0441': 'c', '\u0443': 'y',
  '\u0445': 'x', '\u0455': 's', '\u0501': 'd', '\u051b': 'q', '\u051d': 'w',
  '\u04cf': 'l', '\u04bb': 'h', '\u043a': 'k', '\u043d': 'h', '\u0442': 't',
  '\u0432': 'b', '\u0433': 'r', '\u043c': 'm', '\u043f': 'n', '\u0438': 'u',
  '\u04d3': 'a', '\u04e7': 'o', '\u044c': 'b', '\u044f': 'r', '\u0437': '3',
  '\u0444': 'f', '\u043b': 'n', '\u0434': 'd', '\u0491': 'g', '\u0454': 'e',
  '\u04d1': 'a', '\u04e9': 'o', '\u050d': 'g',
  // Greek lookalikes
  '\u03b1': 'a', '\u03b2': 'b', '\u03b5': 'e', '\u03b9': 'i', '\u03ba': 'k',
  '\u03bd': 'v', '\u03bf': 'o', '\u03c1': 'p', '\u03c4': 't', '\u03c5': 'u',
  '\u03c7': 'x', '\u03c9': 'w', '\u03bc': 'm', '\u03b7': 'n', '\u03c2': 'c',
  '\u03c3': 'o', '\u03b6': 'z', '\u03b3': 'y',
};

const INVISIBLE_UNICODE_RE = /[\u200b-\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
const CYRILLIC_RE = /[\u0400-\u04ff]/;
const GREEK_RE = /[\u0370-\u03ff]/;
const ASCII_LATIN_RE = /[a-z]/;
const PURE_ASCII_LABEL_RE = /^[a-z0-9-]+$/;

function foldConfusableSkeleton(str: string): string {
  const nfkd = str.normalize('NFKD').replace(/[\u0300-\u036f]/g, '').toLowerCase();
  let out = '';
  for (const ch of nfkd) {
    out += CONFUSABLE_CHAR_MAP[ch] ?? ch;
  }
  return out;
}

export function detectSuspiciousPunycodeDomain(rawHost: string): string | null {
  const labels = rawHost.toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
  if (!labels.some((l) => l.startsWith('xn--'))) {
    return null;
  }

  let unicodeHost = rawHost;
  try {
    unicodeHost = domainToUnicode(rawHost);
  } catch {
    return `非法 Punycode 域名 (${rawHost})`;
  }

  if (INVISIBLE_UNICODE_RE.test(unicodeHost)) {
    return `域名包含不可见控制字符 (${rawHost})`;
  }

  const unicodeLabels = unicodeHost.toLowerCase().replace(/\.+$/, '').split('.').filter(Boolean);
  for (let i = 0; i < labels.length; i++) {
    if (!labels[i].startsWith('xn--')) continue;
    const ul = unicodeLabels[i] || '';
    if (!ul) continue;
    const hasLatin = ASCII_LATIN_RE.test(ul);
    const hasCyrillic = CYRILLIC_RE.test(ul);
    const hasGreek = GREEK_RE.test(ul);
    const hasNonAscii = /[^\x00-\x7f]/.test(ul);

    if (hasLatin && (hasCyrillic || hasGreek)) {
      return `疑似混合字符同形异义钓鱼域名 (${rawHost} -> ${unicodeHost})`;
    }
    const skel = foldConfusableSkeleton(ul);
    if (hasNonAscii && PURE_ASCII_LABEL_RE.test(skel)) {
      return `疑似 Punycode 同形异义钓鱼域名 (${rawHost} -> ${unicodeHost})`;
    }
  }

  const joined = labels.join('.');
  const skeletonHost = foldConfusableSkeleton(unicodeHost);
  const hasBrandHint = TRUSTED_BRAND_FRAGMENTS.some(
    (b) => joined.includes(b) || skeletonHost.includes(b),
  );
  if (hasBrandHint || labels.length >= 4) {
    return `疑似 Punycode 同形字钓鱼域名 (${rawHost})`;
  }
  return null;
}

const DANGEROUS_EXTENSIONS = new Set([
  '.exe', '.bat', '.cmd', '.ps1', '.psm1', '.psd1', '.msi', '.msp',
  '.vbs', '.vbe', '.js', '.jse', '.wsf', '.wsh', '.scr', '.com', '.pif',
  '.sh', '.bash', '.zsh', '.dll', '.sys', '.drv', '.ocx', '.cpl',
  '.reg', '.hta', '.jar', '.lnk', '.apk', '.ipa', '.appimage', '.elf', '.bin', '.run',
  '.dmg', '.pkg', '.deb', '.rpm', '.iso',
]);

const ALLOWED_PORTS = new Set(['', '80', '443', '8080', '8443']);

const TRUSTED_BRAND_FRAGMENTS = [
  'google', 'github', 'apple', 'microsoft', 'amazon', 'paypal', 'wechat',
  'weixin', 'qq', 'alipay', 'taobao', 'jd', 'baidu', 'bilibili', 'zhihu',
  'cloudflare', 'openai', 'anthropic', 'stripe', 'steam', 'discord',
];

export interface LinkSafetyBlockedAlert {
  originalUrl: string;
  url: string;
  reason: string;
}

export interface SanitizeOutboundLinksResult {
  text: string;
  resolvedCount: number;
  blockedAlerts: LinkSafetyBlockedAlert[];
}

interface UrlCheckOutcome {
  status: 'safe' | 'unsafe' | 'failed';
  realUrl?: string;
  reason?: string;
  degraded?: boolean;
}

interface CachedOutcome {
  expiresAt: number;
  outcome: UrlCheckOutcome;
}

const resolutionCache = new Map<string, CachedOutcome>();
const dnsLookupCache = new Map<
  string,
  { expiresAt: number; addrs: Array<{ address: string; family: number }> }
>();

export function clearLinkSafetyDnsCache(): void {
  dnsLookupCache.clear();
}

function getCachedDnsLookup(
  hostname: string,
): Array<{ address: string; family: number }> | null {
  const key = hostname.toLowerCase();
  const hit = dnsLookupCache.get(key);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    dnsLookupCache.delete(key);
    return null;
  }
  return hit.addrs;
}

function setCachedDnsLookup(
  hostname: string,
  addrs: Array<{ address: string; family: number }>,
): void {
  if (!addrs.length) return;
  const key = hostname.toLowerCase();
  if (dnsLookupCache.size >= MAX_DNS_CACHE_ENTRIES) {
    const firstKey = dnsLookupCache.keys().next().value;
    if (firstKey) dnsLookupCache.delete(firstKey);
  }
  dnsLookupCache.set(key, {
    expiresAt: Date.now() + DNS_CACHE_TTL_MS,
    addrs,
  });
}

function getCachedOutcome(url: string): UrlCheckOutcome | null {
  const hit = resolutionCache.get(url);
  if (!hit) return null;
  if (hit.expiresAt <= Date.now()) {
    resolutionCache.delete(url);
    return null;
  }
  return hit.outcome;
}

function setCachedOutcome(url: string, outcome: UrlCheckOutcome): void {
  if (outcome.status === 'failed') return;
  if (resolutionCache.size >= MAX_CACHE_ENTRIES) {
    const firstKey = resolutionCache.keys().next().value;
    if (firstKey) resolutionCache.delete(firstKey);
  }
  resolutionCache.set(url, {
    expiresAt: Date.now() + CACHE_TTL_MS,
    outcome,
  });
}

function resolveProxyUrl(settings: Settings): string {
  return (
    settings.linkSafety?.proxyUrl?.trim() ||
    settings.aiStudio?.proxyUrl?.trim() ||
    settings.decision?.proxyUrl?.trim() ||
    process.env.HTTPS_PROXY?.trim() ||
    process.env.HTTP_PROXY?.trim() ||
    ''
  );
}

/**
 * 严格校验输入确实是合法的 Google grounding-api-redirect URL。
 */
export function isValidGroundingRedirectUrl(rawUrl: string): boolean {
  if (!rawUrl || rawUrl.length > 4096) return false;
  if (/[\u0000-\u001f\u007f\s]/.test(rawUrl)) return false;
  try {
    const u = new URL(rawUrl);
    if (u.protocol !== 'https:') return false;
    const hostNoDot = u.hostname.toLowerCase().replace(/\.+$/, '');
    if (hostNoDot !== GROUNDING_HOST) return false;
    if (u.port && u.port !== '443') return false;
    if (!u.pathname.toLowerCase().startsWith(GROUNDING_PATH_PREFIX)) return false;
    if (u.username || u.password) return false;
    return true;
  } catch {
    return false;
  }
}

export function normalizeGroundingRedirectUrl(rawUrl: string): string {
  const u = new URL(rawUrl);
  const hostNoDot = u.hostname.toLowerCase().replace(/\.+$/, '');
  const tail = u.pathname.slice(GROUNDING_PATH_PREFIX.length);
  return `https://${hostNoDot}${GROUNDING_PATH_PREFIX}${tail}${u.search}${u.hash}`;
}

/**
 * 判断 IP（IPv4/IPv6）是否为回环、私网、链路本地、CGNAT、未指定、组播等非公网地址。
 */
export function isPrivateOrReservedIp(ipRaw: string): boolean {
  let ip = (ipRaw || '').trim().toLowerCase();
  if (!ip) return true;

  // 处理 IPv4 映射的 IPv6 地址 (::ffff:a.b.c.d)
  if (ip.startsWith('::ffff:')) {
    const tail = ip.slice(7);
    if (net.isIPv4(tail)) {
      ip = tail;
    } else {
      // 十六进制形式 ::ffff:7f00:0001
      const m = /^([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(tail);
      if (m) {
        const hi = parseInt(m[1], 16);
        const lo = parseInt(m[2], 16);
        ip = `${(hi >> 8) & 255}.${hi & 255}.${(lo >> 8) & 255}.${lo & 255}`;
      }
    }
  }

  const ver = net.isIP(ip);
  if (ver === 4) {
    const parts = ip.split('.').map((p) => Number(p));
    if (parts.length !== 4 || parts.some((n) => !Number.isFinite(n) || n < 0 || n > 255)) {
      return true;
    }
    const [a, b] = parts;
    if (a === 0) return true; // 0.0.0.0/8
    if (a === 10) return true; // 10.0.0.0/8
    if (a === 100 && b >= 64 && b <= 127) return true; // 100.64.0.0/10 CGNAT
    if (a === 127) return true; // 127.0.0.0/8 loopback
    if (a === 169 && b === 254) return true; // 169.254.0.0/16 link-local / cloud metadata
    if (a === 172 && b >= 16 && b <= 31) return true; // 172.16.0.0/12
    if (a === 192 && b === 0 && parts[2] === 0) return true; // 192.0.0.0/24
    if (a === 192 && b === 168) return true; // 192.168.0.0/16
    if (a === 198 && (b === 18 || b === 19)) return true; // 198.18.0.0/15 benchmark
    if (a >= 224) return true; // multicast & reserved
    return false;
  }

  if (ver === 6) {
    const normalized = ip.split('%')[0];
    if (normalized === '::' || normalized === '::1') return true;
    if (normalized.startsWith('fc') || normalized.startsWith('fd')) return true; // fc00::/7 ULA
    if (
      normalized.startsWith('fe8') ||
      normalized.startsWith('fe9') ||
      normalized.startsWith('fea') ||
      normalized.startsWith('feb')
    ) {
      return true; // fe80::/10 link-local
    }
    if (normalized.startsWith('ff')) return true; // ff00::/8 multicast
    if (normalized.startsWith('2001:db8:')) return true; // documentation
    return false;
  }

  return true;
}

async function dnsLookupWithTimeout(
  hostname: string,
  timeoutMs = 2000,
): Promise<Array<{ address: string; family: number }> | null> {
  return new Promise((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        resolve(null);
      }
    }, timeoutMs);
    dns.promises
      .lookup(hostname, { all: true })
      .then((addrs) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(addrs);
        }
      })
      .catch(() => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          resolve(null);
        }
      });
  });
}

/**
 * 第 1 层：本地静态与 DNS 安全检测。
 */
export async function checkUrlSafetyLocal(
  rawUrl: string,
  options?: {
    skipDns?: boolean;
    dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }> | null>;
  },
): Promise<{ safe: boolean; reason?: string; normalizedUrl?: string }> {
  if (!rawUrl || rawUrl.length > 4096) {
    return { safe: false, reason: 'URL 为空或长度超限' };
  }
  if (/[\u0000-\u001f\u007f]/.test(rawUrl)) {
    return { safe: false, reason: 'URL 包含非法控制字符' };
  }

  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return { safe: false, reason: 'URL 格式非法' };
  }

  // 1. 协议白名单
  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return { safe: false, reason: `禁止的协议 (${parsed.protocol})` };
  }

  // 2. 禁止内嵌账号密码
  if (parsed.username || parsed.password) {
    return { safe: false, reason: '禁止 URL 内嵌账号密码（疑似钓鱼或凭据注入）' };
  }

  // 3. 异常高危端口拦截
  if (!ALLOWED_PORTS.has(parsed.port)) {
    return { safe: false, reason: `非标准高危端口 (:${parsed.port})` };
  }

  // 4. 主机名与裸 IP / 内网域名拦截
  const rawHost = parsed.hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.+$/, '');
  if (!rawHost) {
    return { safe: false, reason: 'URL 缺少主机名' };
  }
  if (
    rawHost === 'localhost' ||
    rawHost.endsWith('.localhost') ||
    rawHost.endsWith('.local') ||
    rawHost.endsWith('.internal') ||
    rawHost.endsWith('.lan') ||
    rawHost.endsWith('.home.arpa')
  ) {
    return { safe: false, reason: `禁止访问本地/内网域名 (${rawHost})` };
  }
  if (net.isIP(rawHost) !== 0) {
    return { safe: false, reason: `禁止跳转至裸 IP 地址 (${rawHost})` };
  }

  // 5. 可疑 Punycode 同形字欺骗与超深子域名
  const labels = rawHost.split('.').filter(Boolean);
  if (labels.length > 6) {
    return { safe: false, reason: `子域名层级异常过深 (${labels.length} 级)` };
  }
  const punyReason = detectSuspiciousPunycodeDomain(rawHost);
  if (punyReason) {
    return { safe: false, reason: punyReason };
  }

  // 6. 可执行文件 / 安装包下载后缀拦截
  let decodedPath = parsed.pathname;
  try {
    decodedPath = decodeURIComponent(parsed.pathname);
  } catch {
    // keep raw pathname
  }
  const ext = path.extname(decodedPath).toLowerCase();
  if (ext && DANGEROUS_EXTENSIONS.has(ext)) {
    return { safe: false, reason: `拦截高危可执行/安装包下载链接 (${ext})` };
  }

  // 7. DNS 解析复核（防止域名解析到内网/回环/元数据 IP；解析失败时 fail-closed，仅允许命中有效正向缓存）
  if (!options?.skipDns) {
    const addrs = options?.dnsLookup
      ? await options.dnsLookup(rawHost)
      : await dnsLookupWithTimeout(rawHost, 2500);
    let effectiveAddrs: Array<{ address: string; family: number }> | null =
      addrs && addrs.length > 0 ? addrs : null;
    if (effectiveAddrs) {
      if (!options?.dnsLookup) {
        setCachedDnsLookup(rawHost, effectiveAddrs);
      }
    } else if (!options?.dnsLookup) {
      effectiveAddrs = getCachedDnsLookup(rawHost);
    }

    if (!effectiveAddrs || effectiveAddrs.length === 0) {
      return {
        safe: false,
        reason: `域名 ${rawHost} DNS 解析失败或超时（安全策略拒绝放行）`,
      };
    }

    for (const a of effectiveAddrs) {
      if (isPrivateOrReservedIp(a.address)) {
        return {
          safe: false,
          reason: `域名 ${rawHost} 解析至内网或保留地址 (${a.address})`,
        };
      }
    }
  }

  return { safe: true, normalizedUrl: parsed.toString() };
}

function parseHttpStatusAndLocation(headerText: string): { status: number; location: string | null } {
  const blocks = headerText.split(/\r?\n\r?\n/).filter((b) => /^HTTP\//i.test(b.trim()));
  const lastBlock = blocks.length > 0 ? blocks[blocks.length - 1] : headerText;
  const lines = lastBlock.split(/\r?\n/);
  let status = 0;
  let location: string | null = null;

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const statusMatch = /^HTTP\/[\d.]+\s+(\d{3})/i.exec(trimmed);
    if (statusMatch) {
      status = Number(statusMatch[1]);
      continue;
    }
    const locMatch = /^location\s*:\s*(.+)$/i.exec(trimmed);
    if (locMatch) {
      location = locMatch[1].trim();
    }
  }

  return { status, location };
}

function execSandboxedCurlOnce(
  redirectUrl: string,
  opts: {
    method: 'HEAD' | 'GET';
    timeoutSec: number;
    proxyUrl: string;
    cwd: string;
  },
): Promise<{ status: number; location: string | null; rawError?: string }> {
  const nullDev = process.platform === 'win32' ? 'NUL' : '/dev/null';
  const args: string[] = [
    '--disable',
    '--proto', '=https',
    '--proto-redir', '=https',
    '--max-redirs', '0',
    '--connect-timeout', '5',
    '--max-time', String(Math.max(2, Math.min(30, opts.timeoutSec))),
    '--silent',
    '--show-error',
    '--dump-header', '-',
    '--output', nullDev,
    '--user-agent', 'Mozilla/5.0',
  ];

  if (opts.method === 'HEAD') {
    args.push('--head');
  } else {
    args.push('--range', '0-0', '--max-filesize', '65536');
  }

  if (opts.proxyUrl) {
    args.push('-x', opts.proxyUrl);
  }

  args.push(redirectUrl);

  const minimalEnv: NodeJS.ProcessEnv = {
    PATH: process.env.PATH || '/usr/local/bin:/usr/bin:/bin',
  };
  if (opts.proxyUrl) {
    minimalEnv.HTTPS_PROXY = opts.proxyUrl;
    minimalEnv.HTTP_PROXY = opts.proxyUrl;
    minimalEnv.https_proxy = opts.proxyUrl;
    minimalEnv.http_proxy = opts.proxyUrl;
  }
  if (process.env.NO_PROXY) minimalEnv.NO_PROXY = process.env.NO_PROXY;
  if (process.env.no_proxy) minimalEnv.no_proxy = process.env.no_proxy;

  const spawnOpts: Parameters<typeof spawn>[2] = {
    shell: false,
    windowsHide: true,
    cwd: opts.cwd,
    env: minimalEnv,
    stdio: ['ignore', 'pipe', 'pipe'],
  };

  if (
    process.platform === 'linux' &&
    typeof process.getuid === 'function' &&
    process.getuid() === 0
  ) {
    spawnOpts.uid = 65534;
    spawnOpts.gid = 65534;
  }

  return new Promise((resolve) => {
    const child = spawn('curl', args, spawnOpts);
    let stdout = '';
    let stderr = '';
    let finished = false;

    const killTimer = setTimeout(() => {
      if (!finished) {
        finished = true;
        try {
          child.kill('SIGKILL');
        } catch {
          // ignore
        }
        resolve({ status: 0, location: null, rawError: `curl 超时 (${opts.timeoutSec}s)` });
      }
    }, (opts.timeoutSec + 3) * 1000);

    child.stdout?.setEncoding('utf-8');
    child.stderr?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      if (stdout.length < 32768) stdout += chunk;
    });
    child.stderr?.on('data', (chunk: string) => {
      if (stderr.length < 2048) stderr += chunk;
    });

    child.on('error', (err) => {
      if (!finished) {
        finished = true;
        clearTimeout(killTimer);
        resolve({ status: 0, location: null, rawError: err.message });
      }
    });

    child.on('close', (code) => {
      if (finished) return;
      finished = true;
      clearTimeout(killTimer);
      const parsed = parseHttpStatusAndLocation(stdout);
      if (parsed.status === 0 && code !== 0) {
        resolve({ status: 0, location: null, rawError: stderr.trim() || `curl exit ${code}` });
        return;
      }
      resolve(parsed);
    });
  });
}

/**
 * 在最小权限沙箱子进程内使用 curl 单跳提取 302 Location（绝不跟随跳转直连第三方站点）。
 */
export async function resolveGroundingRedirectInSandbox(
  redirectUrl: string,
  settings: Settings,
): Promise<{ location: string | null; status: number; error?: string }> {
  if (!isValidGroundingRedirectUrl(redirectUrl)) {
    return { location: null, status: 0, error: '非法 grounding-api-redirect URL' };
  }
  const normalizedRedirect = normalizeGroundingRedirectUrl(redirectUrl);

  const timeoutSec = Math.max(2, Math.min(30, Number(settings.linkSafety?.curlTimeoutSeconds ?? 8)));
  const proxyUrl = resolveProxyUrl(settings);
  const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'gw-curl-'));
  try {
    if (process.platform !== 'win32') {
      try {
        fs.chmodSync(tempDir, 0o755);
      } catch {
        // ignore
      }
    }

    let res = await execSandboxedCurlOnce(normalizedRedirect, {
      method: 'HEAD',
      timeoutSec,
      proxyUrl,
      cwd: tempDir,
    });

    if (
      (!res.location || res.status < 300 || res.status >= 400) &&
      (res.status === 400 || res.status === 403 || res.status === 405)
    ) {
      res = await execSandboxedCurlOnce(normalizedRedirect, {
        method: 'GET',
        timeoutSec,
        proxyUrl,
        cwd: tempDir,
      });
    }

    if (res.status >= 300 && res.status < 400 && res.location) {
      // 处理相对 Location（理论上 Google 会返回绝对 URL）
      try {
        const resolved = new URL(res.location, normalizedRedirect).toString();
        return { location: resolved, status: res.status };
      } catch {
        return { location: null, status: res.status, error: 'Location 头格式非法' };
      }
    }

    return {
      location: null,
      status: res.status,
      error: res.rawError || `未返回 3xx 重定向 (HTTP ${res.status})`,
    };
  } finally {
    try {
      fs.rmSync(tempDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }
}

/**
 * 第 2 层：可选外部威胁情报检测引擎（Google Safe Browsing v4 / Cloudflare URL Scanner v2）。
 * 超时、限流（429）或配置缺失时自动降级为以第 1 层本地检测为准。
 */
async function checkUrlSafetyExternal(
  targetUrl: string,
  settings: Settings,
  log?: (level: LogLevel, summary: string, detail?: unknown) => void,
): Promise<{ safe: boolean; reason?: string; degraded?: boolean }> {
  const cfg = settings.linkSafety;
  const provider = cfg?.scannerProvider || 'none';
  if (provider === 'none') {
    return { safe: true };
  }

  const timeoutMs = Math.max(3, Math.min(60, Number(cfg?.scannerTimeoutSeconds ?? 15))) * 1000;
  const proxyUrl = resolveProxyUrl(settings);
  const dispatcher = proxyUrl ? new ProxyAgent(proxyUrl) : undefined;

  if (provider === 'google_safe_browsing') {
    const apiKey = cfg?.googleSafeBrowsingApiKey?.trim();
    if (!apiKey) {
      log?.('warn', '[外链安全检测] 已选择 Google Safe Browsing 但未配置 API Key，降级为本地第 1 层检测');
      return { safe: true, degraded: true };
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      const endpoint = `https://safebrowsing.googleapis.com/v4/threatMatches:find?key=${encodeURIComponent(apiKey)}`;
      const res = await undiciFetch(endpoint, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({
          client: { clientId: 'gemini-wechat-bot', clientVersion: '1.0.0' },
          threatInfo: {
            threatTypes: [
              'MALWARE',
              'SOCIAL_ENGINEERING',
              'UNWANTED_SOFTWARE',
              'POTENTIALLY_HARMFUL_APPLICATION',
            ],
            platformTypes: ['ANY_PLATFORM'],
            threatEntryTypes: ['URL'],
            threatEntries: [{ url: targetUrl }],
          },
        }),
        signal: controller.signal,
        ...(dispatcher ? { dispatcher } : {}),
      });
      if (!res.ok) {
        log?.('warn', `[外链安全检测] Google Safe Browsing 返回 HTTP ${res.status}，降级为本地检测`);
        return { safe: true, degraded: true };
      }
      const data = (await res.json()) as { matches?: Array<{ threatType?: string }> };
      if (Array.isArray(data.matches) && data.matches.length > 0) {
        const types = Array.from(
          new Set(data.matches.map((m) => m.threatType || 'THREAT')),
        ).join(', ');
        return { safe: false, reason: `Google Safe Browsing 命中威胁 (${types})` };
      }
      return { safe: true };
    } catch (err) {
      log?.('warn', `[外链安全检测] Google Safe Browsing 检测超时或异常，降级为本地检测: ${(err as Error).message}`);
      return { safe: true, degraded: true };
    } finally {
      clearTimeout(timer);
    }
  }

  if (provider === 'cloudflare_url_scanner') {
    const accountId = cfg?.cloudflareAccountId?.trim();
    const apiToken = cfg?.cloudflareApiToken?.trim();
    if (!accountId || !apiToken) {
      log?.('warn', '[外链安全检测] 已选择 Cloudflare URL Scanner 但缺少 Account ID 或 API Token，降级为本地第 1 层检测');
      return { safe: true, degraded: true };
    }

    const deadline = Date.now() + timeoutMs;
    const visibility = cfg?.cloudflareVisibility === 'unlisted' ? 'unlisted' : 'public';

    try {
      const scanController = new AbortController();
      const scanTimer = setTimeout(() => scanController.abort(), Math.min(8000, timeoutMs));
      let uuid = '';
      try {
        const submitRes = await undiciFetch(
          `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/urlscanner/v2/scan`,
          {
            method: 'POST',
            headers: {
              Authorization: `Bearer ${apiToken}`,
              'Content-Type': 'application/json',
            },
            body: JSON.stringify({ url: targetUrl, visibility }),
            signal: scanController.signal,
            ...(dispatcher ? { dispatcher } : {}),
          },
        );
        if (submitRes.status === 429) {
          log?.('warn', '[外链安全检测] Cloudflare URL Scanner 触发限流 (429)，降级为本地检测');
          return { safe: true, degraded: true };
        }
        if (!submitRes.ok) {
          log?.('warn', `[外链安全检测] Cloudflare URL Scanner 提交失败 (HTTP ${submitRes.status})，降级为本地检测`);
          return { safe: true, degraded: true };
        }
        const submitData = (await submitRes.json()) as { uuid?: string };
        uuid = submitData.uuid || '';
      } finally {
        clearTimeout(scanTimer);
      }

      if (!uuid) {
        log?.('warn', '[外链安全检测] Cloudflare URL Scanner 未返回扫描 UUID，降级为本地检测');
        return { safe: true, degraded: true };
      }

      while (Date.now() + 1000 < deadline) {
        await new Promise((r) => setTimeout(r, 2500));
        if (Date.now() >= deadline) break;

        const pollController = new AbortController();
        const pollTimer = setTimeout(
          () => pollController.abort(),
          Math.max(1500, Math.min(5000, deadline - Date.now())),
        );
        try {
          const pollRes = await undiciFetch(
            `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/urlscanner/v2/result/${encodeURIComponent(uuid)}`,
            {
              headers: { Authorization: `Bearer ${apiToken}` },
              signal: pollController.signal,
              ...(dispatcher ? { dispatcher } : {}),
            },
          );
          if (pollRes.status === 404) {
            continue;
          }
          if (pollRes.status === 429) {
            log?.('warn', '[外链安全检测] Cloudflare URL Scanner 轮询限流 (429)，降级为本地检测');
            return { safe: true, degraded: true };
          }
          if (!pollRes.ok) {
            continue;
          }
          const resultData = (await pollRes.json()) as {
            verdicts?: {
              malicious?: boolean;
              overall?: { malicious?: boolean; categories?: string[] };
            };
          };
          const verdicts = resultData.verdicts;
          if (verdicts) {
            if (verdicts.overall?.malicious === true || verdicts.malicious === true) {
              const cats = Array.isArray(verdicts.overall?.categories) && verdicts.overall.categories.length > 0
                ? ` (${verdicts.overall.categories.join(', ')})`
                : '';
              return { safe: false, reason: `Cloudflare URL Scanner 判定恶意链接${cats}` };
            }
            return { safe: true };
          }
        } finally {
          clearTimeout(pollTimer);
        }
      }

      log?.('warn', `[外链安全检测] Cloudflare URL Scanner 扫描超时 (${Math.round(timeoutMs / 1000)}s)，降级为本地检测`);
      return { safe: true, degraded: true };
    } catch (err) {
      log?.('warn', `[外链安全检测] Cloudflare URL Scanner 异常，降级为本地检测: ${(err as Error).message}`);
      return { safe: true, degraded: true };
    }
  }

  return { safe: true };
}

interface LinkMatchToken {
  start: number;
  end: number;
  kind: 'markdown' | 'bare';
  label?: string;
  url: string;
  isGrounding?: boolean;
}

/**
 * 查找文本中所有 Markdown 链接 `[label](https://vertexaisearch.cloud.google.com/grounding-api-redirect/...)`
 * 以及裸链接（大小写不敏感，兼容主机尾点）。
 */
export function extractGroundingLinkTokens(text: string): LinkMatchToken[] {
  const tokens: LinkMatchToken[] = [];
  const mdRanges: Array<[number, number]> = [];

  // 1. 先匹配 Markdown 链接，支持 URL 内成对括号
  const mdPrefixRe = /\[([^\]\r\n]+)\]\((https:\/\/vertexaisearch\.cloud\.google\.com\.*\/grounding-api-redirect\/)/gi;
  let m: RegExpExecArray | null;
  while ((m = mdPrefixRe.exec(text)) !== null) {
    const start = m.index;
    const urlStart = m.index + m[0].length - m[2].length;
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (/\s/.test(ch)) break;
      if (depth > 0) i += 1;
    }
    if (depth === 0 && text[i] === ')') {
      const url = text.slice(urlStart, i);
      const end = i + 1;
      tokens.push({ start, end, kind: 'markdown', label: m[1], url, isGrounding: true });
      mdRanges.push([start, end]);
    }
  }

  // 2. 再匹配未落入 Markdown 链接范围的裸 URL
  const bareRe = /https:\/\/vertexaisearch\.cloud\.google\.com\.*\/grounding-api-redirect\/[^\s<>()[\]"'，。！？；：、）】》」』]+/gi;
  while ((m = bareRe.exec(text)) !== null) {
    const start = m.index;
    const end = m.index + m[0].length;
    const insideMd = mdRanges.some(([rs, re]) => start >= rs && end <= re);
    if (insideMd) continue;
    tokens.push({ start, end, kind: 'bare', url: m[0], isGrounding: true });
  }

  tokens.sort((a, b) => a.start - b.start);
  return tokens;
}

/**
 * 提取文本中所有出站 HTTP/HTTPS 链接（包含 grounding 跳转与普通裸/Markdown URL，大小写不敏感）。
 */
export function extractOutboundUrlTokens(text: string): Array<LinkMatchToken & { isGrounding: boolean }> {
  const tokens: Array<LinkMatchToken & { isGrounding: boolean }> = [];
  const mdRanges: Array<[number, number]> = [];

  const mdPrefixRe = /\[([^\]\r\n]+)\]\((https?:\/\/)/gi;
  let m: RegExpExecArray | null;
  while ((m = mdPrefixRe.exec(text)) !== null) {
    const start = m.index;
    const urlStart = m.index + m[0].length - m[2].length;
    let depth = 1;
    let i = m.index + m[0].length;
    while (i < text.length && depth > 0) {
      const ch = text[i];
      if (ch === '(') depth += 1;
      else if (ch === ')') depth -= 1;
      else if (/\s/.test(ch)) break;
      if (depth > 0) i += 1;
    }
    if (depth === 0 && text[i] === ')') {
      const url = text.slice(urlStart, i);
      const end = i + 1;
      tokens.push({
        start,
        end,
        kind: 'markdown',
        label: m[1],
        url,
        isGrounding: isValidGroundingRedirectUrl(url),
      });
      mdRanges.push([start, end]);
    }
  }

  const bareRe = /https?:\/\/[^\s<>()[\]"'，。！？；：、）】》」』]+/gi;
  while ((m = bareRe.exec(text)) !== null) {
    const start = m.index;
    let raw = m[0];
    raw = raw.replace(/[.,;:!?'"]+$/, '');
    if (!raw) continue;
    const end = start + raw.length;
    const insideMd = mdRanges.some(([rs, re]) => start >= rs && end <= re);
    if (insideMd) continue;
    tokens.push({
      start,
      end,
      kind: 'bare',
      url: raw,
      isGrounding: isValidGroundingRedirectUrl(raw),
    });
  }

  tokens.sort((a, b) => a.start - b.start);
  return tokens;
}

/**
 * 根据检测结果替换文本中的 grounding-api-redirect 与不安全出站链接。
 */
export function applyGroundingLinkOutcomes(
  text: string,
  tokens: LinkMatchToken[],
  outcomes: Map<string, UrlCheckOutcome>,
): { text: string; resolvedCount: number; blockedAlerts: LinkSafetyBlockedAlert[] } {
  if (tokens.length === 0) {
    return { text, resolvedCount: 0, blockedAlerts: [] };
  }

  let out = '';
  let cursor = 0;
  let resolvedCount = 0;
  let changed = false;
  const blockedAlerts: LinkSafetyBlockedAlert[] = [];
  const seenBlocked = new Set<string>();

  for (const tok of tokens) {
    out += text.slice(cursor, tok.start);
    const originalSlice = text.slice(tok.start, tok.end);
    const outcome = outcomes.get(tok.url);
    if (outcome?.status === 'safe' && outcome.realUrl) {
      if (tok.isGrounding !== false) {
        resolvedCount += 1;
        changed = true;
        if (tok.kind === 'markdown') {
          out += `[${tok.label}](${outcome.realUrl})`;
        } else {
          out += outcome.realUrl;
        }
      } else {
        // 普通安全链接原样保留
        out += originalSlice;
      }
    } else if (outcome?.status === 'unsafe') {
      changed = true;
      const reason = outcome.reason || '未通过安全检测';
      if (tok.kind === 'markdown') {
        out += `${tok.label}（链接已因安全原因拦截）`;
      } else {
        out += '[已拦截不安全链接]';
      }
      const alertKey = `${tok.url}|${outcome.realUrl || ''}`;
      if (!seenBlocked.has(alertKey)) {
        seenBlocked.add(alertKey);
        blockedAlerts.push({
          originalUrl: tok.url,
          url: outcome.realUrl || tok.url,
          reason,
        });
      }
    } else {
      changed = true;
      // 解析失败或超时：剥离原始跳转链接，不裸发未校验重定向 URL
      if (tok.kind === 'markdown') {
        out += tok.label || '';
      }
    }
    cursor = tok.end;
  }

  out += text.slice(cursor);
  if (!changed) {
    return { text, resolvedCount: 0, blockedAlerts };
  }
  const cleaned = out.replace(/[ \t]{2,}/g, ' ').replace(/\n{3,}/g, '\n\n').trim();
  return { text: cleaned, resolvedCount, blockedAlerts };
}

/**
 * 出站消息统一安全清洗入口：
 * - 解析所有 grounding-api-redirect（大小写不敏感、兼容尾点）302 背后的真实链接
 * - 对非 grounding 的裸 URL 与 Markdown 链接也执行第 1 层本地检测 + 可选第 2 层威胁情报扫描
 */
export async function sanitizeOutboundGroundingLinks(
  text: string,
  settings: Settings,
  options?: {
    logger?: (level: LogLevel, summary: string, detail?: unknown) => void;
    checkLocalOptions?: {
      skipDns?: boolean;
      dnsLookup?: (hostname: string) => Promise<Array<{ address: string; family: number }> | null>;
    };
  },
): Promise<SanitizeOutboundLinksResult> {
  if (!text || !/https?:\/\//i.test(text)) {
    return { text, resolvedCount: 0, blockedAlerts: [] };
  }
  if (settings.linkSafety?.enabled === false) {
    return { text, resolvedCount: 0, blockedAlerts: [] };
  }

  const tokens = extractOutboundUrlTokens(text);
  if (tokens.length === 0) {
    return { text, resolvedCount: 0, blockedAlerts: [] };
  }

  const urlTypeMap = new Map<string, boolean>();
  for (const t of tokens) {
    if (!urlTypeMap.has(t.url)) {
      urlTypeMap.set(t.url, t.isGrounding);
    }
  }
  const outcomes = new Map<string, UrlCheckOutcome>();
  const log = options?.logger;

  for (const [rawUrl, isGrounding] of urlTypeMap.entries()) {
    const cached = getCachedOutcome(rawUrl);
    if (cached) {
      outcomes.set(rawUrl, cached);
      continue;
    }

    if (!isGrounding) {
      const localCheck = await checkUrlSafetyLocal(rawUrl, options?.checkLocalOptions);
      if (!localCheck.safe) {
        const outcome: UrlCheckOutcome = {
          status: 'unsafe',
          realUrl: rawUrl,
          reason: localCheck.reason || '本地安全规则拦截',
        };
        outcomes.set(rawUrl, outcome);
        setCachedOutcome(rawUrl, outcome);
        log?.('warn', `[外链安全检测] 第 1 层本地拦截不安全链接: ${rawUrl} (${outcome.reason})`);
        continue;
      }

      const safeUrl = localCheck.normalizedUrl || rawUrl;
      const extCheck = await checkUrlSafetyExternal(safeUrl, settings, log);
      if (!extCheck.safe) {
        const outcome: UrlCheckOutcome = {
          status: 'unsafe',
          realUrl: safeUrl,
          reason: extCheck.reason || '外部威胁情报拦截',
        };
        outcomes.set(rawUrl, outcome);
        setCachedOutcome(rawUrl, outcome);
        log?.('warn', `[外链安全检测] 第 2 层外部引擎拦截不安全链接: ${safeUrl} (${outcome.reason})`);
        continue;
      }

      outcomes.set(rawUrl, {
        status: 'safe',
        realUrl: rawUrl,
        degraded: extCheck.degraded,
      });
      continue;
    }

    const resolved = await resolveGroundingRedirectInSandbox(rawUrl, settings);
    if (!resolved.location) {
      log?.('warn', `[外链安全检测] 无法解析跳转链接，已剥离原始跳转地址: ${resolved.error || '未知错误'}`);
      outcomes.set(rawUrl, { status: 'failed', reason: resolved.error });
      continue;
    }

    const localCheck = await checkUrlSafetyLocal(resolved.location, options?.checkLocalOptions);
    if (!localCheck.safe) {
      const outcome: UrlCheckOutcome = {
        status: 'unsafe',
        realUrl: resolved.location,
        reason: localCheck.reason || '本地安全规则拦截',
      };
      outcomes.set(rawUrl, outcome);
      setCachedOutcome(rawUrl, outcome);
      log?.('warn', `[外链安全检测] 第 1 层本地拦截不安全链接: ${resolved.location} (${outcome.reason})`);
      continue;
    }

    const safeUrl = localCheck.normalizedUrl || resolved.location;
    const extCheck = await checkUrlSafetyExternal(safeUrl, settings, log);
    if (!extCheck.safe) {
      const outcome: UrlCheckOutcome = {
        status: 'unsafe',
        realUrl: safeUrl,
        reason: extCheck.reason || '外部威胁情报拦截',
      };
      outcomes.set(rawUrl, outcome);
      setCachedOutcome(rawUrl, outcome);
      log?.('warn', `[外链安全检测] 第 2 层外部引擎拦截不安全链接: ${safeUrl} (${outcome.reason})`);
      continue;
    }

    const outcome: UrlCheckOutcome = {
      status: 'safe',
      realUrl: safeUrl,
      degraded: extCheck.degraded,
    };
    outcomes.set(rawUrl, outcome);
    setCachedOutcome(rawUrl, outcome);
    log?.('info', `[外链安全检测] 已安全还原跳转链接: ${safeUrl}${extCheck.degraded ? '（外部引擎已降级至本地检测）' : ''}`);
  }

  return applyGroundingLinkOutcomes(text, tokens, outcomes);
}

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
  type AuthenticatorTransport,
  type RegistrationResponseJSON,
  type AuthenticationResponseJSON,
} from '@simplewebauthn/server';
import crypto from 'node:crypto';
import type { Request, Response } from 'express';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import {
  ensureSecureDir,
  tightenFilePermissions,
  writeFileSecureAtomic,
} from './securityUtils.js';

export interface StoredPasskey {
  id: string; // base64url credential ID
  publicKey: string; // base64 encoded Uint8Array
  counter: number;
  transports?: AuthenticatorTransport[];
  name: string;
  createdAt: number;
}

interface AuthStoreData {
  sessionSecret: string;
  passwordHash: string | null;
  passkeys: StoredPasskey[];
  revokedJtis: Record<string, number>; // jti -> expiresAtMs
}

interface PendingChallenge {
  challenge: string;
  expiresAt: number;
  rpID: string;
  origin: string;
  ticket?: string;
}

interface RateBucket {
  count: number;
  resetAt: number;
  lockedUntil: number;
  strikes: number;
  lastLockoutAt?: number;
}

const SESSION_COOKIE = 'bot_session';
const CSRF_COOKIE = 'bot_csrf';
const MAX_IP_BUCKETS = 1000;

function isLoopbackIp(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const clean = ip.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1' || clean === 'localhost';
}

function isLoopbackHostname(hostname: string): boolean {
  const h = hostname.trim().toLowerCase().replace(/^\[|\]$/g, '');
  return h === '127.0.0.1' || h === 'localhost' || h === '::1';
}

function parseHostHeader(rawHost: string | undefined): { host: string; hostname: string; port: string } | null {
  if (!rawHost || typeof rawHost !== 'string') return null;
  const cleaned = rawHost.trim().toLowerCase();
  if (!cleaned || /[\s/\\@]/.test(cleaned)) return null;
  try {
    const u = new URL(`http://${cleaned}`);
    return {
      host: u.host.toLowerCase(),
      hostname: u.hostname.toLowerCase(),
      port: u.port,
    };
  } catch {
    return null;
  }
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) {
      try {
        out[k] = decodeURIComponent(v);
      } catch {
        out[k] = v;
      }
    }
  }
  return out;
}

function hashPassword(password: string): string {
  const salt = crypto.randomBytes(16).toString('hex');
  const derived = crypto.scryptSync(password, salt, 64).toString('hex');
  return `scrypt$${salt}$${derived}`;
}

function verifyPassword(password: string, stored: string): boolean {
  const parts = stored.split('$');
  if (parts.length !== 3 || parts[0] !== 'scrypt') return false;
  const [, salt, hexHash] = parts;
  const derived = crypto.scryptSync(password, salt, 64);
  const expected = Buffer.from(hexHash, 'hex');
  if (derived.length !== expected.length) return false;
  return crypto.timingSafeEqual(derived, expected);
}

function timingSafeEqualStr(a: string, b: string): boolean {
  const ba = Buffer.from(a, 'utf-8');
  const bb = Buffer.from(b, 'utf-8');
  if (ba.length !== bb.length) return false;
  return crypto.timingSafeEqual(ba, bb);
}

export class AuthManager {
  private readonly config: ConfigManager;
  private readonly authFilePath: string;
  private store: AuthStoreData;
  private regChallenges = new Map<string, PendingChallenge>();
  private authChallenges = new Map<string, PendingChallenge>();
  private stepUpChallenges = new Map<string, PendingChallenge & { purpose: string }>();
  // 账户级失败退避桶（不受伪造 IP 头绕过，F-04；但对本机及已完整认证的可信 IP 豁免远程锁定滥用）
  private accountBucket: RateBucket = { count: 0, resetAt: 0, lockedUntil: 0, strikes: 0, lastLockoutAt: 0 };
  // IP 级辅助桶（有界 Map，防止内存耗尽）
  private failedAttempts = new Map<string, RateBucket>();
  // 曾完整通过认证（含 Passkey 2FA）的可信客户端 IP 缓存（7 天 TTL，最多 32 个）
  private trustedClientIps = new Map<string, number>();
  private onLockoutCallback?: (info: { ip: string; lockSeconds: number; strikes: number }) => void;

  constructor(rootDir: string, config: ConfigManager) {
    this.config = config;
    this.authFilePath = path.join(rootDir, 'data', 'auth.json');
    tightenFilePermissions(this.authFilePath, 0o600);
    this.store = this.loadStore();
  }

  setOnLockoutCallback(cb: (info: { ip: string; lockSeconds: number; strikes: number }) => void): void {
    this.onLockoutCallback = cb;
  }

  private pruneRevokedJtis(map: Record<string, number>): Record<string, number> {
    const now = Date.now();
    const out: Record<string, number> = {};
    for (const [jti, exp] of Object.entries(map || {})) {
      if (typeof exp === 'number' && exp > now) {
        out[jti] = exp;
      }
    }
    return out;
  }

  private loadStore(): AuthStoreData {
    if (fs.existsSync(this.authFilePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.authFilePath, 'utf-8')) as Partial<AuthStoreData>;
        return {
          sessionSecret: parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
          passwordHash: parsed.passwordHash ?? null,
          passkeys: Array.isArray(parsed.passkeys) ? parsed.passkeys : [],
          revokedJtis: this.pruneRevokedJtis(parsed.revokedJtis || {}),
        };
      } catch {
        // fallback to fresh store
      }
    }
    const fresh: AuthStoreData = {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      passwordHash: null,
      passkeys: [],
      revokedJtis: {},
    };
    this.saveStore(fresh);
    return fresh;
  }

  private saveStore(data = this.store): void {
    data.revokedJtis = this.pruneRevokedJtis(data.revokedJtis || {});
    ensureSecureDir(path.dirname(this.authFilePath), 0o700);
    writeFileSecureAtomic(this.authFilePath, JSON.stringify(data, null, 2) + '\n', 0o600);
  }

  private getAuthConfig() {
    const webUi = this.config.getSettings().webUi;
    const a = webUi.auth;
    const rawHeader = (a?.trustedIpHeader || 'x-real-ip').trim().toLowerCase();
    // 禁止默认采信可伪造的 cf-connecting-ip
    const trustedIpHeader = rawHeader === 'cf-connecting-ip' ? 'x-real-ip' : rawHeader || 'x-real-ip';
    return {
      enabled: a?.enabled !== false,
      // F-06: bypassLocal 默认改为 false，防止 DNS Rebinding / 本机其他进程免密接管
      bypassLocal: a?.bypassLocal === true,
      trustProxy: a?.trustProxy === true,
      tokenTtlSeconds: Math.max(300, a?.tokenTtlSeconds ?? 10800),
      requirePasskey2FA: a?.requirePasskey2FA !== false,
      trustedIpHeader,
      allowedHosts: Array.isArray(a?.allowedHosts) ? a.allowedHosts : [],
    };
  }

  /**
   * 计算允许的 Host 白名单（防 DNS Rebinding, F-06）。
   */
  getAllowedHosts(): Set<string> {
    const webUi = this.config.getSettings().webUi;
    const cfg = this.getAuthConfig();
    const port = webUi.port || 3721;
    const set = new Set<string>([
      `127.0.0.1:${port}`,
      `localhost:${port}`,
      `[::1]:${port}`,
      '127.0.0.1',
      'localhost',
      '[::1]',
    ]);
    if (webUi.host && webUi.host !== '0.0.0.0' && webUi.host !== '::') {
      const h = webUi.host.trim().toLowerCase();
      set.add(`${h}:${port}`);
      set.add(h);
    }
    for (const h of cfg.allowedHosts) {
      const clean = String(h || '').trim().toLowerCase();
      if (clean) set.add(clean);
    }
    const envHosts = (process.env.ALLOWED_HOSTS || '').split(',');
    for (const h of envHosts) {
      const clean = h.trim().toLowerCase();
      if (clean) set.add(clean);
    }
    return set;
  }

  /**
   * 校验 HTTP Host 头是否在白名单中（拒绝 Host: evil.example 等 DNS Rebinding 请求）。
   */
  isAllowedHost(req: Request): boolean {
    const parsed = parseHostHeader(req.headers.host);
    if (!parsed) return false;
    const allowed = this.getAllowedHosts();
    return allowed.has(parsed.host) || allowed.has(parsed.hostname);
  }

  /**
   * 校验写操作 Origin / Referer 与受信任 Host 同源（F-06）。
   */
  isValidOriginForMutation(req: Request): { ok: boolean; reason?: string } {
    const parsedHost = parseHostHeader(req.headers.host);
    if (!parsedHost || !this.isAllowedHost(req)) {
      return { ok: false, reason: '非法 Host 头' };
    }
    const allowed = this.getAllowedHosts();

    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHeader) {
      if (originHeader === 'null') {
        return { ok: false, reason: '拒绝 null Origin 跨源写请求' };
      }
      try {
        const u = new URL(originHeader);
        const oHost = u.host.toLowerCase();
        const oHostname = u.hostname.toLowerCase();
        if (oHost !== parsedHost.host && !allowed.has(oHost) && !allowed.has(oHostname)) {
          return { ok: false, reason: `拒绝跨源 Origin: ${originHeader}` };
        }
        // 严格同源：若 Host 为回环，Origin 也必须是同 Host（防止任意配置域名向回环跨源）
        if (isLoopbackHostname(parsedHost.hostname) && oHost !== parsedHost.host) {
          return { ok: false, reason: `回环接口拒绝非同源 Origin: ${originHeader}` };
        }
      } catch {
        return { ok: false, reason: '无法解析 Origin 头' };
      }
      return { ok: true };
    }

    const refererHeader = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
    if (refererHeader) {
      try {
        const u = new URL(refererHeader);
        const rHost = u.host.toLowerCase();
        if (rHost !== parsedHost.host && !allowed.has(rHost)) {
          return { ok: false, reason: `拒绝跨源 Referer: ${refererHeader}` };
        }
        if (isLoopbackHostname(parsedHost.hostname) && rHost !== parsedHost.host) {
          return { ok: false, reason: `回环接口拒绝非同源 Referer: ${refererHeader}` };
        }
      } catch {
        return { ok: false, reason: '无法解析 Referer 头' };
      }
    }

    return { ok: true };
  }

  /**
   * 仅从受控反向代理写入的单一头（默认 X-Real-IP）读取客户端 IP，
   * 忽略客户端可伪造的 CF-Connecting-IP 与 X-Forwarded-For（F-04）。
   */
  getClientIp(req: Request): string {
    const socketIp = req.socket.remoteAddress || '';
    const cfg = this.getAuthConfig();
    if (cfg.trustProxy && isLoopbackIp(socketIp)) {
      const headerVal = req.headers[cfg.trustedIpHeader];
      if (typeof headerVal === 'string' && headerVal.trim()) {
        return headerVal.split(',')[0].trim();
      }
    }
    return socketIp;
  }

  /**
   * 仅当底层 socket 为回环、Host 为合法回环主机且无非回环代理转发头时，才视为本机请求（F-04 / F-06）。
   */
  isLocalRequest(req: Request): boolean {
    const socketIp = req.socket.remoteAddress || '';
    if (!isLoopbackIp(socketIp)) return false;

    // 必须校验 Host 为合法回环地址，防止 Host: evil.example 绕过
    const parsedHost = parseHostHeader(req.headers.host);
    if (!parsedHost || !isLoopbackHostname(parsedHost.hostname)) {
      return false;
    }

    const cfg = this.getAuthConfig();
    if (cfg.trustProxy) {
      const trustedVal = req.headers[cfg.trustedIpHeader];
      if (typeof trustedVal === 'string' && trustedVal.trim() && !isLoopbackIp(trustedVal.split(',')[0])) {
        return false;
      }
      // 纵深防御：若存在任意非回环转发头，均不视为本机请求
      const realIp = req.headers['x-real-ip'];
      if (typeof realIp === 'string' && realIp.trim() && !isLoopbackIp(realIp.split(',')[0])) return false;
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim() && !isLoopbackIp(xff.split(',')[0])) return false;
    }
    return true;
  }

  ensureCsrfCookie(req: Request, res: Response): string {
    const cookies = parseCookies(req.headers.cookie);
    const existing = cookies[CSRF_COOKIE];
    if (existing && /^[a-zA-Z0-9_-]{24,128}$/.test(existing)) {
      return existing;
    }
    const token = crypto.randomBytes(24).toString('base64url');
    const isHttps =
      req.secure ||
      (typeof req.headers['x-forwarded-proto'] === 'string' &&
        req.headers['x-forwarded-proto'].includes('https'));
    const parts = [
      `${CSRF_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      'SameSite=Lax',
    ];
    if (isHttps) parts.push('Secure');
    this.appendSetCookie(res, parts.join('; '));
    return token;
  }

  validateCsrfToken(req: Request): boolean {
    // 非 Cookie 的 Bearer Token API 客户端不受浏览器 CSRF 影响
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return true;
    }
    const cookies = parseCookies(req.headers.cookie);
    const cookieTok = cookies[CSRF_COOKIE];
    const headerTok = typeof req.headers['x-csrf-token'] === 'string' ? req.headers['x-csrf-token'].trim() : '';
    if (!cookieTok || !headerTok) return false;
    return timingSafeEqualStr(cookieTok, headerTok);
  }

  private appendSetCookie(res: Response, cookieStr: string): void {
    const prev = res.getHeader('Set-Cookie');
    if (!prev) {
      res.setHeader('Set-Cookie', cookieStr);
    } else if (Array.isArray(prev)) {
      res.setHeader('Set-Cookie', [...prev.map(String), cookieStr]);
    } else {
      res.setHeader('Set-Cookie', [String(prev), cookieStr]);
    }
  }

  private getRequestOriginAndRpId(req: Request): { origin: string; rpID: string } {
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    if (originHeader) {
      try {
        const u = new URL(originHeader);
        return { origin: u.origin, rpID: u.hostname };
      } catch {
        // fallback below
      }
    }
    const protoHeader = req.headers['x-forwarded-proto'];
    const proto = typeof protoHeader === 'string' ? protoHeader.split(',')[0].trim() : req.protocol || 'http';
    const hostHeader = (req.headers.host || 'localhost') as string;
    const host = hostHeader.split(',')[0].trim();
    const rpID = host.replace(/:\d+$/, '');
    return { origin: `${proto}://${host}`, rpID };
  }

  private signSessionToken(ttlSeconds: number): { token: string; expiresAt: number; jti: string } {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + ttlSeconds;
    const jti = crypto.randomBytes(16).toString('base64url');
    const payload = Buffer.from(JSON.stringify({ iat: now, exp, jti, v: 2 })).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.store.sessionSecret)
      .update(payload)
      .digest('base64url');
    return { token: `${payload}.${sig}`, expiresAt: exp * 1000, jti };
  }

  verifySessionToken(token: string | undefined): { valid: boolean; expiresAt?: number; jti?: string } {
    if (!token) return { valid: false };
    const parts = token.split('.');
    if (parts.length !== 2) return { valid: false };
    const [payload, sig] = parts;
    const expected = crypto
      .createHmac('sha256', this.store.sessionSecret)
      .update(payload)
      .digest('base64url');
    if (!timingSafeEqualStr(sig, expected)) {
      return { valid: false };
    }
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as {
        exp?: number;
        jti?: string;
        v?: number;
      };
      // R-08: 强制要求 v===2 且包含非空 jti（拒绝无 jti 的旧格式会话 Token）
      if (parsed.v !== 2 || typeof parsed.jti !== 'string' || !parsed.jti.trim()) {
        return { valid: false };
      }
      if (!parsed.exp || Date.now() >= parsed.exp * 1000) {
        return { valid: false };
      }
      if (this.store.revokedJtis[parsed.jti]) {
        return { valid: false };
      }
      return { valid: true, expiresAt: parsed.exp * 1000, jti: parsed.jti };
    } catch {
      return { valid: false };
    }
  }

  /**
   * 登出时立即将当前 Token 的 jti 写入服务端撤销表（F-09）。
   */
  revokeRequestToken(req: Request): boolean {
    const token = this.extractTokenFromRequest(req);
    const info = this.verifySessionToken(token);
    if (!info.valid || !info.jti || !info.expiresAt) return false;
    this.store.revokedJtis[info.jti] = info.expiresAt;
    this.saveStore();
    return true;
  }

  extractTokenFromRequest(req: Request): string | undefined {
    const authHeader = req.headers.authorization;
    if (typeof authHeader === 'string' && authHeader.startsWith('Bearer ')) {
      return authHeader.slice(7).trim();
    }
    const cookies = parseCookies(req.headers.cookie);
    return cookies[SESSION_COOKIE];
  }

  isAuthenticated(req: Request): boolean {
    if (!this.isAllowedHost(req)) return false;
    const cfg = this.getAuthConfig();
    if (!cfg.enabled) return true;
    if (cfg.bypassLocal && this.isLocalRequest(req)) return true;
    const token = this.extractTokenFromRequest(req);
    return this.verifySessionToken(token).valid;
  }

  /**
   * 公开登录端点（/api/auth/login、/api/auth/passkey/login/verify）防登录 CSRF 校验：
   * - 首先强制 Host 白名单与 Origin/Referer 同源校验；
   * - 若客户端已携带 bot_csrf Cookie，则强制校验 X-CSRF-Token 双提交；
   * - 若既无 Origin 也无 Referer，则要求提供有效的 X-CSRF-Token。
   */
  isValidOriginOrCsrfForLogin(req: Request): { ok: boolean; reason?: string } {
    const originCheck = this.isValidOriginForMutation(req);
    if (!originCheck.ok) {
      return originCheck;
    }
    const originHeader = typeof req.headers.origin === 'string' ? req.headers.origin.trim() : '';
    const refererHeader = typeof req.headers.referer === 'string' ? req.headers.referer.trim() : '';
    const cookies = parseCookies(req.headers.cookie);
    const hasCsrfCookie = Boolean(cookies[CSRF_COOKIE]);

    if (hasCsrfCookie && !this.validateCsrfToken(req)) {
      return { ok: false, reason: '缺少或无效的 CSRF Token（X-CSRF-Token）' };
    }
    if (!originHeader && !refererHeader && !this.validateCsrfToken(req)) {
      return { ok: false, reason: '登录请求缺少同源 Origin/Referer 或有效的 CSRF Token' };
    }
    return { ok: true };
  }

  private recordTrustedClientIp(ip: string): void {
    const clean = (ip || '').trim();
    if (!clean) return;
    const now = Date.now();
    for (const [k, exp] of this.trustedClientIps.entries()) {
      if (exp <= now) this.trustedClientIps.delete(k);
    }
    if (this.trustedClientIps.size >= 32) {
      const oldest = this.trustedClientIps.keys().next().value;
      if (oldest) this.trustedClientIps.delete(oldest);
    }
    this.trustedClientIps.set(clean, now + 7 * 24 * 3600 * 1000);
  }

  private isTrustedClientIp(ip: string): boolean {
    const clean = (ip || '').trim();
    if (!clean) return false;
    const exp = this.trustedClientIps.get(clean);
    if (!exp) return false;
    if (exp <= Date.now()) {
      this.trustedClientIps.delete(clean);
      return false;
    }
    return true;
  }

  issueSessionCookie(res: Response, req: Request): { expiresAt: number; ttlSeconds: number; token: string } {
    const cfg = this.getAuthConfig();
    const { token, expiresAt } = this.signSessionToken(cfg.tokenTtlSeconds);
    const isHttps =
      req.secure ||
      (typeof req.headers['x-forwarded-proto'] === 'string' &&
        req.headers['x-forwarded-proto'].includes('https'));
    const parts = [
      `${SESSION_COOKIE}=${encodeURIComponent(token)}`,
      'Path=/',
      'HttpOnly',
      'SameSite=Lax',
      `Max-Age=${cfg.tokenTtlSeconds}`,
    ];
    if (isHttps) parts.push('Secure');
    this.appendSetCookie(res, parts.join('; '));
    this.ensureCsrfCookie(req, res);
    this.recordTrustedClientIp(this.getClientIp(req));
    return { expiresAt, ttlSeconds: cfg.tokenTtlSeconds, token };
  }

  clearSessionCookie(res: Response): void {
    this.appendSetCookie(
      res,
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
  }

  hasPasskeys(): boolean {
    return this.store.passkeys.length > 0;
  }

  getStatus(req: Request, res?: Response) {
    const cfg = this.getAuthConfig();
    const isLocal = this.isLocalRequest(req);
    const tokenInfo = this.verifySessionToken(this.extractTokenFromRequest(req));
    const authenticated = !cfg.enabled || (cfg.bypassLocal && isLocal) || tokenInfo.valid;
    const csrfToken = res ? this.ensureCsrfCookie(req, res) : parseCookies(req.headers.cookie)[CSRF_COOKIE] || null;
    const remoteLoginBlockedNoPasskey = cfg.requirePasskey2FA && this.store.passkeys.length === 0;
    return {
      enabled: cfg.enabled,
      isLocal,
      bypassedByLocal: cfg.bypassLocal && isLocal,
      authenticated,
      passwordSet: Boolean(this.store.passwordHash),
      passkeyCount: this.store.passkeys.length,
      requirePasskey2FA: cfg.requirePasskey2FA,
      remoteLoginBlockedNoPasskey,
      tokenTtlSeconds: cfg.tokenTtlSeconds,
      expiresAt: tokenInfo.expiresAt ?? null,
      clientIp: this.getClientIp(req),
      csrfToken,
      passkeys: authenticated
        ? this.store.passkeys.map((p) => ({
            id: p.id,
            name: p.name,
            createdAt: p.createdAt,
          }))
        : [],
    };
  }

  setPassword(newPassword: string, currentPassword?: string): void {
    const trimmed = newPassword.trim();
    if (trimmed.length < 8) {
      throw new Error('密码长度至少需要 8 位');
    }
    if (this.store.passwordHash) {
      if (typeof currentPassword !== 'string' || currentPassword.length === 0) {
        throw new Error('已设置管理密码，修改密码必须提供当前密码');
      }
      if (!verifyPassword(currentPassword, this.store.passwordHash)) {
        throw new Error('当前密码不正确');
      }
    }
    this.store.passwordHash = hashPassword(trimmed);
    // 轮换 sessionSecret 使旧远程 token 全部失效，并重置登录锁定计数
    this.store.sessionSecret = crypto.randomBytes(32).toString('hex');
    this.store.revokedJtis = {};
    this.accountBucket = { count: 0, resetAt: 0, lockedUntil: 0, strikes: 0, lastLockoutAt: 0 };
    this.failedAttempts.clear();
    this.saveStore();
  }

  private checkRateLimit(ip: string, exemptAccountLockout = false): void {
    const now = Date.now();

    // 若已超过 2 小时未再触发锁定，自动衰减账户级 strikes
    if (
      this.accountBucket.lockedUntil <= now &&
      this.accountBucket.lastLockoutAt &&
      now - this.accountBucket.lastLockoutAt > 2 * 3600 * 1000
    ) {
      this.accountBucket.strikes = 0;
      this.accountBucket.lastLockoutAt = 0;
    }

    // 1. 优先检查账户级退避锁定（防伪造 IP 绕过；本机与已完整认证可信 IP 豁免防 DoS）
    if (!exemptAccountLockout && this.accountBucket.lockedUntil > now) {
      const waitSec = Math.ceil((this.accountBucket.lockedUntil - now) / 1000);
      throw new Error(`账户密码错误次数过多，已触发安全锁定，请 ${waitSec} 秒后再试`);
    }
    if (this.accountBucket.resetAt > 0 && this.accountBucket.resetAt <= now) {
      this.accountBucket.count = 0;
      this.accountBucket.resetAt = 0;
    }

    // 2. 辅助检查 IP 级锁定（即使豁免账户锁，单一 IP 仍受限流保护）
    const rec = this.failedAttempts.get(ip);
    if (!rec) return;
    if (rec.lockedUntil > now) {
      const waitSec = Math.ceil((rec.lockedUntil - now) / 1000);
      throw new Error(`密码错误次数过多，请 ${waitSec} 秒后再试`);
    }
    if (rec.resetAt <= now) {
      this.failedAttempts.delete(ip);
    }
  }

  private recordFailure(ip: string): void {
    const now = Date.now();

    // 1. 账户级计数 + 指数退避（5 次锁 5 分钟，后续翻倍，上限 15 分钟降低未认证 DoS 影响）
    if (this.accountBucket.resetAt <= now) {
      this.accountBucket.count = 1;
      this.accountBucket.resetAt = now + 15 * 60 * 1000;
    } else {
      this.accountBucket.count += 1;
    }
    if (this.accountBucket.count >= 5) {
      this.accountBucket.strikes = Math.min(this.accountBucket.strikes + 1, 3);
      const lockSec = Math.min(900, 300 * Math.pow(2, this.accountBucket.strikes - 1));
      this.accountBucket.lockedUntil = now + lockSec * 1000;
      this.accountBucket.lastLockoutAt = now;
      this.accountBucket.count = 0;
      this.onLockoutCallback?.({ ip, lockSeconds: lockSec, strikes: this.accountBucket.strikes });
    }

    // 2. 有界 IP 辅助 Map 清理（防止伪造 IP 无限增长内存）
    if (this.failedAttempts.size >= MAX_IP_BUCKETS) {
      for (const [k, v] of this.failedAttempts.entries()) {
        if (v.resetAt <= now && v.lockedUntil <= now) {
          this.failedAttempts.delete(k);
        }
      }
      if (this.failedAttempts.size >= MAX_IP_BUCKETS) {
        const oldestKey = this.failedAttempts.keys().next().value;
        if (oldestKey) this.failedAttempts.delete(oldestKey);
      }
    }

    const rec = this.failedAttempts.get(ip);
    if (!rec || rec.resetAt <= now) {
      this.failedAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000, lockedUntil: 0, strikes: 0 });
      return;
    }
    rec.count += 1;
    if (rec.count >= 5) {
      rec.strikes = Math.min(rec.strikes + 1, 5);
      rec.lockedUntil = now + Math.min(3600, 300 * Math.pow(2, rec.strikes - 1)) * 1000;
      rec.count = 0;
    }
  }

  private clearFailure(ip: string): void {
    this.accountBucket = { count: 0, resetAt: 0, lockedUntil: 0, strikes: 0, lastLockoutAt: 0 };
    this.failedAttempts.delete(ip);
  }

  async loginWithPassword(
    req: Request,
    res: Response,
    password: string,
  ): Promise<
    | { authenticated: true; requiresPasskey: false; expiresAt: number }
    | { authenticated: false; requiresPasskey: true; ticket: string; options: unknown }
  > {
    const ip = this.getClientIp(req);
    const exemptAccountLockout = this.isLocalRequest(req) || this.isTrustedClientIp(ip);
    this.checkRateLimit(ip, exemptAccountLockout);

    if (!this.store.passwordHash) {
      throw new Error('尚未设置管理密码，请先从本机打开仪表盘设置密码');
    }

    if (!verifyPassword(password, this.store.passwordHash)) {
      this.recordFailure(ip);
      throw new Error('密码错误');
    }

    this.clearFailure(ip);
    const cfg = this.getAuthConfig();
    const isLocal = this.isLocalRequest(req);

    // F-04: requirePasskey2FA=true 且未绑定 Passkey 时，远程密码登录必须 fail-closed
    if (cfg.requirePasskey2FA && !isLocal) {
      if (this.store.passkeys.length === 0) {
        throw new Error('已启用 Passkey 两步验证，但尚未绑定 Passkey；为防止单因子暴露，请先从本机或 SSH 隧道完成 Passkey 初始化');
      }

      const { origin, rpID } = this.getRequestOriginAndRpId(req);
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: 'required',
        allowCredentials: this.store.passkeys.map((p) => ({
          id: p.id,
          transports: p.transports,
        })),
      });
      const ticket = crypto.randomBytes(24).toString('base64url');
      this.authChallenges.set(ticket, {
        challenge: options.challenge,
        expiresAt: Date.now() + 3 * 60 * 1000,
        rpID,
        origin,
        ticket,
      });
      return { authenticated: false, requiresPasskey: true, ticket, options };
    }

    const session = this.issueSessionCookie(res, req);
    return { authenticated: true, requiresPasskey: false, expiresAt: session.expiresAt };
  }

  async verifyPasskeyLogin(
    req: Request,
    res: Response,
    ticket: string,
    assertion: AuthenticationResponseJSON,
  ): Promise<{ expiresAt: number }> {
    const pending = this.authChallenges.get(ticket);
    if (!pending || pending.expiresAt < Date.now()) {
      this.authChallenges.delete(ticket);
      throw new Error('Passkey 验证会话已过期，请重新输入密码');
    }
    this.authChallenges.delete(ticket);

    const cred = this.store.passkeys.find((p) => p.id === assertion.id);
    if (!cred) {
      throw new Error('未识别的 Passkey 凭据');
    }

    const verification = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: pending.challenge,
      expectedOrigin: pending.origin,
      expectedRPID: pending.rpID,
      credential: {
        id: cred.id,
        publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64')),
        counter: cred.counter,
        transports: cred.transports,
      },
      requireUserVerification: true,
    });

    if (!verification.verified) {
      throw new Error('Passkey 校验未通过');
    }

    cred.counter = verification.authenticationInfo.newCounter;
    this.saveStore();

    const session = this.issueSessionCookie(res, req);
    return { expiresAt: session.expiresAt };
  }

  /**
   * 敏感操作（如工作台审批/主动授权）二次验证 Passkey：生成一次性签名挑战并绑定具体用途。
   */
  async createStepUpPasskeyOptions(
    req: Request,
    purpose: string,
  ): Promise<{ challengeId: string; options: unknown }> {
    if (this.store.passkeys.length === 0) {
      throw new Error('尚未绑定 Passkey，请先在「系统与安全」页面注册 Passkey 后再进行工作台审批');
    }
    const cleanPurpose = String(purpose || '').trim();
    if (!cleanPurpose) {
      throw new Error('缺少二次验证用途标识');
    }
    const now = Date.now();
    for (const [k, v] of this.stepUpChallenges.entries()) {
      if (v.expiresAt <= now) this.stepUpChallenges.delete(k);
    }

    const { origin, rpID } = this.getRequestOriginAndRpId(req);
    const options = await generateAuthenticationOptions({
      rpID,
      userVerification: 'required',
      allowCredentials: this.store.passkeys.map((p) => ({
        id: p.id,
        transports: p.transports,
      })),
    });
    const challengeId = crypto.randomBytes(24).toString('base64url');
    this.stepUpChallenges.set(challengeId, {
      challenge: options.challenge,
      expiresAt: now + 2 * 60 * 1000,
      rpID,
      origin,
      purpose: cleanPurpose,
    });
    return { challengeId, options };
  }

  /**
   * 校验敏感操作二次验证 Passkey 签名（单次消费、严格校验 purpose 与 origin/rpID）。
   */
  async verifyStepUpPasskey(
    challengeId: string,
    assertion: AuthenticationResponseJSON | undefined,
    expectedPurpose: string,
  ): Promise<{ verified: true; passkeyName: string }> {
    if (this.store.passkeys.length === 0) {
      throw new Error('尚未绑定 Passkey，请先在「系统与安全」页面注册 Passkey 后再进行工作台审批');
    }
    const cid = String(challengeId || '').trim();
    if (!cid || !assertion || typeof assertion !== 'object') {
      throw new Error('审批此操作需要完成 Passkey 二次验证');
    }
    const pending = this.stepUpChallenges.get(cid);
    this.stepUpChallenges.delete(cid);
    if (!pending || pending.expiresAt < Date.now()) {
      throw new Error('Passkey 二次验证已过期，请重新验证');
    }
    if (pending.purpose !== expectedPurpose) {
      throw new Error('Passkey 验证用途不匹配，已拒绝本次审批');
    }

    const cred = this.store.passkeys.find((p) => p.id === assertion.id);
    if (!cred) {
      throw new Error('未识别的 Passkey 凭据');
    }

    const verification = await verifyAuthenticationResponse({
      response: assertion,
      expectedChallenge: pending.challenge,
      expectedOrigin: pending.origin,
      expectedRPID: pending.rpID,
      credential: {
        id: cred.id,
        publicKey: new Uint8Array(Buffer.from(cred.publicKey, 'base64')),
        counter: cred.counter,
        transports: cred.transports,
      },
      requireUserVerification: true,
    });

    if (!verification.verified) {
      throw new Error('Passkey 二次验证未通过');
    }

    cred.counter = verification.authenticationInfo.newCounter;
    this.saveStore();
    return { verified: true, passkeyName: cred.name };
  }

  async createPasskeyRegistrationOptions(req: Request): Promise<{ challengeId: string; options: unknown }> {
    const { origin, rpID } = this.getRequestOriginAndRpId(req);
    const options = await generateRegistrationOptions({
      rpName: 'Gemini WeChat Bot Console',
      rpID,
      userName: 'admin',
      userDisplayName: 'Bot Admin',
      attestationType: 'none',
      excludeCredentials: this.store.passkeys.map((p) => ({
        id: p.id,
        transports: p.transports,
      })),
      authenticatorSelection: {
        residentKey: 'preferred',
        userVerification: 'required',
      },
    });
    const challengeId = crypto.randomBytes(16).toString('base64url');
    this.regChallenges.set(challengeId, {
      challenge: options.challenge,
      expiresAt: Date.now() + 5 * 60 * 1000,
      rpID,
      origin,
    });
    return { challengeId, options };
  }

  async verifyPasskeyRegistration(
    challengeId: string,
    response: RegistrationResponseJSON,
    name?: string,
  ): Promise<StoredPasskey> {
    const pending = this.regChallenges.get(challengeId);
    if (!pending || pending.expiresAt < Date.now()) {
      this.regChallenges.delete(challengeId);
      throw new Error('Passkey 注册超时，请重试');
    }
    this.regChallenges.delete(challengeId);

    const verification = await verifyRegistrationResponse({
      response,
      expectedChallenge: pending.challenge,
      expectedOrigin: pending.origin,
      expectedRPID: pending.rpID,
      requireUserVerification: true,
    });

    if (!verification.verified || !verification.registrationInfo) {
      throw new Error('Passkey 注册验证失败');
    }

    const { credential } = verification.registrationInfo;
    const item: StoredPasskey = {
      id: credential.id,
      publicKey: Buffer.from(credential.publicKey).toString('base64'),
      counter: credential.counter,
      transports: credential.transports as AuthenticatorTransport[] | undefined,
      name: (name || '').trim() || `Passkey #${this.store.passkeys.length + 1}`,
      createdAt: Date.now(),
    };

    this.store.passkeys = this.store.passkeys.filter((p) => p.id !== item.id);
    this.store.passkeys.push(item);
    this.saveStore();
    return item;
  }

  deletePasskey(id: string): void {
    const before = this.store.passkeys.length;
    this.store.passkeys = this.store.passkeys.filter((p) => p.id !== id);
    if (this.store.passkeys.length === before) {
      throw new Error('未找到对应的 Passkey');
    }
    this.saveStore();
  }
}

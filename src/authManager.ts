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
}

interface PendingChallenge {
  challenge: string;
  expiresAt: number;
  rpID: string;
  origin: string;
  ticket?: string;
}

const SESSION_COOKIE = 'bot_session';

function isLoopbackIp(ip: string | undefined | null): boolean {
  if (!ip) return false;
  const clean = ip.trim().toLowerCase();
  return clean === '127.0.0.1' || clean === '::1' || clean === '::ffff:127.0.0.1' || clean === 'localhost';
}

function parseCookies(cookieHeader: string | undefined): Record<string, string> {
  const out: Record<string, string> = {};
  if (!cookieHeader) return out;
  for (const part of cookieHeader.split(';')) {
    const idx = part.indexOf('=');
    if (idx <= 0) continue;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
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

export class AuthManager {
  private readonly config: ConfigManager;
  private readonly authFilePath: string;
  private store: AuthStoreData;
  private regChallenges = new Map<string, PendingChallenge>();
  private authChallenges = new Map<string, PendingChallenge>();
  private failedAttempts = new Map<string, { count: number; resetAt: number; lockedUntil: number }>();

  constructor(rootDir: string, config: ConfigManager) {
    this.config = config;
    this.authFilePath = path.join(rootDir, 'data', 'auth.json');
    this.store = this.loadStore();
  }

  private loadStore(): AuthStoreData {
    if (fs.existsSync(this.authFilePath)) {
      try {
        const parsed = JSON.parse(fs.readFileSync(this.authFilePath, 'utf-8')) as Partial<AuthStoreData>;
        return {
          sessionSecret: parsed.sessionSecret || crypto.randomBytes(32).toString('hex'),
          passwordHash: parsed.passwordHash ?? null,
          passkeys: Array.isArray(parsed.passkeys) ? parsed.passkeys : [],
        };
      } catch {
        // fallback to fresh store
      }
    }
    const fresh: AuthStoreData = {
      sessionSecret: crypto.randomBytes(32).toString('hex'),
      passwordHash: null,
      passkeys: [],
    };
    this.saveStore(fresh);
    return fresh;
  }

  private saveStore(data = this.store): void {
    fs.mkdirSync(path.dirname(this.authFilePath), { recursive: true });
    fs.writeFileSync(this.authFilePath, JSON.stringify(data, null, 2) + '\n', 'utf-8');
  }

  private getAuthConfig() {
    const a = this.config.getSettings().webUi.auth;
    return {
      enabled: a?.enabled !== false,
      bypassLocal: a?.bypassLocal !== false,
      trustProxy: a?.trustProxy !== false,
      tokenTtlSeconds: Math.max(300, a?.tokenTtlSeconds ?? 10800), // 默认 3 小时 (10800s)
      requirePasskey2FA: a?.requirePasskey2FA !== false,
    };
  }

  getClientIp(req: Request): string {
    const cfg = this.getAuthConfig();
    if (cfg.trustProxy) {
      const cfIp = req.headers['cf-connecting-ip'];
      if (typeof cfIp === 'string' && cfIp.trim()) return cfIp.trim();
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) return xff.split(',')[0].trim();
      const realIp = req.headers['x-real-ip'];
      if (typeof realIp === 'string' && realIp.trim()) return realIp.trim();
    }
    return req.socket.remoteAddress || '';
  }

  isLocalRequest(req: Request): boolean {
    const socketIp = req.socket.remoteAddress || '';
    if (!isLoopbackIp(socketIp)) return false;

    const cfg = this.getAuthConfig();
    if (cfg.trustProxy) {
      const cfIp = req.headers['cf-connecting-ip'];
      if (typeof cfIp === 'string' && cfIp.trim() && !isLoopbackIp(cfIp)) return false;
      const xff = req.headers['x-forwarded-for'];
      if (typeof xff === 'string' && xff.trim()) {
        const first = xff.split(',')[0].trim();
        if (!isLoopbackIp(first)) return false;
      }
      const realIp = req.headers['x-real-ip'];
      if (typeof realIp === 'string' && realIp.trim() && !isLoopbackIp(realIp)) return false;
    }
    return true;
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
    const hostHeader = (req.headers['x-forwarded-host'] || req.headers.host || 'localhost') as string;
    const host = hostHeader.split(',')[0].trim();
    const rpID = host.replace(/:\d+$/, '');
    return { origin: `${proto}://${host}`, rpID };
  }

  private signSessionToken(ttlSeconds: number): { token: string; expiresAt: number } {
    const now = Math.floor(Date.now() / 1000);
    const exp = now + ttlSeconds;
    const payload = Buffer.from(JSON.stringify({ iat: now, exp, v: 1 })).toString('base64url');
    const sig = crypto
      .createHmac('sha256', this.store.sessionSecret)
      .update(payload)
      .digest('base64url');
    return { token: `${payload}.${sig}`, expiresAt: exp * 1000 };
  }

  verifySessionToken(token: string | undefined): { valid: boolean; expiresAt?: number } {
    if (!token) return { valid: false };
    const parts = token.split('.');
    if (parts.length !== 2) return { valid: false };
    const [payload, sig] = parts;
    const expected = crypto
      .createHmac('sha256', this.store.sessionSecret)
      .update(payload)
      .digest('base64url');
    const a = Buffer.from(sig);
    const b = Buffer.from(expected);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) {
      return { valid: false };
    }
    try {
      const parsed = JSON.parse(Buffer.from(payload, 'base64url').toString('utf-8')) as { exp?: number };
      if (!parsed.exp || Date.now() >= parsed.exp * 1000) {
        return { valid: false };
      }
      return { valid: true, expiresAt: parsed.exp * 1000 };
    } catch {
      return { valid: false };
    }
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
    const cfg = this.getAuthConfig();
    if (!cfg.enabled) return true;
    if (cfg.bypassLocal && this.isLocalRequest(req)) return true;
    const token = this.extractTokenFromRequest(req);
    return this.verifySessionToken(token).valid;
  }

  issueSessionCookie(res: Response, req: Request): { expiresAt: number; ttlSeconds: number } {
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
    res.setHeader('Set-Cookie', parts.join('; '));
    return { expiresAt, ttlSeconds: cfg.tokenTtlSeconds };
  }

  clearSessionCookie(res: Response): void {
    res.setHeader(
      'Set-Cookie',
      `${SESSION_COOKIE}=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0`,
    );
  }

  getStatus(req: Request) {
    const cfg = this.getAuthConfig();
    const isLocal = this.isLocalRequest(req);
    const tokenInfo = this.verifySessionToken(this.extractTokenFromRequest(req));
    const authenticated = !cfg.enabled || (cfg.bypassLocal && isLocal) || tokenInfo.valid;
    return {
      enabled: cfg.enabled,
      isLocal,
      bypassedByLocal: cfg.bypassLocal && isLocal,
      authenticated,
      passwordSet: Boolean(this.store.passwordHash),
      passkeyCount: this.store.passkeys.length,
      requirePasskey2FA: cfg.requirePasskey2FA && this.store.passkeys.length > 0,
      tokenTtlSeconds: cfg.tokenTtlSeconds,
      expiresAt: tokenInfo.expiresAt ?? null,
      clientIp: this.getClientIp(req),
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
    if (this.store.passwordHash && currentPassword !== undefined) {
      if (!verifyPassword(currentPassword, this.store.passwordHash)) {
        throw new Error('当前密码不正确');
      }
    }
    this.store.passwordHash = hashPassword(trimmed);
    // 轮换 sessionSecret 使旧远程 token 全部失效
    this.store.sessionSecret = crypto.randomBytes(32).toString('hex');
    this.saveStore();
  }

  private checkRateLimit(ip: string): void {
    const now = Date.now();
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
    const rec = this.failedAttempts.get(ip);
    if (!rec || rec.resetAt <= now) {
      this.failedAttempts.set(ip, { count: 1, resetAt: now + 10 * 60 * 1000, lockedUntil: 0 });
      return;
    }
    rec.count += 1;
    if (rec.count >= 5) {
      rec.lockedUntil = now + 5 * 60 * 1000;
      rec.count = 0;
    }
  }

  private clearFailure(ip: string): void {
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
    this.checkRateLimit(ip);

    if (!this.store.passwordHash) {
      throw new Error('尚未设置管理密码，请先从本机打开仪表盘设置密码');
    }

    if (!verifyPassword(password, this.store.passwordHash)) {
      this.recordFailure(ip);
      throw new Error('密码错误');
    }

    this.clearFailure(ip);
    const cfg = this.getAuthConfig();

    // 远程连接且已绑定 Passkey 且开启两步验证：进入第二步 Passkey 验证
    if (cfg.requirePasskey2FA && this.store.passkeys.length > 0 && !(cfg.bypassLocal && this.isLocalRequest(req))) {
      const { origin, rpID } = this.getRequestOriginAndRpId(req);
      const options = await generateAuthenticationOptions({
        rpID,
        userVerification: 'preferred',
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
      requireUserVerification: false,
    });

    if (!verification.verified) {
      throw new Error('Passkey 校验未通过');
    }

    cred.counter = verification.authenticationInfo.newCounter;
    this.saveStore();

    const session = this.issueSessionCookie(res, req);
    return { expiresAt: session.expiresAt };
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
        userVerification: 'preferred',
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
      requireUserVerification: false,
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

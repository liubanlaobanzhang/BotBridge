import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';
import {
  assertRegularFileInSandbox,
  computeChatSandboxHash,
  ensureSecureDir,
  sanitizeSandboxTree,
  validateOutboundAttachment,
  writeFileSecureAtomic,
} from './securityUtils.js';
import type {
  EffortLevel,
  WorkbenchActiveRun,
  WorkbenchApprovalRequest,
  WorkbenchAuditEntry,
  WorkbenchErrorReport,
  WorkbenchGrant,
  WorkbenchSandboxFileInfo,
  WorkbenchSandboxMeta,
  WorkbenchSnapshot,
} from './types.js';
import { normalizeAgyModelAndEffort } from './agyClient.js';
import { WorkbenchEgressProxy } from './workbenchEgressProxy.js';
import { WorkbenchNotifier, type WorkbenchPushChannelResult } from './workbenchNotifier.js';
import { computeWorkspaceUsage, executeInWorkbenchSandbox } from './workbenchSandbox.js';

interface PersistedWorkbenchState {
  pendingRequests: WorkbenchApprovalRequest[];
  activeGrants: Record<string, WorkbenchGrant>;
  sandboxes: Record<string, WorkbenchSandboxMeta>;
  auditLogs: WorkbenchAuditEntry[];
  recentErrors?: WorkbenchErrorReport[];
}

export interface WorkbenchFileSnapshotEntry {
  mtimeMs: number;
  size: number;
  sha256: string;
}

export interface WorkbenchDeliverableFile {
  absolutePath: string;
  relativePath: string;
  displayName: string;
  mtimeMs: number;
}

export interface WorkbenchBlockedFile {
  relativePath: string;
  displayName: string;
  reason: string;
  detectedMime: string;
}

export interface WorkbenchRunContext {
  runId: string;
  chatId: string;
  grant: WorkbenchGrant;
  workspaceDir: string;
  mcpSocketPath: string;
  abortController: AbortController;
  cleanup: () => Promise<void>;
}

const MAX_AUDIT_ENTRIES = 250;
const MAX_DELIVERABLE_BYTES = 25 * 1024 * 1024;
const MAX_DELIVERABLE_FILES = 6;
const MAX_TIMEOUT_MS = 2_000_000_000; // < 2^31 - 1

function hashFileSha256(filePath: string): string {
  const hash = crypto.createHash('sha256');
  const fd = fs.openSync(filePath, 'r');
  try {
    const buf = Buffer.alloc(65536);
    let n: number;
    while ((n = fs.readSync(fd, buf, 0, buf.length, null)) > 0) {
      hash.update(buf.subarray(0, n));
    }
  } finally {
    fs.closeSync(fd);
  }
  return hash.digest('hex');
}

function isScratchRelativePath(relPosix: string): boolean {
  const parts = relPosix.split('/').filter(Boolean);
  for (const part of parts) {
    if (part.startsWith('.')) return true;
    if (part === '_tmp' || part === '__pycache__' || part === '_outbox' || part === 'node_modules') {
      return true;
    }
  }
  return false;
}

/**
 * 对工作台 /workspace 进行普通文件哈希快照（忽略隐藏文件、_tmp/、__pycache__/、符号链接）。
 */
export function snapshotWorkbenchWorkspace(
  workspaceDir: string,
): Map<string, WorkbenchFileSnapshotEntry> {
  const map = new Map<string, WorkbenchFileSnapshotEntry>();
  if (!workspaceDir || !fs.existsSync(workspaceDir)) return map;

  const walk = (dir: string): void => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries) {
      const full = path.join(dir, ent.name);
      const rel = path.relative(workspaceDir, full).replace(/\\/g, '/');
      if (isScratchRelativePath(rel)) continue;
      let st: fs.Stats;
      try {
        st = fs.lstatSync(full);
      } catch {
        continue;
      }
      if (st.isSymbolicLink()) continue;
      if (st.isDirectory()) {
        walk(full);
      } else if (st.isFile()) {
        try {
          map.set(path.resolve(full), {
            mtimeMs: st.mtimeMs,
            size: st.size,
            sha256: st.size <= MAX_DELIVERABLE_BYTES ? hashFileSha256(full) : `oversize:${st.size}`,
          });
        } catch {
          // ignore transient file
        }
      }
    }
  };

  walk(workspaceDir);
  return map;
}

/**
 * 对比工作台任务前后快照，筛选真正新建或内容已修改的安全交付文件（F-08 被动白名单 + Magic Bytes + lstat）。
 */
export function diffWorkbenchDeliverables(
  workspaceDir: string,
  before: Map<string, WorkbenchFileSnapshotEntry>,
  originalNameMap?: Map<string, string>,
): { allowed: WorkbenchDeliverableFile[]; blocked: WorkbenchBlockedFile[] } {
  const after = snapshotWorkbenchWorkspace(workspaceDir);
  const allowed: WorkbenchDeliverableFile[] = [];
  const blocked: WorkbenchBlockedFile[] = [];

  for (const [absPath, info] of after.entries()) {
    if (info.size <= 0 || info.size > MAX_DELIVERABLE_BYTES) continue;
    const prev = before.get(absPath);
    if (prev && prev.sha256 === info.sha256 && prev.size === info.size) {
      continue;
    }
    const relPath = path.relative(workspaceDir, absPath).replace(/\\/g, '/');
    const mapped = originalNameMap?.get(path.resolve(absPath));
    const displayName = (mapped || path.basename(absPath)).replace(/[<>:"/\\|?*]/g, '_');

    try {
      const verified = assertRegularFileInSandbox(workspaceDir, absPath);
      const check = validateOutboundAttachment(verified, displayName);
      if (!check.allowed) {
        blocked.push({
          relativePath: relPath,
          displayName,
          reason: check.reason || '不在安全出站白名单中',
          detectedMime: check.detectedMime,
        });
        continue;
      }
      allowed.push({
        absolutePath: verified,
        relativePath: relPath,
        displayName,
        mtimeMs: info.mtimeMs,
      });
    } catch (err) {
      blocked.push({
        relativePath: relPath,
        displayName,
        reason: (err as Error).message,
        detectedMime: 'unknown',
      });
    }
  }

  allowed.sort((a, b) => b.mtimeMs - a.mtimeMs);
  return {
    allowed: allowed.slice(0, MAX_DELIVERABLE_FILES),
    blocked,
  };
}

/**
 * 机器人工作台核心管理器：
 * - 管理私聊「授权提醒」待审队列（自动去重合并、精确到期过期、外推通知）
 * - 管理「会话级临时提权窗口」（自定义时长 + 硬性轮数上限 + 柔性到期 + 提前收回/续期）
 * - 管理「按私聊隔离的 6 小时滑动工作台沙箱」与精确到期计划任务（忙碌推迟 + 宽限续期提醒）
 * - 托管每轮工作台运行的宿主侧 UDS MCP 执行服务端、UDS 受控外网代理与实时审计流
 */
export class WorkbenchManager extends EventEmitter {
  private readonly rootDir: string;
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  readonly notifier: WorkbenchNotifier;
  private readonly statePath: string;
  private readonly sandboxBaseDir: string;

  private pendingRequests: WorkbenchApprovalRequest[] = [];
  private activeGrants = new Map<string, WorkbenchGrant>();
  private sandboxes = new Map<string, WorkbenchSandboxMeta>();
  private auditLogs: WorkbenchAuditEntry[] = [];
  private recentErrors: WorkbenchErrorReport[] = [];

  private activeRuns = new Map<
    string,
    {
      info: WorkbenchActiveRun;
      abortController: AbortController;
    }
  >();

  // 精确到期计划任务表
  private sandboxTimers = new Map<string, NodeJS.Timeout>();
  private grantTimers = new Map<string, NodeJS.Timeout>();
  private requestTimers = new Map<string, NodeJS.Timeout>();

  constructor(rootDir: string, config: ConfigManager, logger: BotLogger) {
    super();
    this.rootDir = rootDir;
    this.config = config;
    this.logger = logger;
    this.notifier = new WorkbenchNotifier(config, logger);
    this.statePath = path.join(rootDir, 'data', 'workbench-state.json');
    this.sandboxBaseDir = path.join(rootDir, 'data', 'workbench-sandboxes');
    ensureSecureDir(this.sandboxBaseDir, 0o700);
    this.loadState();
    this.restoreAllSchedules();
  }

  private emitChanged(): void {
    this.emit('change', this.getSnapshot());
  }

  private loadState(): void {
    if (!fs.existsSync(this.statePath)) return;
    try {
      const raw = fs.readFileSync(this.statePath, 'utf-8');
      const parsed = JSON.parse(raw) as Partial<PersistedWorkbenchState>;
      if (Array.isArray(parsed.pendingRequests)) {
        this.pendingRequests = parsed.pendingRequests.filter((r) => r && r.status === 'pending');
      }
      if (parsed.activeGrants && typeof parsed.activeGrants === 'object') {
        for (const [chatId, grant] of Object.entries(parsed.activeGrants)) {
          if (grant && !grant.revokedAt) {
            this.activeGrants.set(chatId, grant);
          }
        }
      }
      if (parsed.sandboxes && typeof parsed.sandboxes === 'object') {
        for (const [chatId, sb] of Object.entries(parsed.sandboxes)) {
          if (sb && sb.dirPath && fs.existsSync(sb.dirPath)) {
            // 重启后不可能是运行中状态
            this.sandboxes.set(chatId, { ...sb, busy: false });
          }
        }
      }
      if (Array.isArray(parsed.auditLogs)) {
        this.auditLogs = parsed.auditLogs.slice(0, MAX_AUDIT_ENTRIES);
      }
      if (Array.isArray(parsed.recentErrors)) {
        this.recentErrors = parsed.recentErrors.slice(0, 30);
      }
    } catch (err) {
      this.logger.warn(`[Workbench] 读取持久化状态失败: ${(err as Error).message}`);
    }
  }

  private saveState(): void {
    const payload: PersistedWorkbenchState = {
      pendingRequests: this.pendingRequests.filter((r) => r.status === 'pending'),
      activeGrants: Object.fromEntries(this.activeGrants.entries()),
      sandboxes: Object.fromEntries(this.sandboxes.entries()),
      auditLogs: this.auditLogs.slice(0, MAX_AUDIT_ENTRIES),
      recentErrors: this.recentErrors.slice(0, 30),
    };
    try {
      writeFileSecureAtomic(this.statePath, JSON.stringify(payload, null, 2) + '\n', 0o600);
    } catch (err) {
      this.logger.warn(`[Workbench] 保存持久化状态失败: ${(err as Error).message}`);
    }
  }

  recordAudit(
    chatId: string,
    chatName: string,
    kind: WorkbenchAuditEntry['kind'],
    summary: string,
    extra?: { detail?: string; ok?: boolean },
  ): WorkbenchAuditEntry {
    const entry: WorkbenchAuditEntry = {
      id: `wba_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: Date.now(),
      chatId,
      chatName,
      kind,
      summary,
      detail: extra?.detail,
      ok: extra?.ok,
    };
    this.auditLogs.unshift(entry);
    if (this.auditLogs.length > MAX_AUDIT_ENTRIES) {
      this.auditLogs.length = MAX_AUDIT_ENTRIES;
    }
    this.saveState();
    this.emitChanged();
    return entry;
  }

  recordRunError(
    chatId: string,
    chatName: string,
    model: string,
    effort: EffortLevel,
    error: string,
    isSecurityViolation = false,
  ): WorkbenchErrorReport {
    const report: WorkbenchErrorReport = {
      id: `wbe_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`,
      timestamp: Date.now(),
      chatId,
      chatName,
      model,
      effort,
      error: String(error || '未知异常').slice(0, 600),
      isSecurityViolation,
    };
    this.recentErrors.unshift(report);
    if (this.recentErrors.length > 30) {
      this.recentErrors.length = 30;
    }
    this.saveState();
    this.emitChanged();

    void this.notifier.sendAlert({
      title: `❌ 工作台执行异常：${chatName}`,
      body: `模型：${model} (${effort})\n异常原因：${report.error}\n（本次异常未扣减用户授权轮数）`,
    });
    return report;
  }

  clearRunErrors(): void {
    this.recentErrors = [];
    this.saveState();
    this.emitChanged();
  }

  private scheduleAt(
    timerMap: Map<string, NodeJS.Timeout>,
    key: string,
    targetMs: number,
    callback: () => void,
  ): void {
    const prev = timerMap.get(key);
    if (prev) {
      clearTimeout(prev);
      timerMap.delete(key);
    }
    const delay = targetMs - Date.now();
    if (delay <= 0) {
      const t = setTimeout(() => {
        timerMap.delete(key);
        callback();
      }, 50);
      timerMap.set(key, t);
      return;
    }
    const step = Math.min(delay, MAX_TIMEOUT_MS);
    const t = setTimeout(() => {
      timerMap.delete(key);
      if (Date.now() < targetMs - 200) {
        this.scheduleAt(timerMap, key, targetMs, callback);
      } else {
        callback();
      }
    }, step);
    timerMap.set(key, t);
  }

  private clearTimer(timerMap: Map<string, NodeJS.Timeout>, key: string): void {
    const prev = timerMap.get(key);
    if (prev) {
      clearTimeout(prev);
      timerMap.delete(key);
    }
  }

  private restoreAllSchedules(): void {
    const now = Date.now();

    // 1. 恢复待审申请精确过期
    const keptReqs: WorkbenchApprovalRequest[] = [];
    for (const req of this.pendingRequests) {
      if (req.status !== 'pending' || req.expiresAt <= now) {
        continue;
      }
      keptReqs.push(req);
      this.armRequestExpiry(req);
    }
    this.pendingRequests = keptReqs;

    // 2. 恢复生效授权窗口精确到期
    for (const [chatId, grant] of Array.from(this.activeGrants.entries())) {
      if (grant.revokedAt || grant.expiresAt <= now || grant.usedTurns >= grant.maxTurns) {
        this.activeGrants.delete(chatId);
      } else {
        this.armGrantExpiry(grant);
      }
    }

    // 3. 恢复 6 小时工作台沙箱精确到期计划任务（已过期直接清理）
    for (const [chatId, sb] of Array.from(this.sandboxes.entries())) {
      const effectiveTarget = sb.pendingExpiryNotice && sb.graceExpiresAt ? sb.graceExpiresAt : sb.expiresAt;
      if (effectiveTarget <= now) {
        this.physicalRemoveSandbox(chatId, '服务启动清理已过期工作台沙箱');
      } else {
        this.refreshSandboxUsage(chatId);
        this.armSandboxExpiry(chatId);
      }
    }

    this.saveState();
  }

  private armRequestExpiry(req: WorkbenchApprovalRequest): void {
    this.scheduleAt(this.requestTimers, req.id, req.expiresAt, () => {
      const idx = this.pendingRequests.findIndex((r) => r.id === req.id && r.status === 'pending');
      if (idx < 0) return;
      const target = this.pendingRequests[idx];
      this.pendingRequests.splice(idx, 1);
      this.logger.info(`[工作台] 待审授权申请已超时自动过期: ${target.chatName} (${target.id})`, {
        chatId: target.chatId,
        chatName: target.chatName,
      });
      this.saveState();
      this.emitChanged();
    });
  }

  private armGrantExpiry(grant: WorkbenchGrant): void {
    this.scheduleAt(this.grantTimers, grant.chatId, grant.expiresAt, () => {
      const cur = this.activeGrants.get(grant.chatId);
      if (!cur || cur.id !== grant.id) return;
      // 柔性到期：若当前正在跑工作台任务，允许该轮安全跑完后再由 finishRun 收尾降级
      if (this.activeRuns.has(grant.chatId)) {
        this.logger.info(`[工作台] 授权窗口到期但当前轮次仍在执行，等待本轮安全完成后自动降级: ${cur.chatName}`, {
          chatId: cur.chatId,
          chatName: cur.chatName,
        });
        return;
      }
      this.activeGrants.delete(grant.chatId);
      this.recordAudit(cur.chatId, cur.chatName, 'grant_expired', `临时提权窗口已到期（已用 ${cur.usedTurns}/${cur.maxTurns} 轮），已自动降回普通聊天`);
    });
  }

  private armSandboxExpiry(chatId: string): void {
    const sb = this.sandboxes.get(chatId);
    if (!sb) {
      this.clearTimer(this.sandboxTimers, chatId);
      return;
    }
    const targetMs = sb.pendingExpiryNotice && sb.graceExpiresAt ? sb.graceExpiresAt : sb.expiresAt;
    this.scheduleAt(this.sandboxTimers, chatId, targetMs, () => {
      this.onSandboxExactExpiryFired(chatId);
    });
  }

  private onSandboxExactExpiryFired(chatId: string): void {
    const sb = this.sandboxes.get(chatId);
    if (!sb) return;
    const now = Date.now();

    if (sb.busy || this.activeRuns.has(chatId)) {
      // Q10：到期瞬间工作区正在使用 -> 绝不强删，标记待到期提示，待本次对话结束后触发续期提醒
      if (!sb.pendingExpiryNotice) {
        sb.pendingExpiryNotice = true;
        this.saveState();
        this.emitChanged();
        this.logger.info(`[工作台] 沙箱已达 6h 到期点但正在使用，将在本次对话结束后发出续期提醒: ${sb.chatName}`, {
          chatId: sb.chatId,
          chatName: sb.chatName,
        });
      }
      return;
    }

    if (sb.pendingExpiryNotice && sb.graceExpiresAt && now < sb.graceExpiresAt - 200) {
      this.armSandboxExpiry(chatId);
      return;
    }

    this.physicalRemoveSandbox(
      chatId,
      sb.pendingExpiryNotice ? '沙箱续期宽限期结束未续期，已自动清空' : '沙箱已满 6 小时未活动，精确计划任务已自动清空',
    );
  }

  private triggerBusyDeferredExpiryNotice(chatId: string): void {
    const sb = this.sandboxes.get(chatId);
    if (!sb || !sb.pendingExpiryNotice) return;
    const wbCfg = this.config.getWorkbenchSettings();
    const graceMin = wbCfg.expiryGraceMinutes;
    sb.graceExpiresAt = Date.now() + graceMin * 60_000;
    this.saveState();
    this.armSandboxExpiry(chatId);

    const summary = `私聊「${sb.chatName}」的工作台沙箱刚在任务期间到达 6 小时到期点，已预留 ${graceMin} 分钟宽限期，可在控制台续期或立即清理`;
    this.recordAudit(sb.chatId, sb.chatName, 'sandbox_expiring', summary, { ok: true });
    this.emit('sandbox_expiring', {
      chatId: sb.chatId,
      chatName: sb.chatName,
      graceMinutes: graceMin,
      graceExpiresAt: sb.graceExpiresAt,
      summary,
    });

    void this.notifier.sendAlert({
      title: `⏳ 工作台沙箱即将到期：${sb.chatName}`,
      body: `${summary}\n当前工作区文件数：${sb.fileCount} 个（${(sb.totalBytes / (1024 * 1024)).toFixed(2)} MB）。`,
    });
  }

  private physicalRemoveSandbox(chatId: string, reason: string): boolean {
    const sb = this.sandboxes.get(chatId);
    this.clearTimer(this.sandboxTimers, chatId);
    if (!sb) return false;
    try {
      if (sb.dirPath && fs.existsSync(sb.dirPath)) {
        fs.rmSync(sb.dirPath, { recursive: true, force: true });
      }
    } catch (err) {
      this.logger.warn(`[Workbench] 清理沙箱目录失败 (${sb.chatName}): ${(err as Error).message}`);
    }
    this.sandboxes.delete(chatId);
    this.recordAudit(sb.chatId, sb.chatName, 'sandbox_cleaned', reason, { ok: true });
    return true;
  }

  // ============================================================================
  // 工作台沙箱目录与 6h 生命周期管理
  // ============================================================================

  ensureWorkbenchSandbox(chatId: string, chatName: string, opts?: { touch?: boolean }): WorkbenchSandboxMeta {
    const chatHash = computeChatSandboxHash(chatId, `${this.rootDir}:workbench`);
    const dirPath = path.join(this.sandboxBaseDir, chatHash);
    const workspaceDir = path.join(dirPath, 'workspace');
    ensureSecureDir(dirPath, 0o700);
    ensureSecureDir(workspaceDir, 0o700);
    sanitizeSandboxTree(workspaceDir, { removeUnsafe: true });

    const wbCfg = this.config.getWorkbenchSettings();
    const retentionMs = Math.max(0.5, wbCfg.sandboxRetentionHours) * 3600_000;
    const now = Date.now();
    let meta = this.sandboxes.get(chatId);

    if (!meta) {
      const usage = computeWorkspaceUsage(workspaceDir);
      meta = {
        chatId,
        chatName,
        dirPath,
        createdAt: now,
        lastActivityAt: now,
        expiresAt: now + retentionMs,
        busy: false,
        pendingExpiryNotice: false,
        graceExpiresAt: null,
        fileCount: usage.fileCount,
        totalBytes: usage.totalBytes,
      };
      this.sandboxes.set(chatId, meta);
      this.armSandboxExpiry(chatId);
      this.saveState();
      this.emitChanged();
      return meta;
    }

    meta.chatName = chatName || meta.chatName;
    meta.dirPath = dirPath;
    if (opts?.touch !== false && !meta.pendingExpiryNotice) {
      meta.lastActivityAt = now;
      meta.expiresAt = now + retentionMs;
      meta.graceExpiresAt = null;
      this.armSandboxExpiry(chatId);
    }
    this.refreshSandboxUsage(chatId);
    this.saveState();
    this.emitChanged();
    return meta;
  }

  getWorkspaceDir(chatId: string, chatName?: string): string {
    const sb = this.sandboxes.get(chatId) || this.ensureWorkbenchSandbox(chatId, chatName || chatId);
    const ws = path.join(sb.dirPath, 'workspace');
    ensureSecureDir(ws, 0o700);
    return ws;
  }

  refreshSandboxUsage(chatId: string): WorkbenchSandboxMeta | null {
    const sb = this.sandboxes.get(chatId);
    if (!sb) return null;
    const ws = path.join(sb.dirPath, 'workspace');
    const usage = computeWorkspaceUsage(ws);
    sb.fileCount = usage.fileCount;
    sb.totalBytes = usage.totalBytes;
    return sb;
  }

  renewSandbox(chatId: string, extendHours?: number): WorkbenchSandboxMeta {
    const sb = this.sandboxes.get(chatId);
    if (!sb) {
      throw new Error('该私聊当前没有工作台沙箱');
    }
    const wbCfg = this.config.getWorkbenchSettings();
    const hours =
      extendHours !== undefined && Number.isFinite(extendHours) && extendHours > 0
        ? Math.min(72, extendHours)
        : wbCfg.sandboxRetentionHours;
    const now = Date.now();
    sb.lastActivityAt = now;
    sb.expiresAt = now + hours * 3600_000;
    sb.pendingExpiryNotice = false;
    sb.graceExpiresAt = null;
    this.refreshSandboxUsage(chatId);
    this.armSandboxExpiry(chatId);
    this.recordAudit(sb.chatId, sb.chatName, 'sandbox_renewed', `管理员已为沙箱续期 ${hours} 小时`, { ok: true });
    return sb;
  }

  clearSandbox(chatId: string): boolean {
    if (this.activeRuns.has(chatId)) {
      throw new Error('该私聊工作台正在执行任务，请先强停任务再清空沙箱');
    }
    return this.physicalRemoveSandbox(chatId, '管理员在控制台手动清空了工作台沙箱');
  }

  listSandboxFiles(chatId: string): WorkbenchSandboxFileInfo[] {
    const sb = this.sandboxes.get(chatId);
    if (!sb) return [];
    const ws = path.join(sb.dirPath, 'workspace');
    if (!fs.existsSync(ws)) return [];

    const items: WorkbenchSandboxFileInfo[] = [];
    const walk = (dir: string): void => {
      let entries: fs.Dirent[];
      try {
        entries = fs.readdirSync(dir, { withFileTypes: true });
      } catch {
        return;
      }
      for (const ent of entries) {
        const full = path.join(dir, ent.name);
        let st: fs.Stats;
        try {
          st = fs.lstatSync(full);
        } catch {
          continue;
        }
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          if (ent.name.startsWith('.') || ent.name === '__pycache__') continue;
          walk(full);
        } else if (st.isFile()) {
          const rel = path.relative(ws, full).replace(/\\/g, '/');
          items.push({
            relativePath: rel,
            name: ent.name,
            size: st.size,
            mtimeMs: st.mtimeMs,
          });
        }
      }
    };
    walk(ws);
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    return items;
  }

  resolveSandboxFileForDownload(chatId: string, relPath: string): { absolutePath: string; filename: string } {
    const sb = this.sandboxes.get(chatId);
    if (!sb) throw new Error('该私聊没有工作台沙箱');
    const ws = path.join(sb.dirPath, 'workspace');
    const verified = assertRegularFileInSandbox(ws, relPath);
    return {
      absolutePath: verified,
      filename: path.basename(verified),
    };
  }

  // ============================================================================
  // 授权提醒队列与审批生命周期
  // ============================================================================

  upsertPendingRequest(input: {
    chatId: string;
    chatName: string;
    senderId: string;
    senderName: string;
    triggerSummary: string;
    recentMessages: string[];
    attachmentNames: string[];
    hasOfficeAttachment: boolean;
    decisionProb: number;
    networkRecommended: boolean;
    networkProb: number;
  }): { request: WorkbenchApprovalRequest; isNew: boolean } {
    const wbCfg = this.config.getWorkbenchSettings();
    const now = Date.now();
    const expiresAt = now + wbCfg.pendingExpireMinutes * 60_000;

    // 防刷屏：同一私聊若已有待审申请，合并更新上下文与最新打分
    const existing = this.pendingRequests.find(
      (r) => r.chatId === input.chatId && r.status === 'pending' && r.expiresAt > now,
    );

    if (existing) {
      existing.chatName = input.chatName || existing.chatName;
      existing.senderName = input.senderName || existing.senderName;
      existing.triggerSummary = input.triggerSummary || existing.triggerSummary;
      existing.recentMessages = input.recentMessages.slice(-8);
      existing.attachmentNames = Array.from(new Set([...existing.attachmentNames, ...input.attachmentNames])).slice(-10);
      existing.hasOfficeAttachment = existing.hasOfficeAttachment || input.hasOfficeAttachment;
      existing.decisionProb = Math.max(existing.decisionProb, input.decisionProb);
      existing.networkRecommended = existing.networkRecommended || input.networkRecommended;
      existing.networkProb = Math.max(existing.networkProb, input.networkProb);
      existing.updatedAt = now;
      existing.expiresAt = expiresAt;
      this.armRequestExpiry(existing);
      this.saveState();
      this.emitChanged();
      return { request: existing, isNew: false };
    }

    const req: WorkbenchApprovalRequest = {
      id: `wbr_${now}_${crypto.randomBytes(3).toString('hex')}`,
      chatId: input.chatId,
      chatName: input.chatName,
      senderId: input.senderId,
      senderName: input.senderName,
      triggerSummary: input.triggerSummary,
      recentMessages: input.recentMessages.slice(-8),
      attachmentNames: input.attachmentNames.slice(-10),
      hasOfficeAttachment: input.hasOfficeAttachment,
      decisionProb: input.decisionProb,
      networkRecommended: input.networkRecommended,
      networkProb: input.networkProb,
      status: 'pending',
      createdAt: now,
      updatedAt: now,
      expiresAt,
    };

    this.pendingRequests.unshift(req);
    this.armRequestExpiry(req);
    this.recordAudit(
      req.chatId,
      req.chatName,
      'request_created',
      `触发工作台授权提醒（置信度 ${(req.decisionProb * 100).toFixed(0)}%，外网建议：${req.networkRecommended ? '开' : '关'} ${(req.networkProb * 100).toFixed(0)}%）`,
      { detail: req.triggerSummary, ok: true },
    );
    this.emit('request_created', req);

    // 异步外推（Telegram / 方糖 Server酱）
    const attachLine =
      req.attachmentNames.length > 0 ? `\n附件：${req.attachmentNames.join('、')}` : '';
    const netLine = `\nDecision 外网建议：${req.networkRecommended ? '建议开启受控外网' : '建议保持断网'} (${(req.networkProb * 100).toFixed(0)}%)`;
    void this.notifier
      .sendAlert({
        title: `🛠️ 工作台授权提醒：${req.chatName}`,
        body: `私聊用户「${req.senderName}」可能需要工作台处理文件/写稿（置信度 ${(req.decisionProb * 100).toFixed(0)}%）。\n摘要：${req.triggerSummary}${attachLine}${netLine}\n请前往 Web 控制台选择模型、思考强度与临时提升时间后批准。`,
      })
      .then((res) => {
        const sent = res.filter((r) => r.attempted);
        if (sent.length > 0) {
          this.recordAudit(
            req.chatId,
            req.chatName,
            'notify_sent',
            `外推通知结果：${sent.map((s) => `${s.channel}:${s.ok ? '成功' : s.error}`).join(' | ')}`,
            { ok: sent.every((s) => s.ok) },
          );
        }
      });

    return { request: req, isNew: true };
  }

  approveRequest(
    requestId: string,
    opts: {
      model: string;
      effort: EffortLevel;
      durationMinutes: number;
      maxTurns: number;
      allowNetwork: boolean;
      approvedBy?: string;
    },
  ): { request: WorkbenchApprovalRequest; grant: WorkbenchGrant } {
    const idx = this.pendingRequests.findIndex((r) => r.id === requestId && r.status === 'pending');
    if (idx < 0) {
      throw new Error('该工作台授权申请不存在或已处理/过期');
    }
    const req = this.pendingRequests[idx];
    this.pendingRequests.splice(idx, 1);
    this.clearTimer(this.requestTimers, req.id);

    const grant = this.createGrantInternal({
      chatId: req.chatId,
      chatName: req.chatName,
      model: opts.model,
      effort: opts.effort,
      durationMinutes: opts.durationMinutes,
      maxTurns: opts.maxTurns,
      allowNetwork: opts.allowNetwork,
      approvedBy: opts.approvedBy || 'web_admin',
    });

    req.status = 'approved';
    req.reviewedBy = opts.approvedBy || 'web_admin';
    req.reviewedAt = Date.now();
    req.grantId = grant.id;

    this.recordAudit(
      req.chatId,
      req.chatName,
      'request_approved',
      `已批准工作台临时授权：模型 ${grant.model} / 强度 ${grant.effort} / 时长 ${grant.durationMinutes}m / 上限 ${grant.maxTurns} 轮 / 受控外网 ${grant.allowNetwork ? '开' : '关'}`,
      { ok: true },
    );

    return { request: req, grant };
  }

  rejectRequest(requestId: string, reviewedBy = 'web_admin'): WorkbenchApprovalRequest {
    const idx = this.pendingRequests.findIndex((r) => r.id === requestId && r.status === 'pending');
    if (idx < 0) {
      throw new Error('该工作台授权申请不存在或已处理/过期');
    }
    const req = this.pendingRequests[idx];
    this.pendingRequests.splice(idx, 1);
    this.clearTimer(this.requestTimers, req.id);
    req.status = 'rejected';
    req.reviewedBy = reviewedBy;
    req.reviewedAt = Date.now();
    this.recordAudit(req.chatId, req.chatName, 'request_rejected', '管理员已拒绝本次工作台授权申请', { ok: true });
    return req;
  }

  createManualGrant(opts: {
    chatId: string;
    chatName: string;
    model: string;
    effort: EffortLevel;
    durationMinutes: number;
    maxTurns: number;
    allowNetwork: boolean;
    approvedBy?: string;
  }): WorkbenchGrant {
    // 清理该私聊所有挂起中的待审申请
    this.pendingRequests = this.pendingRequests.filter((r) => {
      if (r.chatId === opts.chatId) {
        this.clearTimer(this.requestTimers, r.id);
        return false;
      }
      return true;
    });
    const grant = this.createGrantInternal(opts);
    this.recordAudit(
      grant.chatId,
      grant.chatName,
      'request_approved',
      `管理员主动开启工作台授权：模型 ${grant.model} / 强度 ${grant.effort} / 时长 ${grant.durationMinutes}m / 上限 ${grant.maxTurns} 轮 / 受控外网 ${grant.allowNetwork ? '开' : '关'}`,
      { ok: true },
    );
    return grant;
  }

  private createGrantInternal(opts: {
    chatId: string;
    chatName: string;
    model: string;
    effort: EffortLevel;
    durationMinutes: number;
    maxTurns: number;
    allowNetwork: boolean;
    approvedBy?: string;
  }): WorkbenchGrant {
    const wbCfg = this.config.getWorkbenchSettings();
    const rawModel = String(opts.model || wbCfg.defaultModel || this.config.getSettings().agy.model).trim();
    const rawEffort = ['none', 'low', 'medium', 'high', 'xhigh', 'max'].includes(opts.effort)
      ? opts.effort
      : wbCfg.defaultEffort;
    const normalized = normalizeAgyModelAndEffort(rawModel, rawEffort);
    const model = normalized.model;
    const effort = normalized.effort as EffortLevel;
    const durationMinutes = Math.min(1440, Math.max(1, Math.floor(Number(opts.durationMinutes) || wbCfg.defaultDurationMinutes)));
    const maxTurns = Math.min(50, Math.max(1, Math.floor(Number(opts.maxTurns) || wbCfg.defaultMaxTurns)));
    const now = Date.now();

    const prev = this.activeGrants.get(opts.chatId);
    const grant: WorkbenchGrant = {
      id: `wbg_${now}_${crypto.randomBytes(3).toString('hex')}`,
      chatId: opts.chatId,
      chatName: opts.chatName,
      model,
      effort,
      allowNetwork: Boolean(opts.allowNetwork),
      durationMinutes,
      maxTurns,
      usedTurns: 0,
      grantedAt: now,
      expiresAt: now + durationMinutes * 60_000,
      approvedBy: opts.approvedBy || 'web_admin',
      // 若此前已有工作台会话且模型/强度相同可按需新建独立会话，确保新授权干净
      conversationId: prev && prev.model === model && prev.effort === effort ? prev.conversationId : null,
      revokedAt: null,
    };

    this.activeGrants.set(opts.chatId, grant);
    this.ensureWorkbenchSandbox(opts.chatId, opts.chatName, { touch: true });
    this.armGrantExpiry(grant);
    this.saveState();
    this.emitChanged();
    return grant;
  }

  getActiveValidGrant(chatId: string): WorkbenchGrant | null {
    const g = this.activeGrants.get(chatId);
    if (!g) return null;
    if (g.revokedAt) {
      this.activeGrants.delete(chatId);
      return null;
    }
    if (Date.now() >= g.expiresAt || g.usedTurns >= g.maxTurns) {
      if (!this.activeRuns.has(chatId)) {
        this.activeGrants.delete(chatId);
        this.clearTimer(this.grantTimers, chatId);
        this.saveState();
        this.emitChanged();
      }
      return null;
    }
    return g;
  }

  hasPendingRequest(chatId: string): boolean {
    const now = Date.now();
    return this.pendingRequests.some((r) => r.chatId === chatId && r.status === 'pending' && r.expiresAt > now);
  }

  extendGrant(chatId: string, extraMinutes: number, extraTurns: number): WorkbenchGrant {
    const g = this.activeGrants.get(chatId);
    if (!g || g.revokedAt) {
      throw new Error('该私聊当前没有生效中的工作台授权');
    }
    const addMin = Math.min(720, Math.max(0, Math.floor(Number(extraMinutes) || 0)));
    const addTurns = Math.min(30, Math.max(0, Math.floor(Number(extraTurns) || 0)));
    if (addMin === 0 && addTurns === 0) {
      throw new Error('请指定要增加的分钟数或轮数');
    }
    const base = Math.max(Date.now(), g.expiresAt);
    g.expiresAt = base + addMin * 60_000;
    g.durationMinutes += addMin;
    g.maxTurns += addTurns;
    this.armGrantExpiry(g);
    this.recordAudit(
      g.chatId,
      g.chatName,
      'request_approved',
      `管理员已续期授权：+${addMin} 分钟 / +${addTurns} 轮（剩余 ${Math.max(0, g.maxTurns - g.usedTurns)} 轮）`,
      { ok: true },
    );
    return g;
  }

  revokeGrant(chatId: string, abortRunning = false): boolean {
    const g = this.activeGrants.get(chatId);
    if (!g) return false;
    g.revokedAt = Date.now();
    this.activeGrants.delete(chatId);
    this.clearTimer(this.grantTimers, chatId);
    if (abortRunning) {
      this.abortActiveRun(chatId);
    }
    this.recordAudit(g.chatId, g.chatName, 'grant_revoked', '管理员已提前收回工作台临时授权', { ok: true });
    return true;
  }

  consumeGrantTurn(chatId: string, grantId: string, conversationId?: string | null): WorkbenchGrant | null {
    const g = this.activeGrants.get(chatId);
    if (!g || g.id !== grantId) return null;
    g.usedTurns += 1;
    if (conversationId) {
      g.conversationId = conversationId;
    }
    const exhausted = g.usedTurns >= g.maxTurns || Date.now() >= g.expiresAt;
    if (exhausted) {
      this.activeGrants.delete(chatId);
      this.clearTimer(this.grantTimers, chatId);
      this.recordAudit(
        g.chatId,
        g.chatName,
        'grant_expired',
        g.usedTurns >= g.maxTurns
          ? `已用满硬性轮数上限 (${g.usedTurns}/${g.maxTurns})，授权窗口已自动关闭，后续需重新审批`
          : `柔性到期轮次已完成 (${g.usedTurns}/${g.maxTurns})，已自动降回普通聊天`,
        { ok: true },
      );
      return null;
    }
    this.saveState();
    this.emitChanged();
    return g;
  }

  abortActiveRun(chatId: string): boolean {
    const run = this.activeRuns.get(chatId);
    if (!run) return false;
    if (!run.abortController.signal.aborted) {
      run.abortController.abort();
      this.recordAudit(run.info.chatId, run.info.chatName, 'run_aborted', '管理员在控制台点击了一键强停，已向工作台与沙箱发送 SIGKILL', {
        ok: true,
      });
    }
    return true;
  }

  // ============================================================================
  // 宿主侧每轮工作台执行上下文（UDS MCP 服务 + 可选 UDS 出站安检代理）
  // ============================================================================

  async createRunContext(chatId: string, chatName: string, grant: WorkbenchGrant): Promise<WorkbenchRunContext> {
    if (this.activeRuns.has(chatId)) {
      throw new Error('该私聊已有工作台任务正在执行中');
    }

    const wbCfg = this.config.getWorkbenchSettings();
    const sb = this.ensureWorkbenchSandbox(chatId, chatName, { touch: true });
    const workspaceDir = path.join(sb.dirPath, 'workspace');
    ensureSecureDir(workspaceDir, 0o700);
    sanitizeSandboxTree(workspaceDir, { removeUnsafe: true });

    const runId = `wbr_${Date.now()}_${crypto.randomBytes(3).toString('hex')}`;
    const abortController = new AbortController();

    sb.busy = true;
    const runInfo: WorkbenchActiveRun = {
      runId,
      chatId,
      chatName,
      grantId: grant.id,
      model: grant.model,
      effort: grant.effort,
      allowNetwork: grant.allowNetwork,
      startedAt: Date.now(),
      currentCommand: null,
      commandCount: 0,
    };
    this.activeRuns.set(chatId, { info: runInfo, abortController });
    this.recordAudit(
      chatId,
      chatName,
      'run_started',
      `启动工作台任务（模型 ${grant.model} / 强度 ${grant.effort} / 外网 ${grant.allowNetwork ? '受控开启' : '完全断网'} / 第 ${grant.usedTurns + 1}/${grant.maxTurns} 轮）`,
      { ok: true },
    );

    // 1. 若管理员批准了受控外网，启动本轮专属 UDS 出站安检代理
    let egressProxy: WorkbenchEgressProxy | null = null;
    let egressSocketPath: string | null = null;
    if (grant.allowNetwork && process.platform === 'linux') {
      const sockPath = path.join(sb.dirPath, `egress-${runId}.sock`);
      const upstreamProxy =
        this.config.getSettings().decision?.proxyUrl?.trim() ||
        process.env.HTTPS_PROXY ||
        process.env.HTTP_PROXY ||
        '';
      egressProxy = new WorkbenchEgressProxy({
        socketPath: sockPath,
        networkMode: wbCfg.networkMode,
        allowedDomains: wbCfg.allowedDomains,
        upstreamProxyUrl: upstreamProxy,
        onAudit: (evt) => {
          this.recordAudit(
            chatId,
            chatName,
            evt.allowed ? 'network_allowed' : 'network_blocked',
            `${evt.allowed ? '放行' : '拦截'}外网 ${evt.method} ${evt.host}:${evt.port}${evt.reason ? ` (${evt.reason})` : ''}`,
            { ok: evt.allowed },
          );
        },
      });
      egressSocketPath = await egressProxy.start();
    }

    // 2. 启动宿主侧 UDS MCP 命令执行服务端（供 agy 隔离层内的无状态桥接进程调用）
    const mcpSocketPath = path.join(sb.dirPath, `mcp-${runId}.sock`);
    if (fs.existsSync(mcpSocketPath)) {
      try {
        fs.unlinkSync(mcpSocketPath);
      } catch {
        // ignore
      }
    }

    const mcpServer = net.createServer((socket) => {
      let buf = '';
      socket.setEncoding('utf-8');
      socket.on('data', (chunk: string) => {
        buf += chunk;
        let idx: number;
        while ((idx = buf.indexOf('\n')) >= 0) {
          const line = buf.slice(0, idx).trim();
          buf = buf.slice(idx + 1);
          if (!line) continue;
          void this.handleMcpUdsLine(line, socket, {
            chatId,
            chatName,
            grant,
            workspaceDir,
            egressSocketPath,
            runInfo,
            abortSignal: abortController.signal,
          });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      mcpServer.once('error', reject);
      mcpServer.listen(mcpSocketPath, () => {
        mcpServer.off('error', reject);
        if (process.platform !== 'win32') {
          try {
            fs.chmodSync(mcpSocketPath, 0o600);
          } catch {
            // ignore
          }
        }
        resolve();
      });
    });

    let cleanedUp = false;
    const cleanup = async (): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;

      this.activeRuns.delete(chatId);
      await new Promise<void>((resolve) => mcpServer.close(() => resolve()));
      if (fs.existsSync(mcpSocketPath)) {
        try {
          fs.unlinkSync(mcpSocketPath);
        } catch {
          // ignore
        }
      }
      if (egressProxy) {
        await egressProxy.close();
      }

      const curSb = this.sandboxes.get(chatId);
      if (curSb) {
        curSb.busy = false;
        this.refreshSandboxUsage(chatId);
        if (curSb.pendingExpiryNotice) {
          this.triggerBusyDeferredExpiryNotice(chatId);
        } else {
          // 正常活动滑动续期 6h
          const now = Date.now();
          curSb.lastActivityAt = now;
          curSb.expiresAt = now + wbCfg.sandboxRetentionHours * 3600_000;
          this.armSandboxExpiry(chatId);
        }
      }

      // 若授权在执行期间柔性到期，在此收尾清理
      const curGrant = this.activeGrants.get(chatId);
      if (curGrant && (Date.now() >= curGrant.expiresAt || curGrant.usedTurns >= curGrant.maxTurns)) {
        this.activeGrants.delete(chatId);
        this.clearTimer(this.grantTimers, chatId);
      }

      this.saveState();
      this.emitChanged();
    };

    return {
      runId,
      chatId,
      grant,
      workspaceDir,
      mcpSocketPath,
      abortController,
      cleanup,
    };
  }

  private async handleMcpUdsLine(
    line: string,
    socket: net.Socket,
    ctx: {
      chatId: string;
      chatName: string;
      grant: WorkbenchGrant;
      workspaceDir: string;
      egressSocketPath: string | null;
      runInfo: WorkbenchActiveRun;
      abortSignal: AbortSignal;
    },
  ): Promise<void> {
    const reply = (obj: Record<string, unknown>) => {
      try {
        if (!socket.destroyed) {
          socket.write(JSON.stringify(obj) + '\n', 'utf-8');
        }
      } catch {
        // ignore
      }
    };

    let req: Record<string, unknown>;
    try {
      req = JSON.parse(line) as Record<string, unknown>;
    } catch {
      reply({ ok: false, exitCode: -1, stderr: '非法 JSON 请求', stdout: '', durationMs: 0 });
      return;
    }

    if (ctx.abortSignal.aborted || ctx.grant.revokedAt) {
      reply({
        ok: false,
        exitCode: -1,
        aborted: true,
        killedReason: '工作台任务已被中止或授权已收回',
        stdout: '',
        stderr: '工作台任务已被中止或授权已收回',
        durationMs: 0,
      });
      return;
    }

    const command = String(req.command || '').trim();
    const cwdRel = typeof req.cwdRel === 'string' ? req.cwdRel : undefined;
    const timeoutSeconds = typeof req.timeoutSeconds === 'number' ? req.timeoutSeconds : undefined;

    const wbCfg = this.config.getWorkbenchSettings();
    ctx.runInfo.currentCommand = command.slice(0, 200);
    ctx.runInfo.commandCount += 1;
    this.emitChanged();

    // 默认按需挂载 NAS 持久化只读办公工具链与字体目录（若存在）
    const defaultNasPersist = '/run/csi/mount-root/nas/4079184d856ecc166ed19d4887083405/workspaces/default/persist';
    const venvPath = wbCfg.toolchainVenvPath || path.join(defaultNasPersist, 'workbench-venv');
    const fontsPath = wbCfg.toolchainFontsPath || path.join(defaultNasPersist, 'workbench-fonts');

    const res = await executeInWorkbenchSandbox(
      { command, cwdRel, timeoutSeconds },
      {
        workspaceDir: ctx.workspaceDir,
        egressSocketPath: ctx.egressSocketPath,
        toolchainVenvPath: fs.existsSync(venvPath) ? venvPath : null,
        toolchainFontsPath: fs.existsSync(fontsPath) ? fontsPath : null,
        commandTimeoutSeconds: wbCfg.commandTimeoutSeconds,
        maxMemoryMb: wbCfg.maxMemoryMb,
        maxProcesses: wbCfg.maxProcesses,
        maxSingleFileMb: wbCfg.maxSingleFileMb,
        maxSandboxMb: wbCfg.maxSandboxMb,
        signal: ctx.abortSignal,
      },
    );

    ctx.runInfo.currentCommand = null;
    this.refreshSandboxUsage(ctx.chatId);
    this.recordAudit(
      ctx.chatId,
      ctx.chatName,
      'command_exec',
      `[${res.ok ? 'OK' : `ERR:${res.exitCode}`}] (${(res.durationMs / 1000).toFixed(1)}s) ${command.slice(0, 120)}`,
      {
        ok: res.ok,
        detail: [
          res.killedReason ? `原因: ${res.killedReason}` : '',
          res.stderr ? `stderr: ${res.stderr.slice(0, 400)}` : '',
        ]
          .filter(Boolean)
          .join(' | '),
      },
    );

    reply({
      ok: res.ok,
      exitCode: res.exitCode,
      timedOut: res.timedOut,
      aborted: res.aborted,
      killedReason: res.killedReason,
      stdout: res.stdout,
      stderr: res.stderr,
      durationMs: res.durationMs,
    });
  }

  async testNotifications(): Promise<WorkbenchPushChannelResult[]> {
    return this.notifier.sendAlert({
      title: '🧪 工作台外部提醒测试',
      body: '这是一条来自「猫窝机器人工作台」的测试推送，收到即表示授权提醒通道配置正常。',
    });
  }

  getSnapshot(): WorkbenchSnapshot {
    const wbCfg = this.config.getWorkbenchSettings();
    const now = Date.now();
    return {
      enabled: wbCfg.enabled,
      pendingRequests: this.pendingRequests.filter((r) => r.status === 'pending' && r.expiresAt > now),
      activeGrants: Array.from(this.activeGrants.values()).filter((g) => !g.revokedAt),
      activeRuns: Array.from(this.activeRuns.values()).map((r) => ({ ...r.info })),
      sandboxes: Array.from(this.sandboxes.values()).map((s) => ({ ...s })),
      auditLogs: this.auditLogs.slice(0, 120),
      recentErrors: this.recentErrors.slice(0, 30),
    };
  }

  dispose(): void {
    for (const t of this.sandboxTimers.values()) clearTimeout(t);
    for (const t of this.grantTimers.values()) clearTimeout(t);
    for (const t of this.requestTimers.values()) clearTimeout(t);
    this.sandboxTimers.clear();
    this.grantTimers.clear();
    this.requestTimers.clear();
    for (const run of this.activeRuns.values()) {
      try {
        run.abortController.abort();
      } catch {
        // ignore
      }
    }
  }
}

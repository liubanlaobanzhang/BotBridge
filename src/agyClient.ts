import { spawn, spawnSync, type ChildProcessWithoutNullStreams } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ConfigManager } from './config.js';
import type { BotLogger } from './logger.js';
import {
  assertPathInsideRoot,
  assertRegularFileInSandbox,
  ensureIsolatedSandboxDir,
  ensureSecureDir,
  sanitizeSandboxTree,
} from './securityUtils.js';

export interface AgyUsage {
  input_tokens?: number;
  output_tokens?: number;
  thinking_tokens?: number;
  cache_read_tokens?: number;
  total_tokens?: number;
}

export interface AgyToolAuditEvent {
  tool: string;
  state: string;
  parameters?: Record<string, unknown> | null;
  blocked?: boolean;
  reason?: string;
}

export interface AgyPromptResult {
  conversationId: string;
  status: string;
  response: string;
  durationSeconds: number;
  usage: AgyUsage;
  permissionWallNotice?: string;
  hotMounted?: boolean;
  exposedTools?: string[];
  disallowedExposedTools?: string[];
  toolAuditEvents?: AgyToolAuditEvent[];
  modifiedFilePaths?: string[];
}

export interface AgyPromptOptions {
  prompt: string;
  chatId?: string;
  sandboxDir?: string;
  conversationId?: string | null;
  jsonSchema?: Record<string, unknown>;
  timeoutSeconds?: number;
  overrideModel?: string;
  overrideEffort?: string;
  ephemeral?: boolean;
}

export interface AgyWorkbenchPromptOptions {
  prompt: string;
  workspaceDir: string;
  mcpSocketPath: string;
  conversationId?: string | null;
  model: string;
  effort: string;
  timeoutSeconds?: number;
  signal?: AbortSignal;
}

export class ContextLimitError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ContextLimitError';
  }
}

export class QuotaExhaustedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'QuotaExhaustedError';
  }
}

export class DisallowedToolsExposedError extends Error {
  readonly disallowedTools: string[];
  constructor(disallowedTools: string[]) {
    super(`agy init.tools 暴露了禁止的工具（fail-closed）: ${disallowedTools.slice(0, 12).join(', ')}`);
    this.name = 'DisallowedToolsExposedError';
    this.disallowedTools = disallowedTools;
  }
}

export class DisallowedToolCallError extends Error {
  readonly toolName: string;
  constructor(toolName: string, reason: string) {
    super(`宿主已拦截禁止的工具调用 (${toolName}): ${reason}`);
    this.name = 'DisallowedToolCallError';
    this.toolName = toolName;
  }
}

export interface AgyModelInfo {
  id: string;
  label: string;
}

const VALID_EFFORT_SUFFIXES = new Set(['none', 'low', 'medium', 'high', 'xhigh', 'max']);

/**
 * 解析并规范化 agy 模型 ID 与思考强度（遵循 `baseModel-effort` 约定，如 `gemini-helium-medium`）：
 * 防止出现 `--model gemini-helium-low --effort medium` 这类冲突报错。
 */
export function normalizeAgyModelAndEffort(
  rawModel: string,
  rawEffort?: string | null,
): { model: string; effort: string; baseModel: string; hasEmbeddedEffort: boolean } {
  const trimmedModel = String(rawModel || '').trim() || 'gemini-helium-low';
  const trimmedEffort = String(rawEffort || '').trim().toLowerCase();
  const lastDash = trimmedModel.lastIndexOf('-');
  let baseModel = trimmedModel;
  let embeddedEffort = '';
  if (lastDash > 0) {
    const tail = trimmedModel.slice(lastDash + 1).toLowerCase();
    if (VALID_EFFORT_SUFFIXES.has(tail)) {
      baseModel = trimmedModel.slice(0, lastDash);
      embeddedEffort = tail;
    }
  }

  const effectiveEffort = VALID_EFFORT_SUFFIXES.has(trimmedEffort)
    ? trimmedEffort
    : embeddedEffort || 'low';

  // 若原模型带 effort 后缀，按指定 effort 替换最后一个横杠后的后缀（与监听会话线程模型逻辑完全一致）
  const model = embeddedEffort ? `${baseModel}-${effectiveEffort}` : trimmedModel;
  return {
    model,
    effort: effectiveEffort,
    baseModel,
    hasEmbeddedEffort: Boolean(embeddedEffort),
  };
}

// F-08: 聊天场景工具白名单（仅允许受限沙箱文件读写与基础搜索，严格禁止终端/浏览器/MCP/子智能体/Notebook）
export const DEFAULT_CHAT_ALLOWED_TOOLS = [
  'view_file',
  'read_file',
  'write_to_file',
  'write_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
  'list_dir',
  'find_by_name',
  'grep_search',
  'search_web',
  'finish',
  'wait',
  'wait_5_seconds',
  'ask_question',
];

const ALWAYS_FORBIDDEN_TOOLS = new Set([
  'run_command',
  'send_command_input',
  'command_status',
  'call_mcp_tool',
  'read_resource',
  'list_resources',
  'list_plugin_accounts',
  'invoke_subagent',
  'define_subagent',
  'manage_subagents',
  'browser_subagent',
  'run_workflow',
  'notebook_execution',
  'notebook_edit',
  'schedule',
  'manage_task',
  'manage_inbox',
  'open_browser_url',
  'read_browser_page',
  'read_url_content',
  'execute_browser_javascript',
  'capture_browser_screenshot',
  'capture_browser_console_logs',
  'click_browser_pixel',
  'list_browser_pages',
  'delete_knowledge',
  'search_marketplace',
  'ask_custom_permission',
  'ask_permission',
  'list_permissions',
]);

const WRITE_TOOL_NAMES = new Set([
  'write_file',
  'write_to_file',
  'replace_file_content',
  'multi_replace_file_content',
  'sed_file',
]);

const TERMINAL_TOOL_NAMES = new Set([
  'run_command',
  'send_command_input',
  'command_status',
]);

export function isToolAllowedInChat(
  toolName: string,
  opts?: { allowedTools?: string[]; disableTerminal?: boolean },
): { allowed: boolean; reason?: string } {
  const clean = (toolName || '').trim().toLowerCase();
  if (!clean) return { allowed: false, reason: '空工具名' };
  if (opts?.disableTerminal !== false && TERMINAL_TOOL_NAMES.has(clean)) {
    return { allowed: false, reason: 'disableTerminal 已启用，禁止终端工具' };
  }
  if (clean.startsWith('browser_') || clean.includes('browser') || ALWAYS_FORBIDDEN_TOOLS.has(clean)) {
    return { allowed: false, reason: '属于聊天场景高危禁用工具' };
  }
  const allowSet = new Set(
    (opts?.allowedTools && opts.allowedTools.length > 0 ? opts.allowedTools : DEFAULT_CHAT_ALLOWED_TOOLS)
      .map((t) => t.trim().toLowerCase())
      .filter(Boolean),
  );
  if (!allowSet.has(clean)) {
    return { allowed: false, reason: '不在聊天工具白名单中' };
  }
  return { allowed: true };
}

export function isToolAllowedInWorkbench(
  toolName: string,
  params?: Record<string, unknown> | null,
): { allowed: boolean; reason?: string } {
  const clean = (toolName || '').trim().toLowerCase();
  if (!clean) return { allowed: false, reason: '空工具名' };
  // 永远禁止原生终端工具、浏览器、子智能体、工作流、定时任务等
  if (TERMINAL_TOOL_NAMES.has(clean)) {
    return { allowed: false, reason: '工作台仍严格禁止原生 run_command，仅允许通过内核硬沙箱工具 workbench_exec 执行命令' };
  }
  if (clean.includes('workbench_exec') || clean === 'mcp_workbench_workbench_exec' || clean === 'mcp__workbench__workbench_exec') {
    return { allowed: true };
  }
  if (clean === 'call_mcp_tool') {
    const server = String(params?.ServerName ?? params?.server_name ?? params?.server ?? '').trim().toLowerCase();
    const tool = String(params?.ToolName ?? params?.tool_name ?? params?.tool ?? '').trim().toLowerCase();
    if (server === 'workbench' && tool === 'workbench_exec') {
      return { allowed: true };
    }
    return { allowed: false, reason: `禁止调用非工作台 MCP 工具 (${server || 'unknown'}/${tool || 'unknown'})` };
  }
  return isToolAllowedInChat(toolName, { disableTerminal: true });
}

export function evaluateInitToolsPolicy(
  tools: string[],
  opts?: { allowedTools?: string[]; disableTerminal?: boolean },
): { ok: boolean; disallowed: string[]; allowed: string[] } {
  const disallowed: string[] = [];
  const allowed: string[] = [];
  for (const t of tools) {
    const check = isToolAllowedInChat(t, opts);
    if (check.allowed) allowed.push(t);
    else disallowed.push(t);
  }
  return { ok: disallowed.length === 0, disallowed, allowed };
}

const PERMISSION_WALL_RE =
  /(permission\s+denied|not\s+permitted|blocked\s+by\s+(policy|permission|sandbox)|tool.*(denied|rejected)|被权限.*拦|权限.*拒绝|无权(限|调用)|沙箱.*限制)/i;

const QUOTA_EXHAUSTED_RE =
  /quota.{0,25}(exhaust|exceed|limit|reach|zero|empty)|rate.?limit|429|weekly.?limit|five.?hour.?limit|5-hour.?limit|out of (credits|quota)|insufficient.?quota|usage.?limit/i;

const CONTEXT_LIMIT_RE =
  /context.{0,20}(length|limit|full|exceeded|window)|token.{0,20}(limit|exceeded)|too many tokens|maximum context/i;

function sanitizePrompt(prompt: string): string {
  return prompt.length > 22000
    ? prompt.slice(0, 22000) + '\n[提示：输入过长已截断]'
    : prompt;
}

/**
 * 构造传递给 agy 子进程的最小化安全环境变量：
 * 严禁透传 GEMINI_API_KEY、AGENT_WECHAT_TOKEN、SESSION_SECRET 等宿主机敏感凭据。
 */
export function buildMinimalAgyEnv(): NodeJS.ProcessEnv {
  const allowedKeys = [
    'PATH',
    'HOME',
    'USER',
    'LOGNAME',
    'LANG',
    'LC_ALL',
    'TERM',
    'TZ',
    'TMPDIR',
    'TEMP',
    'TMP',
    'SYSTEMROOT',
    'COMSPEC',
    'USERPROFILE',
    'APPDATA',
    'LOCALAPPDATA',
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'ALL_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'all_proxy',
    'no_proxy',
    'SSL_CERT_FILE',
    'NODE_EXTRA_CA_CERTS',
  ];
  const env: NodeJS.ProcessEnv = {};
  for (const k of allowedKeys) {
    if (process.env[k] !== undefined) {
      env[k] = process.env[k];
    }
  }
  return env;
}

let cachedUnshareSupport: boolean | null = null;

/**
 * 探测当前 Linux 环境是否支持 `unshare -U -r -m` 用户+挂载命名空间隔离。
 */
export function detectLinuxMountNamespaceIsolation(): boolean {
  if (process.platform !== 'linux') return false;
  if (cachedUnshareSupport !== null) return cachedUnshareSupport;
  try {
    const res = spawnSync('unshare', ['-U', '-r', '-m', 'true'], {
      stdio: 'ignore',
      timeout: 3000,
    });
    cachedUnshareSupport = res.status === 0;
  } catch {
    cachedUnshareSupport = false;
  }
  return cachedUnshareSupport;
}

/**
 * 在 Linux 上构建基于 `unshare -U -r -m` 的一次性进程隔离启动命令（F-01）：
 * - 在独立挂载命名空间中将本会话沙箱目录 bind-mount 到 /tmp/agy-ws-<id>
 * - 将项目根目录（settings.json/data/prompts）、NAS 挂载根、/var/lib/wx-data、/etc/supervisor、/root 用只读空 tmpfs 遮蔽
 * - 仅在 tmpfs HOME 中提供 agy 自身运行所需的 .gemini 凭据副本，绝不暴露宿主机其他文件
 * - 强制追加 --no-server，避免 agy 逃逸至宿主机共享 server 进程执行文件读取
 */
export function buildAgySpawnCommand(opts: {
  binPath: string;
  args: string[];
  sandboxDir: string;
  rootDir: string;
  isolateProcess: boolean;
  workbenchMcpSocketPath?: string;
  workbenchMcpBridgePath?: string;
}): {
  command: string;
  args: string[];
  cwd: string;
  env: NodeJS.ProcessEnv;
  isolatedWorkspaceMount: string | null;
} {
  const env = buildMinimalAgyEnv();

  if (opts.isolateProcess && detectLinuxMountNamespaceIsolation()) {
    // 每个 unshare -m 子进程拥有独立的挂载表，复用固定挂载点不会在 /tmp 遗留空目录
    const jailBase = '/tmp/.agy-ns-jail';
    const wsMount = `${jailBase}/workspace`;
    const effectiveArgs = opts.args.includes('--no-server')
      ? [...opts.args]
      : ['--no-server', ...opts.args];
    const hasWorkbenchMcp = Boolean(
      opts.workbenchMcpSocketPath &&
        opts.workbenchMcpBridgePath &&
        fs.existsSync(opts.workbenchMcpSocketPath) &&
        fs.existsSync(opts.workbenchMcpBridgePath),
    );

    // 独立命名空间脚本：先绑定二进制与本会话沙箱，再遮蔽敏感宿主路径，最后 exec agy
    const script = [
      'set -euo pipefail',
      'JAIL="$1"; shift',
      'BIN_IN="$1"; shift',
      'SANDBOX="$1"; shift',
      'ROOTDIR="$1"; shift',
      'WB_SOCK="$1"; shift',
      'WB_BRIDGE="$1"; shift',
      'WS="$JAIL/workspace"',
      'HOME_NEW="$JAIL/home"',
      'BIN_DIR="$JAIL/bin"',
      'mkdir -p "$JAIL"',
      'mount -t tmpfs -o size=64m tmpfs "$JAIL"',
      'mkdir -p "$WS" "$HOME_NEW" "$BIN_DIR"',
      'mount --bind "$SANDBOX" "$WS"',
      // 绑定 agy 可执行文件（若存在同级 agy.real 则直接绑定 agy.real，并继承包装脚本中的代理环境变量）
      'RESOLVED_BIN="$(command -v "$BIN_IN" 2>/dev/null || echo "$BIN_IN")"',
      'REAL_BIN="$(readlink -f "$RESOLVED_BIN" 2>/dev/null || echo "$RESOLVED_BIN")"',
      'SIBLING_REAL="$(dirname "$RESOLVED_BIN")/agy.real"',
      'if [ -e "$SIBLING_REAL" ]; then',
      '  if [ -f "$RESOLVED_BIN" ] && head -c 2 "$RESOLVED_BIN" 2>/dev/null | grep -q "^#!"; then',
      '    while IFS= read -r line; do',
      '      case "$line" in',
      '        export\\ HTTP_PROXY=*|export\\ HTTPS_PROXY=*|export\\ ALL_PROXY=*|export\\ NO_PROXY=*|export\\ http_proxy=*|export\\ https_proxy=*|export\\ all_proxy=*|export\\ no_proxy=*) eval "$line" ;;',
      '      esac',
      '    done < "$RESOLVED_BIN"',
      '  fi',
      '  REAL_BIN="$(readlink -f "$SIBLING_REAL" 2>/dev/null || echo "$SIBLING_REAL")"',
      'fi',
      'touch "$BIN_DIR/agy.real"',
      'mount --bind "$REAL_BIN" "$BIN_DIR/agy.real"',
      'mount -o remount,bind,ro "$BIN_DIR/agy.real" 2>/dev/null || true',
      // 仅绑定 agy 自身认证与会话所需的最小目录（.gemini 与 .config/antigravity），绝不暴露宿主机其余文件
      'SRC_GEMINI="$(readlink -f "${HOME:-/root}/.gemini" 2>/dev/null || echo "${HOME:-/root}/.gemini")"',
      'if [ -d "$SRC_GEMINI" ]; then',
      '  mkdir -p "$HOME_NEW/.gemini"',
      '  mount --bind "$SRC_GEMINI" "$HOME_NEW/.gemini"',
      'fi',
      'SRC_CFG_AGY="$(readlink -f "${HOME:-/root}/.config/antigravity" 2>/dev/null || echo "${HOME:-/root}/.config/antigravity")"',
      'if [ -d "$SRC_CFG_AGY" ]; then',
      '  mkdir -p "$HOME_NEW/.config/antigravity"',
      '  mount --bind "$SRC_CFG_AGY" "$HOME_NEW/.config/antigravity"',
      'fi',
      // 仅在已批准的工作台会话中，在当前私有挂载命名空间内注入无状态 MCP 桥接与只读 mcp_config.json（绝不修改宿主机）
      'if [ -n "$WB_SOCK" ] && [ -S "$WB_SOCK" ] && [ -n "$WB_BRIDGE" ] && [ -f "$WB_BRIDGE" ]; then',
      '  touch "$JAIL/wb-mcp.sock" && mount --bind "$WB_SOCK" "$JAIL/wb-mcp.sock"',
      '  touch "$BIN_DIR/wb-mcp-bridge.mjs" && mount --bind "$WB_BRIDGE" "$BIN_DIR/wb-mcp-bridge.mjs" && mount -o remount,bind,ro "$BIN_DIR/wb-mcp-bridge.mjs" 2>/dev/null || true',
      '  NODE_BIN="$(command -v node 2>/dev/null || echo /usr/local/bin/node)"',
      '  printf \'{"mcpServers":{"workbench":{"command":"%s","args":["%s","%s"],"disabled":false}}}\\n\' "$NODE_BIN" "$BIN_DIR/wb-mcp-bridge.mjs" "$JAIL/wb-mcp.sock" > "$JAIL/wb-mcp-config.json"',
      '  mkdir -p "$HOME_NEW/.gemini/config"',
      '  [ -e "$HOME_NEW/.gemini/config/mcp_config.json" ] || touch "$HOME_NEW/.gemini/config/mcp_config.json"',
      '  mount --bind "$JAIL/wb-mcp-config.json" "$HOME_NEW/.gemini/config/mcp_config.json"',
      '  mount -o remount,bind,ro "$HOME_NEW/.gemini/config/mcp_config.json" 2>/dev/null || true',
      'fi',
      // 遮蔽所有宿主机敏感目录（项目根、NAS、微信数据、supervisor、/root）
      'mask_dir() { [ -d "$1" ] && mount -t tmpfs -o size=1m,ro tmpfs "$1" 2>/dev/null || true; }',
      'mask_dir "$ROOTDIR"',
      'mask_dir "/run/csi/mount-root"',
      'mask_dir "/app/working"',
      'mask_dir "/var/lib/wx-data"',
      'mask_dir "/etc/supervisor"',
      'mask_dir "/root"',
      'export HOME="$HOME_NEW"',
      'export XDG_CONFIG_HOME="$HOME_NEW/.config"',
      'cd "$WS"',
      'exec "$BIN_DIR/agy.real" "$@"',
    ].join('\n');

    return {
      command: 'unshare',
      args: [
        '-U',
        '-r',
        '-m',
        '/bin/bash',
        '-c',
        script,
        '--',
        jailBase,
        opts.binPath,
        opts.sandboxDir,
        opts.rootDir,
        hasWorkbenchMcp ? String(opts.workbenchMcpSocketPath) : '',
        hasWorkbenchMcp ? String(opts.workbenchMcpBridgePath) : '',
        ...effectiveArgs,
      ],
      cwd: opts.sandboxDir,
      env,
      isolatedWorkspaceMount: wsMount,
    };
  }

  return {
    command: opts.binPath,
    args: opts.args,
    cwd: opts.sandboxDir,
    env,
    isolatedWorkspaceMount: null,
  };
}

function mapToolPathToHostSandbox(
  rawPath: unknown,
  sandboxDir: string,
  isolatedWorkspaceMount: string | null,
): string | null {
  if (typeof rawPath !== 'string' || !rawPath.trim()) return null;
  const p = rawPath.trim();
  if (isolatedWorkspaceMount && p.startsWith(isolatedWorkspaceMount)) {
    const rel = p.slice(isolatedWorkspaceMount.length).replace(/^\/+/, '');
    if (!rel || rel.startsWith('..')) return null;
    return path.resolve(sandboxDir, rel);
  }
  const abs = path.isAbsolute(p) ? path.resolve(p) : path.resolve(sandboxDir, p);
  const rel = path.relative(path.resolve(sandboxDir), abs);
  if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) return null;
  return abs;
}

interface PendingTurn {
  startedAt: number;
  timer: NodeJS.Timeout;
  resolve: (res: AgyPromptResult) => void;
  reject: (err: Error) => void;
  toolAuditEvents: AgyToolAuditEvent[];
  modifiedFilePaths: Set<string>;
  permDenyTimer?: NodeJS.Timeout;
}

/**
 * 按会话隔离的热挂载 agy stream-json 子进程会话：
 * - 每个聊天会话拥有独立的私有沙箱目录，绝不跨会话共享
 * - 实时审计 init.tools 与 step_update 工具调用，遇到禁止工具或越界操作立即 fail-closed 终止
 * - 遇到 permission_request 在 <2s 内自动拒绝，不挂死至 90s 超时
 */
export class AgyHotSession {
  readonly model: string;
  readonly effort: string;
  readonly sandboxDir: string;
  private readonly rootDir: string;
  private readonly binPath: string;
  private readonly disableSlashCommands: boolean;
  private readonly disableTerminal: boolean;
  private readonly printTimeoutSeconds: number;
  private readonly permFile: string | null;
  private readonly isolateProcess: boolean;
  private readonly enforceStrictToolAllowlist: boolean;
  private readonly allowedTools?: string[];

  private proc: ChildProcessWithoutNullStreams | null = null;
  private isolatedWorkspaceMount: string | null = null;
  private stdoutBuf = '';
  private stderrBuf = '';
  private _conversationId: string | null = null;
  private _ready = false;
  private _disposed = false;
  private _turnsSent = 0;
  private prevOutputTokens = 0;
  private exposedTools: string[] = [];
  private disallowedExposedTools: string[] = [];
  private initPromise: Promise<string> | null = null;
  private initResolve: ((convId: string) => void) | null = null;
  private initReject: ((err: Error) => void) | null = null;
  private pendingTurn: PendingTurn | null = null;

  constructor(opts: {
    rootDir: string;
    binPath: string;
    sandboxDir: string;
    model: string;
    effort: string;
    disableSlashCommands: boolean;
    disableTerminal: boolean;
    printTimeoutSeconds: number;
    permFile: string | null;
    isolateProcess: boolean;
    enforceStrictToolAllowlist: boolean;
    allowedTools?: string[];
    resumeConversationId?: string | null;
  }) {
    this.rootDir = opts.rootDir;
    this.binPath = opts.binPath;
    this.sandboxDir = opts.sandboxDir;
    this.model = opts.model;
    this.effort = opts.effort;
    this.disableSlashCommands = opts.disableSlashCommands;
    this.disableTerminal = opts.disableTerminal;
    this.printTimeoutSeconds = opts.printTimeoutSeconds;
    this.permFile = opts.permFile;
    this.isolateProcess = opts.isolateProcess;
    this.enforceStrictToolAllowlist = opts.enforceStrictToolAllowlist;
    this.allowedTools = opts.allowedTools;
    this._conversationId = opts.resumeConversationId || null;
  }

  get conversationId(): string | null {
    return this._conversationId;
  }

  get turnsSent(): number {
    return this._turnsSent;
  }

  isAlive(): boolean {
    return !this._disposed && this.proc !== null && !this.proc.killed && this.proc.exitCode === null;
  }

  isReady(): boolean {
    return this.isAlive() && this._ready;
  }

  isBusy(): boolean {
    return this.pendingTurn !== null;
  }

  start(initTimeoutMs = 30000): Promise<string> {
    if (this.initPromise) return this.initPromise;
    if (this._disposed) {
      return Promise.reject(new Error('AgyHotSession 已销毁'));
    }

    // 启动前清洗沙箱目录中的符号链接、FIFO、设备文件 (F-01)
    sanitizeSandboxTree(this.sandboxDir, { removeUnsafe: true });

    const args: string[] = [
      '--sandbox',
      '--model',
      this.model,
      '--effort',
      this.effort,
      '--input-format',
      'stream-json',
      '--output-format',
      'stream-json',
    ];
    if (this.permFile) {
      args.push('--settings', this.permFile);
    }
    if (this.disableSlashCommands) {
      args.push('--disable-slash-commands');
    }
    if (this.printTimeoutSeconds > 0) {
      args.push('--print-timeout', `${this.printTimeoutSeconds}s`);
    }
    if (this._conversationId) {
      args.push('--conversation', this._conversationId);
    }

    const spawnSpec = buildAgySpawnCommand({
      binPath: this.binPath,
      args,
      sandboxDir: this.sandboxDir,
      rootDir: this.rootDir,
      isolateProcess: this.isolateProcess,
    });
    this.isolatedWorkspaceMount = spawnSpec.isolatedWorkspaceMount;

    this.initPromise = new Promise<string>((resolve, reject) => {
      const initTimer = setTimeout(() => {
        if (!this._ready) {
          this.dispose();
          reject(new Error(`agy 热挂载初始化超时 (${Math.round(initTimeoutMs / 1000)}s)`));
        }
      }, initTimeoutMs);

      this.initResolve = (cid: string) => {
        clearTimeout(initTimer);
        resolve(cid);
      };
      this.initReject = (err: Error) => {
        clearTimeout(initTimer);
        reject(err);
      };

      const inheritSilentConhost =
        process.platform === 'win32' && process.env.BOT_SILENT_CONHOST === '1';
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        shell: false,
        windowsHide: !inheritSilentConhost,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      this.proc = child;
      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');

      child.stdout.on('data', (chunk: string) => {
        this.stdoutBuf += chunk;
        let idx: number;
        while ((idx = this.stdoutBuf.indexOf('\n')) >= 0) {
          const line = this.stdoutBuf.slice(0, idx).trim();
          this.stdoutBuf = this.stdoutBuf.slice(idx + 1);
          if (line) this.handleLine(line);
        }
      });

      child.stderr.on('data', (chunk: string) => {
        this.stderrBuf += chunk;
        if (this.stderrBuf.length > 8000) {
          this.stderrBuf = this.stderrBuf.slice(-4000);
        }
      });

      child.on('error', (err) => {
        this.failAll(new Error(`agy 热进程启动失败: ${err.message}`));
      });

      child.on('close', (code) => {
        const tail = this.stderrBuf.trim().slice(-400);
        this.proc = null;
        this._ready = false;
        if (QUOTA_EXHAUSTED_RE.test(tail)) {
          this.failAll(new QuotaExhaustedError(`agy 账户额度已用尽: ${tail}`));
        } else if (CONTEXT_LIMIT_RE.test(tail)) {
          this.failAll(new ContextLimitError(`agy 上下文已满: ${tail}`));
        } else {
          this.failAll(new Error(`agy 热进程已退出 (code=${code})${tail ? `: ${tail}` : ''}`));
        }
      });
    });

    return this.initPromise;
  }

  private failAll(err: Error): void {
    if (this.initReject && !this._ready) {
      const rj = this.initReject;
      this.initReject = null;
      this.initResolve = null;
      rj(err);
    }
    if (this.pendingTurn) {
      const turn = this.pendingTurn;
      this.pendingTurn = null;
      clearTimeout(turn.timer);
      if (turn.permDenyTimer) clearTimeout(turn.permDenyTimer);
      turn.reject(err);
    }
  }

  private denyPermissionImmediately(reqId?: string): void {
    if (!this.proc || !this.isAlive()) return;
    try {
      const payload = JSON.stringify({
        event: 'permission_response',
        ...(reqId ? { id: reqId, request_id: reqId } : {}),
        approved: false,
        allow: false,
        decision: 'deny',
      });
      this.proc.stdin.write(payload + '\n', 'utf-8');
    } catch {
      // ignore write errors
    }
    // 若 1.5 秒内进程仍未自行结束拒绝分支，直接终止，绝不挂死 90 秒 (F-08)
    if (this.pendingTurn && !this.pendingTurn.permDenyTimer) {
      this.pendingTurn.permDenyTimer = setTimeout(() => {
        if (this.pendingTurn) {
          const turn = this.pendingTurn;
          this.pendingTurn = null;
          clearTimeout(turn.timer);
          this.dispose();
          turn.reject(new DisallowedToolCallError('permission_request', '权限请求已由宿主自动拒绝（<2s）'));
        }
      }, 1500);
    }
  }

  private handleLine(line: string): void {
    if (!line.startsWith('{')) return;
    let obj: Record<string, unknown>;
    try {
      obj = JSON.parse(line) as Record<string, unknown>;
    } catch {
      return;
    }

    const evt = String(obj.event || '');
    if (evt === 'init') {
      const initObj = (obj.init && typeof obj.init === 'object' ? obj.init : {}) as {
        tools?: unknown[];
      };
      const tools = Array.isArray(initObj.tools)
        ? initObj.tools.map((t) => String(t)).filter(Boolean)
        : [];
      this.exposedTools = tools;
      const policy = evaluateInitToolsPolicy(tools, {
        allowedTools: this.allowedTools,
        disableTerminal: this.disableTerminal,
      });
      this.disallowedExposedTools = policy.disallowed;

      if (!policy.ok && this.enforceStrictToolAllowlist) {
        const err = new DisallowedToolsExposedError(policy.disallowed);
        this.failAll(err);
        this.dispose();
        return;
      }

      const cid = typeof obj.conversation_id === 'string' ? obj.conversation_id : this._conversationId;
      if (cid) this._conversationId = cid;
      this._ready = true;
      if (this.initResolve) {
        const rs = this.initResolve;
        this.initResolve = null;
        this.initReject = null;
        rs(this._conversationId || '');
      }
      return;
    }

    if (evt === 'permission_request' || evt === 'tool_permission_request') {
      const reqId = typeof obj.id === 'string' ? obj.id : typeof obj.request_id === 'string' ? obj.request_id : undefined;
      this.denyPermissionImmediately(reqId);
      return;
    }

    if (evt === 'step_update' && this.pendingTurn) {
      const u = (obj.step_update && typeof obj.step_update === 'object' ? obj.step_update : obj) as {
        state?: string;
        step_type?: string;
        tool_name?: string;
        tool_info?: { name?: string; parameters?: Record<string, unknown> };
      };
      const state = String(u.state || '');
      if (state === 'WAITING' || state === 'WAITING_FOR_USER') {
        this.denyPermissionImmediately();
        return;
      }
      if (u.step_type === 'tool') {
        const toolName = String(u.tool_name || u.tool_info?.name || '').trim();
        const params = u.tool_info?.parameters || null;
        const check = isToolAllowedInChat(toolName, {
          allowedTools: this.allowedTools,
          disableTerminal: this.disableTerminal,
        });
        this.pendingTurn.toolAuditEvents.push({
          tool: toolName,
          state,
          parameters: params,
          blocked: !check.allowed,
          reason: check.reason,
        });

        if (!check.allowed) {
          const turn = this.pendingTurn;
          this.pendingTurn = null;
          clearTimeout(turn.timer);
          if (turn.permDenyTimer) clearTimeout(turn.permDenyTimer);
          this.dispose();
          turn.reject(new DisallowedToolCallError(toolName, check.reason || '禁止调用'));
          return;
        }

        // 记录本轮写文件工具明确改动的文件路径 (F-02 / F-08)
        if (WRITE_TOOL_NAMES.has(toolName.toLowerCase()) && params) {
          const rawPath =
            params.Path ??
            params.path ??
            params.TargetFile ??
            params.target_file ??
            params.file_path ??
            params.filename;
          const mapped = mapToolPathToHostSandbox(rawPath, this.sandboxDir, this.isolatedWorkspaceMount);
          if (mapped) {
            this.pendingTurn.modifiedFilePaths.add(mapped);
          }
        }
      }
      return;
    }

    if (evt === 'result') {
      const turn = this.pendingTurn;
      if (!turn) return;
      this.pendingTurn = null;
      clearTimeout(turn.timer);
      if (turn.permDenyTimer) clearTimeout(turn.permDenyTimer);

      const resObj = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as {
        conversation_id?: string;
        status?: string;
        response?: string;
        error?: string;
        duration_seconds?: number;
        usage?: AgyUsage;
      };

      const errText = String(resObj.error || '');
      const respText = String(resObj.response || '').trim();
      const combined = `${errText}\n${this.stderrBuf}\n${respText}`;
      const status = String(resObj.status || 'SUCCESS');

      if (status !== 'SUCCESS' || errText) {
        if (QUOTA_EXHAUSTED_RE.test(combined)) {
          turn.reject(new QuotaExhaustedError(`agy 账户额度已用尽: ${combined.slice(0, 400)}`));
          return;
        }
        if (CONTEXT_LIMIT_RE.test(combined)) {
          turn.reject(new ContextLimitError(`agy 上下文已满: ${combined.slice(0, 400)}`));
          return;
        }
        turn.reject(new Error(`agy 热会话返回异常 (${status}): ${(errText || respText || this.stderrBuf).slice(0, 400)}`));
        return;
      }

      if (resObj.conversation_id) {
        this._conversationId = resObj.conversation_id;
      }

      const rawUsage = resObj.usage || {};
      const curOut = rawUsage.output_tokens ?? 0;
      const deltaOut = curOut >= this.prevOutputTokens ? curOut - this.prevOutputTokens : curOut;
      this.prevOutputTokens = curOut;
      const curInput = rawUsage.input_tokens ?? 0;

      const permMatch = combined.match(PERMISSION_WALL_RE);
      this.stderrBuf = '';

      turn.resolve({
        conversationId: this._conversationId || resObj.conversation_id || '',
        status,
        response: respText,
        durationSeconds: (Date.now() - turn.startedAt) / 1000,
        usage: {
          input_tokens: curInput,
          output_tokens: deltaOut,
          thinking_tokens: rawUsage.thinking_tokens,
          cache_read_tokens: rawUsage.cache_read_tokens,
          total_tokens: curInput + deltaOut,
        },
        permissionWallNotice: permMatch ? permMatch[0] : undefined,
        hotMounted: true,
        exposedTools: [...this.exposedTools],
        disallowedExposedTools: [...this.disallowedExposedTools],
        toolAuditEvents: turn.toolAuditEvents,
        modifiedFilePaths: Array.from(turn.modifiedFilePaths),
      });
    }
  }

  async sendTurn(prompt: string, timeoutSeconds = 90): Promise<AgyPromptResult> {
    // 每轮执行前再次清洗沙箱内的符号链接 / 非普通文件 (F-01)
    sanitizeSandboxTree(this.sandboxDir, { removeUnsafe: true });

    if (!this._ready) {
      await this.start();
    }
    if (!this.isAlive() || !this.proc) {
      throw new Error('agy 热进程已断开');
    }
    if (this.pendingTurn) {
      throw new Error('agy 热进程当前正忙');
    }

    const safePrompt = sanitizePrompt(prompt);
    const payload = JSON.stringify({
      event: 'user',
      message: {
        role: 'user',
        content: safePrompt,
      },
    });

    this._turnsSent += 1;
    const timeoutMs = Math.max(15, timeoutSeconds + 20) * 1000;

    return new Promise<AgyPromptResult>((resolve, reject) => {
      const timer = setTimeout(() => {
        if (this.pendingTurn) {
          this.pendingTurn = null;
          this.dispose();
          reject(new Error(`agy 热会话调用超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      this.pendingTurn = {
        startedAt: Date.now(),
        timer,
        resolve,
        reject,
        toolAuditEvents: [],
        modifiedFilePaths: new Set<string>(),
      };

      try {
        this.proc!.stdin.write(payload + '\n', 'utf-8');
      } catch (err) {
        this.pendingTurn = null;
        clearTimeout(timer);
        this.dispose();
        reject(new Error(`写入 agy 热进程 stdin 失败: ${(err as Error).message}`));
      }
    });
  }

  dispose(): void {
    this._disposed = true;
    this._ready = false;
    const p = this.proc;
    this.proc = null;
    if (p) {
      try {
        p.stdin.end();
      } catch {
        // ignore
      }
      try {
        if (!p.killed) p.kill('SIGTERM');
        setTimeout(() => {
          try {
            if (!p.killed && p.exitCode === null) p.kill('SIGKILL');
          } catch {
            // ignore
          }
        }, 1500).unref();
      } catch {
        // ignore
      }
    }
    this.failAll(new Error('agy 热进程已关闭'));
  }
}

export class AgyClient {
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private modelsCache: { fetchedAt: number; items: AgyModelInfo[] } | null = null;
  private primarySession: AgyHotSession | null = null;
  private serverRunning = false;
  private usageInFlight: Promise<{
    groups: Array<{
      name: string;
      description?: string;
      buckets: Array<{
        id: string;
        name: string;
        window: string;
        remainingFraction: number;
        resetTime?: string | null;
        description?: string | null;
      }>;
    }>;
    geminiExhausted: boolean;
  }> | null = null;

  constructor(config: ConfigManager, logger: BotLogger) {
    this.config = config;
    this.logger = logger;
  }

  isHotMounted(): boolean {
    return Boolean(this.primarySession?.isReady());
  }

  isSharedServerRunning(): boolean {
    return this.serverRunning;
  }

  private isProcessIsolationActive(): boolean {
    const agy = this.config.getSettings().agy;
    return agy.isolateProcess !== false && detectLinuxMountNamespaceIsolation();
  }

  async ensureSharedServerRunning(): Promise<boolean> {
    const agy = this.config.getSettings().agy;
    // 开启 Linux 命名空间隔离时禁用宿主机共享 server，防止文件工具脱离挂载命名空间 (F-01)
    if (agy.useSharedServer === false || this.isProcessIsolationActive()) {
      this.serverRunning = false;
      return false;
    }
    const sandboxDir = this.ensureSandboxDir();
    try {
      const st = await this.execAgy(['server', 'status'], sandboxDir, 8000);
      if (st.code === 0 && /status:\s*running/i.test(st.stdout)) {
        this.serverRunning = true;
        return true;
      }
      const startRes = await this.execAgy(['server', 'start'], sandboxDir, 15000);
      this.serverRunning =
        startRes.code === 0 || /already running|started/i.test(`${startRes.stdout}\n${startRes.stderr}`);
      if (this.serverRunning) {
        this.logger.info('已启动共享 agy server 后台守护服务');
      }
      return this.serverRunning;
    } catch (err) {
      this.logger.warn(`检查/启动共享 agy server 失败（不影响 stream-json 热挂载）: ${(err as Error).message}`);
      this.serverRunning = false;
      return false;
    }
  }

  async listModels(forceRefresh = false): Promise<AgyModelInfo[]> {
    if (
      !forceRefresh &&
      this.modelsCache &&
      Date.now() - this.modelsCache.fetchedAt < 10 * 60 * 1000
    ) {
      return this.modelsCache.items;
    }
    const sandboxDir = this.ensureSandboxDir();
    const res = await this.execAgy(['models'], sandboxDir, 25000);
    if (res.code !== 0 && !res.stdout.trim()) {
      throw new Error(`agy models 执行失败 (code=${res.code}): ${res.stderr.slice(0, 300)}`);
    }
    const items: AgyModelInfo[] = [];
    for (const rawLine of res.stdout.split(/\r?\n/)) {
      const line = rawLine.trim();
      if (!line || /^fetching/i.test(line)) continue;
      const parts = line.split(/\t+/);
      const id = (parts[0] || '').trim();
      const label = (parts[1] || id).trim();
      if (
        id &&
        /^[a-z0-9._-]+$/i.test(id) &&
        !/orchestrator/i.test(id) &&
        !/orchestrator/i.test(label)
      ) {
        items.push({ id, label });
      }
    }
    if (items.length > 0) {
      this.modelsCache = { fetchedAt: Date.now(), items };
    }
    return items;
  }

  /**
   * 为特定会话（或特定轮次）返回独立隔离的沙箱目录（F-02）。
   * 若未指定 chatId（如拉取 models/usage 等管理命令），返回独立的空系统元数据目录，绝不再复用全局聊天沙箱。
   */
  ensureSandboxDir(chatId?: string, turnId?: string): string {
    if (chatId && chatId.trim()) {
      const dir = ensureIsolatedSandboxDir(this.config.rootDir, chatId.trim(), turnId);
      sanitizeSandboxTree(dir, { removeUnsafe: true });
      return dir;
    }
    const sysDir = path.join(this.config.rootDir, 'data', 'agent-sandboxes', '_system');
    ensureSecureDir(sysDir, 0o700);
    return sysDir;
  }

  ensurePermissionsSettingsFile(): string | null {
    const agy = this.config.getSettings().agy;
    const allow = Array.isArray(agy.allowedMcpTools) ? agy.allowedMcpTools.filter(Boolean) : [];
    const deny = Array.isArray(agy.deniedMcpTools) ? agy.deniedMcpTools.filter(Boolean) : [];
    const filePath = path.join(this.config.rootDir, 'data', 'agy-mcp-permissions.json');
    if (allow.length === 0 && deny.length === 0) {
      if (fs.existsSync(filePath)) {
        try {
          fs.unlinkSync(filePath);
        } catch {
          // ignore
        }
      }
      return null;
    }

    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    const payload = {
      permissions: {
        allow,
        deny,
      },
    };
    fs.writeFileSync(filePath, JSON.stringify(payload, null, 2) + '\n', { encoding: 'utf-8', mode: 0o600 });
    return filePath;
  }

  createHotSession(opts?: {
    chatId?: string;
    sandboxDir?: string;
    conversationId?: string | null;
    overrideModel?: string;
    overrideEffort?: string;
    timeoutSeconds?: number;
  }): AgyHotSession {
    const agy = this.config.getSettings().agy;
    const sandboxDir = opts?.sandboxDir || this.ensureSandboxDir(opts?.chatId);
    const model = opts?.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = opts?.overrideEffort?.trim() || agy.effort || 'low';
    const timeoutSec = opts?.timeoutSeconds ?? agy.printTimeoutSeconds ?? 90;
    const permFile = this.ensurePermissionsSettingsFile();

    return new AgyHotSession({
      rootDir: this.config.rootDir,
      binPath: agy.binPath,
      sandboxDir,
      model,
      effort,
      disableSlashCommands: agy.disableSlashCommands !== false,
      disableTerminal: agy.disableTerminal !== false,
      printTimeoutSeconds: timeoutSec,
      permFile,
      isolateProcess: agy.isolateProcess !== false,
      enforceStrictToolAllowlist: agy.enforceStrictToolAllowlist === true,
      allowedTools: agy.allowedTools,
      resumeConversationId: opts?.conversationId || null,
    });
  }

  async warmupSession(opts?: {
    chatId?: string;
    sandboxDir?: string;
    conversationId?: string | null;
    overrideModel?: string;
    overrideEffort?: string;
  }): Promise<boolean> {
    const agy = this.config.getSettings().agy;
    if (agy.hotMount === false) return false;

    const model = opts?.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = opts?.overrideEffort?.trim() || agy.effort || 'low';
    const targetConvId = opts?.conversationId || null;
    const targetSandbox = opts?.sandboxDir || this.ensureSandboxDir(opts?.chatId);

    if (
      this.primarySession &&
      this.primarySession.isAlive() &&
      this.primarySession.sandboxDir === targetSandbox &&
      this.primarySession.model === model &&
      this.primarySession.effort === effort &&
      ((targetConvId && this.primarySession.conversationId === targetConvId) ||
        (!targetConvId && this.primarySession.turnsSent === 0))
    ) {
      if (!this.primarySession.isReady()) {
        try {
          await this.primarySession.start();
        } catch {
          return false;
        }
      }
      return this.primarySession.isReady();
    }

    this.closeHotSession();
    const session = this.createHotSession({
      chatId: opts?.chatId,
      sandboxDir: targetSandbox,
      conversationId: targetConvId,
      overrideModel: model,
      overrideEffort: effort,
    });
    this.primarySession = session;
    try {
      await session.start();
      return session.isReady();
    } catch (err) {
      if (this.primarySession === session) {
        this.primarySession = null;
      }
      session.dispose();
      this.logger.warn(`agy 热挂载预热失败: ${(err as Error).message}`);
      return false;
    }
  }

  closeHotSession(): void {
    if (this.primarySession) {
      const s = this.primarySession;
      this.primarySession = null;
      s.dispose();
    }
  }

  async runPrompt(options: AgyPromptOptions): Promise<AgyPromptResult> {
    const agy = this.config.getSettings().agy;
    const timeoutSec = options.timeoutSeconds ?? agy.printTimeoutSeconds ?? 90;
    const model = options.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = options.overrideEffort?.trim() || agy.effort || 'low';
    const targetSandbox = options.sandboxDir || this.ensureSandboxDir(options.chatId);

    const useHotMount =
      agy.hotMount !== false && !options.jsonSchema && !options.ephemeral;

    if (useHotMount) {
      const targetConvId = options.conversationId || null;
      const canReuse =
        this.primarySession &&
        this.primarySession.isAlive() &&
        !this.primarySession.isBusy() &&
        this.primarySession.sandboxDir === targetSandbox &&
        this.primarySession.model === model &&
        this.primarySession.effort === effort &&
        ((targetConvId && this.primarySession.conversationId === targetConvId) ||
          (!targetConvId && this.primarySession.turnsSent === 0));

      if (!canReuse) {
        this.closeHotSession();
        this.primarySession = this.createHotSession({
          chatId: options.chatId,
          sandboxDir: targetSandbox,
          conversationId: targetConvId,
          overrideModel: model,
          overrideEffort: effort,
          timeoutSeconds: timeoutSec,
        });
      }

      const active = this.primarySession!;
      try {
        return await active.sendTurn(options.prompt, timeoutSec);
      } catch (err) {
        if (
          err instanceof QuotaExhaustedError ||
          err instanceof ContextLimitError ||
          err instanceof DisallowedToolsExposedError ||
          err instanceof DisallowedToolCallError
        ) {
          throw err;
        }
        if (this.primarySession === active && !active.isAlive()) {
          this.primarySession = null;
        }
        throw err;
      }
    }

    return this.runOneShotPrompt(options, model, effort, timeoutSec, targetSandbox);
  }

  private async runOneShotPrompt(
    options: AgyPromptOptions,
    model: string,
    effort: string,
    timeoutSec: number,
    sandboxDir: string,
  ): Promise<AgyPromptResult> {
    const agy = this.config.getSettings().agy;
    sanitizeSandboxTree(sandboxDir, { removeUnsafe: true });

    const args: string[] = [
      '--sandbox',
      '--model',
      model,
      '--effort',
      effort,
      '--output-format',
      options.jsonSchema ? 'json' : 'stream-json',
    ];

    const permFile = this.ensurePermissionsSettingsFile();
    if (permFile) {
      args.push('--settings', permFile);
    }
    if (agy.disableSlashCommands !== false) {
      args.push('--disable-slash-commands');
    }
    if (timeoutSec > 0) {
      args.push('--print-timeout', `${timeoutSec}s`);
    }
    if (options.conversationId) {
      args.push('--conversation', options.conversationId);
    }
    if (options.jsonSchema) {
      args.push('--json-schema', JSON.stringify(options.jsonSchema));
    }
    args.push('-p', sanitizePrompt(options.prompt));

    if (options.jsonSchema) {
      const raw = await this.execAgy(args, sandboxDir, (timeoutSec + 20) * 1000, {
        isolate: agy.isolateProcess !== false,
      });
      const parsed = this.parseJsonOutput(raw.stdout, raw.stderr, raw.code);
      const responseText = (parsed.response ?? '').trim();
      if (!parsed.conversation_id) {
        throw new Error(`agy 未返回 conversation_id: ${raw.stdout.slice(0, 300)}`);
      }
      const combinedOut = `${raw.stderr}\n${responseText}`;
      const permMatch = combinedOut.match(PERMISSION_WALL_RE);
      return {
        conversationId: parsed.conversation_id,
        status: parsed.status || 'SUCCESS',
        response: responseText,
        durationSeconds: parsed.duration_seconds ?? 0,
        usage: parsed.usage ?? {},
        permissionWallNotice: permMatch ? permMatch[0] : undefined,
        hotMounted: false,
      };
    }

    // 非 schema 的一次性调用使用 stream-json，执行完整 init.tools + step_update 审计与权限自动拒绝
    const spawnSpec = buildAgySpawnCommand({
      binPath: agy.binPath,
      args,
      sandboxDir,
      rootDir: this.config.rootDir,
      isolateProcess: agy.isolateProcess !== false,
    });
    const inheritSilentConhost =
      process.platform === 'win32' && process.env.BOT_SILENT_CONHOST === '1';

    return new Promise<AgyPromptResult>((resolve, reject) => {
      const startedAt = Date.now();
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        shell: false,
        windowsHide: !inheritSilentConhost,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.end();

      let stdoutBuf = '';
      let stderr = '';
      let settled = false;
      let conversationId = options.conversationId || '';
      let exposedTools: string[] = [];
      let disallowedExposedTools: string[] = [];
      const toolAuditEvents: AgyToolAuditEvent[] = [];
      const modifiedFilePaths = new Set<string>();
      const textDeltas: string[] = [];
      let finalResultObj: {
        conversation_id?: string;
        status?: string;
        response?: string;
        error?: string;
        duration_seconds?: number;
        usage?: AgyUsage;
      } | null = null;

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(err);
      };

      const timer = setTimeout(() => {
        finishReject(new Error(`agy 调用超时 (${Math.round((timeoutSec + 20))}s)`));
      }, (timeoutSec + 20) * 1000);

      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');

      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line.startsWith('{')) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          const evt = String(obj.event || '');
          if (evt === 'init') {
            if (typeof obj.conversation_id === 'string') conversationId = obj.conversation_id;
            const initObj = (obj.init && typeof obj.init === 'object' ? obj.init : {}) as { tools?: unknown[] };
            exposedTools = Array.isArray(initObj.tools) ? initObj.tools.map(String) : [];
            const policy = evaluateInitToolsPolicy(exposedTools, {
              allowedTools: agy.allowedTools,
              disableTerminal: agy.disableTerminal !== false,
            });
            disallowedExposedTools = policy.disallowed;
            if (!policy.ok && agy.enforceStrictToolAllowlist === true) {
              finishReject(new DisallowedToolsExposedError(policy.disallowed));
              return;
            }
          } else if (evt === 'permission_request' || evt === 'tool_permission_request') {
            finishReject(new DisallowedToolCallError('permission_request', '一次性调用权限请求自动拒绝'));
            return;
          } else if (evt === 'step_update') {
            const u = (obj.step_update && typeof obj.step_update === 'object' ? obj.step_update : obj) as {
              state?: string;
              step_type?: string;
              tool_name?: string;
              text_delta?: string;
              tool_info?: { name?: string; parameters?: Record<string, unknown> };
            };
            if (u.step_type === 'agent_response' && typeof u.text_delta === 'string') {
              textDeltas.push(u.text_delta);
            } else if (u.step_type === 'tool') {
              const toolName = String(u.tool_name || u.tool_info?.name || '').trim();
              const params = u.tool_info?.parameters || null;
              const check = isToolAllowedInChat(toolName, {
                allowedTools: agy.allowedTools,
                disableTerminal: agy.disableTerminal !== false,
              });
              toolAuditEvents.push({
                tool: toolName,
                state: String(u.state || ''),
                parameters: params,
                blocked: !check.allowed,
                reason: check.reason,
              });
              if (!check.allowed) {
                finishReject(new DisallowedToolCallError(toolName, check.reason || '禁止调用'));
                return;
              }
              if (WRITE_TOOL_NAMES.has(toolName.toLowerCase()) && params) {
                const rawPath =
                  params.Path ??
                  params.path ??
                  params.TargetFile ??
                  params.target_file ??
                  params.file_path ??
                  params.filename;
                const mapped = mapToolPathToHostSandbox(rawPath, sandboxDir, spawnSpec.isolatedWorkspaceMount);
                if (mapped) modifiedFilePaths.add(mapped);
              }
            }
          } else if (evt === 'result') {
            finalResultObj = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as typeof finalResultObj;
            if (finalResultObj?.conversation_id) conversationId = finalResultObj.conversation_id;
          }
        }
      });

      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => finishReject(err));

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);

        const errText = String(finalResultObj?.error || '');
        const responseText = String(finalResultObj?.response ?? textDeltas.join('')).trim();
        const combined = `${errText}\n${stderr}\n${responseText}`;

        if (QUOTA_EXHAUSTED_RE.test(combined) && (code !== 0 || errText)) {
          reject(new QuotaExhaustedError(`agy 账户额度已用尽: ${combined.slice(0, 400)}`));
          return;
        }
        if (CONTEXT_LIMIT_RE.test(combined) && (code !== 0 || errText)) {
          reject(new ContextLimitError(`agy 上下文已满: ${combined.slice(0, 400)}`));
          return;
        }
        if ((code !== 0 && !responseText) || (finalResultObj?.status && finalResultObj.status !== 'SUCCESS')) {
          reject(new Error(`agy 执行失败 (code=${code}): ${(errText || stderr || responseText).slice(0, 400)}`));
          return;
        }

        const permMatch = combined.match(PERMISSION_WALL_RE);
        resolve({
          conversationId,
          status: finalResultObj?.status || 'SUCCESS',
          response: responseText,
          durationSeconds: finalResultObj?.duration_seconds ?? (Date.now() - startedAt) / 1000,
          usage: finalResultObj?.usage ?? {},
          permissionWallNotice: permMatch ? permMatch[0] : undefined,
          hotMounted: false,
          exposedTools,
          disallowedExposedTools,
          toolAuditEvents,
          modifiedFilePaths: Array.from(modifiedFilePaths),
        });
      });
    });
  }

  /**
   * 专为已批准工作台会话运行的双层隔离调用：
   * - 仍彻底禁用原生 run_command / 浏览器 / 宿主 MCP（fail-closed）
   * - 仅在当前隔离命名空间内注入 workbench MCP（workbench_exec），所有命令经宿主 pivot_root + 空网络命名空间执行
   * - 支持 AbortSignal 一键强停与自定义长任务超时
   */
  async runWorkbenchPrompt(options: AgyWorkbenchPromptOptions): Promise<AgyPromptResult> {
    const agy = this.config.getSettings().agy;
    const timeoutSec = Math.max(30, Math.floor(options.timeoutSeconds ?? 300));
    sanitizeSandboxTree(options.workspaceDir, { removeUnsafe: true });

    const bridgePath = path.join(this.config.rootDir, 'dist', 'workbenchMcpBridge.js');
    if (!fs.existsSync(bridgePath)) {
      throw new Error(`未找到编译后的工作台 MCP 桥接脚本 ${bridgePath}，请先执行 npm run build`);
    }

    const sessionPermJson = JSON.stringify({
      permissions: {
        allow: [
          'mcp__workbench__workbench_exec',
          'mcp_workbench_workbench_exec',
          'workbench_exec',
          'workbench:*',
          'read_file',
          'view_file',
          'write_file',
          'write_to_file',
          'edit_file',
          'replace_file_content',
          'multi_replace_file_content',
          'list_dir',
          'find_by_name',
          'grep_search',
          'search_web',
        ],
        deny: [
          'run_command',
          'send_command_input',
          'command_status',
          'browser_subagent',
          'open_browser_url',
          'read_url_content',
          'invoke_subagent',
          'run_workflow',
        ],
      },
    });

    const resolved = normalizeAgyModelAndEffort(options.model, options.effort);
    const args: string[] = [
      '--sandbox',
      '--mode',
      'accept-edits',
      '--model',
      resolved.model,
      '--effort',
      resolved.effort,
      '--settings',
      sessionPermJson,
      '--output-format',
      'stream-json',
    ];
    if (agy.disableSlashCommands !== false) {
      args.push('--disable-slash-commands');
    }
    if (timeoutSec > 0) {
      args.push('--print-timeout', `${timeoutSec}s`);
    }
    if (options.conversationId) {
      args.push('--conversation', options.conversationId);
    }
    args.push('-p', sanitizePrompt(options.prompt));

    const spawnSpec = buildAgySpawnCommand({
      binPath: agy.binPath,
      args,
      sandboxDir: options.workspaceDir,
      rootDir: this.config.rootDir,
      isolateProcess: true,
      workbenchMcpSocketPath: options.mcpSocketPath,
      workbenchMcpBridgePath: bridgePath,
    });

    const inheritSilentConhost =
      process.platform === 'win32' && process.env.BOT_SILENT_CONHOST === '1';

    return new Promise<AgyPromptResult>((resolve, reject) => {
      const startedAt = Date.now();
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        shell: false,
        windowsHide: !inheritSilentConhost,
        stdio: ['pipe', 'pipe', 'pipe'],
      });

      let stdoutBuf = '';
      let stderr = '';
      let settled = false;
      let conversationId = options.conversationId || '';
      let exposedTools: string[] = [];
      const toolAuditEvents: AgyToolAuditEvent[] = [];
      const modifiedFilePaths = new Set<string>();
      const textDeltas: string[] = [];
      let finalResultObj: {
        conversation_id?: string;
        status?: string;
        response?: string;
        error?: string;
        duration_seconds?: number;
        usage?: AgyUsage;
      } | null = null;

      const cleanupListeners = () => {
        clearTimeout(timer);
        if (options.signal) {
          options.signal.removeEventListener('abort', onAbort);
        }
      };

      const finishReject = (err: Error) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        try {
          if (!child.killed) child.kill('SIGKILL');
        } catch {
          // ignore
        }
        reject(err);
      };

      const onAbort = () => {
        finishReject(new Error('工作台任务已被管理员强制中止'));
      };
      if (options.signal) {
        if (options.signal.aborted) {
          onAbort();
          return;
        }
        options.signal.addEventListener('abort', onAbort, { once: true });
      }

      const timer = setTimeout(() => {
        finishReject(new Error(`工作台任务执行超时 (${timeoutSec}s)`));
      }, (timeoutSec + 20) * 1000);

      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');

      child.stdout.on('data', (chunk: string) => {
        stdoutBuf += chunk;
        let idx: number;
        while ((idx = stdoutBuf.indexOf('\n')) >= 0) {
          const line = stdoutBuf.slice(0, idx).trim();
          stdoutBuf = stdoutBuf.slice(idx + 1);
          if (!line.startsWith('{')) continue;
          let obj: Record<string, unknown>;
          try {
            obj = JSON.parse(line) as Record<string, unknown>;
          } catch {
            continue;
          }
          const evt = String(obj.event || '');
          if (evt === 'init') {
            if (typeof obj.conversation_id === 'string') conversationId = obj.conversation_id;
            const initObj = (obj.init && typeof obj.init === 'object' ? obj.init : {}) as { tools?: unknown[] };
            exposedTools = Array.isArray(initObj.tools) ? initObj.tools.map(String) : [];
          } else if (evt === 'permission_request' || evt === 'tool_permission_request') {
            const reqId = typeof obj.id === 'string' ? obj.id : typeof obj.request_id === 'string' ? obj.request_id : undefined;
            const reqTool = String(obj.tool_name || obj.tool || (obj.tool_info as { name?: string } | undefined)?.name || '');
            const reqParams = (obj.parameters || (obj.tool_info as { parameters?: Record<string, unknown> } | undefined)?.parameters || null) as Record<string, unknown> | null;
            const check = isToolAllowedInWorkbench(reqTool, reqParams);
            try {
              const payload = JSON.stringify({
                event: 'permission_response',
                ...(reqId ? { id: reqId, request_id: reqId } : {}),
                approved: check.allowed,
                allow: check.allowed,
                decision: check.allowed ? 'allow' : 'deny',
              });
              child.stdin.write(payload + '\n', 'utf-8');
            } catch {
              // ignore
            }
            if (!check.allowed) {
              finishReject(new DisallowedToolCallError(reqTool || 'permission_request', check.reason || '工作台禁止该工具权限'));
              return;
            }
          } else if (evt === 'step_update') {
            const u = (obj.step_update && typeof obj.step_update === 'object' ? obj.step_update : obj) as {
              state?: string;
              step_type?: string;
              tool_name?: string;
              text_delta?: string;
              tool_info?: { name?: string; parameters?: Record<string, unknown> };
            };
            if (u.step_type === 'agent_response' && typeof u.text_delta === 'string') {
              textDeltas.push(u.text_delta);
            } else if (u.step_type === 'tool') {
              const toolName = String(u.tool_name || u.tool_info?.name || '').trim();
              const params = u.tool_info?.parameters || null;
              const check = isToolAllowedInWorkbench(toolName, params);
              toolAuditEvents.push({
                tool: toolName,
                state: String(u.state || ''),
                parameters: params,
                blocked: !check.allowed,
                reason: check.reason,
              });
              if (!check.allowed) {
                finishReject(new DisallowedToolCallError(toolName, check.reason || '工作台禁止调用该工具'));
                return;
              }
              if (WRITE_TOOL_NAMES.has(toolName.toLowerCase()) && params) {
                const rawPath =
                  params.Path ??
                  params.path ??
                  params.TargetFile ??
                  params.target_file ??
                  params.file_path ??
                  params.filename;
                const mapped = mapToolPathToHostSandbox(rawPath, options.workspaceDir, spawnSpec.isolatedWorkspaceMount);
                if (mapped) modifiedFilePaths.add(mapped);
              }
            }
          } else if (evt === 'result') {
            finalResultObj = (obj.result && typeof obj.result === 'object' ? obj.result : obj) as typeof finalResultObj;
            if (finalResultObj?.conversation_id) conversationId = finalResultObj.conversation_id;
          }
        }
      });

      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => finishReject(err));

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        cleanupListeners();

        const errText = String(finalResultObj?.error || '');
        const responseText = String(finalResultObj?.response ?? textDeltas.join('')).trim();
        const combined = `${errText}\n${stderr}\n${responseText}`;

        if (QUOTA_EXHAUSTED_RE.test(combined) && (code !== 0 || errText)) {
          reject(new QuotaExhaustedError(`工作台 agy 账户额度已用尽: ${combined.slice(0, 400)}`));
          return;
        }
        if (CONTEXT_LIMIT_RE.test(combined) && (code !== 0 || errText)) {
          reject(new ContextLimitError(`工作台 agy 上下文已满: ${combined.slice(0, 400)}`));
          return;
        }
        if ((code !== 0 && !responseText) || (finalResultObj?.status && finalResultObj.status !== 'SUCCESS')) {
          reject(new Error(`工作台执行失败 (code=${code}): ${(errText || stderr || responseText).slice(0, 400)}`));
          return;
        }

        const permMatch = combined.match(PERMISSION_WALL_RE);
        resolve({
          conversationId,
          status: finalResultObj?.status || 'SUCCESS',
          response: responseText,
          durationSeconds: finalResultObj?.duration_seconds ?? (Date.now() - startedAt) / 1000,
          usage: finalResultObj?.usage ?? {},
          permissionWallNotice: permMatch ? permMatch[0] : undefined,
          hotMounted: false,
          exposedTools,
          disallowedExposedTools: [],
          toolAuditEvents,
          modifiedFilePaths: Array.from(modifiedFilePaths),
        });
      });
    });
  }

  async compactConversation(conversationId: string, chatId?: string): Promise<string> {
    this.closeHotSession();
    const sandboxDir = this.ensureSandboxDir(chatId);
    const args = ['conversations', 'compact', '--yes', conversationId];
    const res = await this.execAgy(args, sandboxDir, 60000);
    if (res.code !== 0) {
      throw new Error(`agy conversations compact 失败 (code=${res.code}): ${(res.stderr || res.stdout).slice(0, 400)}`);
    }
    return (res.stdout || res.stderr).trim();
  }

  async getAccountUsage(exhaustedThreshold = 0.001): Promise<{
    groups: Array<{
      name: string;
      description?: string;
      buckets: Array<{
        id: string;
        name: string;
        window: string;
        remainingFraction: number;
        resetTime?: string | null;
        description?: string | null;
      }>;
    }>;
    geminiExhausted: boolean;
  }> {
    if (this.usageInFlight) {
      return this.usageInFlight;
    }
    const task = (async () => {
      const sandboxDir = this.ensureSandboxDir();
      const res = await this.execAgy(['usage', '--json'], sandboxDir, 20000);
      if (res.code !== 0) {
        throw new Error(`agy usage 失败 (code=${res.code}): ${(res.stderr || res.stdout).slice(0, 300)}`);
      }
      const parsed = this.parseJsonOutput(res.stdout, res.stderr, res.code) as {
        command?: {
          data?: {
            groups?: Array<{
              name: string;
              description?: string;
              buckets?: Array<{
                id: string;
                name: string;
                window: string;
                remaining_fraction?: number;
                reset_time?: string | null;
                description?: string | null;
              }>;
            }>;
          };
        };
      };

      const rawGroups = parsed.command?.data?.groups ?? [];
      const groups = rawGroups.map((g) => ({
        name: g.name,
        description: g.description,
        buckets: (g.buckets ?? []).map((b) => ({
          id: b.id,
          name: b.name,
          window: b.window,
          remainingFraction: typeof b.remaining_fraction === 'number' ? b.remaining_fraction : 1,
          resetTime: b.reset_time ?? null,
          description: b.description ?? null,
        })),
      }));

      const geminiGroup = groups.find((g) => /gemini/i.test(g.name));
      const geminiExhausted = Boolean(
        geminiGroup?.buckets.some((b) => b.remainingFraction <= exhaustedThreshold),
      );

      return { groups, geminiExhausted };
    })();

    this.usageInFlight = task;
    try {
      return await task;
    } finally {
      if (this.usageInFlight === task) {
        this.usageInFlight = null;
      }
    }
  }

  private execAgy(
    args: string[],
    cwd: string,
    timeoutMs: number,
    opts?: { isolate?: boolean },
  ): Promise<{ code: number | null; stdout: string; stderr: string }> {
    const agy = this.config.getSettings().agy;
    const spawnSpec = buildAgySpawnCommand({
      binPath: agy.binPath,
      args,
      sandboxDir: cwd,
      rootDir: this.config.rootDir,
      isolateProcess: opts?.isolate === true,
    });
    const inheritSilentConhost =
      process.platform === 'win32' && process.env.BOT_SILENT_CONHOST === '1';
    return new Promise((resolve, reject) => {
      const child = spawn(spawnSpec.command, spawnSpec.args, {
        cwd: spawnSpec.cwd,
        env: spawnSpec.env,
        shell: false,
        windowsHide: !inheritSilentConhost,
        stdio: ['pipe', 'pipe', 'pipe'],
      });
      child.stdin.end();

      let stdout = '';
      let stderr = '';
      let settled = false;

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          child.kill('SIGTERM');
          reject(new Error(`agy 调用超时 (${Math.round(timeoutMs / 1000)}s)`));
        }
      }, timeoutMs);

      child.stdout.setEncoding('utf-8');
      child.stderr.setEncoding('utf-8');
      child.stdout.on('data', (chunk: string) => {
        stdout += chunk;
      });
      child.stderr.on('data', (chunk: string) => {
        stderr += chunk;
      });

      child.on('error', (err) => {
        if (!settled) {
          settled = true;
          clearTimeout(timer);
          reject(err);
        }
      });

      child.on('close', (code) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve({ code, stdout, stderr });
      });
    });
  }

  private parseJsonOutput(
    stdout: string,
    stderr: string,
    code: number | null,
  ): {
    conversation_id?: string;
    status?: string;
    response?: string;
    duration_seconds?: number;
    usage?: AgyUsage;
    error?: string;
  } {
    const combined = `${stdout}\n${stderr}`;
    if (QUOTA_EXHAUSTED_RE.test(combined) && code !== 0) {
      throw new QuotaExhaustedError(`agy 账户额度已用尽: ${combined.slice(0, 400)}`);
    }

    if (CONTEXT_LIMIT_RE.test(combined) && code !== 0) {
      throw new ContextLimitError(`agy 上下文已满: ${combined.slice(0, 400)}`);
    }

    const lines = stdout
      .split(/\r?\n/)
      .map((l) => l.trim())
      .filter(Boolean);

    for (let i = lines.length - 1; i >= 0; i--) {
      const line = lines[i];
      if (line.startsWith('{') && line.endsWith('}')) {
        try {
          const obj = JSON.parse(line);
          if (obj.error && /context|token/i.test(String(obj.error))) {
            throw new ContextLimitError(String(obj.error));
          }
          if (code !== 0 && obj.status && obj.status !== 'SUCCESS') {
            throw new Error(`agy 返回异常状态 (${obj.status}): ${obj.error || obj.response || stderr}`);
          }
          return obj;
        } catch (err) {
          if (err instanceof ContextLimitError) throw err;
        }
      }
    }

    try {
      const obj = JSON.parse(stdout.trim());
      return obj;
    } catch {
      this.logger.warn(`agy 输出非标准 JSON (code=${code})`, { detail: combined.slice(0, 500) });
      throw new Error(`agy 执行失败 (code=${code}): ${(stderr || stdout).slice(0, 400)}`);
    }
  }
}

export interface FastReplyStageFile {
  srcPath: string;
  relPath: string;
  chatSandboxRoot: string;
}

interface PrewarmedFastSlot {
  session: AgyHotSession;
  slotDir: string;
}

/**
 * 方案 3：全局预热「每槽一次性空沙箱」快反副槽位池（F-01 / F-02 严格隔离 + 0ms 预热）：
 * - 每个预热槽位独立运行在专属空目录 `data/agent-sandboxes/_fast_slots/slot_<随机ID>/` 与独立 unshare 挂载命名空间内；
 * - 某会话触发并发快反时领走一个空槽，如有本轮附件则实时拷贝进该槽（bind-mount 立即可见，0ms 无需重启）；
 * - 单轮结束后将本轮工具修改的文件拷回调用方临时目录，随后立即销毁进程并 `rm -rf` 删除整个槽目录，后台自动补齐新的空槽。
 */
export class AgyFastReplyPool {
  private readonly agy: AgyClient;
  private readonly config: ConfigManager;
  private readonly logger: BotLogger;
  private readonly onStatusChange?: () => void;
  private readonly slotsRootDir: string;
  private idleSlots: PrewarmedFastSlot[] = [];
  private busyCount = 0;
  private disposed = false;

  constructor(
    agy: AgyClient,
    config: ConfigManager,
    logger: BotLogger,
    onStatusChange?: () => void,
  ) {
    this.agy = agy;
    this.config = config;
    this.logger = logger;
    this.onStatusChange = onStatusChange;
    this.slotsRootDir = path.join(config.rootDir, 'data', 'agent-sandboxes', '_fast_slots');
    this.cleanupOrphanedSlotDirs();
  }

  private cleanupOrphanedSlotDirs(): void {
    if (!fs.existsSync(this.slotsRootDir)) return;
    try {
      for (const ent of fs.readdirSync(this.slotsRootDir)) {
        fs.rmSync(path.join(this.slotsRootDir, ent), { recursive: true, force: true });
      }
    } catch {
      // ignore
    }
  }

  private createFreshSlotDir(): string {
    ensureSecureDir(this.slotsRootDir, 0o700);
    const id = `slot_${Date.now()}_${crypto.randomBytes(6).toString('hex')}`;
    const dir = path.join(this.slotsRootDir, id);
    ensureSecureDir(dir, 0o700);
    ensureSecureDir(path.join(dir, 'media'), 0o700);
    return dir;
  }

  private destroySlot(slot: PrewarmedFastSlot): void {
    try {
      slot.session.dispose();
    } catch {
      // ignore
    }
    try {
      fs.rmSync(slot.slotDir, { recursive: true, force: true });
    } catch {
      // ignore
    }
  }

  getTargetSize(): number {
    const s = this.config.getSettings();
    if (s.agy.hotMount === false || s.concurrency?.enabled === false) return 0;
    const raw = Number(s.concurrency?.fastReplyPoolSize ?? 1);
    return Math.max(0, Math.min(4, Number.isFinite(raw) ? Math.floor(raw) : 1));
  }

  getStatus(): { targetSize: number; readyCount: number; busyCount: number } {
    this.pruneDead();
    return {
      targetSize: this.getTargetSize(),
      readyCount: this.idleSlots.filter((s) => s.session.isReady()).length,
      busyCount: this.busyCount,
    };
  }

  private pruneDead(): void {
    const alive: PrewarmedFastSlot[] = [];
    for (const s of this.idleSlots) {
      if (s.session.isAlive()) {
        alive.push(s);
      } else {
        this.destroySlot(s);
      }
    }
    this.idleSlots = alive;
  }

  ensureWarmed(): void {
    if (this.disposed) return;
    this.pruneDead();
    const target = this.getTargetSize();
    const agy = this.config.getSettings().agy;
    const defaultModel = agy.model || 'gemini-helium-low';
    const defaultEffort = agy.effort || 'low';

    // 模型或思考强度变更时，淘汰不匹配的闲置预热槽并删除其目录
    const keep: PrewarmedFastSlot[] = [];
    for (const s of this.idleSlots) {
      if (s.session.model === defaultModel && s.session.effort === defaultEffort) {
        keep.push(s);
      } else {
        this.destroySlot(s);
      }
    }
    this.idleSlots = keep;

    while (this.idleSlots.length > target) {
      const extra = this.idleSlots.pop();
      if (extra) this.destroySlot(extra);
    }

    while (this.idleSlots.length < target) {
      const slotDir = this.createFreshSlotDir();
      const session = this.agy.createHotSession({
        sandboxDir: slotDir,
        conversationId: null,
        overrideModel: defaultModel,
        overrideEffort: defaultEffort,
      });
      const slot: PrewarmedFastSlot = { session, slotDir };
      this.idleSlots.push(slot);
      void session
        .start()
        .then(() => {
          if (!this.disposed) {
            this.onStatusChange?.();
          }
        })
        .catch((err) => {
          this.idleSlots = this.idleSlots.filter((x) => x !== slot);
          this.destroySlot(slot);
          if (!this.disposed) {
            this.logger.warn(`预热一次性隔离快反副槽位失败: ${(err as Error).message}`);
            this.onStatusChange?.();
          }
        });
    }
  }

  async runFastPrompt(opts: {
    prompt: string;
    chatId?: string;
    stageFiles?: FastReplyStageFile[];
    returnModifiedToDir?: string;
    overrideModel?: string;
    overrideEffort?: string;
    timeoutSeconds?: number;
  }): Promise<AgyPromptResult> {
    if (this.disposed) {
      throw new Error('AgyFastReplyPool 已关闭');
    }
    this.pruneDead();
    const agy = this.config.getSettings().agy;
    const model = opts.overrideModel?.trim() || agy.model || 'gemini-helium-low';
    const effort = opts.overrideEffort?.trim() || agy.effort || 'low';
    const timeoutSec = opts.timeoutSeconds ?? agy.printTimeoutSeconds ?? 90;

    // 优先领取一个模型与思考强度完全匹配的已预热空槽
    let slotIdx = this.idleSlots.findIndex(
      (s) => s.session.isReady() && s.session.model === model && s.session.effort === effort,
    );
    if (slotIdx < 0) {
      slotIdx = this.idleSlots.findIndex(
        (s) => s.session.isAlive() && s.session.model === model && s.session.effort === effort,
      );
    }

    let slot: PrewarmedFastSlot;
    if (slotIdx >= 0) {
      slot = this.idleSlots.splice(slotIdx, 1)[0];
    } else {
      const slotDir = this.createFreshSlotDir();
      const session = this.agy.createHotSession({
        sandboxDir: slotDir,
        conversationId: null,
        overrideModel: model,
        overrideEffort: effort,
        timeoutSeconds: timeoutSec,
      });
      slot = { session, slotDir };
    }

    // 后台立即补充新的一次性空槽位
    this.ensureWarmed();
    this.busyCount += 1;
    this.onStatusChange?.();

    try {
      sanitizeSandboxTree(slot.slotDir, { removeUnsafe: true });

      // 仅将当前会话本轮涉及的普通文件复制到该槽目录（bind-mount 内立即可见，绝不创建符号链接）
      if (Array.isArray(opts.stageFiles) && opts.stageFiles.length > 0) {
        for (const f of opts.stageFiles) {
          try {
            const verifiedSrc = assertRegularFileInSandbox(f.chatSandboxRoot, f.srcPath);
            const cleanRel = String(f.relPath || '').replace(/^\/+/, '');
            if (!cleanRel) continue;
            const dst = assertPathInsideRoot(slot.slotDir, cleanRel);
            fs.mkdirSync(path.dirname(dst), { recursive: true });
            fs.copyFileSync(verifiedSrc, dst);
          } catch {
            // ignore invalid or missing staged file
          }
        }
      }

      const res = await slot.session.sendTurn(opts.prompt, timeoutSec);

      // 若调用方需要回传本轮工具修改的文件，先拷贝到调用方的临时目录再销毁槽目录
      if (opts.returnModifiedToDir && Array.isArray(res.modifiedFilePaths) && res.modifiedFilePaths.length > 0) {
        const remapped: string[] = [];
        for (const modPath of res.modifiedFilePaths) {
          try {
            const verifiedMod = assertRegularFileInSandbox(slot.slotDir, modPath);
            const rel = path.relative(slot.slotDir, verifiedMod);
            if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
            const outDst = assertPathInsideRoot(opts.returnModifiedToDir, rel);
            fs.mkdirSync(path.dirname(outDst), { recursive: true });
            fs.copyFileSync(verifiedMod, outDst);
            remapped.push(outDst);
          } catch {
            // ignore non-regular or outside path
          }
        }
        res.modifiedFilePaths = remapped;
      }

      return res;
    } finally {
      this.busyCount = Math.max(0, this.busyCount - 1);
      this.destroySlot(slot);
      this.ensureWarmed();
      this.onStatusChange?.();
    }
  }

  dispose(): void {
    this.disposed = true;
    for (const s of this.idleSlots) {
      this.destroySlot(s);
    }
    this.idleSlots = [];
  }
}

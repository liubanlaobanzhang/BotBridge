import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  chownForSandboxUser,
  detectNonRootSandboxIdentity,
  sanitizeSandboxTree,
} from './securityUtils.js';

export interface WorkbenchExecRequest {
  command: string;
  cwdRel?: string;
  timeoutSeconds?: number;
}

export interface WorkbenchExecOptions {
  workspaceDir: string;
  egressSocketPath?: string | null;
  toolchainVenvPath?: string | null;
  toolchainFontsPath?: string | null;
  commandTimeoutSeconds: number;
  maxMemoryMb: number;
  maxProcesses: number;
  maxSingleFileMb: number;
  maxSandboxMb: number;
  signal?: AbortSignal;
}

export interface WorkbenchExecResult {
  ok: boolean;
  exitCode: number | null;
  timedOut: boolean;
  aborted: boolean;
  killedReason?: string;
  stdout: string;
  stderr: string;
  durationMs: number;
}

const MAX_OUTPUT_CHARS = 120_000;

let cachedFullSandboxSupport: boolean | null = null;

/**
 * 探测当前 Linux 内核是否支持完整的 `unshare -U -r -m -p -n --fork --kill-child=SIGKILL` 硬隔离。
 */
export function detectLinuxHardSandboxSupport(): boolean {
  if (process.platform !== 'linux') return false;
  if (cachedFullSandboxSupport !== null) return cachedFullSandboxSupport;
  try {
    const res = spawnSync(
      'unshare',
      ['-U', '-r', '-m', '-p', '-n', '--fork', '--kill-child=SIGKILL', 'true'],
      {
        stdio: 'ignore',
        timeout: 3000,
      },
    );
    cachedFullSandboxSupport = res.status === 0;
  } catch {
    cachedFullSandboxSupport = false;
  }
  return cachedFullSandboxSupport;
}

/**
 * 递归统计工作区普通文件总字节数（使用 lstat，不跟随符号链接）。
 */
export function computeWorkspaceUsage(dirPath: string): { fileCount: number; totalBytes: number } {
  let fileCount = 0;
  let totalBytes = 0;
  if (!dirPath || !fs.existsSync(dirPath)) return { fileCount, totalBytes };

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
        walk(full);
      } else if (st.isFile()) {
        fileCount += 1;
        totalBytes += st.size || 0;
      }
    }
  };
  walk(dirPath);
  return { fileCount, totalBytes };
}

/**
 * 校验并规范化沙箱内相对子目录（只允许位于 /workspace 内）。
 */
export function resolveSandboxCwdRel(cwdRel?: string): string {
  const raw = String(cwdRel || '').trim();
  if (!raw || raw === '.' || raw === '/workspace') return '/workspace';
  const stripped = raw.startsWith('/workspace/')
    ? raw.slice('/workspace/'.length)
    : raw.replace(/^\/+/, '');
  if (stripped.includes('\0')) {
    throw new Error('工作目录包含非法空字节');
  }
  const normalized = path.posix.normalize(stripped);
  if (normalized === '..' || normalized.startsWith('../') || path.posix.isAbsolute(normalized)) {
    throw new Error(`工作目录越界：禁止访问 /workspace 以外的路径 (${raw})`);
  }
  return normalized === '.' ? '/workspace' : `/workspace/${normalized}`;
}

/**
 * 构造在 `pivot_root` 完成并彻底卸载 `/oldroot` 之后运行的 Python 引导器：
 * - 卸载 /oldroot，物理隔离宿主机全部文件系统
 * - 仅在挂载了 /run/egress.sock 时拉起孤立命名空间内的 lo:18080 -> /run/egress.sock 代理桥接
 * - 设置 RLIMIT_FSIZE / RLIMIT_NPROC / RLIMIT_NOFILE / RLIMIT_CPU
 * - 清空宿主机环境变量，进入 /workspace 执行命令
 */
function buildInnerPythonRunner(): string {
  return `
import ctypes, fcntl, os, resource, signal, socket, struct, subprocess, sys, threading

def detach_oldroot():
    libc = ctypes.CDLL(None, use_errno=True)
    # MNT_DETACH = 2
    rc = libc.umount2(b"/oldroot", 2)
    if rc != 0:
        err = ctypes.get_errno()
        sys.stderr.write(f"[sandbox] umount2(/oldroot) failed errno={err}\\n")
        sys.exit(97)
    try:
        os.rmdir("/oldroot")
    except OSError:
        pass

def start_uds_proxy_bridge(sock_path: str, listen_port: int = 18080):
    # 在独立空网络命名空间中仅激活本沙箱专属的隔离 lo 接口（与宿主机 127.0.0.1 完全隔离）
    s = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    try:
        SIOCGIFFLAGS = 0x8913
        SIOCSIFFLAGS = 0x8914
        IFF_UP = 0x1
        ifreq = struct.pack("16sH14x", b"lo", 0)
        res = fcntl.ioctl(s.fileno(), SIOCGIFFLAGS, ifreq)
        flags = struct.unpack("16sH14x", res)[1]
        fcntl.ioctl(s.fileno(), SIOCSIFFLAGS, struct.pack("16sH14x", b"lo", flags | IFF_UP))
    finally:
        s.close()

    srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
    srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
    srv.bind(("127.0.0.1", listen_port))
    srv.listen(32)

    def pipe_one(src, dst):
        try:
            while True:
                data = src.recv(32768)
                if not data:
                    break
                dst.sendall(data)
        except OSError:
            pass
        finally:
            try:
                dst.shutdown(socket.SHUT_WR)
            except OSError:
                pass

    def handle_client(cli):
        uds = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        try:
            uds.connect(sock_path)
        except OSError:
            cli.close()
            uds.close()
            return
        t1 = threading.Thread(target=pipe_one, args=(cli, uds), daemon=True)
        t2 = threading.Thread(target=pipe_one, args=(uds, cli), daemon=True)
        t1.start(); t2.start()

    def accept_loop():
        while True:
            try:
                cli, _ = srv.accept()
            except OSError:
                break
            threading.Thread(target=handle_client, args=(cli,), daemon=True).start()

    threading.Thread(target=accept_loop, daemon=True).start()

def apply_rlimits(max_fsize_mb: int, max_nproc: int, cpu_sec: int, max_as_mb: int):
    fsize = max(1, max_fsize_mb) * 1024 * 1024
    try:
        resource.setrlimit(resource.RLIMIT_FSIZE, (fsize, fsize))
    except Exception:
        pass
    try:
        resource.setrlimit(resource.RLIMIT_NPROC, (max_nproc, max_nproc))
    except Exception:
        pass
    try:
        resource.setrlimit(resource.RLIMIT_NOFILE, (256, 256))
    except Exception:
        pass
    try:
        resource.setrlimit(resource.RLIMIT_CPU, (cpu_sec, cpu_sec + 5))
    except Exception:
        pass
    try:
        as_bytes = max(2048, max_as_mb) * 1024 * 1024
        resource.setrlimit(resource.RLIMIT_AS, (as_bytes, as_bytes))
    except Exception:
        pass

def main():
    detach_oldroot()
    cmd = sys.argv[1]
    cwd = sys.argv[2]
    max_fsize_mb = int(sys.argv[3])
    max_nproc = int(sys.argv[4])
    cpu_sec = int(sys.argv[5])
    has_net = sys.argv[6] == "1"
    max_as_mb = int(sys.argv[7]) if len(sys.argv) > 7 else 4096

    egress_sock = "/run/egress.sock"
    if has_net and os.path.exists(egress_sock):
        start_uds_proxy_bridge(egress_sock, 18080)

    os.makedirs("/workspace/_tmp/home", exist_ok=True)
    os.makedirs("/tmp", exist_ok=True)
    target_cwd = cwd if os.path.isdir(cwd) else "/workspace"
    os.chdir(target_cwd)

    clean_env = {
        "PATH": "/opt/workbench-venv/bin:/usr/local/bin:/usr/bin:/bin",
        "HOME": "/workspace/_tmp/home",
        "TMPDIR": "/tmp",
        "TEMP": "/tmp",
        "TMP": "/tmp",
        "LANG": "C.UTF-8",
        "LC_ALL": "C.UTF-8",
        "PYTHONNOUSERSITE": "1",
        "PYTHONDONTWRITEBYTECODE": "1",
        "MPLCONFIGDIR": "/tmp/matplotlib",
        "XDG_CONFIG_HOME": "/tmp/xdg-config",
        "XDG_CACHE_HOME": "/tmp/xdg-cache",
    }
    if has_net and os.path.exists(egress_sock):
        clean_env["HTTP_PROXY"] = "http://127.0.0.1:18080"
        clean_env["HTTPS_PROXY"] = "http://127.0.0.1:18080"
        clean_env["http_proxy"] = "http://127.0.0.1:18080"
        clean_env["https_proxy"] = "http://127.0.0.1:18080"
        clean_env["NO_PROXY"] = "localhost,127.0.0.1"
        clean_env["no_proxy"] = "localhost,127.0.0.1"

    def preexec():
        os.setsid()
        apply_rlimits(max_fsize_mb, max_nproc, cpu_sec, max_as_mb)

    proc = subprocess.Popen(
        ["/bin/bash", "-c", cmd],
        cwd=target_cwd,
        env=clean_env,
        preexec_fn=preexec,
    )

    def forward_sig(signum, _frame):
        try:
            os.killpg(proc.pid, signal.SIGKILL)
        except OSError:
            pass
        sys.exit(128 + signum)

    signal.signal(signal.SIGTERM, forward_sig)
    signal.signal(signal.SIGINT, forward_sig)

    rc = proc.wait()
    sys.exit(rc)

if __name__ == "__main__":
    main()
`.trim();
}

/**
 * 遍历 /proc 收集某根 PID 的全部子孙进程 PID（用于超时/强停后的兜底彻底清理，R-04）。
 */
export function collectDescendantPidsFromProc(rootPid: number): number[] {
  if (process.platform !== 'linux' || !rootPid) return [];
  try {
    const entries = fs.readdirSync('/proc');
    const childrenMap = new Map<number, number[]>();
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, 'utf-8');
        const ppidMatch = status.match(/^PPid:\s+(\d+)/m);
        if (ppidMatch) {
          const ppid = Number(ppidMatch[1]);
          const list = childrenMap.get(ppid) || [];
          list.push(pid);
          childrenMap.set(ppid, list);
        }
      } catch {
        // exited
      }
    }
    const descendants: number[] = [];
    const queue = [...(childrenMap.get(rootPid) || [])];
    const visited = new Set<number>([rootPid]);
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      descendants.push(cur);
      const kids = childrenMap.get(cur);
      if (kids) queue.push(...kids);
    }
    return descendants;
  } catch {
    return [];
  }
}

function killProcessTree(rootPid: number | undefined, trackedPids: Set<number>): void {
  if (!rootPid && trackedPids.size === 0) return;
  if (rootPid) {
    for (const p of collectDescendantPidsFromProc(rootPid)) {
      trackedPids.add(p);
    }
  }
  // 逆序先杀子孙再杀根进程
  const list = Array.from(trackedPids).reverse();
  for (const pid of list) {
    try {
      process.kill(pid, 'SIGKILL');
    } catch {
      // ignore ESRCH
    }
  }
  if (rootPid) {
    try {
      process.kill(rootPid, 'SIGKILL');
    } catch {
      // ignore ESRCH
    }
  }
}

/**
 * 统计某 PID 及其全部子孙进程的常驻内存总和（Linux /proc/<pid>/status VmRSS，单位 MB）。
 */
function readProcessTreeRssMb(rootPid: number): number {
  if (process.platform !== 'linux' || !rootPid) return 0;
  try {
    const entries = fs.readdirSync('/proc');
    const childrenMap = new Map<number, number[]>();
    const rssKbMap = new Map<number, number>();
    for (const name of entries) {
      if (!/^\d+$/.test(name)) continue;
      const pid = Number(name);
      try {
        const status = fs.readFileSync(`/proc/${pid}/status`, 'utf-8');
        const ppidMatch = status.match(/^PPid:\s+(\d+)/m);
        const rssMatch = status.match(/^VmRSS:\s+(\d+)\s+kB/m);
        if (ppidMatch) {
          const ppid = Number(ppidMatch[1]);
          const list = childrenMap.get(ppid) || [];
          list.push(pid);
          childrenMap.set(ppid, list);
        }
        if (rssMatch) {
          rssKbMap.set(pid, Number(rssMatch[1]));
        }
      } catch {
        // process exited
      }
    }
    let totalKb = 0;
    const queue = [rootPid];
    const visited = new Set<number>();
    while (queue.length > 0) {
      const cur = queue.shift()!;
      if (visited.has(cur)) continue;
      visited.add(cur);
      totalKb += rssKbMap.get(cur) || 0;
      const kids = childrenMap.get(cur);
      if (kids) queue.push(...kids);
    }
    return totalKb / 1024;
  } catch {
    return 0;
  }
}

/**
 * 在内核级硬沙箱内执行单条工作台命令：
 * - Fail-closed：非 Linux 或内核不支持完整命名空间时直接拒绝执行，绝不回退到宿主机无隔离执行！
 * - 每次命令使用全新 unshare(-U -r -m -p -n --fork) + pivot_root + 彻底卸载 /oldroot
 * - 物理隔绝宿主机文件系统、.gemini 凭据、项目代码、wx-data 与宿主机 127.0.0.1/内网
 * - 按需只读挂载 NAS 持久化办公工具链（平时零常驻）
 * - 强制超时、RSS 内存看门狗、单文件/工作区总容量与进程数护栏
 */
export async function executeInWorkbenchSandbox(
  req: WorkbenchExecRequest,
  opts: WorkbenchExecOptions,
): Promise<WorkbenchExecResult> {
  const startedAt = Date.now();
  const cmd = String(req.command || '').trim();
  if (!cmd) {
    return {
      ok: false,
      exitCode: -1,
      timedOut: false,
      aborted: false,
      killedReason: '命令不能为空',
      stdout: '',
      stderr: '命令不能为空',
      durationMs: 0,
    };
  }

  if (!detectLinuxHardSandboxSupport()) {
    return {
      ok: false,
      exitCode: -1,
      timedOut: false,
      aborted: false,
      killedReason: '当前宿主环境不支持 Linux 内核命名空间硬沙箱（fail-closed，严禁在无隔离宿主中执行命令）',
      stdout: '',
      stderr: '当前宿主环境不支持 Linux 内核命名空间硬沙箱（unshare -U -r -m -p -n），已拒绝执行。',
      durationMs: 0,
    };
  }

  fs.mkdirSync(opts.workspaceDir, { recursive: true, mode: 0o700 });
  sanitizeSandboxTree(opts.workspaceDir, { removeUnsafe: true });

  const preUsage = computeWorkspaceUsage(opts.workspaceDir);
  const maxSandboxBytes = Math.max(32, opts.maxSandboxMb) * 1024 * 1024;
  if (preUsage.totalBytes > maxSandboxBytes) {
    const usedMb = (preUsage.totalBytes / (1024 * 1024)).toFixed(1);
    return {
      ok: false,
      exitCode: -1,
      timedOut: false,
      aborted: false,
      killedReason: `工作区已超容量上限 (${usedMb}MB / ${opts.maxSandboxMb}MB)`,
      stdout: '',
      stderr: `工作区已超过容量上限 (${usedMb}MB / ${opts.maxSandboxMb}MB)，请先清理临时文件。`,
      durationMs: 0,
    };
  }

  let sandboxCwd: string;
  try {
    sandboxCwd = resolveSandboxCwdRel(req.cwdRel);
  } catch (err) {
    return {
      ok: false,
      exitCode: -1,
      timedOut: false,
      aborted: false,
      killedReason: (err as Error).message,
      stdout: '',
      stderr: (err as Error).message,
      durationMs: 0,
    };
  }

  const effectiveTimeoutSec = Math.min(
    opts.commandTimeoutSeconds,
    Math.max(5, Math.floor(req.timeoutSeconds ?? opts.commandTimeoutSeconds)),
  );
  const maxAsMb = Math.max(4096, opts.maxMemoryMb * 4);
  const hasNet = Boolean(opts.egressSocketPath && fs.existsSync(opts.egressSocketPath));
  const innerPy = buildInnerPythonRunner();
  const nonRoot = detectNonRootSandboxIdentity();
  if (nonRoot) {
    chownForSandboxUser(opts.workspaceDir, true);
  }

  const jailSetupScript = [
    'set -euo pipefail',
    'WORKSPACE="$1"; shift',
    'EGRESS_SOCK="$1"; shift',
    'VENV_PATH="$1"; shift',
    'FONTS_PATH="$1"; shift',
    'INNER_PY="$1"; shift',
    'CMD_TEXT="$1"; shift',
    'CWD_IN="$1"; shift',
    'MAX_FSIZE_MB="$1"; shift',
    'MAX_NPROC="$1"; shift',
    'CPU_SEC="$1"; shift',
    'HAS_NET="$1"; shift',
    'MAX_AS_MB="$1"; shift',
    'JAIL="/mnt"',
    'mount -n --make-rprivate /',
    'mount -n -t tmpfs -o size=32m tmpfs "$JAIL"',
    'mkdir -p "$JAIL"/{bin,lib,lib64,usr,etc,etc/ssl,tmp,dev,run,opt,workspace,oldroot}',
    'mount -n --bind /usr "$JAIL/usr" && mount -n -o remount,bind,ro "$JAIL/usr"',
    'if [ -d /usr/local ]; then mount -n --bind /usr/local "$JAIL/usr/local" 2>/dev/null || true; mount -n -o remount,bind,ro "$JAIL/usr/local" 2>/dev/null || true; fi',
    'if [ -L /lib ]; then rmdir "$JAIL/lib" && ln -s usr/lib "$JAIL/lib"; elif [ -d /lib ]; then mount -n --bind /lib "$JAIL/lib" && mount -n -o remount,bind,ro "$JAIL/lib"; fi',
    'if [ -L /lib64 ]; then rmdir "$JAIL/lib64" && ln -s usr/lib64 "$JAIL/lib64"; elif [ -d /lib64 ]; then mount -n --bind /lib64 "$JAIL/lib64" && mount -n -o remount,bind,ro "$JAIL/lib64"; fi',
    'if [ -L /bin ]; then rmdir "$JAIL/bin" && ln -s usr/bin "$JAIL/bin"; elif [ -d /bin ]; then mount -n --bind /bin "$JAIL/bin" && mount -n -o remount,bind,ro "$JAIL/bin"; fi',
    // 极简只读 /etc（绝不挂载宿主机 /etc 全目录）
    'printf "127.0.0.1 localhost\\n::1 localhost\\n" > "$JAIL/etc/hosts"',
    'printf "root:x:0:0:sandbox:/workspace:/bin/bash\\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\\n" > "$JAIL/etc/passwd"',
    'printf "root:x:0:\\nnogroup:x:65534:\\n" > "$JAIL/etc/group"',
    'if [ -d /etc/ssl/certs ]; then mkdir -p "$JAIL/etc/ssl/certs" && mount -n --bind /etc/ssl/certs "$JAIL/etc/ssl/certs" && mount -n -o remount,bind,ro "$JAIL/etc/ssl/certs"; fi',
    'if [ -d /etc/fonts ]; then mkdir -p "$JAIL/etc/fonts" && mount -n --bind /etc/fonts "$JAIL/etc/fonts" && mount -n -o remount,bind,ro "$JAIL/etc/fonts"; fi',
    'if [ -f /etc/mime.types ]; then touch "$JAIL/etc/mime.types" && mount -n --bind /etc/mime.types "$JAIL/etc/mime.types" && mount -n -o remount,bind,ro "$JAIL/etc/mime.types"; fi',
    'if [ -f /etc/localtime ]; then touch "$JAIL/etc/localtime" && mount -n --bind /etc/localtime "$JAIL/etc/localtime" && mount -n -o remount,bind,ro "$JAIL/etc/localtime"; fi',
    // 按需只读挂载 NAS 持久化办公工具链与中文字体
    'if [ -n "$VENV_PATH" ] && [ -d "$VENV_PATH" ]; then mkdir -p "$JAIL/opt/workbench-venv" && mount -n --bind "$VENV_PATH" "$JAIL/opt/workbench-venv" && mount -n -o remount,bind,ro "$JAIL/opt/workbench-venv"; fi',
    'if [ -n "$FONTS_PATH" ] && [ -d "$FONTS_PATH" ]; then mkdir -p "$JAIL/opt/workbench-fonts" && mount -n --bind "$FONTS_PATH" "$JAIL/opt/workbench-fonts" && mount -n -o remount,bind,ro "$JAIL/opt/workbench-fonts"; fi',
    // 最小设备节点
    'for d in null zero urandom random; do touch "$JAIL/dev/$d" && mount -n --bind "/dev/$d" "$JAIL/dev/$d"; done',
    // 瞬时内存 /tmp 与本私聊专属可写 /workspace
    'mount -n -t tmpfs -o size=256m tmpfs "$JAIL/tmp"',
    'mount -n --bind "$WORKSPACE" "$JAIL/workspace"',
    // 仅在管理员批准受控外网时挂载本会话 UDS 代理套接字
    'if [ "$HAS_NET" = "1" ] && [ -n "$EGRESS_SOCK" ] && [ -S "$EGRESS_SOCK" ]; then touch "$JAIL/run/egress.sock" && mount -n --bind "$EGRESS_SOCK" "$JAIL/run/egress.sock"; fi',
    // 写入极简内层引导脚本到只读 /opt/wb_runner.py
    'printf "%s" "$INNER_PY" > "$JAIL/opt/wb_runner.py"',
    'chmod 0555 "$JAIL/opt/wb_runner.py"',
    // 切换根目录：pivot_root 后原宿主机根目录将被 python 内层彻底 umount2 + rmdir 卸载
    'cd "$JAIL"',
    'pivot_root . oldroot',
    'cd /',
    'exec /usr/bin/python3 /opt/wb_runner.py "$CMD_TEXT" "$CWD_IN" "$MAX_FSIZE_MB" "$MAX_NPROC" "$CPU_SEC" "$HAS_NET" "$MAX_AS_MB"',
  ].join('\n');

  const unshareArgs = [
    '-U',
    '-r',
    '-m',
    '-p',
    '-n',
    '--fork',
    '--kill-child=SIGKILL',
    '/bin/bash',
    '--norc',
    '--noprofile',
    '-c',
    jailSetupScript,
    '--',
    opts.workspaceDir,
    hasNet ? String(opts.egressSocketPath) : '',
    opts.toolchainVenvPath || '',
    opts.toolchainFontsPath || '',
    innerPy,
    cmd,
    sandboxCwd,
    String(opts.maxSingleFileMb),
    String(opts.maxProcesses),
    String(effectiveTimeoutSec + 5),
    hasNet ? '1' : '0',
    String(maxAsMb),
  ];

  const spawnCmd = nonRoot ? 'setpriv' : 'unshare';
  const spawnArgs = nonRoot
    ? [`--reuid=${nonRoot.uid}`, `--regid=${nonRoot.gid}`, '--clear-groups', 'unshare', ...unshareArgs]
    : unshareArgs;

  return new Promise<WorkbenchExecResult>((resolve) => {
    const child = spawn(spawnCmd, spawnArgs, {
      shell: false,
      env: { PATH: '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin' },
      stdio: ['ignore', 'pipe', 'pipe'],
    });

    let stdout = '';
    let stderr = '';
    let settled = false;
    let timedOut = false;
    let aborted = false;
    let killedReason: string | undefined;
    const trackedDescendants = new Set<number>();

    const killChild = (reason: string, flags?: { timedOut?: boolean; aborted?: boolean }) => {
      if (killedReason) return;
      killedReason = reason;
      if (flags?.timedOut) timedOut = true;
      if (flags?.aborted) aborted = true;
      killProcessTree(child.pid, trackedDescendants);
    };

    const timer = setTimeout(() => {
      killChild(`命令执行超时 (${effectiveTimeoutSec}s)`, { timedOut: true });
    }, effectiveTimeoutSec * 1000);

    // RSS 内存看门狗（每 400ms 巡检整棵沙箱进程树并记录子孙 PID；直到 finalize 清除前持续监控）
    const rssMonitor = setInterval(() => {
      if (!child.pid) return;
      for (const p of collectDescendantPidsFromProc(child.pid)) {
        trackedDescendants.add(p);
      }
      if (killedReason) {
        killProcessTree(child.pid, trackedDescendants);
        return;
      }
      const rssMb = readProcessTreeRssMb(child.pid);
      if (rssMb > opts.maxMemoryMb) {
        killChild(`沙箱内存超限 (${rssMb.toFixed(0)}MB > ${opts.maxMemoryMb}MB)`);
      }
    }, 400);

    const onAbort = () => {
      killChild('管理员在控制台强制中止了工作台任务', { aborted: true });
    };
    if (opts.signal) {
      if (opts.signal.aborted) {
        onAbort();
      } else {
        opts.signal.addEventListener('abort', onAbort, { once: true });
      }
    }

    child.stdout.setEncoding('utf-8');
    child.stderr.setEncoding('utf-8');
    child.stdout.on('data', (chunk: string) => {
      if (stdout.length < MAX_OUTPUT_CHARS) {
        stdout += chunk.slice(0, MAX_OUTPUT_CHARS - stdout.length);
      }
    });
    child.stderr.on('data', (chunk: string) => {
      if (stderr.length < MAX_OUTPUT_CHARS) {
        stderr += chunk.slice(0, MAX_OUTPUT_CHARS - stderr.length);
      }
    });

    const finalize = (exitCode: number | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(rssMonitor);
      if (opts.signal) {
        opts.signal.removeEventListener('abort', onAbort);
      }
      // 兜底确保整棵子孙进程树已彻底退出后再清洗工作区（R-04）
      killProcessTree(child.pid, trackedDescendants);
      // 命令结束后立刻二次清洗工作区中的符号链接/FIFO/设备节点，并检查总容量
      try {
        const cleaned = sanitizeSandboxTree(opts.workspaceDir, { removeUnsafe: true });
        if (cleaned.rejected.length > 0) {
          stderr += `\n[sandbox-guard] 已拦截并清除沙箱内不安全特殊文件/符号链接: ${cleaned.rejected.join(', ')}`;
        }
      } catch {
        // ignore
      }
      const postUsage = computeWorkspaceUsage(opts.workspaceDir);
      if (postUsage.totalBytes > maxSandboxBytes) {
        stderr += `\n[sandbox-guard] 警告：当前工作区占用 ${(postUsage.totalBytes / (1024 * 1024)).toFixed(1)}MB 已超出上限 ${opts.maxSandboxMb}MB`;
      }

      resolve({
        ok: exitCode === 0 && !timedOut && !aborted && !killedReason,
        exitCode,
        timedOut,
        aborted,
        killedReason,
        stdout: stdout.trimEnd(),
        stderr: killedReason && !stderr.includes(killedReason)
          ? `${stderr}${stderr ? '\n' : ''}[sandbox] ${killedReason}`.trimEnd()
          : stderr.trimEnd(),
        durationMs: Date.now() - startedAt,
      });
    };

    child.on('error', (err) => {
      stderr += `\n启动沙箱进程失败: ${err.message}`;
      finalize(-1);
    });

    child.on('close', (code) => {
      finalize(code);
    });
  });
}

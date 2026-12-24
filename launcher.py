#!/usr/bin/env python3
"""
Gemini 微信群聊互动机器人 · Python 静默后台启动器

用法:
  python launcher.py start [--open] [--build]   后台静默启动（无黑框）
  python launcher.py stop                       停止后台进程
  python launcher.py restart [--open] [--build] 重启后台进程
  python launcher.py status                     查看运行状态与 Web UI 连通性
  python launcher.py open                       在浏览器打开 Web UI 仪表盘
  python launcher.py logs [-n 50]               查看最近后台日志
"""

from __future__ import annotations

import argparse
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.error
import urllib.request
import webbrowser
from pathlib import Path

ROOT_DIR = Path(__file__).resolve().parent
DATA_DIR = ROOT_DIR / "data"
PID_FILE = DATA_DIR / "bot.pid"
LOG_FILE = DATA_DIR / "bot.log"
SETTINGS_FILE = ROOT_DIR / "settings.json"
DIST_ENTRY = ROOT_DIR / "dist" / "index.js"
DIST_WORKER = ROOT_DIR / "dist" / "chatWorker.js"
DIST_DECISION_WORKER = ROOT_DIR / "dist" / "decisionWorker.js"

IS_WINDOWS = os.name == "nt"
CREATE_NO_WINDOW = 0x08000000
CREATE_NEW_PROCESS_GROUP = 0x00000200


def win_hidden_startupinfo():
    if not IS_WINDOWS:
        return None
    si = subprocess.STARTUPINFO()
    si.dwFlags |= subprocess.STARTF_USESHOWWINDOW
    si.wShowWindow = 0  # SW_HIDE
    return si


def get_webui_url() -> str:
    host = "127.0.0.1"
    port = 3721
    if SETTINGS_FILE.exists():
        try:
            data = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
            webui = data.get("webUi", {})
            host = webui.get("host") or host
            port = int(webui.get("port") or port)
        except Exception:
            pass
    display_host = "127.0.0.1" if host in ("0.0.0.0", "::") else host
    return f"http://{display_host}:{port}"


def read_pid() -> int | None:
    if not PID_FILE.exists():
        return None
    try:
        return int(PID_FILE.read_text(encoding="utf-8").strip())
    except Exception:
        return None


def is_pid_running(pid: int | None) -> bool:
    if not pid or pid <= 0:
        return False
    if IS_WINDOWS:
        try:
            out = subprocess.check_output(
                ["tasklist", "/FI", f"PID eq {pid}", "/NH"],
                creationflags=CREATE_NO_WINDOW,
                startupinfo=win_hidden_startupinfo(),
                stderr=subprocess.DEVNULL,
                text=True,
                encoding="utf-8",
                errors="ignore",
            )
            return str(pid) in out and "No tasks" not in out and "没有运行的任务" not in out
        except Exception:
            return False
    else:
        try:
            os.kill(pid, 0)
            return True
        except OSError:
            return False


def probe_webui(timeout: float = 2.0) -> dict | None:
    url = f"{get_webui_url()}/api/snapshot"
    try:
        with urllib.request.urlopen(url, timeout=timeout) as resp:
            if resp.status == 200:
                return json.loads(resp.read().decode("utf-8"))
    except Exception:
        return None
    return None


def ensure_wx_daemon() -> bool:
    wx_bin = r"D:\Program Files\AgentWechat\wx.exe"
    server_url = "http://127.0.0.1:6175"
    if SETTINGS_FILE.exists():
        try:
            data = json.loads(SETTINGS_FILE.read_text(encoding="utf-8"))
            wx_cfg = data.get("wx", {})
            wx_bin = wx_cfg.get("binPath") or wx_bin
            server_url = wx_cfg.get("serverUrl") or server_url
        except Exception:
            pass

    listen_addr = "127.0.0.1:6175"
    try:
        from urllib.parse import urlparse

        parsed = urlparse(server_url)
        host = (parsed.hostname or "127.0.0.1").lower()
        if host not in ("127.0.0.1", "localhost", "::1"):
            return True
        listen_addr = f"{'127.0.0.1' if host == 'localhost' else host}:{parsed.port or 6175}"
    except Exception:
        pass

    run_kwargs: dict = {
        "stdout": subprocess.DEVNULL,
        "stderr": subprocess.DEVNULL,
    }
    if IS_WINDOWS:
        run_kwargs["creationflags"] = CREATE_NO_WINDOW
        run_kwargs["startupinfo"] = win_hidden_startupinfo()

    def check_wx_ready() -> bool:
        try:
            res = subprocess.run(
                [wx_bin, "--json", "--server", server_url, "status"],
                timeout=5,
                **run_kwargs,
            )
            return res.returncode == 0
        except Exception:
            return False

    if check_wx_ready():
        return True

    print(f"检测到 wx-cli 未在 {listen_addr} 运行，正在自动拉起...")
    try:
        subprocess.run(
            [wx_bin, "daemon", "start", "--listen", listen_addr],
            timeout=15,
            **run_kwargs,
        )
    except Exception:
        pass

    if check_wx_ready():
        print(f"wx-cli 已自动启动并监听 {listen_addr}")
        return True

    # 回退到独立后台 serve 模式
    try:
        popen_kwargs: dict = {
            "stdin": subprocess.DEVNULL,
            "stdout": subprocess.DEVNULL,
            "stderr": subprocess.DEVNULL,
            "close_fds": True,
        }
        if IS_WINDOWS:
            # 严禁与 DETACHED_PROCESS 混用：否则子/孙进程无隐藏控制台可继承，Win11 会弹出 Windows Terminal
            popen_kwargs["creationflags"] = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
            popen_kwargs["startupinfo"] = win_hidden_startupinfo()
        else:
            popen_kwargs["start_new_session"] = True
        subprocess.Popen([wx_bin, "serve", "--listen", listen_addr], **popen_kwargs)
    except Exception as exc:
        print(f"自动拉起 wx-cli 失败: {exc}", file=sys.stderr)
        return False

    for _ in range(20):
        time.sleep(0.5)
        if check_wx_ready():
            print(f"wx-cli 已通过后台 serve 自动启动并监听 {listen_addr}")
            return True
    print(f"警告: wx-cli ({listen_addr}) 尚未就绪，将继续启动机器人并在内部重试", file=sys.stderr)
    return False


def ensure_built(force_build: bool = False) -> None:
    if (
        not force_build
        and DIST_ENTRY.exists()
        and DIST_WORKER.exists()
        and DIST_DECISION_WORKER.exists()
    ):
        return
    npm_bin = shutil.which("npm.cmd" if IS_WINDOWS else "npm") or ("npm.cmd" if IS_WINDOWS else "npm")
    kwargs: dict = {
        "cwd": str(ROOT_DIR),
        "stdout": subprocess.PIPE,
        "stderr": subprocess.STDOUT,
        "text": True,
        "encoding": "utf-8",
        "errors": "ignore",
    }
    if IS_WINDOWS:
        kwargs["creationflags"] = CREATE_NO_WINDOW
        kwargs["startupinfo"] = win_hidden_startupinfo()
    proc = subprocess.run([npm_bin, "run", "build"], **kwargs)
    if proc.returncode != 0:
        raise RuntimeError(f"编译 TypeScript 失败:\n{proc.stdout}")


def start_bot(open_browser: bool = False, force_build: bool = False) -> int:
    pid = read_pid()
    if is_pid_running(pid):
        url = get_webui_url()
        print(f"机器人已在后台运行中 (PID={pid})，Web UI: {url}")
        if open_browser:
            webbrowser.open(url)
        return pid or 0

    ensure_wx_daemon()
    ensure_built(force_build=force_build)
    DATA_DIR.mkdir(parents=True, exist_ok=True)

    node_bin = shutil.which("node.exe" if IS_WINDOWS else "node") or "node"
    log_fp = open(LOG_FILE, "a", encoding="utf-8", buffering=1)
    log_fp.write(f"\n===== [launcher] 启动时间: {time.strftime('%Y-%m-%d %H:%M:%S')} =====\n")
    log_fp.flush()

    popen_kwargs: dict = {
        "cwd": str(ROOT_DIR),
        "stdin": subprocess.DEVNULL,
        "stdout": log_fp,
        "stderr": subprocess.STDOUT,
        "close_fds": True,
    }
    popen_env = os.environ.copy()
    if IS_WINDOWS:
        # 标记当前 node.exe 已持有不可见的 conhost.exe 0x4，供 agy 子进程直接继承，避免再新建控制台弹窗
        popen_env["BOT_SILENT_CONHOST"] = "1"
        # 仅用 CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP（去掉 DETACHED_PROCESS），
        # 让 node.exe 持有不可见的无头控制台供所有 agy/wx/cmd 子进程静默继承，彻底杜绝弹出 Terminal 窗口
        popen_kwargs["creationflags"] = CREATE_NO_WINDOW | CREATE_NEW_PROCESS_GROUP
        popen_kwargs["startupinfo"] = win_hidden_startupinfo()
    else:
        popen_kwargs["start_new_session"] = True
    popen_kwargs["env"] = popen_env

    proc = subprocess.Popen([node_bin, str(DIST_ENTRY)], **popen_kwargs)
    log_fp.close()

    PID_FILE.write_text(str(proc.pid), encoding="utf-8")

    # 等待 Web UI 就绪（最多 10 秒）
    url = get_webui_url()
    ready = False
    for _ in range(20):
        time.sleep(0.5)
        if not is_pid_running(proc.pid):
            raise RuntimeError(f"后台进程提前退出，请查看日志: {LOG_FILE}")
        if probe_webui(timeout=1.5) is not None:
            ready = True
            break

    print(f"已在后台静默启动 (PID={proc.pid})，Web UI: {url}{'（已就绪）' if ready else '（正在初始化）'}")
    print(f"日志文件: {LOG_FILE}")
    if open_browser:
        webbrowser.open(url)
    return proc.pid


def stop_bot() -> bool:
    pid = read_pid()
    if not is_pid_running(pid):
        if PID_FILE.exists():
            PID_FILE.unlink(missing_ok=True)
        print("当前没有正在运行的后台机器人进程。")
        return False

    assert pid is not None
    if IS_WINDOWS:
        subprocess.run(
            ["taskkill", "/PID", str(pid), "/T", "/F"],
            creationflags=CREATE_NO_WINDOW,
            startupinfo=win_hidden_startupinfo(),
            stdout=subprocess.DEVNULL,
            stderr=subprocess.DEVNULL,
        )
    else:
        try:
            os.kill(pid, 15)
        except OSError:
            pass

    for _ in range(10):
        if not is_pid_running(pid):
            break
        time.sleep(0.3)

    PID_FILE.unlink(missing_ok=True)
    print(f"已停止后台机器人进程 (PID={pid})。")
    return True


def show_status() -> None:
    pid = read_pid()
    alive = is_pid_running(pid)
    url = get_webui_url()
    data = probe_webui(timeout=2.0)
    if alive:
        print(f"状态: 运行中 (PID={pid})")
    else:
        print("状态: 未运行")
    print(f"Web UI: {url}")
    if data and "snapshot" in data:
        snap = data["snapshot"]
        sessions = snap.get("sessions", [])
        threads = [f"{s.get('chatName')}(线程#{s.get('workerThreadId')})" for s in sessions]
        print(
            f"接口正常 · wxConnected={snap.get('wxConnected')} · "
            f"backend={snap.get('activeBackend')} · 监听线程: {', '.join(threads)}"
        )
    else:
        print("Web UI 暂不可达。")


def show_logs(lines: int = 50) -> None:
    if not LOG_FILE.exists():
        print(f"暂无日志文件: {LOG_FILE}")
        return
    content = LOG_FILE.read_text(encoding="utf-8", errors="ignore").splitlines()
    for line in content[-lines:]:
        print(line)


def main() -> None:
    parser = argparse.ArgumentParser(description="Gemini 微信机器人静默后台启动器")
    parser.add_argument(
        "action",
        nargs="?",
        default="start",
        choices=["start", "stop", "restart", "status", "open", "logs"],
        help="执行的操作（默认 start）",
    )
    parser.add_argument("--open", action="store_true", help="启动后自动打开 Web UI 仪表盘")
    parser.add_argument("--build", action="store_true", help="启动前强制重新编译 TypeScript")
    parser.add_argument("-n", "--lines", type=int, default=50, help="查看日志行数")
    args = parser.parse_args()

    try:
        if args.action == "start":
            start_bot(open_browser=args.open, force_build=args.build)
        elif args.action == "stop":
            stop_bot()
        elif args.action == "restart":
            stop_bot()
            time.sleep(0.5)
            start_bot(open_browser=args.open, force_build=args.build)
        elif args.action == "status":
            show_status()
        elif args.action == "open":
            webbrowser.open(get_webui_url())
        elif args.action == "logs":
            show_logs(args.lines)
    except Exception as exc:
        print(f"错误: {exc}", file=sys.stderr)
        sys.exit(1)


if __name__ == "__main__":
    main()

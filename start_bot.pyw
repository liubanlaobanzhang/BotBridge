"""双击此文件即可无黑框静默后台启动机器人，并自动在浏览器打开 Web UI 仪表盘。"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import launcher

if __name__ == "__main__":
    launcher.start_bot(open_browser=True, force_build=False)

"""双击此文件即可无黑框静默停止后台运行的机器人。"""
import sys
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent))
import launcher

if __name__ == "__main__":
    launcher.stop_bot()

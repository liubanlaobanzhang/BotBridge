"""
Gemini AI Studio API 测试脚本

依赖安装:
    pip install -U google-genai

使用方式:
    1. 设置环境变量 GEMINI_API_KEY (推荐):
       PowerShell: $env:GEMINI_API_KEY="你的API_KEY"
       python test_gemini_api.py

    2. 或通过命令行参数传入:
       python test_gemini_api.py --api-key "你的API_KEY" --model gemini-4-hydrogen

    3. 选择单独测试模式:
       python test_gemini_api.py --mode basic    # 基础文本生成
       python test_gemini_api.py --mode stream   # 流式输出
       python test_gemini_api.py --mode chat     # 多轮对话
       python test_gemini_api.py --mode models   # 列出可用模型
       python test_gemini_api.py --mode all      # 运行全部基础测试 (默认)
"""

import argparse
import getpass
import os
import sys
import time

try:
    from google import genai
except ImportError:
    print("未检测到 google-genai SDK，请先安装：")
    print("    pip install -U google-genai")
    sys.exit(1)


DEFAULT_MODEL = "gemini-4-helium"


def get_api_key(cli_key: str | None) -> str:
    api_key = cli_key or os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY")
    if not api_key:
        print("未检测到 GEMINI_API_KEY 环境变量，请手动输入（输入/粘贴时不显示字符，输完直接按回车）：", flush=True)
        api_key = getpass.getpass("API Key: ").strip()
    if not api_key:
        print("错误: 未提供 API Key。")
        sys.exit(1)
    return api_key


def test_basic(client: genai.Client, model: str, prompt: str, timeout: float) -> None:
    print(f"\n[1/3] 基础文本生成测试 (model={model}, timeout={timeout}s)", flush=True)
    print("-" * 50, flush=True)
    print("正在发送请求，请稍候...", flush=True)
    start = time.perf_counter()
    interaction = client.interactions.create(
        model=model,
        input=prompt,
        timeout=timeout,
    )
    elapsed = time.perf_counter() - start
    print(f"回复:\n{interaction.output_text}", flush=True)
    print(f"\n耗时: {elapsed:.2f}s | Interaction ID: {interaction.id}", flush=True)
    if getattr(interaction, "usage", None):
        print(f"Token 用量: {interaction.usage}", flush=True)


def test_stream(client: genai.Client, model: str, timeout: float) -> None:
    print(f"\n[2/3] 流式输出测试 (model={model}, timeout={timeout}s)", flush=True)
    print("-" * 50, flush=True)
    print("正在建立流式连接...", flush=True)
    start = time.perf_counter()
    print("回复: ", end="", flush=True)
    total_tokens = None
    for event in client.interactions.create(
        model=model,
        input="用三句话简单介绍一下量子纠缠。",
        stream=True,
        timeout=timeout,
    ):
        if event.event_type == "step.delta" and getattr(event.delta, "type", None) == "text":
            print(event.delta.text, end="", flush=True)
        elif event.event_type == "interaction.completed":
            usage = getattr(event.interaction, "usage", None)
            if usage:
                total_tokens = getattr(usage, "total_tokens", None)
    elapsed = time.perf_counter() - start
    print(f"\n\n耗时: {elapsed:.2f}s" + (f" | Total Tokens: {total_tokens}" if total_tokens else ""), flush=True)


def test_chat(client: genai.Client, model: str, timeout: float) -> None:
    print(f"\n[3/3] 多轮上下文对话测试 (model={model}, timeout={timeout}s)", flush=True)
    print("-" * 50, flush=True)
    print("正在发送第 1 轮请求...", flush=True)
    turn1 = client.interactions.create(
        model=model,
        input="你好，我叫小明，我正在测试 Gemini API。请简短打个招呼。",
        timeout=timeout,
    )
    print(f"第 1 轮回复: {turn1.output_text}", flush=True)

    print("正在发送第 2 轮请求...", flush=True)
    turn2 = client.interactions.create(
        model=model,
        input="请问我刚才说我叫什么名字？",
        previous_interaction_id=turn1.id,
        timeout=timeout,
    )
    print(f"第 2 轮回复: {turn2.output_text}", flush=True)


def test_list_models(client: genai.Client) -> None:
    print("\n[模型列表] 当前 API Key 可访问的模型 (前 20 个)", flush=True)
    print("-" * 50, flush=True)
    for idx, model in enumerate(client.models.list(), start=1):
        print(f"{idx:2d}. {model.name}", flush=True)
        if idx >= 40:
            print("... (仅展示前 40 个)", flush=True)
            break


def main() -> None:
    parser = argparse.ArgumentParser(description="测试 Gemini AI Studio API")
    parser.add_argument("--api-key", help="Gemini API Key (默认读取环境变量 GEMINI_API_KEY)")
    parser.add_argument("--model", default=DEFAULT_MODEL, help=f"测试模型名称 (默认: {DEFAULT_MODEL})")
    parser.add_argument("--prompt", default="你好！请用一句话证明 API 连接正常。", help="basic 模式的测试提示词")
    parser.add_argument("--proxy", help="代理地址，例如 http://127.0.0.1:7890")
    parser.add_argument("--timeout", type=float, default=90.0, help="单次请求超时时间（秒，默认 30）")
    parser.add_argument(
        "--mode",
        choices=["all", "basic", "stream", "chat", "models"],
        default="all",
        help="测试模式 (默认: all)",
    )
    args = parser.parse_args()

    if args.proxy:
        os.environ["HTTP_PROXY"] = args.proxy
        os.environ["HTTPS_PROXY"] = args.proxy

    proxy_info = (
        os.environ.get("HTTPS_PROXY")
        or os.environ.get("https_proxy")
        or os.environ.get("ALL_PROXY")
        or os.environ.get("all_proxy")
        or "未设置 (直连)"
    )
    print(f"当前代理设置: {proxy_info}", flush=True)

    api_key = get_api_key(args.api_key)
    client = genai.Client(api_key=api_key)

    try:
        if args.mode in ("all", "basic"):
            test_basic(client, args.model, args.prompt, args.timeout)
        if args.mode in ("all", "stream"):
            test_stream(client, args.model, args.timeout)
        if args.mode in ("all", "chat"):
            test_chat(client, args.model, args.timeout)
        if args.mode == "models":
            test_list_models(client)
        print("\n✅ 测试完成！", flush=True)
    except Exception as exc:
        print(f"\n❌ API 调用失败: {type(exc).__name__}: {exc}", flush=True)
        print("排查建议:", flush=True)
        print("  1. 如果超时/连不上，通常是因为未走代理：可加参数 --proxy http://127.0.0.1:你的代理端口", flush=True)
        print("  2. 检查 API Key 是否正确且未过期 (https://aistudio.google.com/api-keys)", flush=True)
        print("  3. 可尝试切换模型或先测模型列表: python test_gemini_api.py --mode models", flush=True)
        sys.exit(1)
    finally:
        client.close()


if __name__ == "__main__":
    main()

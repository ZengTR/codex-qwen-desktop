#!/usr/bin/env python3
"""对比「裸 qwen3.8-max」vs「Codex 协助模式（带 agent 系统指令）的 qwen3.8-max」。

- 裸：只发用户任务，无任何系统指令
- 协助模式：把 Codex 的 base instructions（models-manager/prompt.md）作为
  Responses 的 instructions 传入，模拟 Codex agent 的行为约束

覆盖两个维度：难题（算法/系统设计）+ 项目能力（代码审查/多文件定位）。

用法：set DASHSCOPE_API_KEY=sk-... && python mode_compare.py
"""

import os
import time

import requests

BASE = os.environ.get(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
MODEL = "qwen3.8-max"

# Codex agent 的 base instructions（协助模式下会作为系统指令注入）
_INSTR_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "codex-rs", "models-manager", "prompt.md",
)
with open(_INSTR_PATH, encoding="utf-8") as _f:
    CODEX_INSTRUCTIONS = _f.read()

TASKS = [
    {
        "name": "难题 · 线程安全 LRU",
        "prompt": (
            "设计并实现一个线程安全的 LRU Cache，要求：\n"
            "1. get/put 均摊 O(1)；\n"
            "2. 支持多线程并发读写，说明锁策略与为什么不会死锁/竞态；\n"
            "3. 给出完整可运行的 Python 代码。"
        ),
    },
    {
        "name": "难题 · 分布式任务队列",
        "prompt": (
            "设计一个分布式任务队列系统，要求支持：任务提交、幂等去重、失败重试、"
            "死信处理、水平扩展。请给出：架构分层、关键数据结构、核心接口定义，"
            "以及至少一个关键权衡（如 at-least-once vs exactly-once）。"
        ),
    },
    {
        "name": "项目 · 代码审查",
        "prompt": (
            "请审查下面这段代码，找出所有问题（正确性、安全、性能、可维护性），"
            "并给出优先级排序的修复建议：\n\n"
            "```python\n"
            "import hashlib\n\n"
            "class UserStore:\n"
            "    def __init__(self):\n"
            "        self.users = {}\n\n"
            "    def register(self, username, password):\n"
            "        if username in self.users:\n"
            "            return False\n"
            "        self.users[username] = hashlib.md5(password.encode()).hexdigest()\n"
            "        return True\n\n"
            "    def check(self, username, password):\n"
            "        h = hashlib.md5(password.encode()).hexdigest()\n"
            "        return self.users.get(username) == h\n"
            "```"
        ),
    },
    {
        "name": "项目 · 多文件定位",
        "prompt": (
            "一个 Python Web 项目目录如下：\n"
            "```\n"
            "app/\n"
            "  __init__.py\n"
            "  models.py      # SQLAlchemy 模型\n"
            "  services.py    # 业务逻辑\n"
            "  api.py         # Flask 路由\n"
            "  cache.py       # Redis 缓存封装\n"
            "config.py        # 配置加载\n"
            "run.py           # 入口\n"
            "```\n"
            "用户反馈：接口偶发返回 500，日志显示 'connection pool exhausted'。\n"
            "请给出：最可能的原因、应从哪些文件开始排查、排查顺序和每一步要看什么，"
            "以及一个具体的修复方向。"
        ),
    },
]


def call(prompt, with_instructions):
    headers = {
        "Authorization": "Bearer " + os.environ["DASHSCOPE_API_KEY"],
        "Content-Type": "application/json",
    }
    payload = {
        "model": MODEL,
        "input": prompt,
        "reasoning": {"effort": "low", "summary": "concise"},
        "max_output_tokens": 8000,
    }
    if with_instructions:
        payload["instructions"] = CODEX_INSTRUCTIONS

    t0 = time.time()
    resp = requests.post(BASE + "/responses", headers=headers, json=payload, timeout=240)
    elapsed = time.time() - t0
    body = resp.json()
    usage = body.get("usage", {})
    rt = usage.get("output_tokens_details", {}).get("reasoning_tokens") or 0
    ot = usage.get("output_tokens") or 0
    label = "协助模式(带指令)" if with_instructions else "裸模型"
    print(f"[{label}] status={resp.status_code} {elapsed:.1f}s "
          f"reasoning={rt} output={ot}", flush=True)
    return {
        "elapsed_s": round(elapsed, 1),
        "reasoning": rt,
        "output": ot,
        "answer": extract_answer(body),
        "error": body.get("error", {}).get("message") if resp.status_code >= 400 else None,
    }


def extract_answer(body):
    if body.get("output_text"):
        return body["output_text"]
    parts = []
    for item in body.get("output", []):
        if not isinstance(item, dict) or item.get("type") != "message":
            continue
        for c in item.get("content", []):
            if isinstance(c, dict) and c.get("type") in ("output_text", "text"):
                parts.append(c.get("text", ""))
            elif isinstance(c, str):
                parts.append(c)
    return "\n".join(p for p in parts if p)


def main():
    key = os.environ.get("DASHSCOPE_API_KEY")
    if not key:
        print("ERROR: DASHSCOPE_API_KEY is not set", flush=True)
        return 2

    for task in TASKS:
        print("\n" + "#" * 92)
        print(f"任务: {task['name']}")
        print("#" * 92)

        bare = call(task["prompt"], with_instructions=False)
        agent = call(task["prompt"], with_instructions=True)

        print("\n" + "=" * 40 + " 裸模型 " + "=" * 40)
        print(bare["error"] or bare["answer"][:3000])
        print("\n" + "=" * 40 + " 协助模式(带指令) " + "=" * 40)
        print(agent["error"] or agent["answer"][:3000])

        print(f"\n>>> 对比: 裸 {bare['elapsed_s']}s/{bare['reasoning']}r/{bare['output']}o | "
              f"协助 {agent['elapsed_s']}s/{agent['reasoning']}r/{agent['output']}o")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

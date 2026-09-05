#!/usr/bin/env python3
"""改进版对比测试 v2：三组对照，去掉 reasoning 截断干扰。

三组：
  - bare    : 无任何系统指令
  - generic : 一条通用最小编程助手指令（非 Codex 专属），隔离「有指令」vs「无指令」
  - codex   : Codex 完整 prompt.md 指令，隔离「prompt.md 特定内容」vs「通用指令」

去截断：max_reasoning_tokens 单独限制思考，max_output_tokens 给足回答空间，
让裸模型也能正常产出，再公平对比质量/长度/成本。

指标 + 完整答案写入 UTF-8 文件（避免控制台 GBK 乱码）。

用法：set DASHSCOPE_API_KEY=sk-... && python mode_compare_v2.py
"""

import json
import os
import time

import requests

BASE = os.environ.get(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
MODEL = "qwen3.8-max"

# 通用最小指令：只含「准确/简洁/给结论」，不含任何 Codex 专属内容
GENERIC_INSTRUCTION = (
    "你是一个专业的编程助手。请准确、简洁、直接地回答问题，"
    "优先给出可直接使用的结论和代码，避免冗长解释。"
)

# Codex 完整系统指令
_INSTR_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "codex-rs", "models-manager", "prompt.md",
)
with open(_INSTR_PATH, encoding="utf-8") as _f:
    CODEX_INSTRUCTIONS = _f.read()

TASKS = [
    {
        "name": "难题-线程安全LRU",
        "prompt": (
            "设计并实现一个线程安全的 LRU Cache，要求：1. get/put 均摊 O(1)；"
            "2. 支持多线程并发读写，说明锁策略与为什么不会死锁/竞态；"
            "3. 给出完整可运行的 Python 代码。"
        ),
    },
    {
        "name": "项目-代码审查",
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
        "name": "项目-多文件定位",
        "prompt": (
            "一个 Python Web 项目：app/models.py(SQLAlchemy) / services.py / api.py(Flask) "
            "/ cache.py(Redis) / config.py / run.py。用户反馈接口偶发 500，"
            "日志显示 'connection pool exhausted'。请给出最可能原因、排查顺序和修复方向。"
        ),
    },
]

GROUPS = [
    ("bare", None),
    ("generic", GENERIC_INSTRUCTION),
    ("codex", CODEX_INSTRUCTIONS),
]


def call(prompt, instructions):
    headers = {
        "Authorization": "Bearer " + os.environ["DASHSCOPE_API_KEY"],
        "Content-Type": "application/json",
    }
    payload = {
        "model": MODEL,
        "input": prompt,
        "reasoning": {"effort": "low", "summary": "concise"},
        "max_reasoning_tokens": 2000,
        "max_output_tokens": 16000,
    }
    if instructions:
        payload["instructions"] = instructions

    t0 = time.time()
    resp = requests.post(BASE + "/responses", headers=headers, json=payload, timeout=400)
    elapsed = time.time() - t0
    body = resp.json()
    usage = body.get("usage", {})
    rt = usage.get("output_tokens_details", {}).get("reasoning_tokens") or 0
    ot = usage.get("output_tokens") or 0
    msgs = [o for o in body.get("output", []) if o.get("type") == "message"]
    answer = "".join(
        c.get("text", "")
        for it in msgs
        for c in it.get("content", [])
        if isinstance(c, dict)
    )
    return {
        "status": resp.status_code,
        "elapsed_s": round(elapsed, 1),
        "reasoning": rt,
        "output": ot,
        "answer_len": len(answer),
        "answer": answer,
        "error": body.get("error", {}).get("message") if resp.status_code >= 400 else None,
    }


def main():
    key = os.environ.get("DASHSCOPE_API_KEY")
    if not key:
        print("ERROR: DASHSCOPE_API_KEY is not set", flush=True)
        return 2

    results = {}
    for task in TASKS:
        results[task["name"]] = {}
        for gname, instr in GROUPS:
            print(f"[{task['name']} / {gname}] ...", flush=True)
            results[task["name"]][gname] = call(task["prompt"], instr)

    # 指标汇总表
    print("\n" + "=" * 100)
    print(f"{'任务':22s} {'组':8s} {'耗时':>7s} {'reasoning':>10s} {'output':>8s} {'answer长':>8s}")
    print("-" * 100)
    for task in TASKS:
        for gname, _ in GROUPS:
            r = results[task["name"]][gname]
            print(f"{task['name']:22s} {gname:8s} {r['elapsed_s']:6.1f}s "
                  f"{r['reasoning']:10d} {r['output']:8d} {r['answer_len']:8d}")
    print("=" * 100)

    # 写入 UTF-8 报告文件（含完整答案）
    out_path = os.path.join(os.path.dirname(os.path.abspath(__file__)), "mode_compare_v2_results.json")
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print(f"\n完整答案已写入: {out_path}")

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

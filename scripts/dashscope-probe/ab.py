#!/usr/bin/env python3
"""Qwen 内部 A/B 对比：qwen3.8-max vs qwen3.7-max vs qwen3.7-flash.

对每个模型跑同一批 coding 任务，对比：耗时、reasoning tokens、output tokens、
总 tokens，并打印完整答案供人工判断代码质量。

用法：
    set DASHSCOPE_API_KEY=sk-...
    python ab.py
"""

import os
import time

import requests

BASE = os.environ.get(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
MODELS = ["qwen3.8-max", "qwen3.7-max", "qwen3.7-flash"]
TASKS = [
    "实现二分查找 binary_search(arr, target)，返回下标或 -1",
    "写一个函数判断字符串是否为回文（忽略大小写和空格）",
    "实现一个 LRU Cache 类，支持 get 和 put，O(1) 复杂度",
]


def extract_answer(body):
    """DashScope Responses 把最终回答放在 output 数组的 message item 里，
    而不是 OpenAI 风格的 output_text 字段。"""
    if body.get("output_text"):
        return body["output_text"]
    parts = []
    for item in body.get("output", []):
        if not isinstance(item, dict) or item.get("type") != "message":
            continue
        for c in item.get("content", []):
            if isinstance(c, dict):
                if c.get("type") in ("output_text", "text"):
                    parts.append(c.get("text", ""))
            elif isinstance(c, str):
                parts.append(c)
    return "\n".join(p for p in parts if p)


def call(model, task):
    headers = {
        "Authorization": "Bearer " + os.environ["DASHSCOPE_API_KEY"],
        "Content-Type": "application/json",
    }
    t0 = time.time()
    resp = requests.post(
        BASE + "/responses",
        headers=headers,
        json={
            "model": model,
            "input": f"用 Python 实现：{task}",
            "reasoning": {"effort": "medium"},
            "max_output_tokens": 800,
        },
        timeout=120,
    )
    elapsed = time.time() - t0
    body = resp.json()
    usage = body.get("usage", {})
    return {
        "model": model,
        "task": task,
        "status": resp.status_code,
        "elapsed_s": round(elapsed, 1),
        "reasoning_tokens": usage.get("output_tokens_details", {}).get("reasoning_tokens"),
        "output_tokens": usage.get("output_tokens"),
        "total_tokens": usage.get("total_tokens"),
        "answer": extract_answer(body)[:2000],
        "error": body.get("error", {}).get("message") if resp.status_code >= 400 else None,
    }


def main():
    key = os.environ.get("DASHSCOPE_API_KEY")
    if not key:
        print("ERROR: DASHSCOPE_API_KEY is not set", flush=True)
        return 2

    results = []
    for task in TASKS:
        for model in MODELS:
            print(f"[{model}] {task[:34]}...", flush=True)
            results.append(call(model, task))

    print("\n" + "=" * 90)
    print(f"{'模型':18s} {'平均耗时':>8s} {'reasoning':>10s} {'output':>8s} {'total':>8s}")
    print("-" * 90)
    for model in MODELS:
        rs = [r for r in results if r["model"] == model and r["status"] == 200]
        if not rs:
            print(f"{model:18s}  （无成功结果）")
            continue
        n = len(rs)
        avg_t = sum(r["elapsed_s"] for r in rs) / n
        avg_rt = sum(r["reasoning_tokens"] or 0 for r in rs) / n
        avg_out = sum(r["output_tokens"] or 0 for r in rs) / n
        avg_total = sum(r["total_tokens"] or 0 for r in rs) / n
        print(
            f"{model:18s} {avg_t:7.1f}s {avg_rt:9.0f} {avg_out:8.0f} {avg_total:8.0f}"
        )
    print("=" * 90)

    for task in TASKS:
        print(f"\n{'#' * 40} 任务: {task}")
        for r in results:
            if r["task"] != task:
                continue
            print(f"\n----- {r['model']}  (耗时 {r['elapsed_s']}s, total {r['total_tokens']}) -----")
            if r["error"]:
                print(f"[ERROR] {r['error']}")
            else:
                print(r["answer"])

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

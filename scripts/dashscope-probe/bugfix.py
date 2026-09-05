#!/usr/bin/env python3
"""对比「协助模式」vs「协作模式」的 prompt 在解决复杂 bug 上的差异。

对同一个 bug，分别用：
  - assist prompt：用户原文（协助模式走 dispatchUserTurn → 原文）
  - collab prompt：coderTurnPrompt 前缀（协作模式走 dispatchCollabTurn → 角色前缀）

用同一个模型 qwen3.8-max 跑，隔离模型差异，只对比 prompt 差异的影响。
纯推理，不带任何搜索工具（不能查答案）。

用法：set DASHSCOPE_API_KEY=sk-... && python bugfix.py
"""

import os
import time

import requests

BASE = os.environ.get(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
MODEL = "qwen3.8-max"

COLLAB_PREFIX = (
    "【协作模式 · 编码角色】\n"
    "你是多角色协作流水线中的 Coder。执行层为 Codex CLI；"
    "规划/架构/审查/测试由本地 Orchestrator 编排（部分步骤为脚手架）。\n"
    "请直接完成下列用户任务：\n\n"
)

# 两个需要真实推理的复杂 bug（不是网上可直查答案的典型题）
BUGS = [
    {
        "name": "并发竞态（check-then-act 无锁）",
        "task": (
            "下面这段连接池代码存在一个并发 bug。请找出 bug、说明多线程下会怎样出错，"
            "并给出修复后的完整代码：\n\n"
            "```python\n"
            "import threading\n\n"
            "class ConnectionPool:\n"
            "    def __init__(self, max_connections):\n"
            "        self.max_connections = max_connections\n"
            "        self.active = 0\n"
            "        self.lock = threading.Lock()\n\n"
            "    def acquire(self):\n"
            "        if self.active < self.max_connections:\n"
            "            with self.lock:\n"
            "                self.active += 1\n"
            "                return True\n"
            "        return False\n\n"
            "    def release(self):\n"
            "        with self.lock:\n"
            "            self.active -= 1\n"
            "```"
        ),
    },
    {
        "name": "旋转数组查找（含重复元素的边界 bug）",
        "task": (
            "下面这个「在旋转有序数组中查找」的函数，当数组含重复元素时会返回错误结果。"
            "请找出 bug、给出一个会出错的输入示例，并给出修复后的完整代码：\n\n"
            "```python\n"
            "def search(nums, target):\n"
            "    left, right = 0, len(nums) - 1\n"
            "    while left <= right:\n"
            "        mid = (left + right) // 2\n"
            "        if nums[mid] == target:\n"
            "            return True\n"
            "        if nums[left] <= nums[mid]:\n"
            "            if nums[left] <= target < nums[mid]:\n"
            "                right = mid - 1\n"
            "            else:\n"
            "                left = mid + 1\n"
            "        else:\n"
            "            if nums[mid] < target <= nums[right]:\n"
            "                left = mid + 1\n"
            "            else:\n"
            "                right = mid - 1\n"
            "    return False\n"
            "```"
        ),
    },
]


def call(prompt, label):
    headers = {
        "Authorization": "Bearer " + os.environ["DASHSCOPE_API_KEY"],
        "Content-Type": "application/json",
    }
    t0 = time.time()
    resp = requests.post(
        BASE + "/responses",
        headers=headers,
        json={
            "model": MODEL,
            "input": prompt,
            "reasoning": {"effort": "medium", "summary": "concise"},
            "max_output_tokens": 10000,
        },
        timeout=180,
    )
    elapsed = time.time() - t0
    body = resp.json()
    usage = body.get("usage", {})
    answer = extract_answer(body)
    print(f"[{label}] status={resp.status_code} {elapsed:.1f}s "
          f"reasoning={usage.get('output_tokens_details', {}).get('reasoning_tokens')} "
          f"output={usage.get('output_tokens')}", flush=True)
    return answer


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

    for bug in BUGS:
        print("\n" + "#" * 90)
        print(f"BUG: {bug['name']}")
        print("#" * 90)

        assist_prompt = bug["task"]
        collab_prompt = COLLAB_PREFIX + bug["task"]

        assist_ans = call(assist_prompt, "协助模式(原文)")
        collab_ans = call(collab_prompt, "协作模式(角色前缀)")

        print("\n" + "=" * 45 + " 协助模式(原文) " + "=" * 45)
        print(assist_ans)
        print("\n" + "=" * 45 + " 协作模式(角色前缀) " + "=" * 45)
        print(collab_ans)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())

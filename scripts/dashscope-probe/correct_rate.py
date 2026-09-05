#!/usr/bin/env python3
"""正确率对比测试：三组 × 5 道有标准答案的算法题，自动判分。

判分方式：提取模型输出的 Python 代码 → 实际 exec → 跑测试用例 → 全部通过才算对。
对比三组（bare / generic / codex）的正确率。

用法：set DASHSCOPE_API_KEY=sk-... && python correct_rate.py
结果写入 correct_rate_results.json（UTF-8）。
"""

import json
import os
import re
import time

import requests

BASE = os.environ.get(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
MODEL = "qwen3.8-max"

GENERIC_INSTRUCTION = (
    "你是一个专业的编程助手。请准确、简洁、直接地回答问题，"
    "优先给出可直接使用的结论和代码，避免冗长解释。"
)

_INSTR_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "codex-rs", "models-manager", "prompt.md",
)
with open(_INSTR_PATH, encoding="utf-8") as _f:
    CODEX_INSTRUCTIONS = _f.read()

# 5 道有标准答案的算法题。用例：(args_tuple, expected)
PROBLEMS = [
    {
        "name": "二分查找",
        "fn": "binary_search",
        "prompt": (
            "用 Python 实现函数 binary_search(arr, target)：在升序数组 arr 中查找 "
            "target，返回其下标；找不到返回 -1。只输出函数定义，不要多余说明。"
        ),
        "cases": [
            (([1, 3, 5, 7, 9], 5), 2),
            (([1, 3, 5, 7, 9], 4), -1),
            (([], 1), -1),
            (([1], 1), 0),
            (([1, 2, 3, 4, 5], 1), 0),
            (([1, 2, 3, 4, 5], 5), 4),
        ],
    },
    {
        "name": "判断回文",
        "fn": "is_palindrome",
        "prompt": (
            "用 Python 实现函数 is_palindrome(s)：判断字符串 s 是否为回文"
            "（忽略大小写和空格），返回 bool。只输出函数定义。"
        ),
        "cases": [
            (("racecar",), True),
            (("hello",), False),
            (("A man a plan a canal Panama",), True),
            (("",), True),
            (("a",), True),
        ],
    },
    {
        "name": "两数之和",
        "fn": "two_sum",
        "prompt": (
            "用 Python 实现函数 two_sum(nums, target)：返回 nums 中和为 target 的"
            "两个数的下标（假设恰好有一个解，返回任意顺序的列表）。只输出函数定义。"
        ),
        "cases": [
            (([2, 7, 11, 15], 9), [0, 1]),
            (([3, 2, 4], 6), [1, 2]),
            (([3, 3], 6), [0, 1]),
        ],
    },
    {
        "name": "最大子数组和",
        "fn": "max_subarray",
        "prompt": (
            "用 Python 实现函数 max_subarray(nums)：返回 nums 的最大连续子数组和。"
            "只输出函数定义。"
        ),
        "cases": [
            (([-2, 1, -3, 4, -1, 2, 1, -5, 4],), 6),
            (([1],), 1),
            (([5, 4, -1, 7, 8],), 23),
            (([-1],), -1),
        ],
    },
    {
        "name": "FizzBuzz",
        "fn": "fizzbuzz",
        "prompt": (
            "用 Python 实现函数 fizzbuzz(n)：返回 1 到 n 的列表；3 的倍数替换为 "
            "'Fizz'，5 的倍数替换为 'Buzz'，15 的倍数替换为 'FizzBuzz'。只输出函数定义。"
        ),
        "cases": [
            ((5,), [1, 2, "Fizz", 4, "Buzz"]),
            ((3,), [1, 2, "Fizz"]),
            ((15,), [1, 2, "Fizz", 4, "Buzz", "Fizz", 7, 8, "Fizz", "Buzz", 11, "Fizz", 13, 14, "FizzBuzz"]),
        ],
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
        "max_output_tokens": 4000,
    }
    if instructions:
        payload["instructions"] = instructions
    t0 = time.time()
    resp = requests.post(BASE + "/responses", headers=headers, json=payload, timeout=180)
    elapsed = time.time() - t0
    body = resp.json()
    msgs = [o for o in body.get("output", []) if o.get("type") == "message"]
    answer = "".join(
        c.get("text", "") for it in msgs for c in it.get("content", []) if isinstance(c, dict)
    )
    return {
        "elapsed_s": round(elapsed, 1),
        "answer": answer,
        "reasoning": body.get("usage", {}).get("output_tokens_details", {}).get("reasoning_tokens") or 0,
    }


def extract_code(answer):
    """优先取 markdown 代码块，否则用整个 answer。"""
    blocks = re.findall(r"```(?:python)?\s*\n?(.*?)```", answer, re.DOTALL)
    if blocks:
        return "\n".join(blocks)
    return answer


def grade(answer, fn_name, cases):
    code = extract_code(answer)
    ns = {}
    try:
        exec(code, ns)
        fn = ns.get(fn_name)
        if not callable(fn):
            return False, f"未定义 {fn_name}"
        for args, expected in cases:
            actual = fn(*args)
            if actual != expected:
                return False, f"{fn_name}{args} = {actual!r}，期望 {expected!r}"
        return True, "全部用例通过"
    except Exception as e:  # noqa: BLE001
        return False, f"执行异常: {type(e).__name__}: {e}"


def main():
    key = os.environ.get("DASHSCOPE_API_KEY")
    if not key:
        print("ERROR: DASHSCOPE_API_KEY is not set", flush=True)
        return 2

    results = {}
    for prob in PROBLEMS:
        results[prob["name"]] = {}
        for gname, instr in GROUPS:
            r = call(prob["prompt"], instr)
            ok, detail = grade(r["answer"], prob["fn"], prob["cases"])
            results[prob["name"]][gname] = {
                "elapsed_s": r["elapsed_s"],
                "reasoning": r["reasoning"],
                "correct": ok,
                "detail": detail,
                "answer": r["answer"],
            }
            print(f"[{prob['name']} / {gname}] {'OK ' if ok else 'FAIL'} {detail[:60]}", flush=True)

    # 汇总正确率
    print("\n" + "=" * 70)
    print(f"{'组':10s} {'正确数':>6s} {'正确率':>8s}")
    print("-" * 70)
    for gname, _ in GROUPS:
        correct = sum(1 for p in PROBLEMS if results[p["name"]][gname]["correct"])
        total = len(PROBLEMS)
        print(f"{gname:10s} {correct:>6d} {correct/total*100:>7.0f}%")
    print("=" * 70)

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "correct_rate_results.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print(f"\n完整结果已写入: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

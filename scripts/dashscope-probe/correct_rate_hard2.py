#!/usr/bin/env python3
"""难题正确率对比 v2：统一高难度题 + 关闭思考（effort=none），剔除「思考失控」变量。

- 5 道 LeetCode 经典高难题，统一难度、唯一标准答案。
- effort=none 使三组 reasoning 都归零，消除「裸模型思考失控」这个无关变量，
  公平对比纯逻辑/知识正确率。

用法：set DASHSCOPE_API_KEY=sk-... && python correct_rate_hard2.py
结果写入 correct_rate_hard2_results.json（UTF-8）。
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

# 5 道统一高难度的 LeetCode 经典题，唯一标准答案。用例：(args_tuple, expected)
PROBLEMS = [
    {
        "name": "接雨水",
        "fn": "trap",
        "prompt": (
            "用 Python 实现函数 trap(height)：给定 n 个非负整数表示的高度图，"
            "计算下雨后能接多少雨水。只输出函数定义。"
        ),
        "cases": [
            (([0, 1, 0, 2, 1, 0, 1, 3, 2, 1, 2, 1],), 6),
            (([4, 2, 0, 3, 2, 5],), 9),
            (([],), 0),
            (([1],), 0),
        ],
    },
    {
        "name": "最长有效括号",
        "fn": "longest_valid_parentheses",
        "prompt": (
            "用 Python 实现函数 longest_valid_parentheses(s)：给定只含 '(' 和 ')' "
            "的字符串，找出最长有效（格式正确且连续）括号子串的长度。只输出函数定义。"
        ),
        "cases": [
            (("(()",), 2),
            ((")()())",), 4),
            (("",), 0),
            (("()(()",), 2),
        ],
    },
    {
        "name": "数组第K大元素",
        "fn": "find_kth_largest",
        "prompt": (
            "用 Python 实现函数 find_kth_largest(nums, k)：返回数组 nums 中第 k 个"
            "最大的元素（第 1 大是最大值）。只输出函数定义。"
        ),
        "cases": [
            (([3, 2, 1, 5, 6, 4], 2), 5),
            (([3, 2, 3, 1, 2, 4, 5, 5, 6], 4), 4),
            (([1], 1), 1),
        ],
    },
    {
        "name": "最长递增子序列",
        "fn": "length_of_lis",
        "prompt": (
            "用 Python 实现函数 length_of_lis(nums)：返回 nums 的最长严格递增"
            "子序列的长度。只输出函数定义。"
        ),
        "cases": [
            (([10, 9, 2, 5, 3, 7, 101, 18],), 4),
            (([0, 1, 0, 3, 2, 3],), 4),
            (([7, 7, 7, 7, 7, 7, 7],), 1),
            (([1, 3, 6, 7, 9, 4, 10, 5, 6],), 6),
        ],
    },
    {
        "name": "编辑距离",
        "fn": "min_distance",
        "prompt": (
            "用 Python 实现函数 min_distance(word1, word2)：返回把 word1 转换成 "
            "word2 所需的最少操作数（插入/删除/替换）。只输出函数定义。"
        ),
        "cases": [
            (("horse", "ros"), 3),
            (("intention", "execution"), 5),
            (("", "a"), 1),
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
        "reasoning": {"effort": "none"},
        "max_output_tokens": 6000,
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

    print("\n" + "=" * 70)
    print(f"{'组':10s} {'正确数':>6s} {'正确率':>8s}")
    print("-" * 70)
    for gname, _ in GROUPS:
        correct = sum(1 for p in PROBLEMS if results[p["name"]][gname]["correct"])
        total = len(PROBLEMS)
        print(f"{gname:10s} {correct:>6d} {correct/total*100:>7.0f}%")
    print("=" * 70)

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "correct_rate_hard2_results.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print(f"\n完整结果已写入: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

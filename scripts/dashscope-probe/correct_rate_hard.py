#!/usr/bin/env python3
"""难题正确率对比：三组 × 5 道有唯一标准答案、裸模型容易做错的题。

判分：提取代码 → exec → 跑测试用例 → 全过才算对。
对比 bare / generic / codex 三组在「难题」上的真实正确率。

用法：set DASHSCOPE_API_KEY=sk-... && python correct_rate_hard.py
结果写入 correct_rate_hard_results.json（UTF-8）。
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

# 5 道难题，每题都有唯一标准答案。用例：(args_tuple, expected)
PROBLEMS = [
    {
        "name": "旋转数组查找(含重复)",
        "fn": "search",
        "prompt": (
            "用 Python 实现函数 search(nums, target)：在可能包含重复元素的旋转有序数组 "
            "nums 中查找 target，返回 bool（是否存在）。只输出函数定义，不要多余说明。"
        ),
        "cases": [
            (([1, 0, 1, 1, 1], 0), True),
            (([2, 5, 6, 0, 0, 1, 2], 0), True),
            (([2, 5, 6, 0, 0, 1, 2], 3), False),
            (([1, 1, 1, 1, 1], 1), True),
            (([3, 1], 1), True),
            (([1, 3], 3), True),
        ],
    },
    {
        "name": "缺失的最小正整数",
        "fn": "first_missing_positive",
        "prompt": (
            "用 Python 实现函数 first_missing_positive(nums)：返回数组中未出现的"
            "最小正整数。只输出函数定义。"
        ),
        "cases": [
            (([1, 2, 0],), 3),
            (([3, 4, -1, 1],), 2),
            (([7, 8, 9, 11, 12],), 1),
            (([1],), 2),
            (([2],), 1),
        ],
    },
    {
        "name": "整数反转(溢出)",
        "fn": "reverse_int",
        "prompt": (
            "用 Python 实现函数 reverse_int(x)：反转整数 x 的各位；若结果超出 32 位"
            "有符号整数范围 [-2^31, 2^31-1] 则返回 0。只输出函数定义。"
        ),
        "cases": [
            ((123,), 321),
            ((-123,), -321),
            ((120,), 21),
            ((1534236469,), 0),
            ((0,), 0),
        ],
    },
    {
        "name": "字符串转整数atoi",
        "fn": "my_atoi",
        "prompt": (
            "用 Python 实现函数 my_atoi(s)：实现字符串转整数（atoi），处理前导空格、"
            "正负号、非数字截断、32 位溢出钳制到 [-2^31, 2^31-1]。只输出函数定义。"
        ),
        "cases": [
            (("42",), 42),
            (("   -42",), -42),
            (("4193 with words",), 4193),
            (("words 987",), 0),
            (("-91283472332",), -2147483648),
        ],
    },
    {
        "name": "平方根向下取整",
        "fn": "my_sqrt",
        "prompt": (
            "用 Python 实现函数 my_sqrt(x)：返回非负整数 x 的平方根向下取整。"
            "只输出函数定义。"
        ),
        "cases": [
            ((4,), 2),
            ((8,), 2),
            ((0,), 0),
            ((1,), 1),
            ((2147395599,), 46339),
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
        "reasoning": {"effort": "medium", "summary": "concise"},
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

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "correct_rate_hard_results.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print(f"\n完整结果已写入: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

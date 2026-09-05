#!/usr/bin/env python3
"""对比「协助模式（单模型一次）」vs「协作模式（多角色波次编排）」在长杂难任务上的产出。

协助模式：完整任务 + Codex 指令 → 一次 turn 产出最终方案。
协作模式：模拟 collabRuntime 的波次（planner∥architect → coder → reviewer → 修正）。

模型统一 qwen3.8-max，effort=none 关闭思考（剔除 reasoning 失控变量），纯对比编排策略。
结果写入 compare_collab_results.json（UTF-8）。

用法：set DASHSCOPE_API_KEY=sk-... && python compare_collab.py
"""

import json
import os
import time

import requests

BASE = os.environ.get(
    "DASHSCOPE_BASE_URL", "https://dashscope.aliyuncs.com/compatible-mode/v1"
)
MODEL = "qwen3.8-max"

_INSTR_PATH = os.path.join(
    os.path.dirname(os.path.abspath(__file__)),
    "..", "..", "codex-rs", "models-manager", "prompt.md",
)
with open(_INSTR_PATH, encoding="utf-8") as _f:
    CODEX_INSTRUCTIONS = _f.read()

# 长杂难任务：需要拆解 + 设计 + 实现 + 边界处理
TASK = (
    "设计并实现一个线程安全的任务调度器（TaskScheduler），要求支持：\n"
    "1. 任务提交（带优先级，数值越小优先级越高）；\n"
    "2. 延迟执行（指定 future_time 后才可执行）；\n"
    "3. 失败重试（指数退避，最大重试次数可配）；\n"
    "4. 多个并发 worker 拉取并执行任务，线程安全；\n"
    "5. 任务去重（相同 task_id 不重复入队）。\n"
    "请给出：数据结构设计、核心代码、以及至少 3 个关键边界情况（如并发竞争、\n"
    "延迟任务排序、重试退避）的处理说明。"
)


def call(prompt, instructions=None):
    headers = {
        "Authorization": "Bearer " + os.environ["DASHSCOPE_API_KEY"],
        "Content-Type": "application/json",
    }
    payload = {
        "model": MODEL,
        "input": prompt,
        "reasoning": {"effort": "none"},
        "max_output_tokens": 8000,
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
    return {"elapsed_s": round(elapsed, 1), "answer": answer}


PLANNER_PROMPT = (
    "你是规划者。把下面任务拆成 3-5 个实现步骤，只输出 JSON："
    '{"summary":"一句话","steps":[{"title":"步骤名","goal":"本步目标"}]}。\n\n任务：\n'
)

ARCHITECT_PROMPT = (
    "你是架构师。为下面任务设计接口与数据结构，只输出 JSON："
    '{"summary":"一句话","modules":["模块"],"interfaces":["关键接口/函数签名"],'
    '"dataFlow":"数据流","edgeCases":["边界"]}。\n\n任务：\n'
)

CODER_PROMPT = (
    "你是编码者。基于下面的执行计划和架构简报，实现完整可运行的 Python 代码，"
    "覆盖所有需求点和边界情况。\n\n任务：\n{task}\n\n执行计划：\n{plan}\n\n架构简报：\n{brief}"
)

REVIEWER_PROMPT = (
    "你是代码审查者。审查下面实现是否满足需求、有无遗漏或 bug，只输出 JSON："
    '{{"ok":true/false,"issues":[{{"severity":"hard|soft","desc":"问题描述"}}]}}。'
    'ok=false 表示存在 hard 问题。\n\n任务：\n{task}\n\n实现：\n{code}'
)

FIX_PROMPT = (
    "你是编码者。审查发现以下问题，请修复代码并输出最终完整实现。\n\n"
    "任务：\n{task}\n\n原实现：\n{code}\n\n审查问题：\n{review}"
)


def main():
    key = os.environ.get("DASHSCOPE_API_KEY")
    if not key:
        print("ERROR: DASHSCOPE_API_KEY is not set", flush=True)
        return 2

    results = {}

    # --- 协助模式：单模型一次，明确要求直接产出代码 ---
    print("[协助模式] 单模型一次 turn ...", flush=True)
    assist_prompt = (
        TASK
        + "\n\n请直接给出完整可运行的 Python 代码实现，覆盖所有需求点和边界情况。"
        "不要只输出规划、不要调用任何工具，直接输出最终代码。"
    )
    assist = call(assist_prompt, instructions=CODEX_INSTRUCTIONS)
    results["assist"] = {"elapsed_s": assist["elapsed_s"], "answer": assist["answer"]}
    print(f"  完成，{assist['elapsed_s']}s，答案 {len(assist['answer'])} 字", flush=True)

    # --- 协作模式：波次 ---
    collab_times = {}

    print("[协作模式] 波1 planner ...", flush=True)
    plan = call(PLANNER_PROMPT + TASK)
    collab_times["planner"] = plan["elapsed_s"]

    print("[协作模式] 波1 architect ...", flush=True)
    brief = call(ARCHITECT_PROMPT + TASK)
    collab_times["architect"] = brief["elapsed_s"]

    print("[协作模式] 波2 coder ...", flush=True)
    code = call(CODER_PROMPT.format(task=TASK, plan=plan["answer"], brief=brief["answer"]))
    collab_times["coder"] = code["elapsed_s"]

    print("[协作模式] 波3 reviewer ...", flush=True)
    review = call(REVIEWER_PROMPT.format(task=TASK, code=code["answer"]))
    collab_times["reviewer"] = review["elapsed_s"]

    # 判断是否有 hard 问题，有则修正
    final = code
    has_fix = False
    try:
        import re
        m = re.search(r'"ok"\s*:\s*(true|false)', review["answer"])
        if m and m.group(1) == "false":
            has_fix = True
            print("[协作模式] 波4 fix（审查发现 hard 问题）...", flush=True)
            fix = call(FIX_PROMPT.format(task=TASK, code=code["answer"], review=review["answer"]))
            collab_times["fix"] = fix["elapsed_s"]
            final = fix
        else:
            print("[协作模式] 审查通过，无需修正", flush=True)
    except Exception:
        pass

    results["collab"] = {
        "times": collab_times,
        "total_elapsed_s": sum(collab_times.values()),
        "has_fix": has_fix,
        "plan": plan["answer"],
        "brief": brief["answer"],
        "review": review["answer"],
        "final_answer": final["answer"],
    }
    print(f"  完成，总 {sum(collab_times.values())}s，最终答案 {len(final['answer'])} 字", flush=True)

    # 汇总
    print("\n" + "=" * 70)
    print(f"协助模式：{assist['elapsed_s']}s，答案 {len(assist['answer'])} 字")
    print(f"协作模式：{sum(collab_times.values())}s（{'含修正' if has_fix else '无修正'}），"
          f"最终答案 {len(final['answer'])} 字")
    print("=" * 70)

    out = os.path.join(os.path.dirname(os.path.abspath(__file__)), "compare_collab_results.json")
    with open(out, "w", encoding="utf-8") as f:
        json.dump(results, f, ensure_ascii=False, indent=2)
    print(f"\n完整结果已写入: {out}")
    return 0


if __name__ == "__main__":
    raise SystemExit(main())

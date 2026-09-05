# Report2 — 对比测试方法论补强记录

- **日期**：2026-08-15
- **关联**：`testreport.md`（初版报告）的结论补强
- **触发**：初版结论被指出「要站得住，最少补三件事」

---

## 1. 背景：初版报告的三个方法论漏洞

用户（评审）指出，要让「裸模型 vs Codex 协助模式」的结论站得住，必须补三件事：

1. **加第三对照组**：一条通用最小系统指令（非 Codex 专属），把「`prompt.md` 的特定内容」从「有没有指令」里分离出来。
   - 原因：初版只对比「无指令 vs Codex 指令」，无法区分是「任何约束」的增益，还是「`prompt.md` 特定约束（be concise 等）」的增益。
2. **去掉截断干扰**：`max_output_tokens` 调大到 16000+，或改用不共享 reasoning/message 预算的方式，让裸模型也能正常产出，再比「质量/长度/成本」。
   - 原因：初版裸模型「回答为空」是 reasoning 吃满 `max_output_tokens`（reasoning 与 message 共享上限）导致的截断，不能作为「裸模型不会答」的证据。
3. **若要谈 agent 行为**：真正挂上 `tools` 并跑完整工具循环，而不是靠模型在纯文本里复述工具名（初版里 `update_plan`/`shell` 是模型文本模拟，非真实执行）。

---

## 2. 关键突破：`max_reasoning_tokens` 参数有效

针对第二件事，先调研 DashScope 是否能「单独限制 reasoning」。测试三种候选参数：

| 参数写法 | 简单任务（1+1，reasoning 本就 30 左右） |
|---|---|
| `max_reasoning_tokens: 50` | reasoning=35，200 OK |
| `reasoning.max_tokens: 50` | reasoning=30，200 OK |
| 无（baseline） | reasoning=31，200 OK |

简单任务 reasoning 太小，无法区分哪个参数真生效。改用「代码审查」这类 reasoning 会爆的难题验证：

**验证数据（代码审查任务，裸模型，带 `max_reasoning_tokens: 1500`）**：

```
耗时 78s
reasoning_tokens = 303      （初版同场景无限制时为 8000）
output_tokens = 4029
message item 数量 = 1
answer 长度 = 9696 字符      （初版同场景为「message=0，回答为空」）
```

**结论**：`max_reasoning_tokens` 能单独限制思考 token，让模型「知道」reasoning 有独立上限后主动克制思考（303 而非 8000），把预算留给最终回答。这直接解决了第二件事——裸模型现在也能正常产出，可以公平对比质量/长度/成本。

---

## 3. v2 测试设计

脚本：`scripts/dashscope-probe/mode_compare_v2.py`

### 三组对照

| 组名 | instructions | 目的 |
|---|---|---|
| `bare` | 无 | 基线 |
| `generic` | 「你是一个专业的编程助手。请准确、简洁、直接地回答问题，优先给出可直接使用的结论和代码，避免冗长解释。」 | 隔离「有指令 vs 无指令」 |
| `codex` | Codex 完整 `prompt.md`（275 行） | 隔离「prompt.md 特定内容 vs 通用指令」 |

### 固定参数（去掉截断干扰）

- `reasoning: {"effort": "low", "summary": "concise"}`
- `max_reasoning_tokens: 2000`
- `max_output_tokens: 16000`
- 模型 `qwen3.8-max`，同一 key / base_url

### 任务（3 个，缩减自初版 4 个以控制时长）

1. 难题-线程安全 LRU
2. 项目-代码审查
3. 项目-多文件定位

### 输出

- 指标（耗时 / reasoning / output / answer 长度）打印到 stdout
- 完整答案写入 `mode_compare_v2_results.json`（UTF-8，避免控制台 GBK 乱码）

---

## 4. 当前状态（截至本报告写入时）

- **v2 测试正在后台运行**（job `pwsh-2`，9 个请求 = 3 组 × 3 任务，串行，预计 10~25 分钟）。
- **结果文件尚未生成**（脚本在全部请求完成后才一次性写入 JSON）。
- 结果出来后需补入本报告第 5 节。

---

## 5. 待办

1. **收集 v2 结果**：三组 × 3 任务的耗时/reasoning/output/answer 长度对比表，以及完整答案（从 `mode_compare_v2_results.json` 读取）。
2. **补第三件事**：真实工具循环。设计一个挂 `tools`（function calling，先用只读工具如 `list_files`/`read_file`）的 agent loop，让模型真正发起 `function_call` → 执行 → 回传结果 → 继续，直到产出最终回答，验证「agent 行为」是否真实存在、以及带 `prompt.md` 指令的模型是否更善于用工具。
3. **汇总结论**：把 v2 三组对照 + 真实工具循环的结论合并，更新 `testreport.md`（或形成最终版报告）。

---

## 附：v2 关键参数与初版的差异

| 项 | 初版（testreport.md） | v2 |
|---|---|---|
| 对照组 | 2（bare / codex） | 3（bare / generic / codex） |
| max_output_tokens | 8000 | 16000 |
| max_reasoning_tokens | 无（导致 reasoning 吃满） | 2000 |
| 任务数 | 4 | 3 |
| 答案落盘 | 无（stdout，GBK 乱码） | JSON UTF-8 文件 |

---

## 附录 B：v2 是怎么做的（详细实现）

脚本：`scripts/dashscope-probe/mode_compare_v2.py`（共 163 行，纯标准库 + `requests`）。

### B.1 整体结构

```
常量定义
  ├─ BASE / MODEL（qwen3.8-max）
  ├─ GENERIC_INSTRUCTION（通用最小指令）
  ├─ CODEX_INSTRUCTIONS（读 prompt.md 全文）
  ├─ TASKS（3 个任务）
  └─ GROUPS（3 组：bare / generic / codex）

call(prompt, instructions)  → 单次请求，返回指标 + 答案
main()                      → 双层循环（任务 × 组），汇总 + 落盘 JSON
```

### B.2 三组对照的精确定义

```python
GROUPS = [
    ("bare",    None),                       # 无任何系统指令
    ("generic", GENERIC_INSTRUCTION),        # 通用最小指令
    ("codex",   CODEX_INSTRUCTIONS),         # Codex 完整 prompt.md
]

GENERIC_INSTRUCTION = (
    "你是一个专业的编程助手。请准确、简洁、直接地回答问题，"
    "优先给出可直接使用的结论和代码，避免冗长解释。"
)
```

- `generic` 只有一句「准确/简洁/给结论」，不含 Codex 专属内容（无 AGENTS.md、apply_patch、update_plan 等）。
- `codex` 通过 `open(".../models-manager/prompt.md")` 读取 275 行完整系统指令。

### B.3 单次请求的完整 payload

```python
payload = {
    "model": "qwen3.8-max",
    "input": prompt,
    "reasoning": {"effort": "low", "summary": "concise"},
    "max_reasoning_tokens": 2000,   # 关键：单独限制思考，防止 reasoning 吃满
    "max_output_tokens": 16000,     # 给最终回答足够空间
}
if instructions:
    payload["instructions"] = instructions  # 仅 generic / codex 组注入
```

请求方式：`POST {BASE}/responses`，Bearer 认证，`timeout=400s`。

### B.4 指标与答案提取

```python
rt     = usage["output_tokens_details"]["reasoning_tokens"]  # 思考 token
ot     = usage["output_tokens"]                               # 总输出 token
msgs   = [o for o in body["output"] if o["type"] == "message"]
answer = "".join(c["text"] for it in msgs for c in it["content"] if isinstance(c, dict))
```

- 答案只从 `output` 数组里 `type == "message"` 的 item 提取 `content[*].text`（DashScope 没有 OpenAI 的 `output_text` 字段）。
- 记录字段：`status / elapsed_s / reasoning / output / answer_len / answer / error`。

### B.5 输出机制

1. **stdout**：打印一张指标汇总表（任务 × 组的 耗时/reasoning/output/answer 长度），只含数字、避免 GBK 中文乱码。
2. **落盘**：完整答案（含中文）写入 `mode_compare_v2_results.json`（`ensure_ascii=False` + UTF-8），供事后读取，绕过控制台编码问题。

### B.6 执行顺序

```
for task in TASKS:            # 3 个任务
    for group in GROUPS:      # 每组 3 次（bare → generic → codex）
        call(task.prompt, group.instructions)
# 全部串行，9 个请求，最后一次性写 JSON
```


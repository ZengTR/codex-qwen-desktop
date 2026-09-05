# Qwen 模型「裸调用 vs Codex 协助模式」对比测试报告

- **测试日期**：2026-08-15
- **测试模型**：qwen3.8-max（DashScope OpenAI 兼容 Responses API）
- **测试脚本**：`scripts/dashscope-probe/mode_compare.py`
- **对比对象**：裸 qwen3.8-max vs 带 Codex agent 系统指令（`models-manager/prompt.md`）的 qwen3.8-max

---

## 1. 测试目的

验证「裸模型直调 API」与「Codex 协助模式（注入 agent 系统指令）」在处理**难题**与**项目能力**两个维度上的实际差异，回答：

- Codex 的 `prompt.md` 系统指令对模型表现是否有真实增益？
- 若有，增益体现在哪里（质量 / 速度 / token 成本 / agent 行为）？

## 2. 测试方法

- 两个对照组：
  - **裸模型**：只发送用户任务，不带任何系统指令（`instructions` 字段为空）。
  - **协助模式**：把 Codex 的 base instructions（`codex-rs/models-manager/prompt.md`，275 行）作为 Responses API 的 `instructions` 传入。
- 参数固定：`reasoning: {"effort": "low", "summary": "concise"}`，`max_output_tokens: 8000`，同一模型、同一 key、同一 base_url。
- 纯推理，不带任何搜索工具（模型不能查答案）。
- 每个任务跑两次（裸 + 协助），记录耗时、reasoning tokens、output tokens、最终回答内容。

## 3. 测试题目

### 题目 1（难题）：线程安全 LRU
> 设计并实现一个线程安全的 LRU Cache，要求：1. get/put 均摊 O(1)；2. 支持多线程并发读写，说明锁策略与为什么不会死锁/竞态；3. 给出完整可运行的 Python 代码。

### 题目 2（难题）：分布式任务队列
> 设计一个分布式任务队列系统，要求支持：任务提交、幂等去重、失败重试、死信处理、水平扩展。请给出：架构分层、关键数据结构、核心接口定义，以及至少一个关键权衡（如 at-least-once vs exactly-once）。

### 题目 3（项目）：代码审查
> 请审查下面这段代码，找出所有问题（正确性、安全、性能、可维护性），并给出优先级排序的修复建议：
> ```python
> import hashlib
>
> class UserStore:
>     def __init__(self):
>         self.users = {}
>
>     def register(self, username, password):
>         if username in self.users:
>             return False
>         self.users[username] = hashlib.md5(password.encode()).hexdigest()
>         return True
>
>     def check(self, username, password):
>         h = hashlib.md5(password.encode()).hexdigest()
>         return self.users.get(username) == h
> ```

### 题目 4（项目）：多文件定位
> 一个 Python Web 项目目录如下：
> ```
> app/
>   __init__.py
>   models.py      # SQLAlchemy 模型
>   services.py    # 业务逻辑
>   api.py         # Flask 路由
>   cache.py       # Redis 缓存封装
> config.py        # 配置加载
> run.py           # 入口
> ```
> 用户反馈：接口偶发返回 500，日志显示 'connection pool exhausted'。请给出：最可能的原因、应从哪些文件开始排查、排查顺序和每一步要看什么，以及一个具体的修复方向。

## 4. 测试数据（实测）

### 4.1 耗时与 token

| 任务 | 裸 耗时 | 裸 reasoning | 裸 output | 协助 耗时 | 协助 reasoning | 协助 output |
|---|---:|---:|---:|---:|---:|---:|
| 题1 线程安全 LRU | 169.3s | 8000 | 8002 | 74.5s | 3300 | 3344 |
| 题2 分布式队列 | 174.9s | 3878 | 8002 | 123.0s | 4025 | 5645 |
| 题3 代码审查 | 183.5s | 8000 | 8002 | 63.7s | 1917 | 2969 |
| 题4 多文件定位 | 97.2s | 349 | 5212 | 83.7s | 2640 | 3735 |
| **合计** | **624.9s** | **20227** | **29218** | **344.9s** | **11882** | **15693** |

### 4.2 output token 消耗对比

| 任务 | 裸 output | 协助 output | 差额（裸 − 协助） |
|---|---:|---:|---:|
| 题1 | 8002 | 3344 | +4668 |
| 题2 | 8002 | 5645 | +2357 |
| 题3 | 8002 | 2969 | +5033 |
| 题4 | 5212 | 3735 | +1477 |
| **合计** | **29218** | **15693** | **+13525（裸多 46%）** |

## 5. 各题结果对比

### 题1 线程安全 LRU
- **裸模型**：reasoning 吃满 8000 上限，最终回答（message）未生成，无有效输出。
- **协助模式**：74.5s 正常输出，并主动发起 `update_plan` 工具调用开始规划。

### 题2 分布式任务队列
- **裸模型**：175s，output 8002 被截断，仅给出 ASCII 架构分层图 + 系统目标罗列，未到数据结构/接口定义即被截断。
- **协助模式**：123s 完整方案——架构分层（Client SDK → Gateway → Broker → Storage → Worker → Admin）、Go 语言关键数据结构（`Task`/`DedupRecord`）、核心接口（`SubmitRequest`/`TaskQueueService`/`QueueStore`）、并明确给出「投递 at-least-once + 业务层幂等达成 effectively-once」的权衡结论。

### 题3 代码审查
- **裸模型**：reasoning 吃满 8000，最终回答未生成。
- **协助模式**：63.7s 给出六类问题 + 优先级 + 完整修复代码：
  - 安全：MD5 可暴力破解、无盐、`==` 时序攻击、用户枚举；
  - 正确性：`register` 非原子、用户名大小写、内存 dict 丢数据；
  - 性能：MD5 太快反而加速爆破；
  - 可维护性：无类型注解、内部状态可被外部篡改；
  - 修复：P0 换 PBKDF2/Argon2 + 每用户盐 + `hmac.compare_digest`；P1 输入校验 + 加锁；P2 封装 + 持久化；附完整 PBKDF2 修复代码。

### 题4 多文件定位
- **裸模型**：97s 给出 5 个可能原因 + 按文件顺序排查思路。
- **协助模式**：83.7s 先发起 `shell ls` 工具调用探索实际环境（发现为空后转为给思路），再给出「先区分 SQLAlchemy vs Redis 池耗尽 → 7 步排查顺序 → 统一 `session_scope` 上下文管理器 + `db.session.remove()` + 池参数匹配并发」的完整方案。

## 6. 关键验证：裸模型「回答为空」的真相

裸模型题1、题3 出现 `output_tokens` 接近 `reasoning_tokens`、回答为空的现象。专项验证：

- DashScope 的 `output_tokens = reasoning_tokens + message_tokens`（**共享 `max_output_tokens` 上限**）。
- 将 `max_output_tokens` 缩到 2000 复现：`reasoning=2000, output=2002`，`message item 数量 = 0`。
- 即：裸模型在 reasoning 吃满上限后，**连最终回答的 message item 都没生成**（output 数组里只有 reasoning，没有 message）。

结论：裸模型的「回答为空」= **reasoning 过度思考吃满 `max_output_tokens`，导致 message 未生成**。这是「模型无约束过度思考」与「output/reasoning 共享上限」共同作用的结果，而非模型「不会答」。

## 7. 结论

### 7.1 核心结论

**Codex 的 `prompt.md` 系统指令对 qwen3.8-max 有显著正面作用**，体现在四个方面：

1. **收敛思考**：同样的参数下，协助模式 reasoning（11882）远低于裸模型（20227），避免「思考失控」。
2. **保证产出**：裸模型在难题（题1/3）上 reasoning 吃满上限、message 未生成；协助模式始终产出完整回答。
3. **结构化与优先级**：协助模式输出「问题分类 + P0/P1/P2 排序 + 可执行修复」，裸模型只是被动答题。
4. **agent 行为**：协助模式会主动发 `update_plan`、`shell ls` 等工具调用探索环境，裸模型无此行为。

### 7.2 成本结论（反直觉）

- 协助模式每轮多传约 2500 token 的 Codex 指令（input 多约 10000 token）。
- 但 output 省下 13525 token（裸 29218 vs 协助 15693），**净省 token 约 12%**。
- 由于 output（尤其 reasoning）单价通常高于 input，实际成本节省更明显。

一句话：**`prompt.md` 系统指令不是纯开销，它用少量 input 换来了大幅 output 下降，还避免了「思考 8000 token 最后没产出」的纯浪费。**

## 8. 方法论局限与修正

1. 初始 `max_output_tokens=8000` 偏小，且与 reasoning 共享，导致裸模型「回答为空」——这既是测试参数问题，也真实反映了裸模型的过度思考行为。
2. 本测试未包含 Codex 的**工具循环**（真实协助模式还有 shell/文件编辑等工具，这里是纯文本模拟，只注入了系统指令），因此「协助模式」的 agent 能力只体现了「指令约束」这一层，工具调用部分（题1/题4 的 `update_plan`/`shell`）是模型模拟输出，非真实执行。
3. 测试为单轮 4 题，样本量小，结论为方向性判断，非统计显著性结论。

## 9. 附录

- 测试脚本：`scripts/dashscope-probe/mode_compare.py`
- 系统指令来源：`codex-rs/models-manager/prompt.md`
- 相关探测脚本：`scripts/dashscope-probe/probe.py`、`scripts/dashscope-probe/ab.py`、`scripts/dashscope-probe/bugfix.py`

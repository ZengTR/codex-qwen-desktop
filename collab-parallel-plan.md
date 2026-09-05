# 协作模式「真并行」方案（发现 + 最优解）

> 状态：待审阅（v2，已吸收评审意见）。本文档汇总代码调研结论，并给出最优解（波次并行 2-1-2-1）的完整设计。
> 说明：文中「文件:行号」以当前 checkout 为准，**会随代码漂移**；审代码请以**符号/函数名**为准，行号仅作定位线索。

---

## 1. 一句话结论

- 协作模式做「真并行」，**当前最优解（MVP）**是：每个角色一个独立 thread，并发 `turn/start`，依赖按波次编排。
- 「5 个 AI 完全同时」物理上做不到（角色间有依赖），最优形态是**波次并行 2-1-2-1**：`planner ∥ architect → coder → reviewer ∥ tester → verify`。
- 这不是「唯一真理」：长期还有两条更强的备选——(a) 给 app-server 新增 spawn RPC（方案 C2）；(b) 模型内 multi-agent v2（`spawn_agent` 工具）。作为 MVP，本文选纯客户端路径。

---

## 2. 调研发现（关键结论 + 证据）

### 2.1 同一 thread 并发 `turn/start`：不会并行，会被「steer」合并

| 环节 | 符号/位置 | 行为 |
|------|-----------|------|
| RPC 入口 | `turn_processor.rs::turn_start` | 无「该 thread 是否已有 in-flight turn」的检查 |
| 提交 op | `turn_processor.rs::turn_start_inner` | 拿 submission id 立即返回，真正「起新 turn 还是 steer」在 session 循环里异步决定 |
| steer 判定 | `core/src/session/handlers.rs`（`user_input_or_turn_inner`） | 有活跃 turn → `Steered`（合并进当前 turn），无活跃 turn → 起新 turn |
| 互斥核心 | `core/src/session/session.rs:57` | `active_turn: Mutex<Option<ActiveTurn>>` —— **每 thread 只有一把** |
| steer 实现 | `core/src/session/mod.rs`（`steer_input`） | 新输入 push 进 `active_turn.turn_state.pending_input` |

**结论**：同一 thread 第二个 `turn/start` 的输入会被追加进当前活跃 turn 的 pending 队列，在同一个模型回合里被消费，**不是并行**。每个 `CodexThread` 只有一个 `Session` + 一个 `active_turn` + 一个 session 循环，永远无法两个回合同时跑。

### 2.2 codex-rs 的原生 multi-agent：有，但客户端调不到（长期备选，非 MVP）

- 工具集存在：`spawn_agent` / `wait_agent` / `send_message` / `list_agents` / `interrupt_agent` / `followup_task`（`core/src/tools/handlers/multi_agents_v2.rs`），命名空间 `collaboration`。
- 但这是**模型在回合内自主调用的工具**，不是客户端 RPC。
- 客户端 JSON-RPC 方法面（`app-server-protocol/src/protocol/common.rs`）里**没有** spawn/subagent 方法，只有 `collaborationMode/list` 列出预设、`process/spawn`（OS 进程，与 agent 无关）。
- 子 agent 并发限流器只约束 **V2 subagent**，root thread 不受限（`core/src/agent/control/execution.rs`）。

**结论**：直接走 `spawn_agent` 不适合 desktop-shell 的外部编排（模型自主、不可控）；给 app-server 新增 spawn RPC（方案 C2，`ext/agent` 的 `AgentRunner` + `ThreadManager::spawn_subagent` 已现成）是**长期进阶方向**，不是 MVP。

### 2.3 传输层：desktop-shell 已支持并发请求多路复用

- `desktop-shell/src-tauri/src/app_server.rs::AppServerBridge::request`：每个请求唯一 id + 独立 mpsc channel。
- `dispatch_message`：stdout 线程按 id 路由响应。
- `request` 内 `inner.lock()`：并发写 stdin 串行化保护。

**结论**：前端同时发多个 `turn/start`，传输层不会打架。

### 2.4 现状澄清：现有串行五角色的面板「双 active」只是 UI，不是并行

现有（串行）实现里，`CollabPanel` 在「规划」阶段会把 **planner 和 architect 两个角色都标为 `active`**——这来自 `orchestrator.ts::mapRolesForPhase` 对 `planning` 阶段的 UI 状态映射，**实际同一时刻只有一路 Codex turn 在跑**（`collabRuntime` 的串行状态机：planning → architecting → coding → …）。

**请勿把面板上的「双 active」误认为已有并行**；它只是状态展示，本方案的波次并行才是真正的同时两路 Codex。

---

## 3. 最优解：波次并行 2-1-2-1（方案 B）

### 3.1 为什么是波次不是 5 同时

角色依赖 DAG：

```
planner ──┐
           ├──> coder ──┬──> reviewer
architect ─┘            └──> tester ──> verify
```

- reviewer/tester 没有 coder 的代码就没东西可审/可测，必须等 coder。
- planner/architect 都只需「用户任务」，可并行。
- 因此物理极限就是 3 个并行波次 + 1 个可选验证波次。

### 3.2 波次数据流

```
波1（并行 2 个独立 thread）
  planner  thread P：turn/start( buildPlanningPrompt(task) )        → 产出 ExecutionPlan
  architect thread A：turn/start( buildCollabArchitectPrompt(task) ) → 产出 ArchitectBrief
        │ 两个都完成（turn/completed 按 threadId 汇合，Promise.all 语义）
        ▼
波2（1 个 thread）
  coder    thread C：turn/start( buildCollabCoderStepPrompt(task, plan, brief, stepIndex, prior, reviewFeedback) )
        │ 完成 → 记录 filesChanged + 产出
        ▼
波3（并行 2 个独立 thread）
  reviewer thread R：turn/start( buildStepReviewPrompt(...) )  → 产出 StepReview(JSON)
  tester   thread T：turn/start( buildCollabTesterPrompt(...) ) → 产出 TestPlan(JSON)
        │ 两个都完成（汇合规则见 3.6）
        ▼
波4（可选，coder 线程）
  verify  thread C：turn/start( buildCollabVerifyPrompt(testPlan, filesChanged) ) → 通过 / 失败
        │
        ▼
  pass → done；触发返工且预算内 → 回波2；超预算 → error/带警告 done
```

### 3.3 线程模型（role → threadId）

- 每个角色一个独立 `thread/start`（参数：`model` 逐角色覆盖、`cwd`、`approvalPolicy`、`sandbox`）。
- desktop-shell 维护 `Map<CollabRoleId, threadId>`（planner/architect/coder/reviewer/tester 各一个；verify 复用 coder 线程）。
- 协作结束时把这些角色线程标记为「协作子线程」，会话列表默认折叠/隐藏，只保留一条「协作汇总」入口。
- 各 thread 是独立对话，**不共享上下文**；中间产物（plan/brief/代码 diff/测试计划）由 desktop-shell 作为下游 `turn/start` 的 `input` 文本拼接传递。

### 3.4 并发调度与通知分发（核心改造点）

现状：`onCollabTurnCompleted` 只读 `collabRunRef.current.phase`（单 in-flight 假设）。

改造后：`CollabRunState` 由「单 phase」改为「波次 + 每角色状态」：

```ts
type CollabRunState = {
  wave: 1 | 2 | 3 | 4;
  roles: {
    planner:  RoleRun; // { threadId, status: idle|running|done|error, result? }
    architect: RoleRun;
    coder:     RoleRun;
    reviewer:  RoleRun;
    tester:    RoleRun;
  };
  // …plan/brief/testPlan/stepResults/reworkBudget 复用现有字段
};
```

- 波内角色用并发 `turn/start` 启动（`Promise.all`）。
- `handleNotification` 的 `turn/completed` 按 `params.threadId` 查「哪个角色」，分发到对应 `RoleRun`；**一个波内所有角色都 `done` 才推进到下一波**。
- 现有串行转移函数（`collabAfterPlanning`/`collabAfterReviewIssue` 等）逻辑**保留**，只把「驱动方式」从串行 `await startCollabPhase(next)` 改成「波次调度器」。

### 3.5 角色 prompt / model 映射（复用现有，微调）

| 角色 | model | prompt（复用/微调） | 是否带图片 |
|------|-------|---------------------|-----------|
| planner | `qwen3.8-max` | `buildPlanningPrompt(task)`（不变） | 否 |
| architect | `qwen3.8-max`（非 easy） | `buildCollabArchitectPrompt(task)` **去掉 plan 依赖**、`perStepNotes` 改可选 | 否 |
| coder | Auto pick | `buildCollabCoderStepPrompt(task, plan, brief, stepIndex, prior, reviewFeedback)`（不变） | **是（唯一带图角色）** |
| reviewer | `qwen3.8-max` | `buildStepReviewPrompt(...)`（不变，已含只读取证） | 否 |
| tester | coder 模型 | `buildCollabTesterPrompt(task, plan, brief, stepResults)`（不变） | 否 |
| verify | coder 模型 | `buildCollabVerifyPrompt(...)`（不变） | 否 |

> **图片附件规则（写死）**：`ImageAttachment` 只进 **coder thread** 的 turn；planner/architect/reviewer/tester 均为纯文本 JSON 回合，**不带图**。避免把图片误注入 planner/架构的只读回合。

### 3.6 产物冲突与汇合规则（写死）

**（a）planner∥architect 产物冲突 → coder 侧合并规则**（写进 coder prompt）：

- `plan` 是**权威执行清单**（做什么、分几步、顺序）。
- `brief` 是**设计约束**（模块边界、接口签名、数据流）。
- 两者冲突时**以 `plan` 为准**，但 coder 必须在最终消息里**显式列出差异点**，交由 reviewer 裁决——避免静默丢弃设计约束。
- 说明：`buildCollabArchitectPrompt` 去 plan 依赖后，`perStepNotes` 从「步骤级」降级为「整体要点」，避免引用不存在的步骤 id。

**（b）reviewer∥tester 汇合与返工优先级**：

- 波3 **必须两个角色都完成才汇合**（不因一个失败提前中断另一个；两者产出都有价值）。
- 汇合后返工优先级固定：

  1. reviewer 硬失败（`hard`）→ 回 coder 返工（带 review issues）；
  2. 否则 verify（tester 计划的验证）失败 → 回 coder 返工（带 verify feedback）；
  3. 否则（`soft` 或全通过）→ 进入 done（`soft` 记录为警告，不阻塞）。

- 即优先级 **`hard 审查 > 验证失败 > soft 审查`**；任一触发返工都复用同一个 `reworkBudget`（默认 2），不按角色分开计数。

---

## 4. 改动清单（文件级）

| 文件 | 改动 | 量级 |
|------|------|------|
| `desktop-shell/src/collabRuntime.ts` | `CollabRunState` 从单 phase 改为波次 + 每角色状态；新增波次调度器（并发启动/汇合/推进）；保留现有转移函数语义 + 3.6 汇合规则 | 大（重写主体） |
| `desktop-shell/src/App.tsx` | 新增「角色 thread」管理（`thread/start` ×N + role→threadId）；`turn/completed` 按 `threadId` 分发；`dispatchCollabTurn` 改走波次调度；协作结束隐藏/折叠子线程；审批按 `threadId` 路由 | 大 |
| `desktop-shell/src/collabPrompts.ts` | `buildCollabArchitectPrompt` 去 plan 依赖、`perStepNotes` 可选；coder prompt 加 plan/brief 冲突合并规则 | 小 |
| `desktop-shell/src/CollabPanel.tsx` | 面板展示波次/每角色并行状态（`active` 可同时多角色，且**语义 = 真的在跑**，区别于 2.4 的旧 UI 映射） | 小 |
| 会话列表（App.tsx 内） | 折叠/隐藏协作子线程，保留汇总入口 | 中 |
| Rust / codex-rs | **不改** | 0 |

## 5. 风险与权衡

| 风险 | 说明 | 缓解 |
|------|------|------|
| 并发写冲突 | 波内并行的 planner/architect/reviewer/tester 都只读；**写文件的只有 coder（波2 单独）**，天然无冲突 | 波次设计已规避 |
| 模型并发配额 | 5 个 thread 同时打同一后端，可能触速率限制 | 波内最多 2 并发，可控 |
| 通知分发复杂度 | 多 in-flight turn 时 `turn/completed`/`item/*` 需按 threadId 区分 | 全部通知已带 `threadId`，改分发即可 |
| 会话列表脏 | 5 个角色 thread 会出现在会话列表 | 标记「协作子线程」默认折叠 |
| UI 流混杂 | 多 thread 同时流式输出 | 主聊天区只展示 coder 流；其余角色结果以卡片/面板展示 |
| **审批按 thread 放大** | `approvalPolicy: on-request` 的审批请求是 server-initiated，现按单 thread 处理 | 多 thread 时按 `threadId` 路由审批弹窗与 `rpc_respond`，避免张冠李戴 |
| **沙盒按 thread 放大** | 每个角色 thread 各自 `workspace-write` 沙盒 | 写权限一致；并发读写可见性由波次设计规避（只读角色在 coder 完成后再跑） |
| **Stream Recovery 按 thread 放大** | P0 恢复层已按 `hash(threadId)` 落盘隔离（`runtime/sessionPath.ts`） | 多 thread 时每个角色 thread 独立 journal/checkpoint，恢复/对账按 `threadId` 区分，不复用单 thread 假设 |

## 6. 实施阶段（建议 3 步落地）

1. **阶段 1（核心并行引擎）**：`collabRuntime.ts` 波次状态机 + `App.tsx` 多 thread 管理 + 按 threadId 分发通知 + 波次并发 `turn/start` + 3.6 汇合规则。先跑通 `planner ∥ architect → coder → reviewer ∥ tester → verify`。
2. **阶段 2（UI）**：`CollabPanel` 波次可视化 + 会话列表折叠子线程 + 主聊天区只展示 coder 流 + 审批按 threadId 路由。
3. **阶段 3（返工闭环与打磨）**：review hard / 验证失败回 coder 返工（复用现有预算逻辑）、错误态、手动返工按钮、Stream Recovery 多 thread 对账。

## 7. 验证方式

- `npx tsc --noEmit` + `npx vite build`（前端类型/构建）。
- 无 `DASHSCOPE_API_KEY` + Tauri 环境时无法端到端联调；建议在有 key 的机器上按波次手动验证：波1 两线程**并行**启动 → 波2 coder → 波3 两线程**并行**启动 → verify。
- 关键断言：波1 的两个 `turn/start` 必须**同时**发出（不等 planner 完成才发 architect）；图片只出现在 coder turn 的 input。

---

### 附：关键证据索引（符号为准，行号会漂）

- 单活跃 turn 互斥：`core/src/session/session.rs`（`Session.active_turn`）、`core/src/session/mod.rs`（`steer_input`）
- steer vs 新 turn：`core/src/session/handlers.rs`（`user_input_or_turn_inner`）
- multi-agent 工具集：`core/src/tools/handlers/multi_agents_v2.rs`
- 客户端无 spawn RPC：`app-server-protocol/src/protocol/common.rs`（已搜未找到，仅 `collaborationMode/list` 与 `process/spawn`）
- 限流仅限 V2 subagent：`core/src/agent/control/execution.rs`
- 传输层并发多路复用：`desktop-shell/src-tauri/src/app_server.rs`（`AppServerBridge::request` / `dispatch_message`）
- 现有协作五角色（串行，已实现）：`desktop-shell/src/collabRuntime.ts`、`desktop-shell/src/App.tsx`（`dispatchCollabTurn` / `startCollabPhase`）
- 面板旧「双 active」UI 映射（非并行）：`desktop-shell/src/orchestrator.ts`（`mapRolesForPhase`）

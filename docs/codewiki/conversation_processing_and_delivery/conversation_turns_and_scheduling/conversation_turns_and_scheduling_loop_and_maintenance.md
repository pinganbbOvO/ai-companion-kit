# 轮次驱动、定时任务与维护作业

`AgentLoop` 串行消费单个会话的输入，通过宿主提供的 `onTurn(inputs, ctx)` 执行轮次。定时任务到期后也走这条输入路径。维护作业由独立的处理器执行，`prepareMaintenancePlan` 先验证提案并保存经过授权的输入，宿主再把作业描述交给生命周期管理。核心实现见 `packages/companion/src/agent-loop.js` 和 `packages/companion/src/maintenance/plan.js`。轮次与调度的批次细节见[输入批处理与会话窗口](conversation_turns_and_scheduling_input_batching.md)。

```mermaid
flowchart LR
  H["会话宿主"] -->|消息与事件身份| L["AgentLoop"]
  T["定时器与任务台账"] <-->|触发与记录结果| L
  L <-->|冻结与确认批次| I["Inbox"]
  L -->|输入与结构化上下文| C["宿主轮次回调 onTurn"]
  H -->|提案与授权| P["prepareMaintenancePlan"]
  P -->|保存授权输入| S["JobInputStore"]
  P -->|返回作业描述| H
  H -->|提交作业描述| L
  L -->|运行维护作业| M["维护处理器"]
  M -->|按作业标识读取输入| S
  L -->|保存状态与延迟输入| F["生命周期文件"]
```

## 轮次与批次

`AgentLoop` 构造时要求 `onTurn` 为函数。会话处于 `active` 时，`followup` 把新输入放入轮次队列并请求启动驱动，`steer` 把输入放入步骤队列并请求唤醒，`inject` 放入步骤队列但跳过唤醒。驱动只有在会话为 `active` 且存在轮次事件时才启动。入队返回布尔值，重复事件视为已接受，溢出或关闭返回 `false`。事件身份优先取 `meta.eventId`、`meta.sequence`、`meta.receivedAt`，其次取载荷的 `eventId`、`receiveSequence`、`receivedAt`，普通入队缺失的身份由 `Inbox` 补齐。实现见 `AgentLoop.#identityOf`、`#enqueue`、`#wake`。[输入批处理与会话窗口](conversation_turns_and_scheduling_input_batching.md)

默认批次冻结到首个轮次事件，包含该事件及前面的步骤事件。启用 `coalesceTurns` 后，首批按 `maxTurnBatchItems` 冻结当前已排队的事件，默认上限为 12。同一轮从 `step: 0` 开始，后续步骤只冻结步骤事件。回调运行期间新增的轮次事件留给下一轮。`ctx` 提供 `turn`、`step`、`loop`、`signal`、`batchId`、`frozenAt`、`attempts`、`events`、`task`、`tasks` 和 `inbox`。`events` 包含事件身份和队列类别，并在有对应记录时附带任务元数据。`task` 是首项任务或 `null`。实现见 `AgentLoop.#drain`。

```mermaid
sequenceDiagram
  participant H as 会话宿主
  participant L as 轮次驱动
  participant I as 收件箱
  participant C as 轮次回调
  H->>L: followup(input, meta)
  L->>I: 入队并冻结批次
  L->>C: onTurn(inputs, ctx)
  H->>L: 回调期间提交后续输入
  L->>I: 保留在待处理队列
  alt 回调正常返回
    L->>I: 确认当前批次
  else 回调抛错
    L->>I: 按中断状态和次数确认、重排或留档
  end
  L->>I: 冻结后续步骤或下一轮批次
```

- 正常返回即确认批次，包括静默返回。抛错且 `signal` 已中断时，批次按已消费处理。其余异常按 `batch.attempts + 1 < maxAttempts` 决定是否重排至队首，耗尽后进入 `failedBatches()`，可用 `replayFailed()` 显式重放。`maxAttempts` 默认为 1。轮次错误回调收到 `outcome`、批次和任务信息，错误回调自身的异常被隔离。见 `AgentLoop.#settleFailedBatch`。
- `pendingEvents()` 查看尚未冻结的事件。`cancel({ keepInbox })` 中断当前回调，默认清除待处理事件，并保留失败批次。`close()` 关闭驱动、清除计时器和收件箱（含失败区），并保留调度记录。回调通过 `AbortSignal` 协作处理取消。`whenIdle()` 等待轮次活动稳定，未来定时器、睡眠期间的延迟输入和维护作业各有独立状态。见 `AgentLoop.cancel`、`close`、`whenIdle`。

## 定时任务

| 接口 | 行为 |
| --- | --- |
| `scheduleTask(input, delayMs, target, options)` | 返回结构化结果。可通过 `options.taskId` 指定稳定标识。已有活动记录返回 `duplicate: true`，台账中已有同标识返回 `already-terminal`。 |
| `schedule(...)` | 兼容接口，成功返回带 `taskId`、`dueAt`、`status` 的取消函数，失败返回 `false`。 |
| `cancelTask(taskId, { reason, actor })` | 移走活动记录、清除计时器并写入取消墓碑。返回 `persisted` 反映写入结果。已经进入收件箱的事件仍由批次流程处理。`cancelScheduled(predicate)` 批量匹配活动记录。 |
| `recordTaskOutcome(taskId, options)` | 回填 `sent`、`partial`、`failed` 或 `unknown`，可附回执或错误。相同状态的台账记录返回 `already-recorded`，已进入其他终态的记录返回 `already-terminal`。 |
| `scheduledTasks()`、`pendingTasks()` | 前者返回通过 `validScheduledTask` 的活动记录。后者汇总活动区和台账里的非终态记录，并按 `dueAt` 排序。 |
| `taskStates()`、`taskRecord(taskId)`、`scheduledDiagnostics()` | 分别读取全量状态、单项记录和最近诊断。快照为浅层复制，调用方应避免修改共享的嵌套值。 |

活动任务默认上限为 32，`delayMs` 经数值转换后须在 0 至 7 天内。目标只接受 `next-turn` 或 `next-step`，默认 `next-turn`。输入须为非数组对象且至少有一个键，可选 `intent` 必须属于 `SCHEDULE_INTENTS`，字符串 `text` 须包含非空白内容且长度不超过 500，JSON 序列化后上限为 4096 字节。内部 `validScheduledTask` 用于活动任务快照筛选，另检查长度为 1 至 128 的 `taskId ?? id`、可转换为有限数值的 `dueAt`，以及可省略的目标。磁盘恢复另用 `normalizePersistedTask`，兼容旧的 `{ id, input, target, dueAt }`。见 `packages/companion/src/agent-loop.js` 和 `packages/companion/src/actions.js`。[提醒解析与动作](../model_persona_and_prompt_budget/model_persona_and_prompt_budget_role_and_actions.md)

```mermaid
flowchart TD
  A["创建任务并保存 queued"] --> B["挂载计时器"]
  B --> C["到期后记录 processing 与尝试次数"]
  C --> D{"收件箱接受事件？"}
  D -->|否，驱动仍开启| E["退回 due 并延时重试"]
  E --> B
  D -->|是| F["批次消费任务事件"]
  F -->|宿主回填结果| G["保存回执状态"]
  F -->|批次确认、中断或失败留档且未回填| J["记录 delivery_pending"]
  J -->|宿主回填结果| G
```

到期时以 `task:<taskId>` 作为事件标识去重，先记录 `processing`、`firedAt`、`lateByMs` 和 `attempt` 再入队。`next-step` 仅在驱动已运行时走步骤队列，其余情况走轮次队列并遵循睡眠规则。入队失败且驱动尚未关闭时，重置触发字段与尝试次数，保留 `dueAt`，约 1 秒后重试。创建时写入失败会撤销活动记录并返回 `store`，触发时写入失败会记录 `fire-write-failed`，仍尝试入队。见 `AgentLoop.scheduleTask`、`#onTaskTimer`。

批次处理结束后，仍处于 `processing` 的任务进入 `delivery_pending`，平台回执由宿主通过 `recordTaskOutcome` 回填。失败留档的批次保留任务元数据供显式重放，重放会再次调用 `onTurn`。任务终态集合为 `sent`、`partial`、`failed`、`canceled`、`expired`，`unknown` 仍可核对。见 `AgentLoop.#settleDeliveredTasks`、`DELIVERY_TASK_STATUSES`、`TERMINAL_TASK_STATUSES`。[回复对齐与投递回执](../reply_planning_and_delivery/reply_planning_and_delivery_alignment_and_receipts.md)

### 持久化与恢复

可选 `scheduledFile` 保存活动记录，去掉末尾 `.json` 后加 `.records.json` 得到台账路径。先写台账，再写活动文件，每份文件独立通过临时文件和重命名替换。未传入 `scheduledFile` 时状态只保存在内存中。台账默认以 256 条为清理目标，`delivery_pending`、`unknown`、`pending` 跳过清理，因此未决记录可能超过此值。单任务历史保留最近 32 条，诊断保留最近 64 条。见 `AgentLoop.#persistAll`、`#writeJson`、`#trimLedger`。

构造时调用恢复逻辑，也可手动调用 `restorePersistedTasks()` 查看分类计数。恢复先加载台账并跳过已知标识，再处理活动文件。`readScheduledFile(file)` 是兼容读取接口，文件缺失或顶层值不是数组时返回空数组，其余读取或解析错误向调用方抛出。见 `AgentLoop.restorePersistedTasks`、`#classifyRestored`。

| 活动文件中的情况 | 恢复行为 |
| --- | --- |
| 存在已触发证据，或状态为 `unknown`、`pending` | 转入台账 `delivery_pending`，等待显式核对。分类器先检查已触发证据，再检查终态。 |
| 合法的未来任务 | 恢复 `queued` 并挂载定时器。超过当前时刻 7 天的记录进入 `expired`。 |
| 到期且处于允许窗口 | 保留原 `dueAt`，记录迟到时长，以 `next-turn` 恢复。 |
| 超过到期窗口 | 普通任务进入 `expired`，默认窗口 24 小时。`input.proactive === true` 的任务进入 `canceled`，默认窗口为 0。两种比较均使用严格大于。 |
| 本次恢复可挂载任务超限 | 优先按 `dueAt` 保留较早任务的挂载资格，超出项在活动区标记 `pending`，可在此次运行释放槽位后重新挂载。再次启动时持久化的 `pending` 按上面的待核对规则分类。 |
| 无效或重复的活动记录 | 保留原始条目并产生诊断。首条标识有效的规范化记录参与恢复。活动文件格式损坏时，下次写入前尝试改名备份。 |

修改恢复或投递逻辑时，重点核对台账优先级、触发写入失败路径、重放回调副作用和台账裁剪。上述机制约束本地事件和记录，平台确认以宿主回填的结果为准。见 `AgentLoop.#readActiveStore`、`#readLedgerStore`、`#releaseOverCapacity`。[主动回访策略](../../presence_and_proactive_engagement/wake_and_proactive_contact_policy.md)

## 维护计划与睡眠生命周期

`prepareMaintenancePlan(proposal, options)` 先复制并验证提案。宿主提供非空 `planId`，可以提供 `contextVersion` 来拒绝过期提案。`proposal.jobs` 必须为数组，每项需要字符串 `kind`，且不能携带 `jobId`。支持的三类作业是 `memory-organize`、`topic-plan`、`learning-dataset`，其提案输入须为非数组对象。单项标识由 `SHA-256(JSON.stringify([planId, index]))` 生成，同一计划标识下的作业顺序会影响标识。见 `packages/companion/src/maintenance/plan.js` 的 `prepareMaintenancePlan`、`MAINTENANCE_KINDS`。

- 支持的作业需要出现在 `enabledKinds` 中，并要求 `authorizeInput` 和 `inputStore`。规划器等待 `authorizeInput({ kind, input, contextVersion, signal })`，复制返回的对象，再用 `saveInput(jobId, { kind, input, createdAt })` 写入。返回的排队描述只携带作业元数据，执行时按标识读取输入。见 `prepareMaintenancePlan`、`JobInputStore.saveInput`。[作业输入存储](../../external_tools_and_action_controls/qzone_mcp.md)
- 无提案返回 `blocked`，结构无效或上下文过期返回 `rejected`。逐项处理时，不支持的类型被拒绝，缺少能力时阻塞，授权或存储异常分别记录失败原因。训练别名由 `isTrainingKind` 忽略大小写识别，对应的阻塞作业仍出现在 `jobs` 中。已有相同输入沿用原始创建时间并在 `outcomes` 标记 `duplicate`，同标识下类型或输入冲突则记录 `maintenance-job-id-conflict`。最终 `prepared` 表示逐项检查结束，各项结果以 `outcomes` 为准。见 `prepareMaintenancePlan`、`JobInputStore.saveInput`。
- 规划器在处理每项前、授权返回后和保存成功后检查 `signal`。中断时最终返回 `canceled` 和空 `jobs`，已经保存的输入仍留在存储中。见 `prepareMaintenancePlan`。

宿主将作业描述交给 `sleep(jobs)`。`AgentLoop` 通过 `transitionLifecycle` 计算睡眠状态，再保存生命周期和延迟输入。`sleep` 按 `jobId` 沿用已完成的作业记录；延迟输入数与 `inbox.pendingSize` 之和大于 `maxPending` 时返回 `sleep-inbox-full`。深睡时会移出所有通道的待处理事件，并保留 `lane` 等元数据；后续 `followup`、`steer`、`inject` 均进入延迟列表，缺失的 `receivedAt` 补为当前时间。接收新延迟条目前，延迟输入数与 `inbox.pendingSize` 之和必须小于 `maxPending`（默认 64）。生命周期写入失败会回滚状态和延迟列表，并将移出的事件按原通道放回收件箱。浅睡收到轮次输入时记录唤醒请求，转为 `active` 后继续入队。维护结束会重新计算睡眠状态，宿主可在活跃时调用 `releaseDeferredInputs({ limit })` 按序释放。延迟记录在批次正常确认后清理并写回。`lifecycleSnapshot()` 可查询状态、作业、唤醒请求和延迟记录。见 `AgentLoop.sleep`、`#enqueue`、`#ackDeferredInputs` 和 `packages/companion/src/lifecycle.js` 的 `transitionLifecycle`。

维护驱动依次处理 `queued` 作业，先持久化 `running`，再调用自定义 `onMaintenanceJob` 或由 `maintenance` 配置构造的处理器。处理器以 `onMaintenanceJob(job, { signal })` 调用。`cancelMaintenance()` 中断维护专用的 `AbortController`，不等同于轮次取消；驱动在下一项开始前将剩余 `queued` 作业标记为 `canceled`，错误为 `maintenance-canceled`，并持久化。正常返回记 `completed`；抛错时若信号已中断则记 `canceled`，否则 `MAINTENANCE_BLOCKED` 记 `blocked`，其余异常记 `failed`。因此不响应信号而正常返回的处理器仍会记为完成。缺少处理器也属于阻塞。作业结果落盘失败时保留内存中的 `running` 状态并返回 `store`，执行端副作用可能已经发生。配置 `lifecycleFile` 后，构造时读取版本为 1 的状态文件，将恢复出的 `running` 作业转回 `queued`，宿主通过 `resumeMaintenance()` 启动恢复执行。`retryMaintenance(jobIds)` 仅把匹配的 `blocked` 或 `failed` 作业重新排队。见 `AgentLoop.#drainMaintenanceJobs`、`#restoreLifecycle`、`packages/companion/src/maintenance/job-handler.js` 的 `createMaintenanceJobHandler`。[生命周期与作业处理](../../memory_reflection_and_state_maintenance/state_and_maintenance/state_and_maintenance_lifecycle_and_jobs.md)

### 睡眠控制器与互动唤醒

`packages/companion/src/autonomy/sleep-controller.js::createSleepController` 串联决策、`prepareMaintenancePlan` 和 `loop.sleep`。构造时要求 `loop.sleep` 与 `loop.lifecycleSnapshot`，否则抛出 `TypeError('sleep-loop-required')`。`considerRest(context, options)` 仅在 `active` 时调用 `provider.complete`，用途为 `internal-life`；上下文序列化长度上限为 65536，输出文本上限为 32768，请求预算为 `maxInputChars: 131072`、`maxOutputTokens: 4096`。`requestRest(context, { jobs, reasonCode, ...options })` 不调用模型，默认原因为 `owner-rest`。

两种请求共享串行门：关闭、已有请求运行、存在 `queued` 或 `running` 作业时分别拒绝为 `closed`、`sleep-request-running`、`maintenance-running`。上下文必须带非空字符串 `contextVersion`；可注入 `readContextVersion`，在决策前、决策后和计划准备后复查版本，过期返回 `stale-context`。合法的 `continue` 决策返回 `continued`；休息决策要求时钟为有限数，并准备维护计划。仅当计划为 `prepared`、逐项结果均为 `queued` 或 `blocked`、作业数与提案一致时才调用 `sleep`，否则返回 `maintenance-plan-incomplete`。这也意味着规划器的 `duplicate` 结果不会被控制器视为完整计划。常规拒绝形如 `{ ok: false, status: 'rejected', reason, jobs: [] }`，计划准备后的拒绝可附带 `plan`。

`wake(input, { ports })` 先规范化事件。深睡只接受 `message`，通过 `followup` 延迟保存，返回 `deferred` 或 `rejected`，其他事件返回 `deep-sleep`。非深睡要求 `autonomyController.handleEvent`，先中断当前休息请求，再调用 `loop.wakeForInteraction(event)`，成功后将事件与 `ports` 交给自主控制器。`AgentLoop.wakeForInteraction({ eventId, receivedAt })` 提交并持久化 `wake-signal`；关闭或深睡分别返回 `closed`、`deep-sleep`，写入失败回滚并返回 `store`，不直接启动轮次回调。

请求的 `options.signal` 贯穿模型、授权与计划准备；等待 `sleep` 期间中断会调用 `cancelMaintenance()`。控制器的 `cancel()` 同时中断请求与维护，`resumeMaintenance()` 转交循环；`close()` 禁止后续请求、中断当前请求并等待 `loop.close()`，不额外承诺维护作业已结束。见 `createSleepController`、`AgentLoop.cancelMaintenance`、`AgentLoop.wakeForInteraction`。

## 包入口与回归验证

`packages/companion/package.json` 声明 Node.js `>=18`、ES 模块和公开子路径 `ai-companion/agent-loop`，维护计划文件位于包内源码。根目录 `package.json` 将 `npm test` 与 `npm run verify` 都映射到 `node scripts/verify.mjs`。[包入口与运行引导](../../build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md)

- 修改冻结、确认或重放边界时，检查 `packages/companion/test/agent-loop-inbox.test.mjs` 与 `packages/companion/test/agent-loop-coalesce.test.mjs`。
- 修改睡眠、恢复或延迟释放时，检查 `packages/companion/test/agent-loop-lifecycle.test.mjs`、`packages/companion/test/agent-loop-lifecycle-host.test.mjs` 与 `packages/companion/test/agent-loop-maintenance-integration.test.mjs`。
- 修改授权、作业标识或处理器时，检查 `packages/companion/test/maintenance-plan-flow.test.mjs` 与 `packages/companion/test/maintenance-job-handler.test.mjs`。可从仓库根目录运行 `node --test packages/companion/test/maintenance-plan-flow.test.mjs` 单独验证计划链路。

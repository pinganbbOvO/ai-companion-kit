# 芙兰提醒管理契约（阶段 B · 创建 / 查询 / 取消 / 状态）

> **范围说明（2026-11-27）**：本文件只约束用户明确委托的提醒任务及其真实投递状态，不定义芙兰一般主动联系或自主生活的行为策略。总体主动性与睡眠方向见[芙兰项目总纲](flandre-product-charter.md)。不要把提醒的固定过期、冷却或重试规则套到她是否主动聊天的判断上。

> **状态（2026-11-17 文档治理）：源码与离线用例存在；真实 QQ 人工验收与故障注入仍未做；阶段 B 未通过。**
> 本文只规定阶段 B 提醒管理增量的接口与边界，不宣称工具已在真实 QQ 上通过人工验收，也不宣称阶段 B 通过。
> “已实现/已验收”两个词严格区分：前者指仓库源码与自动化用例，后者只指人工场景。
> 生效前提：任务可靠性质量门槛（`docs/flandre-target-design.md` §5.1–§5.4）通过；S1 集成新增 36 通过、flandre 266，QQ presence 默认关闭且只 owner；**无真实平台验收**（见 [flandre-execution-plan.md](flandre-execution-plan.md)）。
> 行号说明：代码变动后以文件+符号为准，行号只作辅助定位。

## 0. 在文档体系中的位置

| 文档 | 角色 |
|---|---|
| `docs/flandre-target-design.md` §5 | 任务生命周期与投递事实的目标条款 |
| `docs/flandre-target-design.md` §6 阶段 B | 本增量所属阶段与退出条件 |
| 本文 | 提醒“创建 / 查询 / 取消 / 状态”四个动作的对外契约 |
| `docs/flandre-memory-contract.md` | 记忆侧同类契约（本增量不涉及） |

本文不修改目标条款，也不引入新的人格、主动行为或语音范围。

## 1. 范围与非目标

**范围**：模型可见的提醒管理工具，以及它们在 QQ 私聊入口的作用域、返回字段与失败语义。宿主实现复用既有 `AgentLoop` 任务台账（`packages/companion/src/agent-loop.js`）。

**非目标（本增量明确不做）**：

- 不新增过期时限、不修改现有过期默认值；
- 不改变核心任务 API 的返回形状与时间格式（`dueAt` 仍是毫秒；ISO 只在展示层生成）；
- 不新增自动重试、自动重放或自动取消；
- 不改变主动回访的触发、冷却与限额；
- 不改变人格、角色卡、提示词分区；
- 不引入新的产品决策项。

## 2. 工具契约

### 2.1 `schedule_create`（返回值补全）

创建只在宿主**接受并完成既有持久化之后**返回成功。成功返回是一个结构化对象，**不是只含三个字段**；当前 QQ 入口的实际形状如下（`AgentLoop.scheduleTask()` 的结果 + 入口补充的兼容字段）：

| 字段 | 来源与含义 |
|---|---|
| `ok` | 布尔；只有持久化成功才为 `true` |
| `taskId` | 宿主生成的稳定任务 id，与任务台账、journal 中的 id 一致 |
| `dueAt` | 原定到期时间，**纪元毫秒**（`AgentLoop` 记录的 `dueAt` 原样透出）；不是 ISO 字符串，也不是“剩余秒数” |
| `status` | 创建后的初始状态，**取宿主返回**；`scheduleTask()` 返回前已把记录从 `created` 推进到 `queued`，所以当前通常是 `queued` |
| `intent` | 归一后的意图（`reminder` / `follow-up` / `check-in`），用于把刚建的任务和用户原话对齐 |
| `due_in_ms` | 兼容字段：距到期的毫秒数，保留旧调用方行为 |

**时间格式分工（刻意如此）**：核心任务 API 不改成 ISO，`schedule_create` 交回毫秒；`schedule_list` 的 `dueAt` 才是 ISO 8601 字符串（无有效时间时为 `null`）。同一任务两处格式不同是展示层转换的结果，不是不一致。

除 `taskId`/`dueAt`/`status` 外的既有字段保持向后兼容。未完成持久化时**不得**返回成功，也不返回 id；失败返回结构化原因。

### 2.2 `schedule_list`（只读）

- 作用域：**只读当前可信私聊会话 + 当前用户**的提醒任务（`isScopedReminder`：同会话 `key`、同 `userId`、`kind=scheduled`、`intent=reminder`、非 `proactive`）；不跨会话、不跨用户。
- 类型：**只提醒**；主动回访与自主活动不在此列。
- 数量：默认 `10` 条，上限 `20` 条；超出用 `truncated=true` 明确告知，不静默截断。
- 排序：`active`（还会触发）按 `dueAt` 正序；`history`（已触发或已结束，含结果未确认）按 `dueAt` 倒序；同级按 `taskId` 稳定排序。
- 过滤：`status` 取 `all` / `active` / `history` / 任一精确任务状态；**省略或空值按 `all` 处理（有界默认）**，非枚举值返回 `invalid-filter` 并附 `allowed` 列表。`task_id` **显式给出但为 `null`、空白、非字符串或超长**时返回 `invalid-task-id`，**不得**退化成“列出全部提醒”；完全省略 `task_id` 才是正常列表。
- **返回信封**：`ok`、`count`（本次返回条数）、`total`（过滤后总数）、`limit`、`truncated`、`status`（实际生效的过滤值）、`reminders`（数组）。
- **每条提醒允许的字段**：`taskId`、`title`、`intent`、`dueAt`（ISO 或 `null`）、`status`（内部状态名）、`outcome`（模型可见词汇：`pending` / `in-progress` / `unconfirmed` / `acknowledged` / `partially-acknowledged` / `failed` / `canceled` / `expired`）、`acknowledged`（**只有 `status=sent` 才为 `true`**，`unknown`、`delivery_pending` 恒为 `false`）、`stage`（`active` / `history`）、可选 `reason`（仅当内部原因码命中安全白名单时才出现，并已翻成一句人话，例如“超过时限没发出去”）。
- **`acknowledged` 的口径**：只表示**平台回执确认收下**（任务状态 `sent`），**不代表对方已读**，也不保证拿到了 `message_id`。`accepted` 与 `confirmed` 的区别保留在投递回执里，不在这里折叠。
- **`title` 的边界**：它是**面向用户的提醒标题**，只取任务当时保存的 `topic` / `title`，并做空白归一与长度截断；**不回退**到 `input.text` / `sourceText`（那是原始输入内容，不外露）。
- **禁止返回**：原始台账记录、`input` 的其他字段（尤其 `sourceText` 原话）、`key` 与用户元数据、会话标识、投递回执、`messageId`、错误对象与堆栈、幂等键、内部原因码原文、诊断细节。未命中白名单的原因码直接丢弃，不外泄。
- 只读：不得因查询而改写状态、重置计时器或补发。

### 2.3 `schedule_cancel`

- 只接受**精确 `task_id`**，且必须有用户**明确要求取消**的语义。
- 参数校验与列表不同（这是刻意的，两者语义不同）：取消时**缺 id、`null`、空串、纯空白**一律按“没给”处理 → `task-id-required`（让模型去问是哪一条）；**非字符串或超长** → `invalid-task-id`。这两种都不得退化成“取消最近一条”或“取消全部”。
- 列表则相反：**显式给了** `task_id`（哪怕是 `null`、空串、空白、非字符串、超长）就是“给了但没给对” → `invalid-task-id`；只有**完全省略**才是正常列表。
- 目标明确：直接取消，不做二次确认。
- 目标有歧义（多条都可能命中、指代不清）：**只追问一次**澄清，然后等待用户回答，**不得**猜测、不得“取消全部”、不得默认取消最近一条。
- 不提供任何自主取消路径：模型不得在用户没要求时取消任务；主动回访过期仍走宿主既有规则，不经过本工具。
- 可取消集合只有“还没触发的活动任务”（`created` / `queued` / `due` / `pending`）。
- 已触发（`processing` / `delivery_pending` / `unknown`）或已终结（`sent` / `partial` / `failed` / `canceled` / `expired`）：**拒绝并原样返回真实状态**（`not-cancelable` + `status` / `outcome`），不复活、不重发、不把 `unknown` 说成已取消。
- **唯一幂等成功**：重复取消已经是 `canceled` 且**持久化已确认**的任务，返回 `ok:true` 且 `alreadyCanceled:true`。重复取消 `expired` **不算成功**，按终态拒绝处理。
- 落盘失败（`AgentLoop.cancelTask()` 未回报 `persisted:true`）：返回 `ok:false`、`error:'store-failed'`、`persisted:false`，并如实说明“不确定是否已持久化取消”。**耐久性证据按 loop 记录**（`durabilityStore`，进程内瞬态、不落第二份盘）：**同一进程内**上一轮落盘失败后，这一轮重复取消仍然报 `store-failed`，不会因为内存里已是 `canceled` 就变成成功（重启语义见 §5）。

## 3. 状态语义

| 状态 | 含义 | `schedule_cancel` 行为 |
|---|---|---|
| `created` / `queued` / `due` / `pending` | 已创建、等待到期 | 可取消（写 `canceled` 终态与墓碑） |
| `processing` / `delivery_pending` | 已触发，投递结果未确认 | 拒绝，保留真实状态 |
| `unknown` | 未核验；**不是** `AgentLoop` 的终态之一，但同样不可取消 | 拒绝，保留 `unknown` |
| `sent` | 平台回执确认的分段 | 拒绝 |
| `partial` / `failed` | 部分送达 / 明确失败 | 拒绝 |
| `expired` | 终态 | 拒绝（不写新状态，也不算幂等成功） |
| `canceled` | 终态 | 幂等返回成功（`alreadyCanceled`，仅在持久化已确认时） |

口径说明：`AgentLoop.TERMINAL_TASK_STATUSES` 只有 `sent` / `partial` / `failed` / `canceled` / `expired`；`processing`、`delivery_pending`、`unknown` 属于“已触发但结果未确认”，不受终态集合约束（它们由“不自动重发、待用户决策”约束）。`schedule_cancel` 对这两组都拒绝，避免把不确定状态伪装成已取消。

`sent` 只表示平台确认；`unknown` 必须原样呈现为“不确定”，不能说成“已取消”或“已发送”。

## 4. 权限与作用域

- 只在**当前可信私聊（`ownerIds` 白名单内）**生效；真实群聊与非白名单私聊在入口更早就被忽略（`qq.js` 的 `resolveMessageScope`），模型没有调用机会。
- 定时/提醒触发轮（`scheduled`）与群聊轮：入口层 `taskAdminUnavailableReason` 直接拒绝 `schedule_list` 与 `schedule_cancel`，因为此时没有可信的“当前私聊 + 当前用户”。
- 破坏性或低层测试若直接调用群聊处理器桩，**也必须有拒绝行为**：不得因为绕开入口就放行提醒管理动作（该守卫已有自动化用例覆盖；真实群聊/非 owner 流量的在线验证仍未做）。
- **被更新消息取代的轮次**（`superseded`）限制的是**写操作**，不是读：`schedule_list` 仍可只读返回该作用域内数据（不改状态）；`schedule_cancel` 与创建必须拒绝，返回“这一轮已过期，需要按最新消息重新确认”。
- 工具选择仍由模型决定；本文不承诺对模糊自然语言“数学上必然正确”的理解。理解不确定时，允许拒绝并追问。

## 5. 持久化与失败语义

- **创建与取消这类写操作**的成功返回，都必须对应**已确认落盘**的写入；`schedule_list` 是只读查询，成功返回**不代表发生任何落盘**。
- 落盘失败要区分两件事：**内存里可能已经变了，磁盘没有确认**。此时不得返回成功，也不得说“已经取消了”，应表述为“**无法确认已持久化取消，重启后这条提醒可能重新出现**”，而不是绝对的“未生效”。
- 耐久性证据按 loop 记录（`durabilityStore` + `markDurability`/`canceledDurability`）：适配器每轮新建，但同一进程内上一轮落盘失败的事实会被带给这一轮，**重复取消不会变成 `persisted:true`**。该证据是**进程内瞬态**：进程重启后它不再存在，因此**不要指望“未确认”状态跨重启保留**。
- 重启后的行为取决于磁盘上到底写了什么：若磁盘仍是**未取消的活动记录**，恢复后就是一条真实的待触发提醒，用户再取消时必须**真正重新执行一次取消**；若磁盘里已有 `canceled` 墓碑，恢复出来就是 `canceled`，此时重复取消返回幂等结果。两种情况都不需要依赖内存里的耐久性标记。
- 查询只读：适配器不解析磁盘文件、不校验台账完整性；快照 API 不可用（`AgentLoop.taskStates()` 缺失或作用域不完整）时返回结构化 `unavailable`，不伪造空列表。
- 取消的墓碑（原因、时间、触发者）只由宿主写入，模型不能自拟。

## 6. 与既有实现的复用关系

- 复用 `AgentLoop`：`scheduleTask()`（结构化 `{ ok, taskId, dueAt, status }`）、`cancelTask()`（写 `canceled` 墓碑并回报 `persisted`）、`taskStates()` / `taskRecord()` / `pendingTasks()`（只读查询源）、`recordTaskOutcome()`（投递回填）。
- 不新增第二套任务存储；不直接读写 `scheduled-*.json` 与 `*.records.json`。
- 入口层只做三件事：作用域判定、参数校验、把允许字段投影成对模型可见的结果。
- **能力边界**：适配器只消费 `AgentLoop` 的内存快照，不解析磁盘文件、不做完整性校验，也不保证读不懂的记录都被诊断出来；存储健康以 `AgentLoop.scheduledDiagnostics()` 与 journal 为准，本契约不为此兜底，也不承诺“抛错一定被拦住”。快照 API 缺失或不可用时只承诺结构化 `unavailable`。

## 7. 验收（交付时逐条给出证据）

1. `schedule_create` 成功返回含 `taskId`、`dueAt`（毫秒）、`status`，且与台账、journal 中的 id 一致；持久化失败时无 id、无成功。
2. `schedule_list` 默认 10 / 上限 20；信封字段齐全且 `truncated` 与 `total` 自洽；只含提醒；只含白名单字段（含 `outcome`/`acknowledged`/`stage`）；`task_id` 显式非法时返回 `invalid-task-id` 而非放大成全量；跨会话与跨用户查询为空；查询不改状态。
3. `schedule_cancel` 精确取消后状态为 `canceled` 且写墓碑；缺 id/`null`/空串/空白 → `task-id-required`，非字符串/超长 → `invalid-task-id`；重复取消 `canceled` 仅在持久化已确认时幂等成功；对 `processing`/`delivery_pending`/`unknown`/`sent`/`partial`/`failed`/`expired` 拒绝且不改写（重复 `expired` 不算成功）；歧义目标只追问一次且不落任何状态变更。
4. `scheduled`、群聊（含直接调用处理器桩）、无身份轮次的 `list`/`cancel` 均被拒绝且无副作用；`superseded` 轮次的 `list` 只读可用、`cancel` 被拒绝。
5. 落盘失败路径返回 `store-failed` 与“无法确认已持久化取消”，不出现“已完成”的可见文案；**同一进程内**同一目标再次取消不得变成 `persisted:true`；重启后按磁盘真实内容表现为“仍待触发”或“已取消”，不靠内存标记。

**证据分级**：离线伪模型集成检查（`node --test`，不联网、不发真实消息）只能证明契约实现；**真实 QQ 人工验收另做**，两者不得混写，也不得互相替代。

**本增量证据（历史 QA，非本文档本次执行）**：适配器用例 29 条、入口集成 21 条、聚焦用例 50 条（含在 205 中，不重复计数）；2026-10-30 QA 记录 Flandre 205/205、core 252/252，`node --check` 退出 0，`scripts/check.mjs` 退出 0（138 通过、11 条启发式警告）。2026-11-17 审计记录（第一波派发前）：flandre 222/222、core 252/252、check 139。2026-11-17 当前实现验收：S1 新增 36 通过、flandre 266；最终统一 QA check 195/0/18warn；均为离线/合成证据，不是真实 QQ 验收。详见 `docs/reports/flandre-reminder-admin-acceptance-2026-10-30.md`、`docs/reports/project-progress-audit-2026-11-17.md`、`docs/reports/flandre-implementation-acceptance-2026-11-17.md`、`docs/reports/flandre-final-qa-2026-11-17.md`。

**仍未做**：真实 QQ 人工走查（用真号发一句话触发工具选择）、真实故障注入（真断线、真超时、真落盘失败）。因此本契约状态是“源码与离线用例存在、S1 集成新增 36 通过/flandre 266、真实平台验收待办”。

## 8. 未决与后续

- 阶段 A 的工程默认已记录在 `docs/flandre-decisions.md`（A4/A5/B32）：提醒过期时限 24h、离线补发沿用现有逐条恢复、手动重放仅显式请求、不自动提示 unknown；这些是工程默认，不是用户确认。
- 记忆侧用户可见命令（`/忘记这件事`、`/清空记忆`）属另一增量；`docs/flandre-decisions.md` A3 的工程默认是**暂不新增**（U6 可选），见 `docs/flandre-memory-contract.md` §10。
- 本契约不含本地在场/传感器范围；那部分以 `docs/flandre-presence.md` 与对应验收报告为准，本增量不评估。
- 自然语言工具选择仍由模型决定：模型可能不调用 `schedule_list`/`schedule_cancel`，也可能选错 `taskId`；这属于模型行为，不是本契约能保证的。
- 小问题（仅记录，不在本增量修）：`scripts/flandre-presence-host.ps1` 的 `#requires` 位于注释帮助之前时，`Get-Help` 可能不显示注释帮助；语法解析与运行不受影响。

## 9. 来源索引（优先按符号，行号仅供定位）

| 主题 | 位置 |
|---|---|
| 工具名与 schema | `examples/flandre/task-admin-tools.js`：`TASK_ADMIN_TOOL_NAMES`、`TASK_ADMIN_TOOL_SCHEMAS` |
| 作用域判定 | 同上：`isScopedReminder` |
| 状态过滤枚举 | 同上：`REMINDER_STATUS_FILTERS`、`readStatusFilter` |
| 参数校验（不放大查询/取消） | 同上：`readListTaskIdArg`、`readTaskIdArg` |
| 列表投影与信封 | 同上：`projectReminder`、`createReminderAdmin().list` |
| 可取消集合与终态拒绝 | 同上：`CANCELABLE_SET`、`FIRED_SET`、`TERMINAL_SET` |
| 耐久性证据 | 同上：`durabilityStore`、`markDurability`、`canceledDurability` |
| 可见 outcome / 安全原因白名单 | 同上：`OUTCOME_BY_STATUS`、`SAFE_REASON_BY_CODE`、`REMINDER_ADMIN_ERRORS` |
| 入口分流与轮次限制 | `examples/flandre/qq.js`：`executeTool` 的 `TASK_ADMIN_TOOL_NAMES` 分支、`taskAdminUnavailableReason`、`turnSuperseded` |
| 创建结果形状 | `examples/flandre/qq.js` 的 `schedule_create` 返回；核心见 `packages/companion/src/agent-loop.js`：`scheduleTask()` |
| 取消返回与墓碑 | `packages/companion/src/agent-loop.js`：`cancelTask()`、`recordTaskOutcome()` |
| 只读查询源 | `packages/companion/src/agent-loop.js`：`taskStates()`、`taskRecord()`、`pendingTasks()` |
| 终态集合 | `packages/companion/src/agent-loop.js`：`TERMINAL_TASK_STATUSES` |
| 作用域白名单与越界记录 | `examples/flandre/qq.js`：`resolveMessageScope`、`SCOPE_IGNORE_EVENT_TYPE` |

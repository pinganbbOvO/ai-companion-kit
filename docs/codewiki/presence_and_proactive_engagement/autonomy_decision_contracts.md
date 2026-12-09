# 自主决策数据契约

`packages/companion/src/autonomy/contracts.js` 提供四个同步归一化函数，分别用于事件、带宿主身份绑定的入站事件、决策上下文和决策提案。它们复制并校验输入，返回结构化结果；不读取时钟或配置，不调用模型，也不调度或发送消息。

`packages/companion/src/autonomy/interaction-ledger.js` 的 `InteractionLedger` 异步追加互动证据并读取按范围筛选的快照。它与 `contracts.js` 共用 `AUTONOMY_SCHEMA_VERSION`，但使用独立的事件格式和错误接口，不直接接收四个归一化函数的输出，也不做策略判断或投递。

## 组件关系与数据流

```mermaid
flowchart LR
    A["事件记录"] --> E["normalizeEvent"]
    H["入站事件与宿主绑定"] --> I["normalizeInboundEvent"]
    Q["触发事件与注入读取端口"] --> U["buildDecisionContext：过滤与预算组装"]
    U --> C["normalizeDecisionContext"]
    S["决策上下文快照"] --> C
    P["决策提案"] --> N["normalizeProposal"]
    E --> B["boundary：复制并校验根对象"]
    I --> B
    C --> B
    N --> B
    B -->|事件、入站事件和上下文中的触发事件| V["event：校验并投影事件字段"]
    B -->|上下文和提案的专用字段| F["各入口的专用校验"]
    V --> R["归一化值或结构化错误"]
    F --> R
    P --> D["executeAcceptedProposal：复查、生成与投递"]
    S --> D
    D --> T["渠道逐段回执"]
    T --> L["投递结果台账与已确认正文事实"]
```

四个入口共用 `boundary` 和 `copyJson`。入站入口先比对身份，再委托 `event`；上下文入口用同一个 `event` 校验 `triggerEvent`，不重新执行入站绑定检查。提案入口独立校验，不接收上下文对象，也不查找事件。本文件没有导入其他业务模块。

相关模块分别负责[在线状态运行时与宿主集成](presence_runtime_and_host_integration.md)及[唤醒与主动联系策略](wake_and_proactive_contact_policy.md)。这些链接用于定位相邻职责，不表示这些模块调用本文件。尤其不要把 `normalizeProposal` 与主动联系策略中的 `validateProactiveDecision` 当成同一个入口。

## 公共接口

四个同步归一化入口成功时返回 `{ ok: true, value }`，失败时返回 `{ ok: false, error: { code, field } }`。调用方应先检查 `ok`，再使用 `value`。归一化结果与输入的嵌套对象和数组不共享引用；输出可修改，不会被冻结。

### `normalizeEvent(input)`

| 字段 | 规则 |
| --- | --- |
| `schemaVersion` | 必须严格等于 `AUTONOMY_SCHEMA_VERSION`（数值 `1`），不转换字符串版本。 |
| `eventId`、`subjectId` | 必填非空白字符串，最多 512 个 UTF-16 码元。 |
| `kind` | 仅允许 `message`、`delivery-result`、`maintenance-completed`、`topic-ready`、`reconsider`、`user-state`。 |
| `window` | 对象，必须包含非空白字符串 `channel`、`conversationKey`，各最多 512 个码元。不会将渠道限制为固定枚举。 |
| `receivedAt`、`occurredAt` | 前者必填，后者可省略；存在时都必须是有效时间戳。 |
| `payload` | 对象。`message` 必须有字符串 `payload.text`；其他种类可省略 `text`，但提供时同样必须是字符串。空字符串合法，上限为 `MAX_BODY_CHARS`。其余负载字段只受通用复制规则约束。 |

输出保留表中列出的事件字段，`window` 只保留两项标识。时间、标识和正文保留原字符串，不做裁剪或时区转换。单独调用本函数只校验事件形状，不验证其来源。

### `normalizeInboundEvent(input, binding)`

`input` 是携带 `accountId` 的事件，`subjectId` 可省略；`binding` 由宿主从可信来源提供，必须包含 `accountId`、`subjectId` 和合法的 `window`。绑定中的两个标识均为非空白字符串，最多 512 个码元。函数对比入站与绑定的 `accountId`、`window.channel`、`window.conversationKey`，均要求严格相等；任一不匹配返回 `identity-mismatch`，字段为 `binding`。若入站显式提供了不同的 `subjectId`，则返回同一错误码，字段为 `subjectId`。

匹配后，使用绑定的 `subjectId` 生成标准事件；输出不保留顶层 `accountId` 或绑定对象。此函数只比对传入的数据，不负责验证绑定来源，也不会查找账户或自动推断主体。两个对象作为一个信封复制，共享深度和大小限制。

### `normalizeDecisionContext(input)`

以下字段全部必填；顶层仅输出这些字段：

| 字段 | 规则 |
| --- | --- |
| `contextId`、`contextVersion`、`personaVersion`、`personaReference` | 非空白字符串，各最多 512 个码元；版本和引用是原样保留的字符串，不作解析或查找。 |
| `now` | 有效时间戳，由调用方传入。 |
| `triggerEvent` | 按标准事件契约校验并投影。触发事件的内部字段错误不加 `triggerEvent.` 前缀。 |
| `emotion` | 对象，`status` 为 `available` 或 `unavailable`。可选的 `schemaId`、`version` 各为最多 512 个码元的非空白字符串。`unavailable` 禁止出现 `state`，即使值为 `null`；`available` 不强制提供 `state`，也不规定其结构。 |
| `relationship`、`lifecycle`、`capabilities`、`budget` | 对象；不校验内部业务字段。 |
| `windowHistory`、`sharedMemory`、`topics` | 数组，可为空；不校验元素的业务结构。 |

除触发事件按事件契约投影外，上述嵌套对象和数组保留通过复制校验的内容。`budget` 是快照数据，不会更改归一化函数自身的大小限制。

### `normalizeProposal(input)`

| 字段 | 规则 |
| --- | --- |
| `proposalId`、`triggerEventId`、`basedOnContextVersion` | 必填非空白字符串，各最多 512 个码元。 |
| `decision` | 必填，严格为 `speak`、`wait` 或 `silence`。无默认值。 |
| `reasonCode` | 必填，最多 64 个码元，匹配 `^[a-zA-Z0-9][a-zA-Z0-9._-]*$`。 |
| `generatedAt` | 必填有效时间戳。 |
| `expiresAt`、`suggestedAt` | 可省略；存在时必须是有效时间戳。 |
| `topic`、`draft` | 可省略；存在时必须是字符串，允许空字符串，各不超过 `MAX_BODY_CHARS`。 |
| `evidenceRefs` | 可省略；存在时必须是数组，元素均为最多 512 个码元的非空白字符串。 |

输出只包含表中已提供且通过校验的字段。可选字段不随决策类型改变：例如不要求 `speak` 携带 `draft`，也不要求 `wait` 携带 `suggestedAt`。函数不检查引用是否存在、上下文版本是否仍有效，或时间戳之间的先后关系。`ok: true` 只表示通过数据契约，不授予发送权限。

### `buildDecisionContext(input, ports)`

`packages/companion/src/autonomy/context-builder.js` 异步组装上下文，最终调用 `normalizeDecisionContext`，成功时直接返回上下文值，不返回 `{ ok, value }`。它依赖注入的读取端口及 `memory/privacy-rules.js`、`memory/record-contract.js` 的隐私和来源规则，不调用模型或发送消息。

`input` 必须包含合法的 `triggerEvent`、`hostId` 和 `now`；可提供 `scope`、`sourceVersion`、`lifecycle`、`sleepDeferred`、`capabilities` 和 `budget`。`scope` 支持 `private`、`group`、`web`、`cli`，`flandre-web` 映射为 `web`，省略时为 `null`。`sleepDeferred` 默认为 `false`，仅消息事件允许设为 `true`；触发负载只投影 `text` 和 `material`，秘密模式正文替换为 `REDACTION_MARKER`，延迟消息标记为 `historical-reference`，其余为 `event-data`。

六个端口并行接收冻结的查询 `{ hostId, subjectId, window, scope, now, triggerEventId, sourceVersion, limit: 1024 }`，其中 `window` 也被冻结。快照必须有合法的 `version`（非空白字符串或非负安全整数），各记录数组最多 1024 项。

| 端口 | 快照与失败处理 |
| --- | --- |
| `readPersonaContext` | 必需；提供 `personaReference`，可选 `references`。 |
| `readInteractionState` | 必需；提供 `events`、`contacts`、`hypotheses` 数组。 |
| `readWindowHistory` | 可选；提供匹配查询窗口的 `window` 和 `records`。 |
| `readSharedMemory` | 可选；提供 `records`。 |
| `readEmotion` | 可选；提供 `status: 'available'`、`schemaId`，可选 `state`。 |
| `readTopics` | 可选；提供 `items`。 |

必需端口缺失、读取抛错、来源不可用或快照非法时拒绝 Promise，错误含 `code` 和 `port`；可选端口将相同原因记录到 `capabilities` 并使用空数组或不可用情绪，不回退到原始材料。原因包括 `missing-port`、`read-failed`、`source-unavailable`、`invalid-snapshot`。外层保留内部 `ContextError`；其他异常统一拒绝为 `invalid-context-source`，不回显源异常消息。

材料先按主体、范围、隐私、来源、保留期及纠正状态过滤，再分槽截取。共享记忆仅保留稳定的 `user_fact` 层 `fact`/`trait`，范围为 `null` 或 `group` 时不纳入；历史必须有匹配窗口与主体的轮次出处。重复标识、被替代或不可见记录被阻断；预算淘汰的记忆也不能通过互动证据、人格参考或话题重新进入上下文。互动记录再次匹配宿主、主体和窗口，将入站、有效投递证据和仍活动的假设分别写入 `relationship.facts`、`contacts`、`hypotheses`；人格参考和话题只能引用已保留的基础材料。

预算按 UTF-16 码元计量，`budget` 可降低但不能提高默认上限：`persona: 512`、`relationship: 5000`、`windowHistory: 9000`、`sharedMemory: 5000`、`personaReferences: 2500`、`topics: 2500`、`emotion: 4096`。数组按 JSON 序列化成本（含括号与逗号）截取，最多 32 项；历史和互动优先保留输入数组尾部。人格超预算拒绝为 `over-budget`；情绪状态非法或超预算仅使情绪不可用。输出预算包含使用量及相应的过滤、淘汰诊断。

`contextId` 是宿主、主体、窗口和触发事件标识的摘要；`contextVersion` 是来源版本、范围、端口版本和组装内容的规范化 SHA-256 摘要，格式为 `v1:<摘要>`。单纯改变 `now` 不改变版本，但时钟导致保留期材料被过滤时会改变版本。最终归一化失败拒绝为 `invalid-context`。

## 自主决策控制器 `createAutonomyController`

`packages/companion/src/autonomy/controller.js` 的 `createAutonomyController({ hostId, ledger, decisionProvider, store, clock = Date.now, maxPending = 32, maxRecords = 512 } = {})` 串联事件归一化、控制门、上下文组装、模型决策和提案持久化；不生成回复或发送消息。`hostId` 必须为非空白且最多 512 个码元的字符串；`maxPending` 为 1 至 128 的安全整数，`maxRecords` 为 1 至 4096 的安全整数，否则同步抛出 `TypeError('invalid-controller-options')`。`clock()` 的返回值经 `new Date(...).toISOString()` 转为当前时间。

### 注入依赖与状态

- `store.load({ hostId })` 读取状态，空值初始化为 `{ schemaVersion: 1, hostId, revision: 0, events: [], scopes: [], proposals: [] }`。加载时检查版本、宿主、非负安全整数修订号及三个数组的容量。`store.save(state, { hostId, expectedRevision })` 接收 JSON 深复制及递增后的修订号；返回 `false` 表示冲突。存储适配器负责实现该修订号条件写入。
- `ports.readControlState({ hostId, subjectId, window })` 必需，返回字符串或数值 `version`、布尔值 `allowed`，可带 `budgetAvailable` 和 `contextInput`。禁止联系返回 `contact-blocked`；预算明确为 `false` 返回 `decision-budget`，不调用模型。
- 上下文使用 `buildDecisionContext`，覆盖 `contextInput` 中的宿主、触发事件、时间和来源版本。控制器以 `ledger.readSnapshot` 覆盖 `ports.readInteractionState`，从 `events` 排除 `proposal`、`generated`，并以剩余事件、联系和假设的摘要作为端口版本；其余读取端口遵循上文契约。
- 状态按主体与窗口摘要划分范围；材料指纹排除上下文的 `contextId`、`contextVersion`、`now`、`triggerEvent`、`budget`，并包含控制版本。持久化提案移除 `topic`、`draft`，保存完整归一化提案的摘要；完整提案仅随接受结果返回。容量耗尽返回 `state-budget`，不淘汰去重记录。

### 返回的异步接口

| 方法 | 行为 |
| --- | --- |
| `handleEvent(input, { ports } = {})` | 先调用 `normalizeEvent`。相同事件标识及摘要的并发调用共用任务，不同摘要返回 `event-conflict`；已持久化的相同事件返回 `duplicate-event`。非消息且非重考虑事件的材料未变时返回 `unchanged-context`。 |
| `recover({ ports } = {})` | 只恢复 `scheduled` 记录；重读控制与材料，禁止联系、版本或指纹变化、过期时失效并尝试取消调度，否则重新注册。返回 `{ status: 'recovered', restored }`；已在本实例注册的记录也计入 `restored`。 |
| `validateAcceptedProposal(input, eventInput, { ports } = {})` | 归一化两项输入，仅允许当前范围内 `accepted` 的 `speak` 提案；完整摘要和触发标识必须匹配。重读控制、上下文并检查有效期后持久化为 `claimed`，返回执行身份及上下文版本；再次领取返回 `ineligible-proposal`。这不是投递回执。 |

所有操作在实例内串行排队；达到 `maxPending` 返回 `queue-budget`。新 `message` 或 `user-state` 入队前撤销同主体的待处理令牌并触发 `AbortSignal`，即使新事件随后因队列满被拒绝也会撤销。处理时消息、用户状态、禁止联系或活动提案控制版本变化还会使该主体的 `accepted`、`scheduled`、`claimed` 记录失效，并调用可用的 `cancelReconsider({ hostId, key })`。

事件及材料指纹在调用 `decisionProvider.decideInteraction(snapshot, { signal })` 前保存，因此决策失败后重放同一已记录事件仍返回 `duplicate-event`。缺少决策入口返回 `decision-unavailable`，决策抛错返回 `decision-failed`。提案除 `normalizeProposal` 校验外，还必须匹配触发标识、上下文版本及显式提供的主体；标识不得重复，生成时间不得晚于当前时间，有效期不得已过。`speak` 必须有非空白 `topic`；`suggestedAt` 仅允许未来的 `wait`。接受前再次读取控制和上下文，变化返回 `stale-context`。

接受过程依次保存 `preparing` 记录、向 `ledger.append` 写入仅含身份及来源引用的 `proposal` 事件，再保存为 `accepted` 或 `scheduled`，并尝试注册调度。这些写入不是跨存储事务；`recover` 不处理 `preparing` 记录。成功返回 `{ accepted: true, eligible, status: 'accepted', proposal, execution, scheduled, reason }`，仅 `speak` 的 `eligible` 为 `true`，执行前仍应调用领取接口。失败通常返回 `{ accepted: false, eligible: false, status: 'rejected', reason }`；预算、来源或控制器不可用等返回 `status: 'waiting'`。队列内未单独处理的异常统一转换为 `controller-unavailable`，不透传异常消息。

### 单次重考虑调度

初次事件产生带未来 `suggestedAt` 的 `wait` 时，持久化 `{ hostId, key, at, event }` 并调用 `ports.scheduleReconsider`；稳定键为 `reconsider:` 加宿主、主体、提案标识的摘要。端口缺失或返回 `false` 时提案仍被接受，但 `scheduled: false`、原因为 `scheduler-unavailable`，可由 `recover` 重试。同一实例通过键去重注册，重启后的外部调度去重由适配器负责。

重考虑事件必须匹配活动调度的事件标识、提案标识、原上下文版本及材料指纹，否则返回 `stale-reconsider`；尚未到期返回 `not-due`，过期则失效。有效调度先标为 `consumed` 再重新决策；即使新提案再次提供 `suggestedAt` 也不创建下一次调度，接受结果原因为 `reconsider-chain-stopped`。

## 投递协调器 `executeAcceptedProposal`

`packages/companion/src/autonomy/delivery-coordinator.js` 的异步入口 `executeAcceptedProposal(input, snapshot, ports = {})` 接收提案与上下文快照，调用两个归一化入口并比对触发事件和上下文版本。它不自动调用控制器的领取接口；宿主须提供可信的接受状态。非法输入、版本不匹配、缺少执行存储或非法模式分别拒绝为 `invalid-input`、`stale-proposal`、`execution-store-unavailable`、`invalid-mode`。

### 端口与执行边界

- `ports.hostId` 必须为非空白且最多 512 个码元的字符串。`store.load({ hostId, key })` 读取执行状态；`store.save(state, { hostId, key, expectedRevision })` 必须返回严格的 `true`，否则抛出 `execution-conflict`。键为 `delivery:` 加宿主与提案标识的 SHA-256 摘要；指纹包含归一化提案、上下文和模式。同键不同指纹、非法存储版本或修订号均冲突。同一存储对象的操作在进程内串行化，其他存储句柄的并发依赖适配器实现条件写入。
- `mode` 仅支持 `reply`、`autonomous`；消息触发默认前者，其他触发默认后者。`clock = Date.now` 返回有限且可转换为日期的毫秒数，非法时抛出 `invalid-clock`。
- `readControlState({ hostId, proposalId, subjectId, window })` 返回匹配的 `contextVersion`、严格为 `true` 的 `allowed` 和 `accepted`，以及最多 64 项的 `windows`。缺失或读取失败停止为 `control-unavailable`；版本变化为 `stale-context`，拒绝联系为 `contact-denied`。源窗口显式禁止时不能改投其他窗口。
- 候选窗口须合法、允许且可用，有合法 `accountId` 和对应的 `channels[channel].send`。已知主体要求 `bound: true` 且主体匹配；`reply` 仅留在源窗口。自主模式按 `lastActiveAt` 降序、窗口 JSON 字符串次序选一个窗口；选定后固定窗口、账户与主体，不因后续变化切换路线。无候选或固定目标失效返回 `window-unavailable`。

### 生成、分段与回执

`wait`、`silence` 不生成或发送。`speak` 在生成前、生成后、每段发送前及发送意图落盘后重读控制，并检查 `signal`、未来生成时间和有效期；取消或过期分别停止为 `cancelled`、`expired`。

只有 `reuseDraft === true` 且存在字符串 `draft` 才复用草稿；否则依次使用 `generate`、`brain` 适配器或 `provider` 适配器。生成端接收复制的 `{ proposal, context, target, signal }`，返回字符串 `text` 和可选布尔值 `silent`。正文最多 8192 个 UTF-16 码元；生成异常或非法结果结束为 `generation-failed`，空白或静默分别为 `empty`、`silent`。Brain 适配器调用 `brain.reply` 时设置 `record: false`；Provider 适配器使用 `autonomous-generation` 用途并校验仅含 `text`、`silent` 的 JSON，不把生成结果当成已投递事实。

可选 `splitText(text)` 必须返回 1 至 16 个非空白字符串，拼接总长最多 8192，忽略空白后与原文一致，否则结束为 `invalid-parts`。每段先持久化 `sending`，再调用 `channels[channel].send({ hostId, proposalId, idempotencyKey, window, accountId, text, signal })`；幂等键为执行键加 `:<段索引>`。回执通过 `humanize.js` 的 `normalizeDeliveryReceipt`、`summarizeDelivery` 归一化与汇总。只有 `sent`、`accepted` 允许继续发送后段；其他结果停止，未发送段标记 `skipped`，不自动重发未知结果。

返回 `{ executionId, proposalId, generation, targetWindow, status, reason, delivery, facts, verifiedDeliveredText }`；空汇总映射为 `skipped`。`verifiedDeliveredText` 只拼接有 `messageId` 的 `sent` 段，不包含仅被平台受理的正文，也不证明接收者已阅读。

### 恢复与事实提交

已完成状态重放时不重新生成或发送，只尝试补交事实。加载到 `sending` 阶段时，将未获结果的 `sending` 段视为 `unknown`，剩余 `pending` 段视为 `skipped`，原因为 `interrupted-send`；仅为已有 `sent` 段恢复事实提交。此恢复分支不保存这些状态转换，不应描述为持久化完成的事务。

正常提交逐段调用 `ledger.append` 写入不含正文的 `delivery-result`，来源引用触发事件和提案。仅当段为带 `messageId` 的 `sent`、控制复查仍通过且提供了 `commitDelivered` 时，才调用该端口提交正文、窗口、时间、上下文版本及事件引用。台账或事实提交失败被捕获并保留 `facts: 'pending'`，完成状态重放可重试；端口须按稳定事件键去重。`facts: 'committed'` 只表示本次提交循环完成，不保证调用过可选的 `commitDelivered`，也不是跨存储事务。

## 通用校验与错误定位

- `timestamp` 要求 `YYYY-MM-DDTHH:mm:ss`，可带一至三位小数秒，必须以 `Z` 或 `±HH:mm` 结尾。另检查日期、时分秒范围和 `Date.parse` 的有效性，不接受闰秒，也不比较字段之间的时间顺序。
- `text` 用 `trim()` 检查是否全为空白，但不裁剪输出。`MAX_BODY_CHARS` 为 `16384`；字符串长度使用 JavaScript 的 `.length`，不是字节数。
- `copyJson` 只读取自有、可枚举的字符串键。允许普通对象、空原型对象、稠密数组、字符串、布尔值、有限数字和 `null`；拒绝循环引用、非普通对象记录、稀疏数组、带额外可枚举字符串属性的数组，以及复制范围内的访问器属性。访问器通过属性描述符识别，不调用其读取函数。符号键和不可枚举属性不参与复制。
- 深度从根节点 `0` 起算，超过 `32` 返回 `too-deep`。`MAX_SNAPSHOT_CHARS` 为 `262144`：每个字符串值按长度扣减，其余节点各扣 `8`，另扣每个键的长度。这是遍历预算，不是序列化后大小。复制先于字段投影，因此最终不输出的字段也会消耗预算，甚至导致拒绝。
- 字段规则失败时返回对应的 `code` 和 `field`，如 `{ code: 'unknown-schema', field: 'schemaVersion' }`。复制阶段的错误指向 `input`，如 `invalid-json`、`invalid-object`、`too-deep`、`too-large`。因此超出整体预算的正文会先触发 `too-large`，而非字段级的 `too-long`。
- `invalid` 创建内部失败对象，并用 `FAILURES` 标记；`boundary` 只返回该类失败的诊断，其他异常统一变成 `{ code: 'invalid-input', field: 'input' }`。错误不会回显原始值或异常消息，但成功结果保留正文和快照内容，不应把成功结果当成已脱敏日志。

## 互动台账 `InteractionLedger`

`new InteractionLedger({ directory, clock })` 将非空目录路径解析为绝对路径。`clock` 是调用方注入的函数，返回有效时间戳字符串，用于新记录的 `recordedAt`；证据匹配使用调用方提供的 `occurredAt`，而不是写入时间。

### 追加事件：`append(input)`

所有台账事件必须提供 `schemaVersion: 1`、`hostId`、`eventId`、`kind`、`occurredAt`。时间戳保留原字符串；标识和引用为非空、无首尾空白且最多 512 个 UTF-16 码元的字符串。事件及窗口对象拒绝额外字段和自有访问器属性，不接收 `payload` 或消息正文；调用方应传引用而非把正文放进标识字段。

| `kind` | 专用字段 |
| --- | --- |
| `inbound`、`hypothesis`、`proposal`、`generated`、`delivery-result` | 均需提供 `window`（`channel` 和 `conversationKey`）及 `sourceRefs`（1 至 32 项，校验后去重并排序）；`subjectId` 缺省或为空值时归为 `null`。 |
| `inbound` | 可提供 `correctsHypothesisId`，指向被订正的假设事件。 |
| `hypothesis` | 必须提供匹配 `^[a-z][a-z0-9-]{0,63}$` 的 `hypothesisCode`。 |
| `delivery-result` | 必须提供 `status`：`sent`、`accepted`、`unknown`、`failed` 或 `skipped`。 |
| `invalidate-source` | 只在公共字段之外提供 `sourceRef`；不携带主体或窗口。 |

按 `(hostId, eventId)` 去重。归一化后内容相同则返回 `{ status: 'duplicate', version }`，内容不同则抛出 `event-conflict`；成功追加返回 `{ status: 'appended', version }`。`version` 是该宿主的记录数，不是磁盘上的全局序号。记录先写入暂存目录的 `record.json` 并同步文件，再通过重命名发布为顺序编号的 `.entry` 目录；序号被占用时重新读取并检查重复或冲突。

### 读取证据：`readSnapshot({ hostId, subjectId, window })`

必须指定 `hostId`，并至少提供非空的 `subjectId` 或 `window` 之一。主体始终精确匹配：只给窗口时只选 `subjectId: null` 的记录，不跨主体查询；给定窗口时同时匹配渠道和会话键。宿主范围内的 `invalidate-source` 会隐藏引用了该来源的事件，不论事件与失效记录的时间先后；失效记录本身不出现在快照中，也不会删除磁盘记录。

返回 `{ schemaVersion, version, events, contacts, hypotheses }`。`version` 包含该宿主所有记录（包括失效记录和未选中的事件）。`events` 按追加顺序输出，带 `recordedAt`，但不暴露 `correctsHypothesisId`。

- `contacts` 只投影 `sent`、`accepted`、`unknown` 的投递结果。`sent` 有匹配入站时为 `inbound-observed`，否则为 `pending`；另两种始终为 `unconfirmed`。`failed` 和 `skipped` 可出现在 `events`，但不计作联系。这里的入站是后续观察证据，不证明对方在回应某一次发送。
- `hypotheses` 有匹配且明确指向该事件的入站订正时为 `corrected`，否则为 `active`。`subsequentInbound` 和 `correction` 无证据时为 `null`，否则包含 `eventId`、`window`、`occurredAt` 和 `sourceRefs`。
- 两种匹配都选取按 `occurredAt` 排序后最早且严格晚于原事件的可见入站。已知主体可跨窗口匹配，即使快照输出限定到单一窗口；未知主体只在同一窗口匹配。来源失效同时影响事件和派生证据。

台账异步方法失败时拒绝 Promise，以错误的 `code` 诊断，而不是返回 `{ ok, error }`。输入校验使用 `invalid-input`、`unknown-schema`；目录不存在时按空台账读取，缺失序号对应的记录、非法记录或重复事件标识报 `corrupt-ledger`，已存记录的未知版本仍报 `unknown-schema`；其他文件系统读写失败分别为 `read-failed`、`write-failed`。

## 修改与回归验证

修改事件字段时同时核对 `normalizeEvent`、`normalizeInboundEvent` 和 `normalizeDecisionContext`，因为它们共享 `event`。修改 `boundary`、`copyJson` 或限制值时检查全部入口，尤其是入站信封与上下文嵌套触发事件的累计开销。修改拒绝条件时，用测试固定首个返回的 `code`、`field` 和边界值，不要用原始输入替代诊断。

`packages/companion/test/autonomy-contracts.test.mjs` 覆盖 QQ、CLI、Web 事件及时间戳的 JSON 往返、账户与窗口不匹配、上下文版本与情绪形状、三种提案决策、冻结输入和结果隔离，以及非法快照和脱敏错误。这些是离线契约测试，不代表真实渠道连通或发送成功。

`packages/companion/test/autonomy-context.test.mjs` 覆盖真实 Memory v2 的跨窗口事实与历史隔离、隐私及纠正过滤、预算淘汰后的引用阻断、延迟触发材料、互动分槽、版本稳定性、可选端口降级及必需端口错误；也验证输入访问器异常被统一为 `invalid-context-source`。修改 `buildDecisionContext` 的过滤、预算或版本计算时应联查这些断言。

`packages/companion/test/autonomy-controller.test.mjs` 覆盖并发事件合并、持久化去重冲突、未变材料抑制、提案正文不落盘及单次领取、调度恢复与链终止、消息撤销与模型中止、控制门、容量限制及过期提案。修改控制器状态转换或端口契约时应联查这些离线断言。

`packages/companion/test/autonomous-delivery.test.mjs` 覆盖静默与空生成、显式草稿复用、分段内容校验、生成后及发送意图落盘后的控制变化、回复原窗与自主选窗、回执证据分级、部分发送、中止、重启后未知结果和并发重放。修改执行存储、路由、回执或事实提交时应联查这些离线断言，不据此声称真实渠道投递成功。

在仓库根目录运行：

```bash
node --test packages/companion/test/autonomy-contracts.test.mjs
node --test packages/companion/test/interaction-ledger.test.mjs
node --test packages/companion/test/autonomy-context.test.mjs
node --test packages/companion/test/autonomy-controller.test.mjs
node --test packages/companion/test/autonomous-delivery.test.mjs
npm run verify
```

根 `package.json` 声明 Node.js `>=18`，且 `verify` 和 `test` 均调用 `scripts/verify.mjs`；该脚本自动发现并分组执行 `*.test.mjs`。完整校验流程见[仓库构建、持续集成与文档](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

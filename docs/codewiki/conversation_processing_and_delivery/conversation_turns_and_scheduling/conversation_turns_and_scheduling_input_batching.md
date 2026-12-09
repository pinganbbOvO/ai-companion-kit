# 会话输入分批与事件收件箱

本模块提供两种互补的输入边界：`ConversationWindow` 按会话收集连续消息，并串行执行批次回调；`Inbox` 保存离散事件，支持按通道取批、提交、重排与失败重放。两者都不调用模型、不发送平台消息，也不自行持久化。

## 职责与依赖

| 组件 | 源码与职责 |
| --- | --- |
| `ConversationWindow` | `packages/companion/src/conversation-window.js`：滑动等待窗口、条数触发、事件去重、浅冻结快照、按会话串行 |
| `Inbox` | `packages/companion/src/inbox.js`：单会话事件队列、处理中批次、失败区、最近提交身份 |
| `describeEvent` | `packages/companion/src/inbox.js`：内部投影函数，供观测接口返回事件字段；未导出 |
| `AgentLoop` | `packages/companion/src/agent-loop.js`：直接创建 `Inbox`，决定何时消费、提交或重试 |

```mermaid
flowchart TD
  A["调用方输入与身份元数据"] --> W["ConversationWindow：时间分批"]
  W --> C["调用方回调：处理或忽略"]
  A --> L["AgentLoop：轮次驱动"]
  L --> I["Inbox：事件状态管理"]
  I --> L
  L --> T["onTurn：上层消费者"]
```

图中窗口回调与轮次驱动是不同接入点，不表示源码中存在 `ConversationWindow` 到 `Inbox` 的直接调用。`packages/companion/src/index.js::main` 当前使用 `Waker.batch`、`Waker.flush` 和本地定时器，不能将本页接口视为所有入口已统一采用的路径。

轮次、维护与失败策略见[轮次循环与维护](conversation_turns_and_scheduling_loop_and_maintenance.md)。

## ConversationWindow 接口与处理流程

### 配置与状态

构造参数默认值为 `windowMs = 4000`、`maxItems = 12`、`maxSeen = 512`。数值通过 `Number` 和下限约束处理，但没有统一的有限数检查或整数化。回调为 `onFlush`、`onIgnore`、`onError`、`onDuplicate`、`onDrop`。

`entries` 保存各会话尚未交出的记录；`tails` 保存各会话回调的 Promise 链；`sequences` 保存各会话序号高水位。`seen` 是整个窗口实例共享的事件身份集合，不按会话分区，因此显式 `eventId` 应在实例内避免跨会话碰撞。

### 接收与触发

`push(key, item, options)` 的关键行为如下，依据 `ConversationWindow.push`、`#identify`、`#seen`：

1. 关闭后调用 `onDrop('closed', { key, item, windowMs })`，不再接收。
2. 计算身份；重复身份调用 `onDuplicate(identity, { key, item })` 后返回，不重置计时器。
3. 对对象或数组进行浅复制、浅冻结，保留每条输入及其到达顺序，不按 `sequence` 排序。
4. `eligible` 默认为 `false`，同批累计执行逻辑或：只要一条为真，整批交给 `onFlush`，否则交给 `onIgnore`。
5. 每条新输入清除并重设计时器，因此是尾沿等待窗口；达到 `maxItems` 立即 `flush(key)`。输入中的 `windowMs` 覆盖该待处理批次后续使用的等待时长。

普通 `push` 返回已兑现 Promise，不代表回调完成；只有触发条数上限时返回该次 `flush` 的处理 Promise。需要等待边界时应显式调用 `flush` 或 `close`。

```mermaid
flowchart TD
  A["push 输入"] --> B{"已经关闭？"}
  B -->|是| D["报告关闭后丢弃"]
  B -->|否| E["计算事件身份"]
  E --> F{"身份已见？"}
  F -->|是| G["报告重复"]
  F -->|否| H["追加浅冻结记录并累计资格"]
  H --> J{"达到条数上限？"}
  J -->|否| K["重设等待计时器"]
  J -->|是| M["flush 移出当前窗口"]
  K -->|计时器到期| M
  M --> N["冻结列表与批次信封"]
  N --> P["接入该会话 Promise 链"]
  P --> Q{"批次具有资格？"}
  Q -->|是| R["调用 onFlush"]
  Q -->|否| S["调用 onIgnore"]
```

### 身份与批次契约

`#identify` 的优先级：

- 序号：有效的显式 `sequence`，否则尝试 `item.receiveSequence`；无法得到有限数时使用该会话高水位加一。显式序号无效时不会再次回退到消息字段。
- 身份：非空显式 `eventId` → 非空 `item.eventId` → `${key}#${seq}`。
- 时间：`receivedAt ?? item.receivedAt ?? item.time`，再经 `toIsoTime` 处理。

`flush` 回调接收 `(items, batch)`，其中 `batch` 为 `{ key, batchId, events, frozenAt }`；每个身份事件为 `{ eventId, sequence, receivedAt }`。批次编号采用 `${key}:w${batchCount}`，计数器跨会话共享。`items`、批次信封、身份数组及身份对象均被冻结；消息对象仅浅冻结，嵌套对象仍可能被修改。

`toIsoTime` 在两个源文件中各有一份实现：缺省、空值或无效 `Date` 使用当前时间；可解析文本转 ISO；不可解析的非空文本原样保留。因此不能假设输出始终是合法 ISO。数字按 JavaScript 毫秒时间戳解释，超出日期表示范围仍可能抛出异常。

### 串行、错误与关闭

`flush` 在执行回调之前删除 `entries` 中的当前批次，因此晚到消息形成新批。相同 `key` 的回调通过 `tails` 串行；不同会话没有共同串行锁。`pending(key)` 和 `pendingKeys()` 仅反映未刷出的输入，不包含已排队或正在运行的回调。

回调同步异常和返回 Promise 的拒绝会被捕获，传入 `onError(error, { key, items, batch })`；返回的 `flush` Promise 不再向调用方传播该处理异常，后续批次仍可运行。窗口自身没有重试区。报告回调的同步异常被吞掉；这些报告回调没有被等待，不应返回未处理的拒绝 Promise。

`close()` 先禁止新输入，再刷出所有待处理会话，最后使用 `Promise.allSettled` 等待已有链。去重记录最多保留最近 `maxSeen` 个身份，批次交出后仍有效，但不是永久去重保证。

## Inbox 接口与状态流转

### 入队及容量

`new Inbox({ key = '', maxPending = 64, maxFailed = 16, onOverflow, onDrop })` 创建单会话状态。`enqueue(payload, options)` 返回 `{ status, event, error? }`，其中 `status` 为 `queued`、`duplicate` 或 `overflow`。

事件字段为 `eventId`、`key`、`sequence`、`receivedAt`、`lane`、`source`、`attempts`、`payload`。默认 `lane = 'turn'`、`source = null`、`attempts = 0`，只有精确的 `'step'` 保留为步骤通道，其余通道值归入 `'turn'`。

与窗口不同，`Inbox.enqueue` **不会读取 payload 内的身份字段**：调用方必须通过选项传入，或由 `AgentLoop.#identityOf` 提取。没有有效显式序号时使用实例序号加一，没有身份时使用 `${key}#${seq}`。没有稳定来源身份的重复投递，不能依靠自动生成序号识别。

`#find` 检查待处理、处理中、失败区及最近提交身份。去重先于容量检查。`maxPending` 实际只限制 `queue.length`，不限制 `pendingSize`；`requeue` 和 `replayFailed` 不执行容量检查。冻结后即释放待处理槽位，这一点由 `packages/companion/test/inbox.test.mjs` 的“队列满时明确拒绝并回报”测试明确验证。

### 取批规则

`freezeBatch({ lanes = LANES, stopAt = null, max = Infinity })` 只取队首连续前缀，遇到不允许的通道立即停止，不跳过阻挡事件。`LANES` 为 `[LANE_STEP, LANE_TURN]`。

- `stopAt` 要求所选前缀最后一条属于指定通道，否则返回 `null`，队列不变。
- 有限正 `max` 经 `Math.floor` 后成为上限；因此应传入正整数，避免分数边界歧义。
- 空队列或没有可取事件时返回 `null`。
- 返回 `{ batchId, key, events, inputs, frozenAt, attempts }`，身份为 `${key || 'inbox'}:b${batchCount}`，`attempts` 取首条事件值，而非批内最大值。

这里的“冻结”是从队列划定批次并移入 `batches`，**没有调用 `Object.freeze`**，也没有复制 payload。源码注释称“不可变批次”，但实现及现有测试仅保证新入队事件不自动加入已取批次，不保证调用方无法修改对象。不能与窗口的浅冻结混为一谈。

```mermaid
flowchart LR
  A["待处理队列"] -->|freezeBatch| B["处理中批次"]
  B -->|ackBatch| C["最近提交身份"]
  B -->|requeue：事件计数加一| A
  B -->|failBatch| D["失败批次区"]
  D -->|replayFailed：计数归零| A
  D -->|超过批次数上限| E["移除最早失败批次并报告"]
```

### 提交、重排与失败

| API | 具体行为 |
| --- | --- |
| `ackBatch(batch)` | 删除处理中批次，保存最近 256 个已提交身份；返回事件数，重复操作返回 `0` |
| `requeue(batch, { front = true })` | 删除处理中批次，每条事件 `attempts += 1`；保持批内顺序，默认回队首，也可回队尾 |
| `failBatch(batch, { error = null })` | 移至失败区，记录时间、错误文本和 `tracked.attempts + 1`；此时不递增事件自身计数 |
| `replayFailed({ limit = Infinity })` | 按失败记录顺序取出若干批，事件计数归零，整体放回队首；`limit` 限制批次数，返回事件数 |
| `clear({ includeFailed = false })` | 清待处理事件，可选清失败区；不动处理中批次及最近提交身份，返回移除事件数 |

上述批次结算 API 可接收批次对象或 `batchId` 字符串，通过 `#batch` 查找当前跟踪记录。它们不是由 `Inbox` 自动调用的；处理成功、失败或取消后的结算由消费者负责。`Inbox` 也不提供互斥锁，允许同时存在多个处理中批次，实际串行驱动来自 `AgentLoop`。

失败区上限按**批次数**计；超出 `maxFailed` 会移除最早记录并可调用 `onDrop(record)`。因此失败保存不是无限或持久保证。溢出回调与丢弃回调的同步异常均被隔离。

### 观测与转移

- `size` 是待处理事件数；`inflightSize` 是处理中事件数；`pendingSize` 为二者之和；`failedSize` 是失败批次数。
- `pendingEvents({ lane })`、`inflightBatches()`、`failedBatches()` 使用 `describeEvent` 返回新建的事件投影；`payload` 和 `source` 仍共享引用，结果也未冻结。
- `takePendingEvents({ lane })` 按原顺序移走指定待处理事件并返回浅复制；不影响处理中与失败区，不记录提交身份。`AgentLoop.sleep` 不指定通道，用它转移所有待处理输入。
- `has(eventId)` 包括四类身份状态；`hasLane(lane)` 只查询待处理队列。

## 与轮次驱动的交互

会话为 `active` 时，`followup` 将新输入放入 `'turn'` 并请求启动驱动，`steer` 将新输入放入 `'step'` 并请求启动驱动，`inject` 将新输入放入 `'step'` 且跳过启动请求。空闲驱动启动还要求队列中存在 `'turn'`。见 `packages/companion/src/agent-loop.js` 的 `AgentLoop.#enqueue` 和 `#wake`。默认轮次取前置步骤事件直到第一条轮次事件；`coalesceTurns` 打开后改为按 `maxTurnBatchItems` 取连续前缀。后续步骤只取队首连续 `'step'`。

深睡时，`sleep` 将所有通道尚未取批的事件移入 `deferredInputs`，并保留事件身份、来源和 `lane`。后续 `followup`、`steer`、`inject` 都先进入延迟列表，缺失的 `receivedAt` 补为当前时间；接收新条目前，延迟列表长度与 `Inbox.pendingSize` 之和必须小于 `maxPending`。`sleep` 入口在此合计大于上限时返回 `sleep-inbox-full`，持久化失败则回滚并按原通道恢复移出的事件。浅睡时，`followup` 先检查 `Inbox.pendingSize`，再记录唤醒请求并继续入队。会话恢复 `active` 后，宿主可用 `releaseDeferredInputs()` 按序重新提交。`onTurn` 正常返回后，`#ackDeferredInputs` 按事件身份清理延迟记录，写入失败时恢复列表。下图展示 `active` 时的收件箱路径。

```mermaid
sequenceDiagram
  participant P as 输入调用方
  participant L as 轮次驱动
  participant I as 事件收件箱
  participant C as 上层消费者
  P->>L: followup(input, meta)
  L->>I: enqueue 输入与轮次通道
  L->>I: freezeBatch 取得当前前缀
  I-->>L: 批次与身份
  L->>C: onTurn(inputs, context)
  P->>L: 后续输入
  L->>I: enqueue 保留到下一边界
  alt 消费完成
    L->>I: ackBatch 提交
  else 可自动重试的失败
    L->>I: requeue 放回队首
  else 留待显式重放
    L->>I: failBatch 保存失败记录
  end
```

`AgentLoop` 默认 `maxAttempts = 1`，非中断失败直接留失败区；允许更多次数时才自动重排。中断分支执行 `ackBatch`，不是重试。这里的提交表示输入消费结算，不等同于平台发送成功；发送与回执见[回复对齐与回执](../reply_planning_and_delivery/reply_planning_and_delivery_alignment_and_receipts.md)。

## 测试与变更指南

`packages/companion/test/inbox-window.test.mjs` 已覆盖连续消息保留、身份生成、重复投递、晚到消息隔离、同会话串行、忽略分支、冻结边界、关闭刷出及关闭后报告。

`packages/companion/test/inbox.test.mjs` 已覆盖身份与时间转换、分批隔离、提交幂等、重排顺序与计数、显式失败重放、通道边界、容量拒绝及清理范围。现有冻结测试不验证 `Inbox` 对象不可修改，也不验证窗口嵌套对象深冻结。

可在仓库根目录运行针对性测试：

```bash
node --test packages/companion/test/inbox.test.mjs packages/companion/test/inbox-window.test.mjs
```

根 `package.json` 声明 Node.js `>=18`、ES 模块，并将 `npm test` 与 `npm run verify` 都指向 `node scripts/verify.mjs`。本次文档生成未执行测试；文档工具已确认所有 Mermaid 图语法正确，但未验证实际渲染效果；构建验证流程见[仓库构建、持续集成与文档](../../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

修改时优先检查以下影响：

1. **身份算法**：窗口与收件箱的来源字段处理不同；更改去重作用域、保留数量或序号回退时，应同时检查 `AgentLoop.#identityOf` 和重放身份保留。
2. **批次边界**：更改队首前缀、`stopAt` 或通道顺序，直接影响 `AgentLoop.#drain` 的轮次与步骤归属。
3. **引用与冻结**：若增加深复制或真正冻结 `Inbox`，必须调整依赖可变 `attempts` 的重排与重放实现，不能只机械添加 `Object.freeze`。
4. **容量与关闭**：区分待处理事件数、处理中事件数和失败批次数；窗口关闭会刷出，而 `Inbox.clear` 会移除待处理事件，两者不能替换使用。
5. **错误回调**：保留失败不阻塞后续窗口批次的行为；新增异步报告支持时，应明确处理拒绝 Promise，并补充计时器触发异常测试。

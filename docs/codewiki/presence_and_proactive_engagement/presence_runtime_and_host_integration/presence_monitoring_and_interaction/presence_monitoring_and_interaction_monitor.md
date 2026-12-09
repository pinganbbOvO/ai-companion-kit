# 本地在场监视器

`packages/companion/src/presence.js` 将宿主提供的时间戳和布尔信号转换为在场状态及结构化事件。`PresenceMonitor` 在内存中维护状态、待消费队列和转换历史。宿主调用驱动阈值结算，模块没有导入依赖、后台定时器或网络与文件访问。

## 系统位置

```mermaid
flowchart LR
    H["宿主信号与节拍"] --> S["在场会话"]
    S --> R["运行时桥"]
    R -->|观测与结算| M["在场监视器"]
    C["注入时钟或 Date.now"] -->|缺省时间| M
    M -->|转换事件| R
    M -->|快照| R
    R -->|事件与快照| S
    S -->|事件| P["交互策略"]
    S -->|快照| D["状态存储"]
```

`PresenceRuntime` 持有一个 `PresenceMonitor`，转发观测、队列与快照操作，并负责事件回调。会话层协调结算、交互策略和持久化。状态转换本身在 `PresenceMonitor` 内完成。参见[运行时与适配器](../presence_runtime_and_adapters.md)、[在场会话](presence_monitoring_and_interaction_session.md)和[交互策略](presence_monitoring_and_interaction_policy.md)。

## 构造与配置

`createPresenceMonitor(options)` 返回 `new PresenceMonitor(options)`。类同时提供命名导出和默认导出。`PRESENCE_STATES`、`PRESENCE_EVENT_TYPES`、`PRESENCE_EVENT_TYPE_LIST`、`DEFAULT_PRESENCE_OPTIONS` 和 `PRESENCE_PRIVACY` 提供共享常量。`DEFAULT_CLOCK` 和 `normalizeEvent` 是文件内部函数。

| 选项 | 默认值 | 生效规则 |
| --- | --- | --- |
| `idleMs` | `300000`（五分钟） | 正的有限值截断为整数，无效值回退 |
| `awayMs` | `1800000`（三十分钟） | 同样归一化，随后取与 `idleMs` 的较大值 |
| `maxEvents` | `64` | 转为有限整数，最小值为 `1`，无效值回退 |
| `maxHistory` | `32` | 转为有限整数，最小值为 `0`，`0` 关闭运行中的历史保留 |
| `clock` | `DEFAULT_CLOCK` | 接受函数，缺省函数每次调用读取 `Date.now()` |

在仓库内使用相对路径导入 `presence.js`。`packages/companion/package.json` 声明 ES 模块和 Node.js `>=18`，其 `exports` 未声明 `./presence`，根入口 `packages/companion/src/lib.js` 也未转导出此类。

## 输入与返回值

观测方法接受 `Date`、有限毫秒数、可解析的时间字符串或 `{ at, 对应标志 }`。数字截断为整数，字符串去除首尾空白后以 `Date.parse` 解析，长度上限为 64。缺省或 `null` 时间调用时钟。前三个入口也接受裸布尔值，表示对应标志并使用时钟。对象中的标志缺省或为 `undefined` 时取 `true`，显式标志须为布尔值。时间值宜使用可转换为 ISO 字符串的日期范围。

| 方法 | 行为 |
| --- | --- |
| `observeActivity(input)` | `active: true` 刷新活动时间并按当前状态转换，`false` 只结算阈值 |
| `observeWindowFocus(input)` | `focused: true` 作为活动，`false` 只结算阈值 |
| `observeHeartbeat(input)` | 更新 `lastHeartbeatAt` 和 `hostAlive`。`alive: false` 尝试转为 `away`，`true` 只更新心跳字段及时间基准，两者均不执行阈值结算 |
| `tick(input)` | 结算阈值，接受时间或 `{ at }`，裸布尔值无效 |

成功观测返回 `{ accepted: true, reason: '', state, changed, events, at }`。`changed` 表示产生了转换事件，活动或心跳时间仍可能更新。无效输入返回 `{ accepted: false, reason, state, changed: false, events: [] }`，只递增 `rejectedObservations`。原因包括 `invalid-input`、`invalid-active`、`invalid-focused`、`invalid-alive` 和 `invalid-time`。时钟抛错或返回无法解析的值归入 `invalid-time`。来源为 `PresenceMonitor.#observe`、`#resolveTime`、`#result` 和 `#reject`。

## 状态转换与时间基准

```mermaid
flowchart LR
    U["未知 unknown"] -->|活动或取得焦点| P["在场 present"]
    P -->|达到空闲阈值且未达到离开阈值| I["空闲 idle"]
    P -->|达到离开阈值或宿主离线| A["离开 away"]
    I -->|达到离开阈值或宿主离线| A
    U -->|宿主离线| A
    I -->|活动或取得焦点| P
    A -->|活动或取得焦点| P
```

| 转换 | 事件 | `reason` |
| --- | --- | --- |
| `unknown` → `present` | `presence.entered` | `activity` 或 `focus` |
| `present` → `idle` | `presence.idle` | `idle-threshold` |
| `present` / `idle` → `away`，由阈值触发 | `presence.away` | `away-threshold` |
| 任意非 `away` 状态 → `away`，由离线心跳触发 | `presence.away` | `host-offline` |
| `idle` / `away` → `present` | `presence.returned` | `returned-from-idle` 或 `returned-from-away` |

`#evaluate` 用 `now - lastActivityAt` 与阈值作包含等号的比较。先检查 `awayMs`，因此一次结算可以跳过 `idle`，两阈值相等时也直接进入 `away`。事件时间取实际结算时刻。`#activity` 直接刷新活动时间，当前状态为 `present` 时无事件，即使自上次活动以来的间隔已经超过阈值。要检测归来，需先结算到 `idle` 或 `away`，或先收到离线心跳。`hostAlive` 单独记录宿主状态，活动仍可将 `away` 转为 `present`。

每次接受观测时，`#advance` 将早于 `lastSeenAt` 的时间钳到 `lastSeenAt`。若恢复的 `lastActivityAt` 晚于当前有效时间，活动锚点拉回当前时刻，晚于该时刻的 `stateSinceAt` 也一并调整。两类修正均累计到 `clockSkewCount`，最大偏差记录在 `maxClockSkewMs`。固定显式时间或注入时钟可以复现同一调用序列。

## 事件与诊断

`#emit` 为每次转换生成 `{ id, type, at, state, previousState, reason, sequence }`。`sequence` 从 `1` 递增，`id` 为 `presence:<sequence>`。阈值事件额外带 `inactiveMs`，表示结算时距最近活动的毫秒数。事件同时写入队列和历史，按产生顺序保留，超限时各自淘汰最旧项。

- `consumeEvents(limit)` 从队首取出副本。省略或传 `null` 时取全部，有限非负值截断后限制条数，`0` 取空，负值和非有限值沿用取全部的默认行为。
- `peekEvents()` 返回队列副本，`history` 返回独立的历史副本。观测结果中的 `events` 也包含同一次转换，直接使用结果时应避免再消费并处理同一事件。
- `stats` 包含 `sequence`、`pendingEvents`、`droppedEvents`、`droppedHistory`、`clockSkewCount`、`maxClockSkewMs` 和 `rejectedObservations`。`pendingEventCount` 单独提供当前队列长度。
- `state`、`stateSinceAt`、`lastActivityAt`、`lastHeartbeatAt`、`hostAlive`、`idleMs` 和 `awayMs` 提供当前状态和配置。时间字段为 ISO 字符串或 `null`，`hostAlive` 初始为 `null`。`options` 和 `privacy` 返回副本。

## 快照与恢复

`snapshot()` 和 `toJSON()` 生成 `kind: 'presence-snapshot'`、`version: 1` 的可序列化对象，包含状态、时间、`hostAlive`、生效配置、计数器、历史、待消费事件和隐私声明。`snapshot({ includeEvents: false })` 将快照中的 `events` 置空，保留历史和实时队列。

`restore(snapshot, options)` 接受对象或 JSON 字符串。错误的 JSON、快照类型或不支持的版本返回 `invalid-snapshot`。省略 `kind` 或 `version` 可通过外层校验。无效状态或缺少有效活动时间的非 `unknown` 状态恢复为 `unknown`，因此从未记录活动的离线快照重启后也会回到 `unknown`。计数器逐项取当前值和存档值的较大者，`lastSeenAt` 清空以建立新时间基准。

- `restore` 默认保留实例配置，`adoptConfig: true` 采用存档配置。默认清空待消费队列，`replayEvents: true` 恢复队列尾部，受 `maxEvents` 限制。返回值中的 `events` 始终为空，`restoredEvents` 报告恢复到队列的条数。
- `PresenceMonitor.fromSnapshot(snapshot, options)` 使用存档配置构造实例，显式 `options` 覆盖存档配置。无效快照产生按传入选项初始化的实例，并记录一次拒绝。
- `normalizeEvent` 过滤类型、时间或前后状态无效的事件，投影到已知字段，将时间转为 ISO 格式并规范化 `sequence` 和可选 `inactiveMs`。缺失的 `id` 以序号补齐，缺失的 `reason` 设为空字符串。恢复保留有效条目的原顺序，事件类型与状态对的语义一致性未在此处校验。
- `reset()` 清空状态、时间、队列、历史和计数器，保留配置与时钟并返回实例。事件序号随之重置，接入基于 `id` 的投递去重时需考虑重用。

当前 `restore` 以 `data.history.slice(-this.#maxHistory)` 截取历史。`maxHistory: 0` 时 `slice(-0)` 得到完整历史，下一次产生转换后才由 `#emit` 清空。此行为来自 `packages/companion/src/presence.js` 的恢复实现。

## 隐私边界

观测入口只读取 `at` 和该方法对应的布尔字段。消息正文、窗口标题、文件路径和其他额外输入字段不会进入监视器生成的事件或快照。`PRESENCE_PRIVACY` 声明保留的数据类别，并由 `snapshot()` 写入快照。恢复属于独立入口，`normalizeEvent` 会保留存档中已有的字符串 `id` 与 `reason`，因此恢复校验不能用作任意外部数据的内容脱敏。来源为 `packages/companion/src/presence.js` 的 `parseObservation`、`readFlag`、`normalizeEvent` 和 `snapshot`。

## 修改与验证

从仓库根目录运行监视器的离线测试。

```sh
node --test packages/companion/test/presence.test.mjs
```

`packages/companion/test/presence.test.mjs` 使用固定时间和注入时钟覆盖临界阈值、跨越空闲阶段、归来与重复抑制、时钟倒流、队列上限、存档恢复及内容字段丢弃。无依赖测试读取源文件检查导入、网络和定时器调用模式。

调整事件名、`id` 或时间字段时，核对运行时桥的转发与去重以及会话传给交互策略的事件。调整快照格式或恢复默认值时，核对文件存储的读取路径和重复事件行为。关联用例位于 `packages/companion/test/presence-runtime.test.mjs`、`packages/companion/test/presence-session.test.mjs`、`packages/companion/test/presence-interaction.test.mjs` 和 `packages/companion/test/presence-persistence.test.mjs`。参见[运行时与适配器](../presence_runtime_and_adapters.md)及[在场监视与交互](../presence_monitoring_and_interaction.md)。

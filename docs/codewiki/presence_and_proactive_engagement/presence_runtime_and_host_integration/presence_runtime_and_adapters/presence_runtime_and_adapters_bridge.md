# 在场运行时桥接层

`createPresenceRuntime(options)` 创建一个 `PresenceRuntime`，把宿主提供的在场信号交给 `PresenceMonitor`，并为监视器事件提供同步回调、有限的事件去重和投递统计。宿主负责推进时间和决定如何使用事件。桥接层本身只导入本地的 `./presence.js`，按监视器格式返回状态、事件和快照。源码见 `packages/companion/src/presence-runtime.js`。

## 架构与接入方式

```mermaid
flowchart LR
    H["宿主信号与节拍"] --> R["PresenceRuntime"]
    R -->|观测或结算| M["PresenceMonitor"]
    M -->|状态与事件队列| R
    R -->|drain 或 dispatch| C["宿主同步回调"]
    R -->|consumeEvents| S["在场会话"]
    S -->|评估事件| P["交互策略"]
    S -->|会话状态及台账| D["状态存储"]
    S -->|经宿主传递意图| Q["QQ 适配器"]
```

- 监视器负责阈值、状态转换、事件定义和队列。桥接层原样再导出 `PresenceMonitor`、`createPresenceMonitor`、`DEFAULT_PRESENCE_OPTIONS`、`PRESENCE_STATES`、`PRESENCE_UNKNOWN`、`PRESENCE_PRESENT`、`PRESENCE_IDLE`、`PRESENCE_AWAY`、`PRESENCE_PRIVACY`、`PRESENCE_EVENT_TYPES` 和 `PRESENCE_EVENT_TYPE_LIST`。详见[在场监视器](../presence_monitoring_and_interaction/presence_monitoring_and_interaction_monitor.md)。
- `createPresenceSession` 在观测或结算后调用 `runtime.consumeEvents()`，再把事件交给策略。会话接管队列时应保留 `autoDrain: false`，并避免其他消费者抢先取走事件。开启带回调的自动排空后，会话看到的队列可能已空。详见[在场会话](../presence_monitoring_and_interaction/presence_monitoring_and_interaction_session.md)和[交互策略](../presence_monitoring_and_interaction/presence_monitoring_and_interaction_policy.md)。
- 文件存储处理会话状态和台账。QQ 适配器接收策略意图并负责发送侧结算。桥接层的 `delivered` 只表示同步回调正常返回。详见[状态存储](presence_runtime_and_adapters_storage.md)和[QQ 适配器](presence_runtime_and_adapters_qq.md)。

## 构造与观测

| 接口或选项 | 行为 |
| --- | --- |
| `createPresenceRuntime(options)`、`new PresenceRuntime(options)` | 工厂与构造器等效，类同时为默认导出和具名导出。 |
| `monitor` | 传入 `PresenceMonitor` 实例时直接复用，其余情况使用构造选项新建监视器。复用同一监视器的调用方共享状态和事件队列，各运行时仍单独记录投递。 |
| `idleMs`、`awayMs`、`maxEvents`、`maxHistory`、`clock` | 新建监视器时转交，分别控制阈值、队列、历史和时钟。 |
| `onEvent` | 可省略或传 `null`，其他值须为函数，否则构造时抛出 `TypeError`。 |
| `autoDrain`、`maxDelivered` | `DEFAULT_RUNTIME_OPTIONS` 冻结为 `{ autoDrain: false, maxDelivered: 256 }`。仅字面值 `true` 启用自动排空。容量经数值转换和整数截断，非有限值或截断后小于 `1` 时回退到 `256`。 |

| 观测入口 | 对象参数保留字段 | 状态机行为 |
| --- | --- | --- |
| `observeActivity(input)` | `at`、`active` | 记录活动证据。`active: false` 仅结算阈值。 |
| `observeWindowFocus(input)` | `at`、`focused` | 获得焦点算活动，失去焦点仅结算阈值。 |
| `observeHeartbeat(input)` | `at`、`alive` | 更新宿主存活信息，`alive: false` 表示宿主离线。心跳独立于用户活动。 |
| `tick(input)` | 原样转交 | 按宿主节拍结算阈值。 |

三个 `observe*` 方法只复制各自允许的自有字段，时间戳和布尔值由监视器校验。观测与 `tick` 返回原始监视器结果，例如无效时间返回 `accepted: false` 和 `reason: 'invalid-time'`。开启 `autoDrain` 且设置回调后，每次调用会在监视器操作返回后同步排空当前队列，自动排空的批次报告会被丢弃，可通过 `stats.bridge` 查看累计结果。依据 `packages/companion/src/presence-runtime.js` 的 `narrowInput`、`#run` 和 `packages/companion/test/presence-runtime.test.mjs`。

## 队列与投递

`peekEvents()` 查看队列。`consumeEvents(limit?)` 直接取走事件，适合轮询或会话接管，绕过桥接层投递记账。`drain(limit?)` 先从队列取出一批事件再投递，省略上限时取出全部。`dispatch(events)` 按宿主提供的数组顺序投递原始事件，共用 `drain` 的去重表，且不会消费监视器队列。非数组等同空批次。依据 `packages/companion/src/presence-runtime.js` 的 `consumeEvents`、`drain`、`dispatch`。

```mermaid
flowchart TD
    A["取出队列批次或接收宿主数组"] --> B{"有非空字符串 ID 且尚未记录？"}
    B -->|否| C["跳过并累计无效或重复计数"]
    B -->|是| D["先登记 ID，超容量时淘汰最早登记项"]
    D --> E{"当前有同步回调？"}
    E -->|否| F["计入 droppedNoSink"]
    E -->|是| G["调用 onEvent"]
    G -->|正常返回| H["加入 delivered"]
    G -->|同步抛错| I["加入 failed 并保存错误摘要"]
```

- 显式 `drain` 和 `dispatch` 返回 `{ attempted, delivered, failed, skipped }`。`attempted` 是整批长度，`delivered` 和 `failed` 保存原事件，`skipped` 只统计无效 ID 和重复 ID。缺少回调时，有效新 ID 仍被记账并计入 `droppedNoSink`，因此前三类结果的条数之和可能小于 `attempted`。轮询取事件请使用 `consumeEvents()`。依据 `packages/companion/src/presence-runtime.js` 的 `#deliver`。
- 同一实例在 ID 留在表中期间至多调用一次回调。登记先于回调，因此回调内再次提交同一 ID 时，只要记录仍在表内就会跳过。同步抛错后批次继续处理，失败项不会自动重试。容量淘汰、`reset()` 或新建实例后，再提交旧 ID 可能重新投递。外部事件应使用稳定 ID，并避免与监视器的 `presence:<序号>` 冲突。依据 `packages/companion/src/presence-runtime.js` 的 `eventId`、`#deliver`、`#track`。
- `onEvent` 读取当前回调。`setOnEvent(fn)` 替换回调，`setOnEvent(null)` 和 `clearOnEvent()` 清除回调，均返回当前实例。设置回调本身不会排空队列。回调的返回值被忽略，Promise 不会被等待，异步拒绝也不会计入 `failed`，异步工作应由宿主管理。依据 `packages/companion/src/presence-runtime.js` 的回调管理方法及 `#deliver`。

## 状态、诊断与恢复

- 状态视图包括 `state`、`stateSinceAt`、`lastActivityAt`、`lastHeartbeatAt`、`hostAlive`、`idleMs`、`awayMs`、`pendingEventCount` 和 `history`。`options` 在监视器配置上追加 `autoDrain` 和 `maxDelivered`。依据 `packages/companion/src/presence-runtime.js` 的对应 getter。
- `stats.monitor` 透传监视器统计。`stats.bridge` 提供 `autoDrain`、`hasSink`、`delivered`、`droppedNoSink`、`callbackErrors`、`skippedDuplicates`、`invalidEvents`、`trackedEventIds` 和 `lastCallbackError`。最后一次同步回调错误以 `{ eventId, eventType, name, message }` 返回，无堆栈。`Error` 的名字最多保留 64 字符，消息最多保留 200 字符。截断会保留原消息的前缀，宿主应避免将敏感数据带入回调错误。依据 `packages/companion/src/presence-runtime.js` 的 `describeCallbackError` 和 `stats`。
- `privacy` 继承监视器声明并追加 `persistsCallbacks: false` 和 `eventDelivery: 'at-most-once'`。观测字段白名单会过滤正文、窗口标题等附加字段。`dispatch` 只检查 ID，直接把宿主对象交给回调，调用者负责外部事件的来源和内容。依据 `packages/companion/src/presence-runtime.js` 的 `narrowInput`、`dispatch`、`privacy`。
- `snapshot(options?)` 和 `toJSON()` 使用监视器的 JSON 快照格式。回调、桥接配置、投递统计和去重表均留在运行时内存。会话存储有自己的数据格式和发送台账。依据 `packages/companion/src/presence-runtime.js` 的 `snapshot`、`toJSON` 及 `packages/companion/src/presence/session.js` 的 `buildSnapshot`。详见[状态存储](presence_runtime_and_adapters_storage.md)。
- `restore(snapshot, options?)` 返回监视器的恢复结果。默认保留宿主阈值并忽略快照中的待消费事件。使用 `adoptConfig: true` 采用快照配置，使用 `replayEvents: true` 恢复快照队列。当前实例的去重表继续生效。带回调且开启 `autoDrain` 时，`restore` 在监视器调用返回后立即排空当前队列，包括监视器返回拒绝结果的情况。依据 `packages/companion/src/presence-runtime.js` 的 `restore`。
- `PresenceRuntime.fromSnapshot(snapshot, options?)` 先构造再恢复，返回实例。需要检测存档拒绝时，先构造再调用 `restore` 并检查 `accepted`。`reset()` 清空监视器状态及桥接投递统计和去重记录，保留配置及回调，并返回当前实例。依据 `packages/companion/src/presence-runtime.js` 的 `fromSnapshot`、`reset` 及 `packages/companion/test/presence-runtime.test.mjs`。

## 最小接入示例

从仓库根目录运行的 ES 模块可以注入时钟，并用明确的节拍和显式投递验证转换。

```javascript
import { createPresenceRuntime } from './packages/companion/src/presence-runtime.js';

const at = Date.parse('2026-10-29T12:00:00Z');
const events = [];
const runtime = createPresenceRuntime({
  clock: () => at,
  idleMs: 60_000,
  awayMs: 600_000,
  onEvent: (event) => { events.push(event.type); },
});

runtime.observeActivity();
runtime.tick(at + 60_000);
const report = runtime.drain();
// events: ['presence.entered', 'presence.idle']
// report.delivered.length: 2
```

## 修改与验证

- 调整观测输入或队列返回值时，一并检查监视器与 `createPresenceSession` 的调用契约。调整事件 ID 或队列重放时，重点检查 `dispatch` 与 `drain` 共用的去重逻辑，以及会话从队列读取事件的顺序。源码见 `packages/companion/src/presence-runtime.js`、`packages/companion/src/presence.js` 和 `packages/companion/src/presence/session.js`。
- `packages/companion/test/presence-runtime.test.mjs` 使用注入时钟验证透传、手动与自动投递、同步异常隔离、观测字段过滤、快照与重放、无回调丢弃和重置。该文件还检查唯一导入及离线、无定时器约束。涉及会话或发送意图时，可同时检查 `packages/companion/test/presence-session.test.mjs` 和 `packages/companion/test/presence-qq-adapter.test.mjs`。
- 根目录 `package.json` 声明 Node.js `>=18`，并将 `npm test` 与 `npm run verify` 都指向 `node scripts/verify.mjs`。可在仓库根目录单独运行 `node --test packages/companion/test/presence-runtime.test.mjs`。仓库验证入口见[构建与持续集成](../../../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

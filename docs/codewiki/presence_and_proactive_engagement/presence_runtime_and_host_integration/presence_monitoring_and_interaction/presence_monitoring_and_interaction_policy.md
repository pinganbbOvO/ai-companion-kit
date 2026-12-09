# 在场互动策略

`packages/companion/src/presence-interaction.js` 把在场状态和转换事件转换为欢迎或休息提醒意图。每次 `evaluate()` 同步返回零或一条意图。策略维护实例内的会话和冷却，不采集活动、不启动定时器、不调用模型、不读写文件或网络，也不负责实际发送。

## 模块位置与数据流

```mermaid
flowchart LR
  H["宿主活动、焦点、心跳与结算调用"] --> R["在场运行时桥"]
  R -->|转发观测| M["在场监测器"]
  M -->|状态与转换事件| R
  R -->|读取状态与消费事件| S["会话层或直接集成的宿主"]
  M -.->|提供状态与事件类型常量| P["互动策略"]
  S -->|状态、事件与评估时间| P
  P -->|零或一条意图| S
  S -->|由调用方决定如何发送| D["消息通道"]
```

- [在场监测器](presence_monitoring_and_interaction_monitor.md)（`packages/companion/src/presence.js`）定义状态与事件类型，并负责判断何时进入空闲或离开。策略的 `returnAfterMs` 衡量的是进入 `away` 后的时间，不是距最后一次活动的时间。
- [运行时与适配器](../presence_runtime_and_adapters.md)（`packages/companion/src/presence-runtime.js`）提供事件消费与回调投递。无 `onEvent` 回调时，`drain()` 会取走事件但不把它们放入 `delivered`；直接轮询请使用 `consumeEvents()`，不要混用两条消费路径。
- [在场会话](presence_monitoring_and_interaction_session.md)（`packages/companion/src/presence/session.js`）可通过 `createPresenceSession({ runtime, policy, store })` 接入策略，并在策略输出之后应用自己的冷却闸门和台账。配置存储后，会话层可恢复这些记录；它不会恢复策略实例的私有状态，也不会在恢复时补发旧意图。

## 接口与配置

`createPresenceInteractionPolicy(options)` 返回 `new PresenceInteractionPolicy(options)`；类同时是命名导出和默认导出。下表对应构造函数和 `options` getter。

| 选项 | 默认值 | 行为 |
| --- | --- | --- |
| `returnAfterMs` | `300_000`（5 分钟） | 欢迎要求的最短离开时间。 |
| `workAfterMs` | `3_000_000`（50 分钟） | 提醒要求的最低累计在场时间。 |
| `cooldownMs` | `5_400_000`（90 分钟） | 两种意图使用同一时长，但分别记录上次产生时间。 |
| `enabled` | `true` | 仅字面值 `false` 禁用。 |
| `maxSeen` | `256` | 去重键容量，不是事件条数；转为整数后小于 `16` 或非有限值时回退默认值。 |
| `now` | `DEFAULT_NOW`，每次调用 `Date.now()` | 可传时钟函数或有效的固定时间值；无效固定值回退默认时钟。此字段不出现在 `options` 中。 |

三个时间阈值由 `nonNegativeMs()` 转为非负整数毫秒，允许 `0`，不表示禁用；`null`、空字符串、负数和非有限值回退默认值。`DEFAULT_RETURN_AFTER_MS`、`DEFAULT_WORK_AFTER_MS`、`DEFAULT_COOLDOWN_MS` 和 `DEFAULT_PRESENCE_INTERACTION_OPTIONS` 均可导入；最后一项不含 `maxSeen` 或 `now`。

`evaluate({ state, events, at })` 的三个字段均可省略：

- `state`：接受 `unknown`、`present`、`idle`、`away`。合法值覆盖处理完整批事件后的最终状态；缺省或未知值使用策略推导的状态。
- `events`：单个事件对象或数组，其他值视为空批。`normalizeEvent()` 只保留 `id`、`type`、`at`、`state`、`previousState`、`sequence`；未知类型或无效时间直接跳过。空或非字符串 `id` 视为无标识，未知状态转为 `null`，无效序号转为 `0`。事件类型决定转换，事件自身的 `state` 字段主要参与去重签名，不用来决定下一状态。
- `at`：有效的 `Date`、有限毫秒数（截成整数）或可解析的时间字符串（去空白后最多 64 字符）。`undefined` 和 `null` 都使用时钟；其他无效值、时钟抛错或返回无效值时，`rejected` 加一并返回 `[]`，不处理事件。调用方应传可由 `Date` 表示的毫秒数：输入只检查数值是否有限，超出范围的数值在生成意图并调用 `toISOString()` 时可能抛出 `RangeError`。

输出形如 `[{ id, kind, text, at }]`。`kind` 使用 `PRESENCE_INTERACTION_KINDS` 的两个值：`welcome-back` 和 `break-reminder`。`text` 来自固定映射 `PRESENCE_INTERACTION_TEXT`；`at` 是有效评估时间的 ISO 字符串，不是触发事件的时间。`id` 格式为 `presence-interaction:<kind>:<sequence>`，序号从 `1` 起在实例内跨类型递增，不保证跨实例或重置后的唯一性。

## 结算流程

```mermaid
flowchart TD
  A["调用 evaluate()"] --> B{"已启用且时间可解析？"}
  B -->|否| C["返回空数组"]
  B -->|是| D["钳制倒退时间，筛选并排序事件"]
  D --> E["按事件推进状态、累计在场时间，尝试产生欢迎"]
  E --> F["确定最终状态，结算末尾区间与会话状态"]
  F --> G{"尚无意图且满足提醒条件？"}
  G -->|是| I["产生休息提醒"]
  G -->|否| J["提交最终状态和评估时间"]
  I --> J
  J --> K["返回空数组或单条意图"]
```

### 时间、去重与排序

1. 评估时间早于上次成功评估时，`evaluate()` 将其钳到上次时间，递增 `clockSkewCount`。
2. `#prepareEvents()` 忽略比有效评估时间超前超过 5 秒的事件，并递增 `futureEvents`；不会缓存或标记这些事件，需由调用方在后续重新传入。超前不超过 5 秒的事件先把时间钳到评估时间。
3. 在输入顺序中按 `id` **或**签名去重。签名由 `type`、钳制后的 `at`、`previousState` 和 `state` 构成，不含 `sequence`。带 `id` 的有效事件同时写入两种键，换一个 `id` 仍可能命中签名。`#remember()` 超容量时按键的插入顺序淘汰旧键；这不是永久去重。筛选完成后，`compareEvents()` 按时间、序号、`id` 字符串依次升序排序，没有 `id` 时按空字符串排序。
4. 早于结算游标的迟到事件仍会转换状态，并用事件自身的时间计算离开时长，同时增加 `historicalEvents`；不回退游标或重复累计已经结算的在场区间。初次评估从第一条有效事件的时间开始，无事件则从本次评估时间开始。

### 会话状态与意图规则

| 事件 | 对会话和意图的影响 |
| --- | --- |
| `presence.entered` | 切到 `present`，清除离开锚点并重置累计与本会话提醒标记，不产生欢迎。 |
| `presence.idle` | 切到 `idle`，暂停累计，保留已累计时间及提醒标记。 |
| `presence.away` | 切到 `away`，重置累计与提醒标记；同一离开阶段保留最早的已知离开时间。 |
| `presence.returned` | 切到 `present` 并清除离开锚点。从 `idle` 返回延续原会话；从 `away` 返回尝试欢迎并重置累计和提醒标记；其他前序状态不欢迎，也重置累计和提醒标记。 |

欢迎需要 `returned` 解析出的前序状态是 `away`（缺少有效 `previousState` 时采用事件处理中的当前状态），并有可用的离开锚点。离开时长按返回事件时间减去离开锚点计算；达到 `returnAfterMs` 且距上次欢迎已达 `cooldownMs` 才会产生欢迎。只报告 `state: 'present'` 不会欢迎；没有锚点的返回也不会欢迎。欢迎在事件循环内选定，不会因批次之后的状态变化而撤销。

只有处于 `present` 的区间才累计 `activeMs`。末尾到评估时间的区间仅在事件推导状态和最终状态同为 `present` 时计入；只报告状态变化时不会猜测未知区间。最终状态为 `away` 时清空累计和提醒标记，缺失锚点则用评估时间建立；`unknown` 也清空累计和标记，并清除锚点。最终状态为 `idle`，或为 `present` 且本批没有 `returned` 时，清除离开锚点。

休息提醒在事件批处理后判断：最终状态必须为 `present`，当前会话尚未提醒，`activeMs >= workAfterMs`，且提醒自身的冷却已过。同次评估中欢迎优先；被让位的提醒不占用提醒标记或冷却，下次仍可评估。两种冷却均在**生成意图**时记账，不等待发送确认。

## 观测、重置与隐私

- `enabled`、`options`、`stats` 是只读访问入口；后两个每次返回新对象。`stats` 提供 `enabled`、`state`、`activeMs`、`awayMs` 和 `emitted`，以及 `duplicates`、`rejected`、`futureEvents`、`historicalEvents`、`clockSkewCount`、`trackedEvents`。`awayMs` 取上次评估时间与当前锚点的差，未建立锚点时为零；它不会随墙钟自行增长。`trackedEvents` 实际是去重键数，`rejected` 统计无效的评估时间，不统计被跳过的无效事件。
- `reset()` 和 `clear()` 清空状态、时间、会话、冷却、去重表、序号和计数，保留配置与开关，并返回实例。重置后旧事件可再次触发，不要把旧批次自动重放给新实例。`setEnabled(false)` 先重置再禁用；禁用期间 `evaluate()` 不调用时钟、不记录事件、不修改计数。`setEnabled(true)` 恢复评估，已启用时调用不会重置。
- 额外内容字段（如 `text`、`title`、`url`、`clipboard`）不参与策略。事件 `id` 会作为内部去重键，调用方应提供不含内容的稳定标识。替换兜底文案时，不要把状态转换描述成读取屏幕或应用内容，也不要将累计在场时间描述成已证实的工作时间。

## 接入示例

以下示例从仓库源码导入。`packages/companion/package.json` 声明使用 ES 模块和 Node.js 18 或更高版本，未声明 `./presence-interaction` 包子路径，`packages/companion/src/lib.js` 也未从包根导出策略。

```javascript
import { createPresenceRuntime } from './packages/companion/src/presence-runtime.js';
import { createPresenceInteractionPolicy } from './packages/companion/src/presence-interaction.js';

const runtime = createPresenceRuntime();
const policy = createPresenceInteractionPolicy();

function settlePresence(at = Date.now()) {
  runtime.tick(at);
  return policy.evaluate({ state: runtime.state, events: runtime.consumeEvents(), at });
}

const at = Date.now();
runtime.observeActivity({ at });
const intents = settlePresence(at);
```

宿主应在处理新的观测或推进时间后主动结算，并决定是否发送返回的意图。首次活动在默认配置下不会产生欢迎。

## 测试与修改指引

从仓库根目录运行：

```sh
node --test packages/companion/test/presence-interaction.test.mjs
```

该文件用显式时间和注入时钟验证首次进入、短离开与真实返回、缺失锚点、证据重复、独立冷却、空闲暂停、离开重置、单次输出优先级、迟到与未来事件、禁用和内容字段隔离，并验证真实监测器事件可直接接入。策略用例不依赖真实时间或外部服务；同文件还包含按平台条件运行的 Windows 宿主脚本检查。

修改时间或去重逻辑时，优先用固定时间补齐阈值等号、时钟回拨、相同时间的排序及缓存淘汰等边界用例。修改状态或事件格式时，同时检查 `presence.js` 与运行时的消费接口；修改 `kind`、意图标识或冷却语义时，同时检查 `presence/session.js` 的 `INTENT_COOLDOWN_KEY`、去重和台账行为，以及 `packages/companion/test/presence-session.test.mjs` 中的会话集成用例。

# 在场会话与结算

`createPresenceSession` 把宿主信号交给在场运行时，把状态与事件交给互动策略，再对候选意图执行去重和冷却检查。会话维护在场锚点、累计时长和投递台账，并可通过注入的状态存储跨重启恢复这些数据。源码位于 `packages/companion/src/presence/session.js`。

## 组件关系

```mermaid
flowchart LR
  H["宿主"] -->|观测信号或推进时间| S["在场会话"]
  S -->|活动、焦点、心跳或时间推进| R["在场运行时"]
  R -->|状态与事件| S
  S -->|状态、事件与时间| P["互动策略"]
  P -->|候选意图| S
  S -->|通过冷却和去重的意图| H
  S <-->|恢复或保存快照| D["状态存储"]
  H -->|交接待发送意图| Q["QQ 发送适配器"]
  Q -->|查询额度与回写投递结果| S
```

监视器负责状态转换，策略负责判定何时生成欢迎或休息提醒，会话负责处理这些结果及其跨重启约束。宿主安排调用时机与发送交接，QQ 适配器通过注入的 `sendText` 发起发送。会话模块唯一的静态导入是 `./persistence.js`，运行时、策略与存储实例均由调用方注入。相关实现见 [在场监视器](presence_monitoring_and_interaction_monitor.md)、[互动策略](presence_monitoring_and_interaction_policy.md)、[运行时与适配器](../presence_runtime_and_adapters.md)、[宿主脚本](../presence_host_script.md)。

## 构造与调用接口

| 参数 | 约定 |
| --- | --- |
| `runtime` | 必填对象。构造时检查 `observeActivity()` 与 `tick()`。处理焦点与心跳时分别调用 `observeWindowFocus()` 与 `observeHeartbeat()`。 |
| `policy` | 可选，默认 `null`。提供时须实现 `evaluate({ state, events, at })`，可返回单个对象或数组。 |
| `store` | 可选，默认 `null`。提供同步的 `load()` 与 `save(snapshot)`。缺省时会话在内存中运行。 |
| `now` | 默认 `() => Date.now()`，用于快照、保存及缺省的台账和主动消息时间。传入非函数值时回退到默认时钟。`nowMs()` 通过 `toMs()` 将回调返回的有限数字毫秒值、有效 `Date` 或可解析的日期字符串（如 ISO 时间）统一为毫秒值。回调抛错或返回无法解析的值时，按时钟不可用处理。 |
| `cooldownMs` | 优先使用可转成有限数值的显式值，截断并限制为非负值。其次使用有效的 `policy.options.cooldownMs`，最后回退到 90 分钟。`0` 关闭时间冷却，保留去重。 |
| `maxLedgerEntries`、`maxSeenIntents` | 分别限制结算台账和进程内已发出意图集合，默认均为 128。传入正整数可覆盖默认值。 |
| `persistOnChange` | 默认 `true`。控制变更后的自动保存，`close()` 始终尝试保存。 |

`createPresenceSession()` 同步构造实例并校验依赖，接线错误抛出 `TypeError`。从源码相对路径导入 `createPresenceSession`，该文件同时提供默认导出和 `PRESENCE_SESSION_VERSION = 1`。`packages/companion/package.json` 声明 ESM、Node.js `>=18`，其 `exports` 表没有会话子路径。

| 方法 | 行为 |
| --- | --- |
| `observe({ kind, at, ... })` | 驱动一次外部信号。`activity`、`focus`、`heartbeat` 分别读取 `active`、`focused`、`alive`，仅显式 `false` 传为假。 |
| `settle({ at } = {})` | 调用 `runtime.tick()`，随后走与 `observe()` 相同的事件和策略流程。 |
| `snapshot()` | 返回当前快照，并复制冷却表与台账数组。 |
| `restore()` | 显式加载存储，返回 `{ ok, restored, state, diagnostics }`。 |
| `close()` | 尝试保存当前快照并清除脏标记，返回 `{ ok, persisted, error? }`。后续仍可调用同一实例。 |

### 单轮处理

```mermaid
sequenceDiagram
  participant H as 宿主
  participant S as 在场会话
  participant R as 在场运行时
  participant P as 互动策略
  participant D as 状态存储
  H->>S: 观测信号或推进时间
  S->>S: 校验信号与显式时间
  S->>R: 路由信号或调用时间推进
  S->>R: 优先消费事件，否则查看事件
  R-->>S: 当前状态与事件列表
  S->>S: 更新锚点和累计在场时长
  opt 已注入策略
    S->>P: 传入状态、事件与时间
    P-->>S: 返回候选意图
    S->>S: 按标识去重并检查冷却
  end
  opt 启用自动保存且存在变更
    S->>D: 尝试保存当前快照
  end
  S-->>H: 返回状态、事件、意图及保存结果
```

`observe()` 与 `settle()` 返回 `{ ok, reason?, state, events, intents, persisted }`。`at` 接受有限数字毫秒值、有效 `Date` 或去除首尾空白后最长 64 字符的可解析日期字符串。省略 `at` 或传入 `null` 时，运行时与策略使用各自的默认时间，会话该轮使用空时间，跳过时长差计算且缺少冷却比较所需的时间。需要可重复的累计、冷却与落盘时间时，测试向各组件注入同一时钟，并显式传递 `at`。

`step()` 优先调用 `consumeEvents()`，只有该方法缺失时才使用 `peekEvents()`。非数组结果按空事件处理。`invalid-signal` 和 `invalid-at` 在调用运行时之前返回。运行时调用或取事件时抛错会返回 `runtime-error` 与空事件、空意图，已发生的运行时副作用没有回滚。`policy.evaluate()` 抛错时增加 `rejected`，该轮仍返回 `ok: true`、已取得的事件和空意图，并继续尝试保存。以上行为见 `packages/companion/src/presence/session.js` 的 `observe`、`settle` 与 `step`。

### 会话时长与意图冷却

- `applyRuntimeState()` 在进入 `present` 且缺少锚点时记录 `sessionStartedAt`，从 `away` 回到 `present` 时重设锚点。`away` 或 `unknown` 清空锚点并将 `activeMs` 清零，`idle` 保留两者。状态转换阈值由运行时决定。
- `activeMs` 仅在前后两轮均为 `present` 且两轮时间齐全时增加 `max(0, at - lastAt)`。策略自己的工作时长独立计算。
- `gateIntent()` 需要非空字符串 `id`。已发出的进程内标识或仍在台账中可解析的标识会被抑制。`welcome-back` 和 `break-reminder` 分别使用 `welcome` 与 `break` 冷却键。其他种类通常仅走去重。
- 当本轮时间不早于上次冷却时间且间隔小于 `cooldownMs` 时抑制意图。通过检查即更新对应冷却键，返回 `{ id, kind, text, at }`。此时发送仍待宿主处理。缺省 `kind` 和非字符串 `text` 归为空字符串。

## 快照与重启

`buildSnapshot()` 只生成 `version`、`state`、`updatedAt`、`sessionStartedAt`、`activeMs`、`cooldowns` 和 `deliveredIds`。`version` 使用 `PRESENCE_STATE_VERSION`。事件和策略文案留在单轮返回值中，快照只保留上述字段。`updatedAt` 取快照或保存时的会话时钟，与最近一次传入的信号时间可以不同。`snapshot()` 在时钟不可用时使用 `0`，保存则返回 `clock-unavailable`。

```mermaid
flowchart TD
  A["显式调用恢复"] --> B{"存储返回有效状态？"}
  B -->|否| C["返回诊断并保留当前实例状态"]
  B -->|是| D["载入锚点、时长、冷却与台账"]
  D --> E{"存档状态已知且运行时可恢复？"}
  E -->|是| F["导入运行时状态，关闭配置采纳与事件重放"]
  E -->|否| G["保留当前运行时状态，按条件报告诊断"]
  F --> H["返回恢复结果"]
  G --> H
  H --> I["首个成功驱动轮次跳过停机时长累计"]
```

`restore()` 在构造后由调用方显式执行。缺少存储时返回 `no-store`，加载失败时传递存储诊断或使用 `load-failed`。对已知状态，当前实现使用存档的 `updatedAt` 同时构造运行时恢复快照的 `stateSinceAt` 和 `lastActivityAt`。源码开头注释提到真实活动时间，但持久化快照没有独立的最近活动字段。恢复时调用 `runtime.restore(snapshot, { adoptConfig: false, replayEvents: false })`，历史与事件数组均为空，也无需调用策略。运行时拒绝、抛错或缺少恢复方法时分别记录 `runtime-restore-rejected`、`runtime-restore-error` 或 `no-runtime-restore`，会话字段已载入时仍返回 `restored: true`。见 `packages/companion/src/presence/session.js` 的 `restore` 与 `buildSnapshot`。

`persistIfDirty()` 在启用自动保存且有变更时清除脏标记，再调用存储。保存返回失败后，下一次自动保存依赖新的变更，`close()` 可再次尝试写入当前快照。`persisted: false` 也覆盖本轮无变更、关闭自动保存或缺少存储的情况。自定义 `store` 应返回结构化结果，`load()` 和 `save()` 抛出的异常会传给调用者。快照文件的校验与原子写入由状态存储负责。见 [运行时与适配器](../presence_runtime_and_adapters.md)。

## 投递台账与主动消息时间

| 接口 | 调用约定 |
| --- | --- |
| `recordDelivery({ id, status = 'sent', at })` | 用本地日期、状态与标识生成台账项。时间无效返回 `clock-unavailable`，格式校验失败返回 `invalid-entry`。同一标识的新记录替换旧记录并移至末尾，超限时淘汰最早插入的记录。 |
| `hasSettled(id)` | 检查可解析的台账项中是否存在该标识，`attempting`、失败及未知结果也能命中。 |
| `deliveredOn(atMs)` | 按本地日期统计当前保留的 `sent` 与 `accepted` 项，供每日额度使用。平台受理对应 `accepted`，确认投递对应 `sent`。 |
| `markProactive(atMs)` | 更新 `cooldowns.proactive` 并尝试自动保存。`ok: true` 表示已更新内存。最小发送间隔由适配器读取该时间并执行。 |

QQ 适配器在发送前写入 `attempting`，有存储而写前记录未落盘时返回 `persist-failed`。若写前记录已落盘，重启后即使缺少最终回执记录，`hasSettled(id)` 仍可识别这次尝试。更新调用中 `ok: true` 可以与 `persisted: false` 同时出现。还需留意 `recordDelivery()` 的完全重复分支会直接返回 `duplicate: true, persisted: true`，依据是内存中已有相同项，该分支没有再次保存。改动写前日志时应同时检查会话的返回约定与适配器的判断。见 `packages/companion/src/presence/session.js` 的 `recordDelivery` 与 `packages/companion/src/presence/qq-adapter.js` 的 `createPresenceQQAdapter`。

## 调试与回归验证

实例提供 `state`、`sessionStartedAt`、`activeMs`、`cooldownMs`、`cooldowns`、`deliveredIds`、`restored`、`hasStore` 和 `stats`。`stats` 包含观测与推进次数、拒绝次数、策略候选与抑制计数、保存及保存失败次数、恢复后跳过时长累计的次数。排查无输出时可结合 `rawIntents`、`emittedIntents` 和 `suppressedIntents` 判断候选是否到达会话闸门。

从仓库根目录运行会话离线测试。`packages/companion/test/presence-session.test.mjs` 组合真实运行时、互动策略和临时文件存储，覆盖跨重启冷却、首轮停机时间剔除、损坏与过期文件、台账淘汰、无存储运行、快照字段和源码依赖边界。根目录 `package.json` 的 `npm test` 与 `npm run verify` 均调用 `scripts/verify.mjs`。

```bash
node --test packages/companion/test/presence-session.test.mjs
```

修改时间口径或恢复逻辑时，与 `packages/companion/test/presence-runtime.test.mjs` 和 `packages/companion/test/presence-interaction.test.mjs` 一并核对。修改快照字段、台账格式或 `persisted` 语义时，同时核对 `packages/companion/test/presence-persistence.test.mjs` 与 `packages/companion/test/presence-qq-adapter.test.mjs`，这些接口参与重启去重和发送前检查。

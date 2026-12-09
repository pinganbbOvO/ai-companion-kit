# QQ 在场主动发送适配器

`packages/companion/src/presence/qq-adapter.js` 的 `createPresenceQQAdapter` 把策略产生的主动消息意图放入有界队列，在宿主驱动的节拍上检查是否允许发送，再按平台回执结算。它默认关闭，不生成文案、不选择收件人、不安装定时器，也不直接联网；真正发送由宿主注入的 `sendText` 完成。**只有 `sent` 表示有可核对的发送凭据；`accepted` 仅表示平台受理，仍占防刷屏额度。**

## 架构与接线边界

```mermaid
flowchart LR
    A["在场运行时桥"] -->|"观测与事件"| B["会话与互动策略"]
    B -->|"返回意图，由宿主转交"| C["QQ 发送适配器"]
    H["宿主"] -->|"用户消息、状态同步、发送节拍"| C
    C -->|"查询状态、额度、去重记录"| B
    C -->|"写入尝试与结算记录"| B
    B -->|"保存与恢复"| D["可选持久化存储"]
    C -->|"调用注入的发送函数"| E["宿主发送链路"]
    E -->|"返回平台回执或发送汇总"| C
    C -->|"结构化事件"| F["日志回调"]
```

- [运行时桥](presence_runtime_and_adapters_bridge.md) 处理观测与事件分发；[会话](../presence_monitoring_and_interaction/presence_monitoring_and_interaction_session.md) 消费事件并调用[互动策略](../presence_monitoring_and_interaction/presence_monitoring_and_interaction_policy.md)，通过 `observe` / `settle` 返回 `state` 和 `intents`。适配器不会自行订阅这些结果；宿主同步状态并把意图交给 `onIntent`。
- 适配器读取 `session.state`、`session.cooldowns.proactive`，用 `deliveredOn(at)` 检查本地日额度，用 `hasSettled(id)` 去重；通过 `recordDelivery({ id, status, at })` 和 `markProactive(at)` 更新台账与冷却。跨重启行为取决于宿主是否配置[状态存储](presence_runtime_and_adapters_storage.md)并恢复会话。
- `classifyPresenceDelivery` 复用 `packages/companion/src/humanize.js` 的 `normalizeDeliveryReceipt`；`isQuietHours` 来自 `packages/companion/src/followup-policy.js`。发往哪个 QQ 会话、如何调用 `human.say` 或 `bot.send` 由宿主决定；参见[发送与回执](../../../conversation_processing_and_delivery/reply_planning_and_delivery/reply_planning_and_delivery_alignment_and_receipts.md)及 [OneBot 传输](../../../conversation_processing_and_delivery/reply_planning_and_delivery/reply_planning_and_delivery_onebot.md)。

## 工厂参数与接口

源码同时提供具名与默认工厂导出，以及 `PRESENCE_QQ_DEFAULTS`、`PRESENCE_QQ_STATUSES`、`classifyPresenceDelivery`。仓库内可用相对源码路径导入；`packages/companion/package.json` 未声明 `ai-companion/presence/qq-adapter` 子路径。`packages/companion/config.example.json` 没有 `presenceQQ` 配置段，`packages/companion/src/index.js` 的 `loadConfig` 也不读取该字段；下表是工厂参数，不是往现有 CLI 配置填入即可生效的开关。

| 参数 | 默认值 | 行为 |
| --- | --- | --- |
| `session` | 必填 | 传 `createPresenceSession` 的返回值。测试桩可省略部分方法，但适配器不维护替代的额度、冷却或已结算集合。没有 `deliveredOn` 时按零条计，没有字符串 `state` 时跳过发送时的在场检查。 |
| `sendText` | 必填 | 调用形式为 `sendText(text, { source: 'presence', kind, id })`；适配器等待返回值，不接管重试或取消。 |
| `journal` | `null` | 可选同步日志回调；同步抛错被隔离。 |
| `now` | `() => Date.now()` | 注入时钟。时间解析接受有限毫秒数、有效 `Date`、可解析的短日期字符串；时钟异常按不可用处理。`toMs` 也会将 `new Date(clock()).toISOString()` 这类 ISO 时间字符串转为毫秒值，静默时段和日额度仍按本地时间判定。 |
| `enabled` | `false` | 只有字面值 `true` 才启用。 |
| `quietHours` | `null` | 不限制；可用 `[start, end]` 或 `{ start, end }`。按本地时间，起点包含、终点不含；支持跨午夜，起止相同表示全天。 |
| `maxPerDay` | `2` | `sent` 和 `accepted` 共用的本地日额度；`0` 阻止一切发送。 |
| `minGapMs` | `900000` | 两次占用额度的发送之间至少 15 分钟；`0` 关闭间隔检查。 |
| `intentTtlMs` | `1800000` | 队列意图存活 30 分钟；年龄严格大于阈值才过期，`0` 关闭。 |
| `maxPending` | `8` | 队列满时拒绝新条目，不挤掉旧条目。 |

`maxPerDay` 和 `maxPending` 转为数值后截去小数；前者要求非负，后者要求截断前大于零。建议传整数，避免 `maxPending` 的正小数被截成零。无效或负的间隔与存活时长回退默认值。

| 接口 | 行为 |
| --- | --- |
| `onIntent({ id, kind, text, at })` | 只入队，不发送。要求非空字符串 `id`（先去掉首尾空白）、`kind`、`text`；后两者不裁剪。`at` 缺省取时钟，无法解析时仍可入队，时间记为 `null`。返回 `{ accepted, pending, reason? }`。拒绝原因包括 `disabled`、`invalid-intent`、`stale-after-user-message`、`duplicate`、`queue-full`。 |
| `tick(at?)` / `flush()` | 共用发送路径，每次最多尝试队首一条；`flush()` 总是读注入时钟。并发调用共享同一个在途 Promise，不会顺势尝试下一条。 |
| `noteUserMessage(at?)` | 正常入站消息使时间不晚于该消息或时间未知的排队意图失效。后续入队时，有时间戳且不晚于历史最大消息时间的意图被拒；时间不可用时本次不清队列。 |
| `notePresenceState(state, at?)` | 任意非 `present` 值立即清队列，不修改会话本身的状态。即使不调用，尝试发送时也会检查会话状态，但可能先被其他闸门挡住。 |
| `setEnabled(value)` | 关闭时清队列并报告 `dropped`；不撤销已调用的 `sendText`。 |
| `enabled`、`pendingCount`、`stats` | 查看启用状态、队列长度及从实例创建以来的计数；这些视图不参与持久化。 |

## 发送与持久化流程

```mermaid
sequenceDiagram
    participant H as 宿主
    participant A as QQ 发送适配器
    participant S as 会话台账
    participant T as 注入的发送函数
    H->>A: 交付意图并调用 tick 或 flush
    A->>A: 检查启用与时钟，清理过期意图
    A->>S: 按静默时段、每日额度、最小间隔、在场状态的顺序判断，并检查队首重复
    alt 有阻拦或队列为空
        A-->>H: 返回对应状态，不调用发送函数
    else 可以尝试
        A->>S: 写入 attempting
        alt 写前记录未达到持久化要求
            A-->>H: 返回 persist-failed
        else 写前记录满足要求
            A->>T: 发送队首意图
            T-->>A: 返回回执或抛出异常
            A->>S: 写入最终状态，必要时更新主动冷却
            A-->>H: 返回结算结果
        end
    end
```

1. 禁用或时钟不可用时直接返回；否则先过期清理，再判断队列是否为空。过期清理不在 `onIntent` 执行，无时间戳的条目不会按存活时长淘汰。
2. `quiet-hours`、`daily-cap`、`min-gap` 保留队列。间隔检查要求当前时间不早于上次主动发送时间；时钟倒退时该闸门不阻拦。若执行到在场检查，任何非 `present` 的字符串状态（包括 `idle`）均清空队列并返回 `not-present`。因此宿主若要在静默期间也立即清掉离场前的积压，应显式调用 `notePresenceState`。
3. 队首若已被 `hasSettled` 识别，弹出该条并返回 `duplicate`。否则先记录 `attempting`。有存储时必须返回 `persisted === true`，否则返回 `persist-failed`，不调用 `sendText`，本次保留队列。注意 `packages/companion/src/presence/session.js` 的 `recordDelivery` 先更新内存、再保存；保存失败时下一拍可能将保留的条目判为 `duplicate`，不是保证重试写盘。启用存储但关闭 `persistOnChange` 也不能满足写前要求。
4. 一旦调用了 `sendText`，适配器就结算结果，不自动重发。会话按同一意图 `id` 用最终记录替换 `attempting`；最后保存失败时，已落盘的 `attempting` 仍可在恢复后阻止同一 `id` 被盲目重发。它不是送达凭据、不计日额度。去重受会话台账保留上限约束，不是永久或跨进程并发保证。写前及最终记录使用的是本轮尝试时间，而非意图创建或发送完成时间。

## 回执、结果与观测

`classifyPresenceDelivery` 优先使用 `sendText` 的非空字符串 `outcome`：识别 `sent`、`accepted`、`partial`、`failed`、`unknown`，并将 `empty` 映射为 `skipped`；其他值按 `unknown`，不会再尝试解析回执。无此字段的对象交给 `normalizeDeliveryReceipt`。裸 `true` 是 `accepted`；无回执、不可识别的结果或发送异常按 `unknown`。适配器信任上游的 `outcome: 'sent'`，不会再自行核验消息编号，因此不要在发送封装中把无凭据的受理结果标成 `sent`。

| `status` | `ok` | 含义及副作用 |
| --- | --- | --- |
| `sent` | `true` | 平台有可核对凭据；`sent: 1`、`confirmed: true`；计日额度并更新主动间隔。 |
| `accepted` | `true` | 已受理但无凭据；`accepted: 1`、`confirmed: false`；同样计日额度并更新主动间隔。 |
| `partial`、`failed`、`unknown`、`skipped` | `false` | 部分发送、明确失败、结果不明或无可发送分段；落结算记录，不计额度、不更新主动间隔、不重试。 |
| `idle` | `true` | 没有可处理的队列条目，不表示发送成功。 |
| `disabled`、`clock-unavailable`、`quiet-hours`、`daily-cap`、`min-gap`、`not-present`、`duplicate`、`persist-failed` | `false` | 未调用实际发送，队列变化取决于闸门。 |

所有结果都有 `status`、`ok`、`sent`、`accepted`、`delivered`、`confirmed` 和 `pending`，部分带 `reason`。**`delivered` 是额度计数，不是送达证明**：仅 `sent` 或 `accepted` 时为 `1`。若发送后的最终记录未落盘，仍返回原发送状态和 `reason: 'ledger-write-failed'`；仅额度状态的返回对象额外带 `persisted: false`。台账是否落盘与平台是否确认是两个独立结果；发送前失败对应 `status: 'persist-failed'`。

`stats` 可区分 `attempted`、`confirmed`、`accepted`、`quotaSettled`、各闸门命中及队列失效；当前实现的 `persistFailures` 计发送前写入失败和额度状态的发送后写入失败，不计非额度状态的发送后写入失败。日志事件包括 `presence-intent`、`presence-intent-expired`、`presence-intent-invalidated`、`presence-delivery`、`presence-persist-failed`。结构化事件不直接附带意图正文、账号或意图 ID；发送异常的 `error.message` 只截断、不脱敏，宿主不应把敏感内容放进异常或 `kind`。

## 验证与变更注意事项

从仓库根目录执行离线测试（`packages/companion/package.json` 声明 Node.js `>=18`；根 `package.json` 将 `test` 和 `verify` 指向 `scripts/verify.mjs`）：

```bash
node --test packages/companion/test/presence-qq-adapter.test.mjs
```

`packages/companion/test/presence-qq-adapter.test.mjs` 使用注入时钟及发送桩，覆盖默认关闭、额度与确认分离、闸门、重复与队列上限、用户消息作废、并发调用、发送前后保存失败及通过会话恢复额度等场景；这些测试不验证真实 QQ 链路。

- 改回执口径时，同步检查 `classifyPresenceDelivery`、`QUOTA_STATUSES`、`PresenceSession` 对应的 `deliveredOn` 以及存储台账对状态的识别。不要仅用 `ok` 或 `delivered` 判断确认发送。
- 改队列实现时增加异步交错用例：当前实现等待 `sendText` 后用 `pending.slice(1)` 移除队首。若在途期间 `noteUserMessage`、`notePresenceState` 或 `setEnabled` 已移除原队首，结算时可能再移除另一条；共享 Promise 仅串行化 `tick` / `flush`，不会锁住队列修改。
- 改持久化顺序时分别验证「写前失败不发送」与「发送后失败不盲目重发」，并用同一个稳定意图 ID 恢复后验证去重。没有存储时不能承诺跨重启去重或限额。

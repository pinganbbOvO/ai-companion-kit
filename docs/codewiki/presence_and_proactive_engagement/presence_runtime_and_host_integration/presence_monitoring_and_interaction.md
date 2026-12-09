# 在场监测与互动

本模块把宿主提供的时间和活动标志转换为在场状态，再按本地规则生成欢迎或休息提醒意图。状态转换、意图放行和消息投递是三个不同阶段：本模块不会自行启动定时器、读取用户活动内容、调用模型或发送消息。

## 架构与职责

```mermaid
flowchart LR
    H["宿主信号与结算节拍"] --> S["会话编排"]
    S --> R["运行时桥接"]
    R --> M["在场状态机"]
    M -->|状态与转换事件| R
    R -->|状态与转换事件| S
    S -->|状态、事件与时间| P["互动策略"]
    P -->|候选意图| S
    S -->|返回放行意图| H
    S -->|读写快照| D["可选状态存储"]
```

- `packages/companion/src/presence.js`：`createPresenceMonitor()` 创建 `PresenceMonitor`，负责状态转换、事件队列、历史和监测快照。`DEFAULT_CLOCK` 使用 `Date.now()`；内部 `normalizeEvent()` 用于恢复快照，不用于解析宿主信号。
- `packages/companion/src/presence-interaction.js`：`createPresenceInteractionPolicy()` 创建 `PresenceInteractionPolicy`。`evaluate()` 每次最多生成一条意图；内部 `compareEvents()` 按时间、序号、标识排序，`DEFAULT_NOW` 在未指定评估时间时提供默认时钟。
- `packages/companion/src/presence/session.js`：`createPresenceSession()` 通过 `observe()` 路由信号，通过 `settle()` 推进时间；两者取出运行时事件、调用策略并执行会话级去重及冷却。`restore()` 显式加载，`close()` 尝试保存但不禁用会话。

## 宿主接入

```mermaid
sequenceDiagram
    participant H as 宿主
    participant S as 会话
    participant R as 运行时桥接
    participant P as 互动策略
    participant D as 状态存储
    H->>S: observe(signal) 或 settle({ at })
    S->>R: 转发信号或调用 tick()
    S->>R: consumeEvents()
    S->>P: evaluate({ state, events, at })
    P-->>S: 返回候选意图
    Note over S: 更新会话累计时间并检查去重与冷却
    opt 启用自动保存且有待写入变更
        S->>D: save(snapshot)
    end
    S-->>H: 返回状态、事件、意图与保存结果
```

接入 `PresenceRuntime` 时保留默认的 `autoDrain: false`，且不要让其他消费者提前取走队列；会话使用 `consumeEvents()`，只有该方法缺失时才回退到 `peekEvents()`。建议每轮传入同一时钟来源的显式 `at`：省略时，会话让运行时和策略各自取时，但自身不会用会话的 `now()` 补齐累计时间或意图时间。`now()` 主要用于快照及投递台账。意图通过冷却闸门不等于已发送，`persisted` 也只描述保存结果。

## 子模块文档

- [在场状态机](presence_monitoring_and_interaction/presence_monitoring_and_interaction_monitor.md)：信号校验、时间钳制、状态转换、事件队列与快照恢复。
- [在场互动策略](presence_monitoring_and_interaction/presence_monitoring_and_interaction_policy.md)：事件排序和去重、欢迎与休息提醒条件、独立冷却与重置。
- [在场会话编排](presence_monitoring_and_interaction/presence_monitoring_and_interaction_session.md)：信号路由、意图闸门、累计时间、显式恢复与投递台账。

## 修改时重点验证

- 修改状态转换时，覆盖跨过两个阈值后直接从 `present` 进入 `away`、存活心跳不代表用户活动，以及离线心跳可从 `unknown` 进入 `away`（`presence.js` 的 `#evaluate()`、`observeHeartbeat()`）。事件时间是实际结算时间，不会回填为阈值到期时间。
- 修改计时或去重时，分别验证策略的事件区间累计与会话的相邻 `present` 轮次累计。两者独立；会话恢复后首轮跳过累计，而非把会话累计注入策略（`presence-interaction.js` 的 `evaluate()`；`presence/session.js` 的 `step()`、`restore()`）。
- 修改恢复或发送记账时，验证会话恢复不重放旧事件，且恢复非 `unknown` 状态时使用存档的 `updatedAt` 构造监测器活动锚点，而非恢复原始 `lastActivityAt`。检查 `recordDelivery()` 的 `persisted` 和 `hasStore`；记录成功、平台受理和确认送达不能互相替代（`presence/session.js` 的 `restore()`、`recordDelivery()`、`deliveredOn()`）。

## 跨模块关系

- [在场运行时与适配器](presence_runtime_and_adapters.md)：运行时事件桥接、状态存储格式及 QQ 发送适配。更改事件字段、快照或台账语义时，应同时检查这些调用方。
- [在场宿主脚本](presence_host_script.md)：宿主侧执行入口；采样来源及调度不由本模块实现。
- [唤醒与主动联系策略](../wake_and_proactive_contact_policy.md)：主动联系决策与本页的 `welcome-back`、`break-reminder` 不是同一条规则链。

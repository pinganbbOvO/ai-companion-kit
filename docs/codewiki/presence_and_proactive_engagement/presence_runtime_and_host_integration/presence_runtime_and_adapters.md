# 在场运行时与适配器

本模块把宿主观测接入在场状态机，并为会话提供文件存储和 QQ 主动消息出口。三个组件没有彼此直接调用的主链：由宿主和会话组织观测、策略求值、入队和发送节拍。本模块不自行启动定时器、不生成消息，也不直接连接 QQ。

## 架构与数据流

```mermaid
flowchart LR
    H["宿主信号与节拍"] --> S["在场会话"]
    S -->|观测与取事件| R["运行时桥"]
    R --> M["在场状态机"]
    S -->|状态与事件| P["互动策略"]
    P -->|候选意图| S
    S -->|冷却后的意图由宿主入队| Q["QQ 发送适配器"]
    Q -->|读取限制与记录结算| S
    S -->|读写状态与台账| D["文件存储"]
    Q -->|调用注入的发送函数| T["宿主交付层"]
```

| 组件 | 源码与职责 |
| --- | --- |
| [运行时桥](presence_runtime_and_adapters/presence_runtime_and_adapters_bridge.md) | `packages/companion/src/presence-runtime.js` 的 `createPresenceRuntime` 构造 `PresenceRuntime`，负责缩减观测字段、转发状态机操作和有界事件去重。 |
| [文件存储](presence_runtime_and_adapters/presence_runtime_and_adapters_storage.md) | `packages/companion/src/presence/persistence.js` 的 `createPresenceStateStore` 构造 `PresenceStateStore`，负责会话状态的白名单读写、过期和台账格式。 |
| [QQ 发送适配器](presence_runtime_and_adapters/presence_runtime_and_adapters_qq.md) | `packages/companion/src/presence/qq-adapter.js` 的 `createPresenceQQAdapter` 负责内存队列、发送闸门、写前台账和平台回执结算。 |

## 接线边界

- `packages/companion/src/presence/session.js` 的 `step` 在观测后调用 `consumeEvents()`，再调用策略并返回 `intents`。使用这条链路时，不要同时启用带接收回调的 `autoDrain`，否则同一队列可能已被桥取空。信号和策略详见[在场监测与互动](presence_monitoring_and_interaction.md)，宿主信号来源见[在场宿主脚本](presence_host_script.md)。
- `PresenceRuntime.snapshot()` 是状态机快照，不是 `PresenceStateStore.save()` 的会话状态格式。`session.restore()` 从存档恢复冷却、台账和会话锚点，再构造无历史、无待投递事件的状态机快照；首次结算跳过停机时长。不要用同一个状态文件混合不同入口。
- 桥的事件 `id` 去重只在内存有界窗口内生效；QQ 意图 `id` 则由会话台账判重。发送回执是第三种口径：`accepted` 占用额度但不代表确认送达，业务应使用 `confirmed` 或 `sent`。回执依赖[回复规划与交付](../../conversation_processing_and_delivery/reply_planning_and_delivery.md)，安静时段复用[唤醒与主动联系策略](../wake_and_proactive_contact_policy.md)。

## 验证与变更影响

仓库与陪伴包的 `package.json` 均声明 Node.js `>=18` 和 ES 模块。`packages/companion/package.json` 的 `exports` 未定义这些文件的独立包子路径。根 `package.json` 的 `npm test` 和 `npm run verify` 均调用 `scripts/verify.mjs`；包内 `check` 是带配置的启动检查，不是这些单测的入口。构建入口见[构建验证与运行时启动](../../build_verification_and_runtime_bootstrap.md)。

在仓库根目录可定向运行：

```sh
node --test packages/companion/test/presence-runtime.test.mjs packages/companion/test/presence-persistence.test.mjs packages/companion/test/presence-qq-adapter.test.mjs packages/companion/test/presence-session.test.mjs
```

修改事件队列或快照时同时检查会话取事件和恢复；修改台账格式、额度计数或回执分类时同时检查存储、会话和适配器，并通过注入时钟、发送函数和文件存储测试失败分支。离线回执测试不等于真实渠道验收。

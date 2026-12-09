# 在场运行时与宿主集成

`presence_runtime_and_host_integration` 将宿主的心跳、活动标志和结算节拍转换为在场状态，并按本地规则产生欢迎或休息提醒意图。Windows 宿主脚本以键鼠输入的空闲时长计算活动标志，向本机 `/api/presence` 上报。会话负责意图去重和冷却，宿主可将放行的意图交给 QQ 发送适配器。交互意图、平台受理和确认送达分别在各自阶段结算。

## 架构与数据流

```mermaid
flowchart LR
    W["Windows 输入空闲探针"] --> H["宿主脚本"]
    H -->|"心跳与活动标志"| A["本机 /api/presence"]
    A --> I["宿主集成层"]
    I -->|"观测与结算"| S["在场会话"]
    S -->|"转发信号与获取事件"| R["运行时桥接"]
    R --> M["在场状态机"]
    S -->|"状态、事件与时间"| P["互动策略"]
    P -->|"候选意图"| S
    S <-->|"会话快照与投递台账"| D["可选文件存储"]
    S -->|"放行意图"| I
    I -->|"入队与发送节拍"| Q["QQ 发送适配器"]
    Q -->|"记录回执结算"| S
    Q -->|"调用注入的发送函数"| T["宿主交付层"]
```

```mermaid
sequenceDiagram
    participant H as 宿主
    participant S as 在场会话
    participant R as 运行时桥接
    participant P as 互动策略
    H->>S: 调用 observe(signal) 或 settle({ at })
    S->>R: 转发信号或调用 tick()
    S->>R: 调用 consumeEvents()
    S->>P: 调用 evaluate({ state, events, at })
    P-->>S: 返回候选意图
    Note over S: 更新累计时间并检查去重与冷却
    S-->>H: 返回状态、事件、放行意图与保存结果
```

## 核心组件

- `packages/companion/src/presence.js` 的 `createPresenceMonitor()` 维护状态转换、事件队列和快照。`packages/companion/src/presence-interaction.js` 的 `createPresenceInteractionPolicy()` 每次求值最多生成一条意图。`packages/companion/src/presence/session.js` 的 `createPresenceSession()` 串联观测、结算、去重、冷却和显式恢复。[在场监测与互动](<presence_runtime_and_host_integration/presence_monitoring_and_interaction.md>)
- `packages/companion/src/presence-runtime.js` 的 `createPresenceRuntime` 转发观测并执行有界事件去重。`packages/companion/src/presence/persistence.js` 的 `createPresenceStateStore` 管理会话状态和投递台账。`packages/companion/src/presence/qq-adapter.js` 的 `createPresenceQQAdapter` 管理内存队列、发送限制和平台回执。[在场运行时与适配器](<presence_runtime_and_host_integration/presence_runtime_and_adapters.md>)
- `scripts/flandre-presence-host.ps1` 支持单次上报和长驻轮询。脚本使用 `GetLastInputInfo` 获取输入空闲时长，只向符合约束的本机回环 HTTP 端点发送 `heartbeat/alive` 和 `activity/active` 信号。[在场宿主脚本](<presence_runtime_and_host_integration/presence_host_script.md>)

## 修改时的联动检查

- 修改信号字段时，同步核对脚本的 `New-PresenceBody` 与运行时桥接的消费契约。会话通过 `consumeEvents()` 取队列，接入时保留默认的 `autoDrain: false`。[在场宿主脚本](<presence_runtime_and_host_integration/presence_host_script.md>) · [在场运行时与适配器](<presence_runtime_and_host_integration/presence_runtime_and_adapters.md>)
- 修改快照或台账时，联查会话恢复、文件存储和 QQ 回执结算。恢复后首轮跳过停机时长，`accepted` 占用发送额度，确认送达按 `confirmed` 或 `sent` 判断。对应测试位于 `packages/companion/test/` 下的 `presence-session.test.mjs`、`presence-persistence.test.mjs` 和 `presence-qq-adapter.test.mjs`。[在场监测与互动](<presence_runtime_and_host_integration/presence_monitoring_and_interaction.md>) · [在场运行时与适配器](<presence_runtime_and_host_integration/presence_runtime_and_adapters.md>)
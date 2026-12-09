# 在场感知与主动互动

`presence_and_proactive_engagement` 涵盖三条职责不同的路径：根据宿主活动信号更新在场状态并产生互动意图；根据平台消息、联系候选项或模型提案决定是否唤醒、排期或允许发送；以及按本地时间向宿主交付角色提示的旧版调度器。**意图放行、平台受理和确认送达是不同阶段**，策略判定通过不代表消息已经发送。

## 架构与数据流

Windows 宿主脚本根据键鼠空闲时长生成活动标志，并向本机 `/api/presence` 上报。会话通过运行时桥接取得状态和事件，评估欢迎或休息提醒意图，并在放行前检查去重和冷却。宿主可将放行意图交给 QQ 适配器。

```mermaid
flowchart LR
    A["Windows 宿主脚本"] -->|"心跳与活动标志"| B["本机 /api/presence"]
    B --> C["在场会话"]
    C <-->|"信号、状态与事件"| D["运行时桥接与在场监测"]
    C <-->|"策略求值与候选意图"| E["互动策略"]
    C <-->|"会话快照与投递台账"| F["可选文件存储"]
    C -->|"宿主转交放行意图"| G["QQ 发送适配器"]
    G -->|"回执结算"| C
```

唤醒器负责消息判定和缓冲，由宿主安排批次处理。后续联系资格判定和模型提案校验是两个独立步骤，不负责创建定时器、写入状态或投递。旧版调度器不依赖在场状态，仅通过注入的回调交付提示文本。

```mermaid
flowchart LR
    A["平台消息"] --> B["Waker：唤醒判定与批处理"]
    B --> C["宿主进入会话处理"]
    D["后续联系候选项与状态"] --> E["decideFollowup"]
    F["模型主动决策提案"] --> G["validateProactiveDecision"]
    E --> H["调用方负责排期、发送和持久化"]
    G --> H
    I["本地时间与上次成功投递时间"] --> J["旧版 createOwnLife"]
    J --> K["deliver(text)：由宿主决定提示去向"]
```

## 核心组件文档

| 子模块 | 源码入口与职责 |
| --- | --- |
| [在场运行时与宿主集成](<presence_and_proactive_engagement/presence_runtime_and_host_integration.md>) | `scripts/flandre-presence-host.ps1` 上报信号；`packages/companion/src/presence.js` 的 `createPresenceMonitor()` 维护状态；`packages/companion/src/presence/session.js` 的 `createPresenceSession()` 串联互动策略、去重、冷却与结算。 |
| [唤醒与主动联系策略](<presence_and_proactive_engagement/wake_and_proactive_contact_policy.md>) | `packages/companion/src` 下，`wake.js` 提供 `Waker`，`followup-policy.js` 提供 `decideFollowup`，`proactive-decision.js` 提供 `validateProactiveDecision`。 |
| [旧版静默生活调度器](<presence_and_proactive_engagement/legacy_own_life_scheduler.md>) | `packages/own-life/src/own-life.js` 的 `createOwnLife` 根据本地时间和成功投递记录判断是否触发提示，可选用本地 JSON 保存状态，不直接访问 QQ 或调用模型。 |
| [自主决策数据契约](presence_and_proactive_engagement/autonomy_decision_contracts.md) | `packages/companion/src/autonomy`：`contracts.js` 归一化事件、上下文和提案；`InteractionLedger` 保存互动证据；`buildDecisionContext(input, ports)` 通过注入端口读取、过滤并按预算组装上下文，不调用模型或发送消息；`controller.js` 的 `createAutonomyController` 串联控制门、上下文与模型决策，持久化提案、恢复单次重考虑调度并校验领取资格，不发送消息；`delivery-coordinator.js` 的 `executeAcceptedProposal` 另行复查控制状态、生成正文、固定投递窗口并汇总逐段回执，仅为已确认段提交正文事实。 |

## 修改时联查

- 修改在场信号字段时，同步核对宿主脚本和运行时桥接；修改快照或台账时，联查会话恢复、文件存储和 QQ 回执结算。相关测试位于 `packages/companion/test/` 下的 `presence-session.test.mjs`、`presence-persistence.test.mjs` 和 `presence-qq-adapter.test.mjs`。
- 修改唤醒规则或批处理行为时，核对 `packages/companion/src/index.js` 的群聊、私聊配置与宿主计时器。修改旧版调度时，参考 `packages/own-life/test/own-life.test.mjs`：该测试直接调用 `tick()`，不覆盖定时器启停或真实渠道投递。
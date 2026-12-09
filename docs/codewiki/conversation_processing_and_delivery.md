# 会话处理与投递

`conversation_processing_and_delivery` 位于 `packages/companion/src`，负责将入站消息组织成串行轮次，将轮次上下文组装为模型请求，再把候选回复转换为可发送分段和逐段回执。语音转写、语音合成与文字回退由 `packages/companion/src/media` 提供，是否使用媒体结果、如何发送，均由宿主决定。

## 架构与数据流

```mermaid
flowchart LR
    A["OneBot 入站事件"] -->|"规范化消息"| W["ConversationWindow：按会话收窗"]
    W -->|"onFlush 由宿主接入"| L["AgentLoop 与 Inbox：串行轮次和批次确认"]
    L <-->|"持久化与恢复"| T["任务文件与结果台账"]
    L -->|"onTurn"| H["会话宿主"]
    H -->|"轮次输入与上下文"| B["Brain.reply：人格、请求预算与输出解析"]
    B -->|"候选文本、静默标志与结构化动作"| H
    H -->|"候选回复、批次快照与最新序号"| P["回复规划：分段与对齐"]
    P -->|"保留的分段"| S["顺序发送：通过回调接入 OneBot"]
    S -->|"逐段回执与汇总"| H
```

箭头表示宿主串接的数据流，不代表组件之间直接调用。`onTurn` 正常返回只确认输入批次，不确认平台投递；延迟任务未被显式记录结果时，仍可处于 `delivery_pending`。回复对齐决定静默时不调用发送接口；回执为 `unknown` 则表示缺少可靠凭据，不会自动重发。

```mermaid
flowchart LR
    H["会话宿主"] -->|"音频输入或回复文字"| M["媒体管线：转写、合成与校验"]
    M <-->|"注入接口"| A["语音适配器"]
    M <-->|"按需写入与清理"| S["临时媒体存储"]
    M -->|"符合置信度要求或已确认的转写"| R["注入的记忆接口"]
    M -->|"转写、语音产物或回退文字"| H
```

媒体管线不直接发送消息，也不调度重试。图片和文件路径只返回元数据，不解析内容。

## 核心组件文档

| 组件 | 源码入口与改动关注点 |
| --- | --- |
| [对话轮次与调度](conversation_processing_and_delivery/conversation_turns_and_scheduling.md) | `packages/companion/src/conversation-window.js`、`packages/companion/src/inbox.js`、`packages/companion/src/agent-loop.js`、`packages/companion/src/maintenance/plan.js`。`packages/companion/src/autonomy/sleep-controller.js::createSleepController` 连接休息决策、计划准备和互动唤醒。修改事件身份、批次冻结、任务恢复或维护计划准备时，分别核对去重、失败重放、任务结果及输入授权和持久化；修改睡眠控制时联查上下文版本复查、深睡全通道延迟与维护取消。 |
| [模型人格与提示词预算](conversation_processing_and_delivery/model_persona_and_prompt_budget.md) | `packages/companion/src/brain.js` 的 `Brain.reply` 编排请求；`packages/companion/src/model/runtime-provider.js` 提供独立的 `createRuntimeProvider`，校验并发送有预算上限的模型请求；`packages/companion/src/role.js` 构建人格提示词；`packages/companion/src/actions.js` 解析但不执行动作。修改 `Role.build` 的槽位或格式时，同步检查序列化预算与裁剪。 |
| [回复规划与投递](conversation_processing_and_delivery/reply_planning_and_delivery.md) | `packages/companion/src/reply-alignment.js`、`packages/companion/src/humanize.js`、`packages/companion/src/transport-onebot.js`。修改入站身份或本地接收序号时，同时检查去重和过期回复判定；修改回执时，区分已接受、已确认和未知结果。 |
| [媒体与语音管线](conversation_processing_and_delivery/media_and_voice_pipeline.md) | `packages/companion/src/media/pipeline.js` 提供 `ingestAudio`、`renderVoice` 和 `readAttachmentMetadata`。修改媒体契约时，同步检查适配器能力报告、失败回退和临时文件清理。 |
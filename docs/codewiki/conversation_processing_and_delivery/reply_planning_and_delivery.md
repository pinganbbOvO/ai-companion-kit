# 回复规划与投递

本模块把候选回复转换为可发送的分段，并将平台响应转换为逐段投递回执。三个职责相互独立：回复对齐判断当前是否还能发送，拟人化发送控制顺序和等待，OneBot 适配器负责协议交互。模块不生成回复、不维护会话队列，也不在回执不明时自动重发。

## 架构与数据流

```mermaid
flowchart LR
    A["会话宿主：候选回复、批次快照与最新序号"] --> B["拟人化分段"]
    B --> C["确定性回复对齐"]
    C -->|静默| D["本轮不发送"]
    C -->|保留分段| E["逐段执行发送"]
    E -->|发送回调可接入节拍器| F["OneBot HTTP 接口"]
    F -->|平台响应或错误分类| E
    E -->|逐段回执与汇总| G["上层记录与决策"]
    H["OneBot WebSocket 事件"] -->|规范化消息| A
```

图中是接口组合关系，不是类之间的直接调用关系。`Humanizer.say` 接收 `io.send`，不直接依赖 OneBot；`planOutbound` 也不会调用 `Humanizer` 或网络。最小间隔由调用方把 `createSendPacer().beforeSend()` 接入发送回调实现，仅设置 `planOutbound` 的 `config.minSendGapMs` 不会产生等待。

## 实现分工

| 源码与入口 | 职责 |
| --- | --- |
| `packages/companion/src/reply-alignment.js`：`anchorOf`、`detectRepairIntent`、`planOutbound`、`createSendPacer` | 从批次确定锚点，识别显式纠错线索，过滤候选句子，裁剪或合并分段；节拍器独立维护最小间隔。 |
| `packages/companion/src/humanize.js`：`Humanizer`、`normalizeDeliveryReceipt`、`summarizeDelivery` | 生成分段和等待时间，顺序调用传输接口，在首个失败或未知结果处停止，并保留已发送的部分。 |
| `packages/companion/src/transport-onebot.js`：`OneBot` | 接收并规范化 OneBot v11 事件，通过 HTTP 发送消息和设置输入状态，提供已知消息 ID 的只读查询。 |

### 实现细节

- [回复对齐、发送节拍与投递回执](reply_planning_and_delivery/reply_planning_and_delivery_alignment_and_receipts.md)：锚点选择、过滤顺序、分段上限、发送节拍和部分投递的处理。
- [OneBot 传输适配](reply_planning_and_delivery/reply_planning_and_delivery_onebot.md)：连接状态、入站事件映射、HTTP 错误分类和只读对账。

## 跨层契约

- **平台身份不是接收顺序。** `OneBot` 产生 `eventId` 和 `messageId`；`anchorOf` 读取本地 `receiveSequence` 或 `sequence`。改动事件身份或收件箱序号时，应同时核对去重和过期回复判定。
- **静默不是发送失败。** `planOutbound` 的 `silence` 意味着不调用发送接口；`unknown` 意味着没有可靠投递凭据，不能据此判断平台未收到消息。
- **兼容计数不是确认数。** `Humanizer` 汇总中的 `sent` 包含 `accepted`；只统计带消息 ID 的成功回执时使用 `confirmed`。中途出错时，`deliveredText` 只包含 `sent` 或 `accepted` 的分段。
- **批次完成不是投递确认。** `packages/companion/src/agent-loop.js` 的 `AgentLoop` 在轮次结束而调用方未显式记录任务结果时，将仍处于处理中的任务记为 `delivery_pending`。

## 包入口与相关模块

`packages/companion/package.json` 将 `ai-companion/humanize` 和 `ai-companion/onebot` 声明为 ESM 子路径，未声明 `reply-alignment` 子路径。`ws` 是可选依赖：`OneBot` 默认在连接时动态加载，加载失败时尝试使用 `globalThis.WebSocket`。离线适配器测试可使用 `autoConnect: false`，或注入兼容的 `createSocket` 来覆盖事件路径。包启动与检查入口见[伴侣包与入口](../build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md)。

- [会话处理与投递](../conversation_processing_and_delivery.md)：上游批次、模型、回复与媒体的总览。
- [模型、角色与提示预算](model_persona_and_prompt_budget.md)：候选回复的上游处理。
- [媒体与语音管线](media_and_voice_pipeline.md)：媒体能力检查和渲染，不属于文本分段流程。

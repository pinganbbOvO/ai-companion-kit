# 会话轮次与调度

本模块为每个会话组织输入、串行调用宿主回调，并管理延时任务与睡眠期间的维护工作。入口窗口按时间聚合消息，收件箱按队列冻结消费批次。`onTurn` 正常返回会确认输入批次，平台投递结果由宿主通过 `recordTaskOutcome` 回填。源码位于 `packages/companion/src/conversation-window.js`、`packages/companion/src/inbox.js`、`packages/companion/src/agent-loop.js` 和 `packages/companion/src/maintenance/plan.js`。

## 组件与数据流

```mermaid
flowchart LR
    A["平台适配层"] --> W["会话窗口"]
    W -->|"消息及窗口批次"| H["宿主"]
    H -->|"提交输入与事件身份"| L["轮次驱动"]
    L -->|"入队与确认"| I["收件箱"]
    I -->|"冻结批次"| L
    L -->|"调用轮次回调"| H
    H -->|"回填投递结果"| T["任务记录"]
    T -->|"到期输入"| L
    P["维护计划准备"] -->|"获准的任务描述"| H
    H -->|"提交睡眠任务"| L
    P -->|"保存授权输入"| S["维护任务输入存储"]
    L -->|"运行维护任务"| M["维护处理器"]
    M -->|"读取任务输入"| S
```

宿主可将窗口输出交给轮次驱动，也可直接提交离散事件。`ConversationWindow` 的批次 ID 形如 `key:w序号`，`Inbox` 的批次 ID 形如 `key:b序号`，调度事件的 ID 为 `task:<taskId>`。日志或回执需要跨层关联时，应传递原始事件身份，或在整个窗口作为单个输入时传递窗口批次 ID。参见 `ConversationWindow.flush`、`Inbox.freezeBatch` 和 `AgentLoop.#onTaskTimer`。

## 子模块

- 会话窗口负责按时间和条数聚合消息，收件箱负责事件去重、批次确认和重放。见[输入聚合与批次](conversation_turns_and_scheduling/conversation_turns_and_scheduling_input_batching.md)。
- 轮次驱动串行调用宿主，管理定时任务恢复、投递结果和睡眠维护。维护计划负责校验提案并保存授权输入。见[轮次驱动、调度与维护](conversation_turns_and_scheduling/conversation_turns_and_scheduling_loop_and_maintenance.md)。

## 组件职责

- `ConversationWindow` 按会话键收集原始消息，防抖到期或达到条数上限时交出批次，同键的回调按批次串行执行。
- `Inbox` 管理输入队列、处理中批次、失败批次和近期确认记录。`describeEvent` 生成观测用事件描述，`payload` 保留原引用。
- `AgentLoop` 按 `turn` 和 `step` 两条通道驱动 `onTurn`，跟踪批次确认、重放、定时任务与睡眠状态。
- `prepareMaintenancePlan` 校验提案与上下文版本，逐项授权并保存输入，再向宿主返回可交给 `sleep` 的维护任务描述和逐项处理结果。
- `packages/companion/src/autonomy/sleep-controller.js::createSleepController` 串联模型休息决策或显式休息请求、上下文版本复查、维护计划准备与 `sleep`；互动唤醒按深睡延迟消息或非深睡转交自主控制器分流，并支持维护协作取消。

## 消费与投递的交互

```mermaid
sequenceDiagram
    participant I as 收件箱
    participant L as 轮次驱动
    participant H as 宿主回调
    participant T as 任务台账
    L->>I: 冻结队首输入
    I-->>L: 返回输入和事件身份
    L->>H: 调用 onTurn(inputs, ctx)
    opt 宿主取得投递结果
        H->>L: 调用 recordTaskOutcome
        L->>T: 写入结果和回执
    end
    alt 回调正常返回
        L->>I: 确认输入批次
        opt 定时任务仍处于 processing
            L->>T: 记录 delivery_pending
        end
    else 回调抛错
        L->>I: 按中断和尝试次数确认、重排或归档
    end
```

## 依赖与验证入口

- 提醒意图由 `actions.js` 的 `SCHEDULE_INTENTS` 约束。修改输入结构时同时检查排程校验与旧记录恢复。见[模型、人设与提示预算](model_persona_and_prompt_budget.md)。
- 外发计划、发送节奏与平台回执由投递模块处理。主动回访的触发条件由唤醒策略处理，调度器只根据 `input.proactive === true` 选用恢复过期窗口。见[回复规划与投递](reply_planning_and_delivery.md)和[唤醒与主动联系策略](../presence_and_proactive_engagement/wake_and_proactive_contact_policy.md)。
- 睡眠状态转换由 `lifecycle.js::transitionLifecycle` 负责，维护任务的执行由 `maintenance/job-handler.js::createMaintenanceJobHandler` 分发，任务输入由 `JobInputStore` 按 `jobId` 存取。见[状态与维护](../memory_reflection_and_state_maintenance/state_and_maintenance.md)和[外部工具与动作控制](../external_tools_and_action_controls.md)。
- `packages/companion/package.json` 声明 Node.js `>=18`、ESM 及 `ai-companion/agent-loop`、`ai-companion/conversation-window` 子路径。根 `package.json` 的 `npm test` 和 `npm run verify` 均调用 `node scripts/verify.mjs`。见[构建验证与运行时启动](../build_verification_and_runtime_bootstrap.md)。

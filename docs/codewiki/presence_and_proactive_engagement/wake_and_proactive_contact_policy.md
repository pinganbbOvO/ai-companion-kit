# 唤醒与主动联系策略

本模块包含两类纯判定策略与一个会话唤醒器：`Waker` 按消息特征决定是否启动响应；`decideFollowup` 判定后续联系应否排期或发送；`validateProactiveDecision` 校验模型提出的主动决策。策略本身不承担消息传输或状态持久化，调用方负责整合副作用。

## 架构与边界

```mermaid
flowchart LR
  Msg["平台消息"] --> Wake["Waker.shouldWake"]
  Wake --> Batch["消息缓冲与合并"]
  Batch --> Turn["会话处理"]
  Candidate["后续联系候选项与状态"] --> Follow["decideFollowup"]
  Proposal["模型主动决策提案"] --> Validate["validateProactiveDecision"]
  Follow --> Caller["调用方排期或发送"]
  Validate --> Caller
  Caller --> Store["调用方状态与持久化"]
```

| 组件 | 输入与输出 | 职责及边界 |
|---|---|---|
| `packages/companion/src/wake.js` `Waker` | 消息对象 → `{ wake, reason }`；批次消息 → 文本 | 管理会话级唤醒配置与缓冲；使用进程内 `Map`，随机唤醒由 `Math.random()` 决定。 |
| `packages/companion/src/followup-policy.js` `decideFollowup` | phase、候选项、状态、配置 → 资格、动作、原因 | 纯策略判定；不创建定时器、不写存储、不发送消息。别名 `evaluateFollowup`、`shouldFollowup` 指向同一函数。 |
| `packages/companion/src/proactive-decision.js` `validateProactiveDecision` | 提案与上下文 → 接受结果或拒绝原因 | 校验字段、时间、用户拒绝、重复标识与主题；不生成提案或投递。 |

## 唤醒判定与消息批处理

`Waker` 构造参数包括 `names`、`keywords`、`ownerIds`、`probability`（默认 `0.05`）和 `batchWindowMs`（默认 `3000`）。`setConfig(key, cfg)` 为会话建立默认潜水模式配置；默认启用 @/引用、名字、问题、拍一拍判断，关键词列表默认为空，`anyMessage` 为假。`getConfig` 在首次访问时惰性创建配置。

`shouldWake(msg)` 按顺序检查指定用户、`speakerIds`、`anyMessage`、活跃模式、@/引用、拍一拍、昵称、关键词、问题提示，最后才按概率随机命中。返回 `reason` 便于调用层区分触发来源。问题识别由 `QUESTION_HINTS` 的中文词项及问号规则构成，并要求文本至少四个字符。潜水状态由 `isDiving`、`wake`、`dive` 管理；注意 `shouldWake` 不会因判定成功自动调用 `wake`，也不依据潜水状态屏蔽各触发条件。

`batch(msg)` 将消息放入会话缓冲，达到六条时立即返回已取出的批次；否则返回未就绪。该方法本身没有创建计时器；`flush(key)` 负责取出缓冲。`joinBatch(items)` 将每条消息格式化为“说话者：正文”并以换行连接。

```mermaid
flowchart TD
  Start["收到消息"] --> Owner{"指定用户或会话规则命中？"}
  Owner -->|是| Yes["唤醒并返回原因"]
  Owner -->|否| Mention{"提及、拍一拍、昵称或关键词命中？"}
  Mention -->|是| Yes
  Mention -->|否| Question{"问题特征命中？"}
  Question -->|是| Yes
  Question -->|否| Random{"随机概率命中？"}
  Random -->|是| Yes
  Random -->|否| No["不唤醒"]
```

## 后续联系判定

`classifyFollowupIntent(text)` 仅提供轻量分类：显式提醒请求优先，其次告别，否则为普通消息。`isFollowupRefusal(text)` 提供集成层拒绝检测。完整判定由 `decideFollowup` 执行：

```mermaid
flowchart TD
  Input["候选项与状态"] --> Refusal{"用户拒绝？"}
  Refusal -->|是| Cancel["拒绝：cancel"]
  Refusal -->|否| Mode{"候选模式有效？"}
  Mode -->|告别或上下文不足等| Skip["跳过并返回原因"]
  Mode -->|有效| Phase{"phase 有效？"}
  Phase -->|否| Skip
  Phase -->|是| Schedule{"排期阶段？"}
  Schedule -->|是| Duplicate{"主动回访主题已排期？"}
  Duplicate -->|是| Skip
  Duplicate -->|否| Scheduled["eligible：schedule"]
  Schedule -->|否| Limits["发送阶段检查时效、静默时段、每日上限、冷却与重复主题"]
  Limits -->|限制命中| Skip
  Limits -->|通过或显式提醒| Send["eligible：send"]
```

模式来自候选 `intent`、`explicitReminder`、`sourceText` 及 `text`：显式提醒形成 `reminder`；告别形成 `farewell`；未由用户明确提出的 `intent: reminder` 被拒绝；`follow-up` / `check-in` 需要近期事件（时间与事件特征同时匹配）或具体未完成事项；其余意图不支持。拒绝可来自 `state.refused` 或直接文本。

排期阶段仅对 `check-in` 检查同主题主动待办重复；`config.enabled === false` 会阻止非提醒联系。发送阶段对 `check-in` 额外检查：用户是否在待办创建后发言、当前时间是否有效、静默时段、当日主动发送上限（默认 2）、主动联系冷却期及历史重复主题。提醒是用户明确请求，免于主动联系上限检查。结果对象包含 `eligible`、`action`、`reason`，并在可用时包含 `mode`、原始 `intent` 与 `topic`。`isQuietHours` 支持 `[start, end]` 或 `{ start, end }`，可处理跨午夜区间；相等起止时间表示全天静默。

## 模型主动决策校验

`validateProactiveDecision(proposal, context)` 接受 `speak`、`wait`、`silence` 三种决策。校验次序包括提案形状、决策值、当前时钟、用户拒绝/要求静默、生成时间与过期时间、用户活动是否使提案过时、重复 `proposalId`、`speak` 的主题及重复主题、建议时间是否在过去。拒绝统一返回 `{ accepted: false, reason, decision: 'silence' }`；成功返回标准化的时间字符串、`proposalId`（缺失时为 `null`）及主题（非 `speak` 时为 `null`）。`PROACTIVE_DECISIONS` 导出冻结的决策列表。

此校验与 `decideFollowup` 是分离步骤：前者验证提案结构及上下文时效，后者依据候选意图、历史状态和联系配置决定排期/发送资格；调用方不得把“校验接受”视为已经发送。

## 依赖、集成与变更影响

```mermaid
flowchart LR
  Host["宿主集成"] --> Waker["Waker"]
  Waker --> Turn["轮次处理"]
  FollowPolicy["followup-policy.js"] --> Host
  DecisionPolicy["proactive-decision.js"] --> Host
  Host --> Loop["AgentLoop 可选排期"]
  Host --> Delivery["传输与投递"]
```

`packages/companion/src/index.js` 的 `main` 创建 `Waker`，按群聊/私聊设定默认配置，调用 `shouldWake`，并由宿主计时器安排 `batch`/`flush` 后进入 `handleTurn`。库入口 `packages/companion/src/lib.js` 导出 `Waker`，供外部组合使用。后续联系策略和提案校验的副作用边界明确由调用方承担。消息处理与投递边界参见[会话处理与投递](../conversation_processing_and_delivery.md)，Presence 运行时及平台集成参见[Presence 运行时与宿主集成](presence_runtime_and_host_integration.md)。

修改唤醒优先级或默认值时，应同步检查 `index.js` 的群聊/私聊配置和合并计时器；修改后续联系规则时，应检查候选字段、状态与配置的调用方，以及定时任务创建/取消流程；修改提案校验时，应保持拒绝原因和标准化结果对调用方的兼容性。

## 验证提示

本页基于 `packages/companion/src/followup-policy.js`、`packages/companion/src/proactive-decision.js`、`packages/companion/src/wake.js` 及集成代码整理。提供的模块树与组件内容未列出这些策略的测试文件，因此此处不宣称具体测试覆盖。仓库级验证入口可参见[构建、CI 与文档](../build_verification_and_runtime_bootstrap.md)；改动后应运行项目配置的相应检查与测试，并针对拒绝、无效日期、重复主题、静默区间、唤醒规则顺序及批次边界补充回归用例。

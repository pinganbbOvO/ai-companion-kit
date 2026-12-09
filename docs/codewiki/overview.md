# ai-companion-kit 仓库概览

`ai-companion-kit` 提供面向 OneBot 消息渠道的 AI 陪伴运行时。核心包 `packages/companion` 将入站消息组织成串行会话轮次，把角色设定和检索到的记忆纳入模型请求，再将候选回复转换为可发送分段并汇总回执。仓库还包含语音处理、角色日记、在场感知与主动联系策略，以及独立启动的手机和 QQ 空间 MCP 服务。

## 端到端架构

**会话主链路**：箭头表示宿主串接的数据流，不表示组件间的直接调用。

```mermaid
flowchart LR
    A["OneBot 入站事件"] -->|"规范化消息"| B["ConversationWindow：按会话收窗"]
    B --> C["AgentLoop 与 Inbox：串行轮次"]
    C <-->|"持久化与恢复"| D["生命周期状态、延迟输入与任务结果"]
    C -->|"onTurn"| E["会话宿主"]
    E <-->|"轮次输入与候选回复"| F["Brain.reply：角色设定、请求预算与动作解析"]
    G["Memory：检索与提示词预算"] -->|"记忆上下文"| F
    E <-->|"转写、语音合成与文字回退"| H["媒体管线"]
    E --> I["回复对齐与分段"]
    I --> J["OneBot 顺序发送"]
    J -->|"逐段回执"| E
```

`onTurn` 正常返回只确认输入批次，不代表平台已投递。对齐结果要求静默时不调用发送接口；回执为 `unknown` 时不自动重发。`Brain.reply` 解析结构化动作，但解析本身不执行动作。

**主动互动与外部工具**：策略放行、发送请求被平台受理和确认送达是不同阶段。进程内工具与 MCP 服务是独立入口，不能假定 MCP 调用经过 `ToolRegistry` 的确认。

```mermaid
flowchart LR
    A["Windows 宿主脚本"] -->|"活动心跳"| B["本机 /api/presence"]
    B --> C["在场会话：策略、去重与冷却"]
    C -->|"宿主转交放行意图"| D["QQ 发送适配器"]
    D -->|"回执结算"| C
    E["联系候选项或模型提案"] --> F["主动联系资格判定与提案校验"]
    F -->|"调用方负责排期和发送"| G["宿主"]
    H["陪伴进程调用方"] --> I["ToolRegistry：门控、确认与审计"]
    J["MCP 客户端"] -->|"标准输入输出"| K["phone-mcp：手机与音乐集成"]
    J -->|"标准输入输出"| L["qzone-mcp：QQ 空间网关"]
```

## 核心模块文档

| 模块 | 源码范围与改动关注点 |
| --- | --- |
| [构建验证与运行时引导](<build_verification_and_runtime_bootstrap.md>) | 仓库根目录与 `packages/companion`：包清单、持续集成、文档检查与运行入口。 |
| [会话处理与投递](<conversation_processing_and_delivery.md>) | `packages/companion/src`：串接会话窗口、轮次与调度、回复规划和媒体管线；修改消息身份或接收序号时，联查 `conversation-window.js`、`inbox.js` 与 `reply-alignment.js` 的去重和过期回复判定。维护计划输入准备与 `autonomy/sleep-controller.js::createSleepController` 的休息决策、互动唤醒及维护取消亦见该模块。 |
| [记忆、反思与状态维护](<memory_reflection_and_state_maintenance.md>) | `packages/companion/src`：对话检索与日记使用不同的记忆入口，日记通过 `Memory.renderRecent()` 取材；`transitionLifecycle` 计算状态与效果，由 `AgentLoop` 执行。维护作业处理器可处理学习数据集、记忆组织和主题规划输入；参见[状态与维护](<memory_reflection_and_state_maintenance/state_and_maintenance.md>)。[学习数据集与快照](<memory_reflection_and_state_maintenance/learning_dataset_and_snapshots.md>)（`packages/companion/src/learning`）按查询和授权从来源账本生成数据集预览，发布带来源谱系的 JSON 快照，并在来源快照不再有效时标记数据集快照失效；发布不运行模型训练。 |
| [在场感知与主动互动](<presence_and_proactive_engagement.md>) | `scripts/flandre-presence-host.ps1`、`packages/companion/src` 与 `packages/own-life`：修改在场信号时联查宿主脚本和运行时桥接；旧版 `createOwnLife` 不依赖在场状态。[自主决策控制器](presence_and_proactive_engagement/autonomy_decision_contracts.md) `createAutonomyController` 串联控制门、上下文与模型决策，持久化提案并恢复单次重考虑调度，不直接发送消息；同页的 `executeAcceptedProposal` 负责执行阶段的控制复查、正文生成、窗口选择、逐段投递与事实提交。 |
| [外部工具与动作控制](<external_tools_and_action_controls.md>) | `packages/companion/src/tools`、`packages/phone-mcp`、`packages/qzone-mcp` 与 `packages/qzone`：修改确认规则时联查注册表和确认代理；修改 MCP 参数或限流时检查实际注册处理器的入口。 |

## 构建、验证与运行

仓库通过根目录和各包的 `package.json` 定义检查及运行入口。`.github/workflows/ci.yml` 执行 `npm run verify`，两个 MCP 包另有 `selftest`；`.github/workflows/code-docs.yml` 检查实现与文档的配对变更。运行时按包启动：`packages/companion` 提供 `start`、`dry` 与日记脚本，MCP 服务由客户端配置挂载并通过标准输入输出连接。现有资料未列出独立的打包发布或部署流水线；构建配置与运行入口见[构建验证与运行时引导](<build_verification_and_runtime_bootstrap.md>)。
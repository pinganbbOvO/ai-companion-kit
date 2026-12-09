# 模型人格与提示词预算

本模块将单轮输入、角色设定和参考上下文组装为模型请求，再把模型输出拆成可见回复与结构化动作。`Brain.reply` 负责这一过程；动作执行与消息投递见[回复规划与投递](reply_planning_and_delivery.md)。

## 架构与数据流

```mermaid
flowchart LR
    A["会话宿主"] -->|"当前消息、历史、取消信号"| B["模型编排"]
    M["记忆接口或检索适配器"] -->|"参考文本或记录"| B
    B -->|"候选参考块"| P["配额与上下文规划"]
    P -->|"通过角色构建器度量"| R["稳定人格与参考槽位"]
    P -->|"最终参考块"| B
    B -->|"请求体大小检查后发送"| C["模型接口"]
    C -->|"回复或工具调用"| B
    B -->|"最终文本"| D["动作解析"]
    D -->|"可见文本、静默标志和动作"| B
    B -->|"可选记录本轮"| M
    B -->|"返回本轮结果"| A
```

## 子模块

- [模型请求编排与预算](model_persona_and_prompt_budget/model_persona_and_prompt_budget_request_planning.md)：上下文来源、局部配额和全局裁剪、请求体检查、工具轮与取消处理，以及独立模型适配器 `createRuntimeProvider` 的请求与响应契约。修改 `Role.build` 的槽位或格式时，也应检查这里的序列化度量和裁剪行为。
- [人格构建与动作解析](model_persona_and_prompt_budget/model_persona_and_prompt_budget_role_and_actions.md)：角色卡与可选人格内核、参考槽位、模型输出控制行和相对提醒语法。修改动作契约时，也应核对会话调度方如何消费解析结果。

## 组件与维护入口

| 源文件 | 职责 |
| --- | --- |
| `packages/companion/src/brain.js` | `Brain.reply` 选择上下文、规划与发送请求、编排工具轮、解析和记录回复。`recentOptions` 决定旧记忆路径是否补充最近对话；`toBudgetRecord` 适配已过滤的检索记录；`waitBeforeRetry` 内的 `onAbort` 取消退避计时器并清理监听器。 |
| `packages/companion/src/role.js` | `Role` 读取角色卡、解析可选人格内核并构建系统提示词。`normalizeTaskReferences` 规范化宿主提供的任务引用，不负责验证任务。 |
| `packages/companion/src/context-budget.js` | `planContextBudget` 是纯规划器。内部 `assertBudgetable` 限制裁剪配置使用的块名，稳定人格不属于可裁剪集合。 |
| `packages/companion/src/layer-quota.js` | `applyLayerQuotas` 可选地先对最近对话、记忆、处境设置局部上限，再由全局规划器复核。 |
| `packages/companion/src/actions.js` | `parseActions` 拆分模型输出，`parseRelativeReminder` 独立识别用户明确提出的中文相对时间提醒。两者都不执行动作。 |

## 关键运行约束

- **预算有两层。** `Brain` 默认 `maxInputChars = 24000`，度量的是 `JSON.stringify(request).length`，不是模型词元或 UTF-8 字节。启用规划时，系统提示词上限取配置值（默认总上限的 55%，向下取整）与扣除最小请求包络后的可用空间的较小值。模型名、工具定义和空系统／用户消息骨架都计入包络。
- **保留的是已构建的系统提示词。** `Role.build` 自身仍有角色卡和槽位上限。启用规划后，若按配置减量仍不能容纳提示词，`Brain` 抛出 `context-budget-overflow`，不发送截断后的系统消息。显式用 `contextBudget: false` 或 `null` 可切回兼容路径，允许截取系统消息前缀，但所有模型请求仍受请求体硬上限约束。
- **参考上下文不能代替运行时校验。** `Role` 把记忆、历史和任务引用标为参考。检索适配器报告隐私拒绝时，`Brain` 使用空检索上下文，不回退到旧记忆路径；其他回退条件和记录契约见[记忆检索与提示词组装](../memory_reflection_and_state_maintenance/memory_storage_retrieval_and_privacy/memory_retrieval_and_prompt_assembly.md)。模型工具调用交给宿主注入的 `executeTool`；授权和确认见[工具注册与确认](../external_tools_and_action_controls/tool_registry_and_confirmation.md)。
- **预算失败不等于工具未执行。** 每轮发送前都检查完整请求体。后续轮可压缩发给模型的工具结果，但不会改写宿主收到的原始 `toolResults`；若仍超限，错误会携带已执行的结果。`memory-budget` 摘要记录长度、块名、原因和有限的记录 ID，不包含提示词正文；这不意味着其他返回字段（如 `raw`）可安全写入日志。

## 验证入口

`packages/companion/package.json` 声明 ESM 和 Node.js `>=18`，导出 `ai-companion/role`、`ai-companion/brain` 和 `ai-companion/actions`，但没有预算规划器或配额模块的独立包子路径。`check` 和 `dry` 分别使用 `./config.json` 启动配置检查或试运行，不是单元测试入口。启动方式详见[陪伴包与入口](../build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md)。

修改裁剪或序列化时，优先查看 `packages/companion/test/` 下的 `context-budget.test.mjs`、`brain-context-budget.test.mjs`、`brain-recent-budget.test.mjs` 和 `brain-tools.test.mjs`；修改人格、检索或动作协议时，同时查看 `persona-core-integration.test.mjs`、`role-dialogue.test.mjs`、`memory-retrieval-wiring.test.mjs` 和 `memory-actions.test.mjs`。可从仓库根目录用 `node --test packages/companion/test/brain-context-budget.test.mjs` 运行单个测试文件。

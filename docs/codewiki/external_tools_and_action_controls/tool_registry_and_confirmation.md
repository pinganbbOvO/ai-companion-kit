# 工具注册与确认

本页介绍 `packages/companion/src/tools/` 中 E0 工具控制边界：注册、参数规范化、风险与执行门控、显式确认、执行超时和最小化审计。它是进程内编排层，不执行 shell、不访问网络，也不直接连接 phone/qzone；外部 MCP 集成分别见[Phone MCP 与音乐集成](phone_mcp_and_music_integration.md)和 [QZone MCP](qzone_mcp.md)。

## 架构与组件

```mermaid
flowchart LR
  Caller["调用方"] --> Registry["ToolRegistry"]
  Registry --> Canon["严格 JSON 规范化与摘要"]
  Registry --> Gate["确认消费门"]
  Gate --> Broker["ConfirmationBroker"]
  Registry --> Execute["注册工具 execute"]
  Registry --> Audit["进程内审计与可选 sink"]
  Stubs["离线工具桩"] --> Registry
```

- 注册表负责描述符校验、参数快照、执行策略和审计。本地回显和计数器提供同一执行链的离线示例。[注册表与离线工具桩](tool_registry_and_confirmation/tool_registry_and_confirmation_registry.md)
- 确认代理负责登记、审批和一次性消费，调用方负责收集并提交决定。[确认代理](tool_registry_and_confirmation/tool_registry_and_confirmation_confirmation.md)

## 执行与确认约束

`ToolRegistry.execute` 先查找工具并规范化参数，再依次检查调度许可、`high-risk` 禁用、启动前取消和确认。确认绑定使用 `canonicalizeArgs` 生成的 SHA-256 摘要，处理函数使用由同一规范文本重建并深度冻结的快照。`schema` 用于描述参数形状，业务校验由处理函数或上层适配器实现。源码见 `packages/companion/src/tools/registry.js` 的 `ToolRegistry.execute`、`canonicalizeArgs` 和 `normalizeTool`。

`createConfirmationBroker` 将确认绑定到 `(tool, argsDigest)`。到期检查仅作用于 `pending` 记录。绑定不匹配时保留 `approved`，之后仍可凭原绑定消费。匹配成功后立即变为 `consumed`，后续工具失败也不会恢复确认。源码见 `packages/companion/src/tools/confirmation.js` 的 `expire` 和 `consume`。

执行阶段通过内部 `AbortSignal` 通知工具超时或取消。标记了 `sideEffect` 的工具如果在此阶段超时、取消或抛错，审计将执行状态记为 `possibly-executed`，并设置 `retryable: false`。审计保存摘要、状态和时间等元数据，确认代理的历史容量与确认记录的保留范围分别管理。源码见 `packages/companion/src/tools/registry.js` 的 `ToolRegistry.execute` 和 `#finish`，以及 `packages/companion/src/tools/confirmation.js` 的 `createConfirmationBroker`。

## 变更与验证

修改参数编码、确认 ID 格式或错误映射时，联合检查注册表与确认代理。相关回归测试位于 `packages/companion/test/tool-registry.test.mjs` 和 `packages/companion/test/tool-confirmation.test.mjs`，运行入口见[仓库构建与文档检查](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。
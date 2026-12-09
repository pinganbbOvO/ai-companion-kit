# 外部工具与动作控制

`external_tools_and_action_controls` 涵盖陪伴进程内的工具执行控制，以及通过标准输入输出提供外部操作的 MCP 服务。`ToolRegistry` 负责进程内工具的参数规范化、执行门控、显式确认、超时和审计。`phone-mcp` 与 `qzone-mcp` 各自在服务入口注册处理器，因此调整授权、确认或限流时，需要检查实际接收调用的入口。

## 架构

```mermaid
flowchart LR
  A["陪伴进程调用方"] --> B["ToolRegistry"]
  B --> C["ConfirmationBroker"]
  B --> D["已注册工具的处理函数"]
  B --> E["进程内审计"]

  F["MCP 客户端"] -->|标准输入输出| G["phone-mcp"]
  F -->|标准输入输出| H["qzone-mcp"]
  G --> I["安卓设备与本地媒体"]
  G --> J["网易云音乐公开接口与桌面客户端"]
  G --> K["内置 QQ 空间处理器"]
  H -->|带令牌的 JSON 请求| L["SnowLuma OneBot 网关"]
  L --> M["QQ 空间"]
```

## 核心组件

- `tool_registry_and_confirmation` 位于 `packages/companion/src/tools`。`registry.js` 中的 `ToolRegistry.execute` 使用同一份规范化 JSON 生成参数摘要和冻结的执行快照。`confirmation.js` 中的 `createConfirmationBroker` 按工具名和参数摘要一次性消费确认。带副作用的工具在执行阶段超时、取消或抛错时，审计标记为 `possibly-executed`，并设置 `retryable: false`。[工具注册与确认](external_tools_and_action_controls/tool_registry_and_confirmation.md)
- `phone_mcp_and_music_integration` 位于 `packages/phone-mcp`。`src/phone-mcp.js` 使用 Zod 校验工具输入，接入 ADB 和 `ffmpeg`，并注册一组 QQ 空间处理器。`src/ncm.js` 封装网易云音乐公开查询与桌面客户端交互。内置 QQ 空间处理器引用了入口中未定义的辅助函数，相关调用会进入错误分支。[手机 MCP 与音乐集成](external_tools_and_action_controls/phone_mcp_and_music_integration.md)
- `qzone_mcp` 涵盖 `packages/qzone-mcp` 和 `packages/qzone`。`packages/qzone-mcp/src/qzone-mcp.js` 注册七个 QQ 空间工具，处理参数校验、进程内限流和图片路径，再通过 `snowluma` 请求网关。`packages/qzone/open-zone.mjs` 负责角色卡开通，MCP 服务挂载由客户端配置负责。[QQ 空间 MCP 服务](external_tools_and_action_controls/qzone_mcp.md)

## 修改与验证

修改参数规范化或确认语义时，联合检查 `packages/companion/test/tool-registry.test.mjs` 和 `packages/companion/test/tool-confirmation.test.mjs`。修改 QQ 空间工具的参数或限流时，分别核对两个 MCP 入口的 Zod 模式、工具描述和处理器。`.github/workflows/ci.yml` 中的 `npm run verify` 覆盖范围之外还有两个 MCP 包的自检。[工具注册与确认](external_tools_and_action_controls/tool_registry_and_confirmation.md) · [手机 MCP 与音乐集成](external_tools_and_action_controls/phone_mcp_and_music_integration.md) · [QQ 空间 MCP 服务](external_tools_and_action_controls/qzone_mcp.md)
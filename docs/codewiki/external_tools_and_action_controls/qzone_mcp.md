# QQ 空间 MCP 服务

`qzone-mcp` 通过标准输入输出向 MCP 客户端提供七个 QQ 空间工具，支持发布说说、读取自己或指定用户的说说、读取好友动态、点赞和评论。工具通过 SnowLuma 的 OneBot HTTP 接口执行，运行依赖为 Node.js 和可访问的 SnowLuma 网关。工具集中没有删除和拉黑操作。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `server.tool` 注册与启动分支。

## 架构与模块关系

```mermaid
flowchart LR
  A["MCP 客户端"] -->|"标准输入输出"| B["qzone MCP 服务"]
  B --> C["Zod 参数校验与工具处理函数"]
  C --> D["操作限流与图片路径处理"]
  C --> E["snowluma HTTP 请求封装"]
  F["环境变量与本机配置"] --> E
  F --> D
  E -->|"带令牌的 JSON 请求"| G["SnowLuma OneBot 网关"]
  G --> H["QQ 空间"]
  E --> I["列表摘要与 MCP 文本结果"]
  I --> B
```

`packages/qzone-mcp/src/qzone-mcp.js` 在同一入口文件中初始化配置、注册工具并启动服务。`McpServer` 注册名为 `qzone`、版本为 `0.1.0` 的服务实例，`StdioServerTransport` 负责传输，`zod` 描述工具参数。包声明采用 ESM，要求 Node.js ≥ 18，依赖 `@modelcontextprotocol/sdk` 和 `zod`。来源：`packages/qzone-mcp/package.json`、`packages/qzone-mcp/src/qzone-mcp.js`。

`phone-mcp` 也提供同名空间工具。角色卡开通脚本会检查预设文件中是否提到其中一个服务。独立 `qzone-mcp` 的处理函数直接调用 `snowluma`，源码中没有接入伴侣模块的工具注册表或确认代理。修改空间工具策略时，应分别检查两个服务的入口。来源：`packages/qzone/open-zone.mjs` 的 `detectToolSource`、`packages/qzone-mcp/src/qzone-mcp.js` 的工具注册。[手机 MCP 与音乐集成](phone_mcp_and_music_integration.md) · [工具注册与确认](tool_registry_and_confirmation.md)

## 启动与配置

在仓库根目录安装工作区依赖后，用 `npm run start --workspace qzone-mcp` 启动服务。MCP 客户端也可直接启动入口文件，使用绝对路径可避免客户端工作目录影响入口定位。来源：根 `package.json` 的 `workspaces`、`packages/qzone-mcp/package.json` 的 `bin` 和 `scripts.start`。

```json
{
  "mcpServers": {
    "qzone": {
      "command": "node",
      "args": ["/absolute/path/to/ai-companion-kit/packages/qzone-mcp/src/qzone-mcp.js"]
    }
  }
}
```

| 配置 | 读取规则 |
| --- | --- |
| `SNOWLUMA_HTTP_URL` | 默认 `http://127.0.0.1:3000`，移除末尾斜杠。 |
| `QZONE_CONFIG`、`QQ_BRIDGE_CONFIG`、`HER_BRIDGE_DIR` | 分别提供首选配置路径、次选配置路径和桥接目录下的 `config.json`。 |
| `SNOWLUMA_ACCESS_TOKEN` | 配置文件中未找到有效令牌时读取。 |
| `QZONE_IMAGE_DIRS` | 用 `;` 分隔目录，去掉各项首尾空白。默认候选为 `E:\ai\_her_pics`、`E:\ai\_phone_shots` 和用户主目录下的 `Pictures`。初始化时仅保留 `isDir` 判定为目录的路径。 |

`snowluma` 在请求时调用 `loadSnowlumaToken`。后者依次查找 `QZONE_CONFIG`、`QQ_BRIDGE_CONFIG`、`HER_BRIDGE_DIR/config.json`、进程工作目录及其上一级的 `config.json`、`E:\qq-bridge\config.json`、用户主目录下的 `qq-bridge/config.json`，采用第一项非空的 `snowluma.accessToken`。`readJson` 去除文件开头的 BOM，读文件或解析失败时返回 `null`。随后才检查 `SNOWLUMA_ACCESS_TOKEN`，最后遍历 `E:\SnowLuma\config` 和用户主目录下 `SnowLuma/config` 的 `onebot_*.json`，按 `networks.httpServer.accessToken`、`accessToken`、`networks.accessToken` 的空值回退顺序取值。已取得的非空令牌在进程内缓存 60 秒。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `CONFIG_CANDIDATES`、`readJson`、`loadSnowlumaToken`。

## 工具契约

| 工具 | 参数 | OneBot 动作与行为 |
| --- | --- | --- |
| `qzone_post` | `content` 字符串，`images` 可选字符串数组，最多 9 项 | `send_qzone_msg`。逐项解析图片，任一失败就结束调用。有图片时提交 `images`，否则仅提交 `content`。 |
| `qzone_my_posts` | `num` 为 1–20 的整数，默认 5 | `get_qzone_msg_list`。返回自己的说说摘要。 |
| `qzone_feeds` | `count` 为 1–20 的整数，默认 8。`page` 为 1–5 的整数，默认 1 | `get_qzone_feeds`。请求使用 `page_num`，结果包含 `tid`、`uin`、作者和图片数等摘要信息。 |
| `qzone_user_posts` | `targetUin` 为字符串或数值。`num` 为 1–20 的整数，默认 5 | `get_qzone_msg_list`。把 `targetUin` 转成数值并作为 `target_uin` 发送。 |
| `qzone_like` | `tid` 字符串，可选 `targetUin`、`abstime`。`abstime` 为数值 | `like_qzone`。`targetUin` 接受字符串或数值，真值时转换为 `target_uin`。`abstime` 为真值时转发。 |
| `qzone_comment` | `tid`、`content` 字符串，可选 `targetUin` 字符串或数值 | `comment_qzone`。`targetUin` 为真值时转换为 `target_uin`。 |
| `qzone_recent_like` | 可选 `who`、`comment`，均为字符串 | 读取第 1 页最多 20 条动态，按返回顺序选择目标，然后调用 `like_qzone`，按条件追加 `comment_qzone`。 |

以上参数和映射来自 `packages/qzone-mcp/src/qzone-mcp.js` 的七个 `server.tool` 注册。直接点赞或评论时可从读取工具的 `[tid=…]` 提取标识，从好友动态的 `[uin=…]` 提取作者编号。`qzone_recent_like` 在 `who` 为真值时对整条记录的 `JSON.stringify` 结果做区分大小写的子串匹配，取首个命中项。匹配范围包括正文等字段。没有 `who` 时选择首项。时间戳从 `abstime` 或 `time` 提取，转成数值后仅在真值时发送。

## 请求、限流与结果

```mermaid
sequenceDiagram
  participant C as MCP 客户端
  participant T as 工具处理函数
  participant L as 进程内限流器
  participant G as SnowLuma 网关
  C->>T: 调用工具并传入参数
  opt 工具使用本地限额
    T->>L: 检查窗口并记录获准的尝试
  end
  alt 限额拒绝或图片解析失败
    T-->>C: 返回 MCP 错误文本
  else 继续调用
    T->>G: POST 动作与 JSON 参数
    G-->>T: 返回 HTTP 状态和响应体
    T-->>C: 格式化结果或错误文本
  end
```

| 限流器 | 覆盖范围 | 窗口 |
| --- | --- | --- |
| `limitGeneric` | 发布、直接点赞、最近动态点赞共用 | 滚动 1 分钟最多 3 次 |
| `limitComment` | 直接评论、最近动态点赞的附带评论共用 | 滚动 10 分钟最多 2 次，滚动 24 小时最多 10 次 |
| `limitVisit` | 读取指定用户的说说 | 滚动 3 分钟最多 5 次，滚动 24 小时最多 40 次 |

`makeLimiter` 通过绑定对象的 `hits` 数组保存记录，清理超过窗口的记录，并在获准时立即记账。获准后出现图片校验失败、动态未命中或网关失败，仍会消耗一次额度。被限流拒绝的尝试不追加记录。读取自己的说说和直接读取好友动态没有经过这三个限流器。状态随进程重启清空。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `makeLimiter`、三个限流器和各工具处理函数。

`qzone_recent_like` 先执行点赞，再检查评论额度。评论触及本地限额时，结果仍为成功文本，并提示仅点赞。评论请求抛错时，外层捕获会返回以“点赞失败”开头的 MCP 错误，此时点赞调用已经成功返回，处理函数没有回滚步骤。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `qzone_recent_like` 处理函数。

`resolveImage` 去除输入首尾空白并拒绝空值。HTTP 和 HTTPS 字符串直接交给网关。其他输入由 `path.resolve` 基于当前工作目录解析，再检查路径是否等于允许目录或位于以平台分隔符划定的目录前缀内，最后检查是否存在。该实现使用路径字符串和 `existsSync`，没有解析符号链接的真实路径，也没有检查文件类型、扩展名和大小。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `isDir`、`resolveImage`。

`snowluma` 向 `/<action>` 发送带有 `Authorization: Bearer …` 的 JSON POST。只有 HTTP 成功、响应可解析为 JSON 且 `status === 'ok'` 时才返回 `data`。响应错误包含动作名、HTTP 状态和最多 260 字符的响应正文。封装未设置显式请求超时或重试。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `snowluma`。

`text` 和 `fail` 都提供一段 MCP 文本，`fail` 额外设置 `isError: true`。列表工具兼容直接数组和 `msglist`、`list` 包装字段，好友动态还兼容 `feeds`。空列表或无法识别的列表形状返回普通提示。`htmlToText` 去除标签、处理少量实体并收拢空白，自己的说说和指定用户摘要截取 70 字符，好友动态截取 60 字符，最近点赞摘要截取 50 字符。指定用户读取将 `-10031`、`保密`、`没有权限` 识别为权限错误，将 `rate-limited`、`限流` 识别为网关限流。来源：`packages/qzone-mcp/src/qzone-mcp.js` 的 `text`、`fail`、`htmlToText` 和列表处理函数。

## 角色卡开通入口

根目录的 `npm run qzone` 执行 `packages/qzone/open-zone.mjs`。同一脚本还可通过 `qzone-open`、`npm run open --workspace @ai-companion-kit/qzone` 调用。它定位桥接目录及角色卡，扫描预设 YAML 中的工具名称，并在默认模式下发起一次带 15 秒超时的只读探测。探测失败或未找到工具预设时继续处理角色卡。正式写入前创建备份，已含 `空间不用等他说` 标记时跳过写入。`npm run dry --workspace @ai-companion-kit/qzone` 跳过探测和写入，`--no-probe` 只跳过探测，`--role` 选择角色卡。实际 MCP 挂载由客户端配置完成，角色卡中的发布频率提示也独立于运行时限流。来源：根 `package.json` 的 `scripts.qzone`、`packages/qzone/package.json`、`packages/qzone/open-zone.mjs` 的 `findBridge`、`detectToolSource`、`probe` 和 `PATCH`。[角色与动作](../conversation_processing_and_delivery/model_persona_and_prompt_budget/model_persona_and_prompt_budget_role_and_actions.md)

## 验证与修改影响

- `npm run qzone:test` 或 `npm run selftest --workspace qzone-mcp` 运行同一个 `--selftest` 分支。它输出网关地址、令牌获取状态及长度、可用及跳过的图片目录。有令牌时，向 `get_qzone_msg_list` 发送 `{ num: 1 }`，只在成功摘要中输出条数。该摘要只检查 `msglist`、`data.msglist`、`msgs`，因此工具能读取的直接数组或 `list` 形状也可能在自检显示为 0 条。失败通过日志报告，捕获请求异常后没有显式设置失败退出码。来源：根 `package.json` 的 `scripts.qzone:test`、`packages/qzone-mcp/package.json` 的 `scripts.selftest`、`packages/qzone-mcp/src/qzone-mcp.js` 的 `--selftest` 分支。
- `.github/workflows/ci.yml` 在 Windows 上使用 Node.js 24 运行 `npm run verify`，不安装工作区依赖，`qzone-mcp` 联网自检在该流程覆盖范围之外。自检仅探测自己的说说读取接口。来源：`.github/workflows/ci.yml` 的 `verify` 作业。[仓库构建、持续集成与文档](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)
- 修改工具参数、动作名或返回格式时，检查注册处的 Zod 模式、请求字段和文本结果。修改列表解析时，分别检查三个读取工具、最近点赞选择逻辑和自检分支。修改令牌查找时，分别检查运行时的 `loadSnowlumaToken` 与开通脚本的 `findToken`，后者优先使用 `SNOWLUMA_ACCESS_TOKEN`。来源：`packages/qzone-mcp/src/qzone-mcp.js`、`packages/qzone/open-zone.mjs`。

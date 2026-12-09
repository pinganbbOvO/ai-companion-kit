# OneBot 传输适配器

`packages/companion/src/transport-onebot.js` 中的 `OneBot` 将 OneBot v11 WebSocket 事件转换为会话输入，并通过独立的 HTTP 接口发送消息、设置输入状态和查询已知消息。它不决定是否回复、不负责消息去重，也不推进调度任务。回复分段、节奏及投递状态归一化见[回复对齐与回执](reply_planning_and_delivery_alignment_and_receipts.md)。

## 架构与调用关系

```mermaid
flowchart LR
    P["OneBot 平台"] -->|WebSocket 原始事件| T["OneBot 适配器"]
    T -->|onMessage 标准消息| H["宿主与会话处理"]
    T -->|onStatus 连接事件| O["宿主状态观察者"]
    H -->|规划后的消息| S["Humanizer 与发送编排"]
    S -->|send 或 setTyping| T
    H -->|queryMessage 核对已知消息| T
    T -->|HTTP 请求| P
    P -->|HTTP 响应| T
    T -->|调用回执| S
```

`packages/companion/src/index.js` 的 `main()` 将 `cfg.onebot` 传给 `OneBot`，在 `onMessage` 中执行唤醒判断和会话合并。WebSocket 的 `connected` 只代表接收通道状态，HTTP 调用不以它为前置条件。

## 构造与运行配置

| 选项 | 行为 |
| --- | --- |
| `wsUrl` | WebSocket 地址。 |
| `httpUrl` | HTTP 动作地址，构造时移除末尾斜杠。未配置时，`api()` 返回 `{ ok: false, error: '没配 httpUrl' }`，不发请求。 |
| `accessToken`、`wsAccessToken` | 非空时分别用于 HTTP 和 WebSocket 的 Bearer 认证。`accessToken` 默认空串，`wsAccessToken` 默认继承 `accessToken`。 |
| `onMessage` | 接收标准化消息对象。 |
| `autoConnect` | 默认启动连接；显式传 `false` 可创建仅使用 HTTP 的实例。 |
| `onStatus`、`createSocket` | 可选的状态回调和套接字工厂；非空且非函数会在构造时抛出 `TypeError`。工厂可同步或异步返回对象，适配器通过 `.on(...)` 注册监听，按需调用 `.ping()`。 |

`packages/companion/package.json` 声明 ESM、Node.js `>=18`、可选依赖 `ws`（`^8.18.0`），并公开 `ai-companion/onebot` 子路径。`OneBot` 同时提供命名导出和默认导出，`segsToText` 及相关契约常量为命名导出。默认工厂在首次连接时才动态加载 `ws`，加载失败则尝试全局 `WebSocket`。这只是构造器回退：当前事件接线使用 `.on(...)`，没有转换为 `addEventListener`，也不应假定全局实现支持 `ws` 风格的认证选项或 `ping()`。

`packages/companion/config.example.json` 的 `onebot` 段展示本地 WebSocket 与 HTTP 地址及空令牌。CLI 的 `--check` 在构造 `OneBot` 前返回，因此通过检查不代表平台可连通。入口与命令见[陪伴包与运行入口](../../build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md)。

## 连接生命周期与状态事件

```mermaid
flowchart TD
    A["开始连接尝试并报告 connecting"] --> B{"套接字工厂成功？"}
    B -->|否| C["报告 error 并抛出，不安排重连"]
    B -->|是| D["注册套接字事件监听"]
    D -->|open| E["报告 connected，启动心跳"]
    D -->|error| F["报告 error，不单独安排重连"]
    D -->|close| G["清除心跳并报告 disconnected"]
    G -->|5000 毫秒后| A
```

`OneBot.#connect()` 在 `open` 后每 30 秒尝试向当前已连接套接字发送协议 `ping()`，不产生聊天消息。`close` 将 `connected` 设为 `false`，清理心跳并按 `ONEBOT_RECONNECT_DELAY_MS` 安排重连；单独收到 `error` 不会改变 `connected`。本类没有公开的停止或取消重连接口。

`OneBot.#status()` 发出冻结对象，字段仅有 `type`、`state`、`reason`、`code`、`errorCode`、`attempt`、`connected`、`retryInMs`、`at`。`type` 固定为 `onebot.status`；状态与原因依次是 `connecting` / `attempt-started`、`connected` / `socket-open`、`disconnected` / `socket-close`、`error` / `socket-error`。`attempt` 从 1 开始，`at` 为 ISO 时间，只有断开事件报告 5000 毫秒重连间隔。`code` 为有限整数或 `null`，`errorCode` 只接受 2–32 位大写字母、数字或下划线，否则为空串。状态回调的同步异常被隔离。状态对象不含地址、令牌或消息正文；现有控制台日志是另一条路径，仍会打印连接地址或套接字错误文案。

## 入站消息归一化

WebSocket 监听器忽略无法解析为 JSON 的帧。`OneBot.#handle()` 使用生命周期元事件和消息事件更新 `selfId`，只向 `onMessage` 上报 `post_type === 'message'` 的事件。

| 字段 | 来源与约束 |
| --- | --- |
| `key`、`isGroup`、`groupId`、`userId` | 只有 `message_type === 'group'` 走群聊，键为 `group:<group_id>`；其他走 `private:<user_id>`，`groupId` 为空串。 |
| `name` | 优先使用群名片，其次昵称，最后使用发送者 ID。 |
| `text`、`raw` | `raw` 保留原始 `message`；`segsToText` 拼接文本段，将提及、图片、表情分别转换为 `@<qq>`、`[图片]`、`[表情]`，跳过引用和未知段。非数组直接转成字符串，不解析 CQ 码。 |
| `isAtMe`、`replyTo`、`isQuoteMe` | 用提及段与 `selfId` 比较；`replyTo` 取首个引用段 ID，无引用为 `null`；`isQuoteMe` 初始固定为 `false`，接收时不查询引用作者。 |
| `messageId`、`eventId` | `messageId` 为平台 ID 的字符串形式或空串。有真值 ID 时生成 `onebot:<message_id>`，供上层识别重投；适配器自身不去重。 |
| `time`、`receivedAt` | 基于平台秒级时间生成毫秒值和 ISO 字符串；缺少有效真值时使用当前秒。`receivedAt` 并非独立测量的接收时间。 |

## 出站动作与回执

| 方法 | HTTP 动作与参数 |
| --- | --- |
| `send(key, text, { atUserId } = {})` | 群聊发 `send_group_msg`，否则发 `send_private_msg`。正文转为字符串；指定 `atUserId` 时在正文前拼接 CQ 提及码。 |
| `sendImage(key, file)` | 同样按会话路由，正文为 `[CQ:image,file=<file>]`，参数传本地路径或 URL。本方法不读取文件或上传字节。 |
| `setTyping(key, on)` | 调用扩展动作 `set_input_status`，传目标 ID 与 `event_type`（开启为 `1`，关闭为 `0`）。是否支持此动作取决于平台实现。 |
| `api(action, params = {})` | 向 `<httpUrl>/<action>` 发 JSON POST，使用 `AbortSignal.timeout(30000)`。不自动重试。 |

前三个动作从 `key` 的第二个冒号分隔字段取目标 ID，并用 `group:` 前缀选择 `group_id` 或 `user_id`。适配器不负责进一步验证路由键或转义 CQ 参数。

```mermaid
sequenceDiagram
    participant S as 发送编排
    participant T as OneBot 适配器
    participant P as 平台 HTTP 接口
    S->>T: 调用 send
    T->>P: 提交发送请求
    alt 读取响应成功且接口未报告失败
        P-->>T: 响应载荷
        T-->>S: 返回成功回执
    else HTTP 非成功或载荷声明失败
        P-->>T: 拒绝响应
        T-->>S: 返回明确失败
    else 请求或读取正文异常
        T-->>S: 返回投递未知
    end
```

- **成功**：`api()` 返回 `{ ok: true, data, error }`，`data` 是整份平台载荷，`error` 可能是平台说明。通用接口不校验成功信封；例如 HTTP 成功而正文不是 JSON 时，会将正文包装为 `{ raw: text }`。不要把 `ok: true` 当成对方已收到或已读；`Humanizer` 的回执规范化另行区分带消息 ID 的 `sent` 与无 ID 的 `accepted`。
- **明确失败**：读取正文后，HTTP 非成功或 `payload.status === 'failed'` 时返回 `ok: false`；`category` 和 `errorCode` 均为 `explicit-failure`，带平台载荷、可用的 `retcode` 和 `httpStatus`。
- **结果未知**：请求或读取正文抛错时返回 `ok: false`、`category: 'transport-unknown'`、`data: null`、`retcode: null`、`httpStatus: 0`。`errorCode` 区分 `transport-timeout`、`transport-abort`、`transport-reset`、`transport-network` 与 `transport-unknown`。即使已收到响应头，读取正文失败仍走此分支。平台可能已处理请求，上层不能以此为依据重发；WebSocket 重连也不会补发 HTTP 请求。

`safeErrorText()` 只处理失败回执的 `error` 文案：替换符合收集条件的令牌和浅层字符串参数，压成单行，超过 200 字符时截断并附省略号。明确失败的 `data` 仍是原始平台载荷，成功回执的 `error` 也不走该过滤器；不要把完整回执当作已脱敏日志。

## 已知消息的只读对账

`OneBot.queryMessage(messageId)` 只接受去除首尾空白后长度为 1–64、无内部空白或匹配到的控制字符的字符串 ID。合法时调用一次 `get_msg`，不发送消息、不重试、不修改任务或投递状态，也不触发连接状态回调。它不能为没有消息 ID 的未知投递查找消息。

| `status` | `exists` | 判定 |
| --- | --- | --- |
| `invalid` | `null` | ID 不合法，不调用接口。 |
| `confirmed` | `true` | 成功信封的 `data` 为非数组对象。该判断不比对正文或会话归属。 |
| `not-found` | `false` | 成功信封有自有 `data` 字段且值为空，或失败回执匹配 `retcode` 1404 / HTTP 404。 |
| `failed` | `null` | 平台明确拒绝查询，但不属于不存在。 |
| `unknown` | `null` | 传输异常、接口抛错、缺配置、响应形状不合法或失败不可分类。 |

返回字段固定为 `status`、`ok`、`messageId`、`exists`、`userId`、`time`、`errorCode`、`category`、`retcode`，由 `ONEBOT_MESSAGE_QUERY_FIELDS` 列出。仅 `confirmed` 的 `ok` 为 `true`。`userId` 优先取 `sender.user_id`，仅保留 1–20 位数字；`time` 将秒转换为毫秒，只接受正值且不晚于 2100-01-01；`retcode` 归一为 int32 范围内整数或 `null`。查询结果不返回响应正文和错误文案。

`whoSent(messageId)` 是独立的轻量查询：直接调用 `get_msg`，从 `data.data.user_id` 取字符串，普通失败回执返回空串。它没有 `queryMessage()` 的 ID 校验和五态结果契约，也不会修改入站对象上的 `isQuoteMe`。

## 修改与验证

- 修改事件键、身份字段或时间时，联查 `packages/companion/src/inbox.js` 与 `packages/companion/src/conversation-window.js`；改动会影响上层会话关联及重投识别。见[项目概览](../../overview.md)。
- 修改传输分类或成功载荷形状时，联查 `packages/companion/src/humanize.js` 的 `normalizeDeliveryReceipt`、`summarizeDelivery`，区分明确拒绝与没有可用回执。增加平台不存在码时，更新 `ONEBOT_NOT_FOUND_RETCODES` 及查询测试，不要将一般查询拒绝归为不存在。
- `packages/companion/test/transport-onebot.test.mjs` 使用替换的 `fetch` 和注入式假套接字覆盖回执归类、错误字段过滤、状态回调和消息查询，不依赖真实平台。改动时优先用这些入口补测，不把离线结果解释为实际渠道验收。

从仓库根目录可运行定向测试；全仓验证入口由根 `package.json` 的 `verify` 和 `test` 脚本定义。

```bash
node --test packages/companion/test/transport-onebot.test.mjs
npm run verify
```

# 手机 MCP 与音乐集成

`phone-mcp` 是独立的标准输入输出 MCP 进程，提供安卓设备操作、屏幕观察、网易云音乐查询与控制，并在同一入口注册一组 QQ 空间工具。`packages/phone-mcp/src/phone-mcp.js` 负责工具注册、参数校验和结果格式化，`packages/phone-mcp/src/ncm.js` 封装音乐数据读取和桌面客户端交互。

## 架构与调用边界

```mermaid
flowchart LR
    A["MCP 客户端"] -->|标准输入输出| B["工具注册与参数校验"]
    B --> C["ADB 与安卓设备"]
    B --> D["ffmpeg 与本地媒体"]
    B --> E["网易云音乐适配器"]
    B -->|歌词独立查询| F["网易云公开接口"]
    E --> F
    E --> G["本机网易云桌面客户端"]
    B --> H["SnowLuma QQ 空间接口"]
    C -->|截图与录屏| D
```

`McpServer` 以 `phone` 和 `0.1.0` 标识服务，包版本为 `1.0.0`。工具输入由 Zod 模式约束。`text` 返回文本内容项，`fail` 额外设置 `isError: true`。截图和抽帧可附加 Base64 图像内容项。部分无结果或操作未完成的分支也用 `text`，例如 `ncm_play` 收到 `{ok: false}` 时会返回未能播放的说明。调用方应结合具体工具的返回文本判断结果。来源为 `packages/phone-mcp/src/phone-mcp.js` 和 `packages/phone-mcp/package.json`。

此入口直接注册 MCP 处理器，源码中没有接入陪伴进程的 `ToolRegistry` 或确认代理。修改调用授权、确认或审计时，应分别核对直接 MCP 路径与陪伴进程的工具路径。[工具注册与确认](tool_registry_and_confirmation.md)

## 启动与配置

仓库根目录使用 `npm run phone` 启动服务，使用 `npm run phone:test` 进入自检。工作区对应命令为 `npm run start --workspace phone-mcp` 和 `npm run selftest --workspace phone-mcp`。包采用 ES 模块，依赖 `@modelcontextprotocol/sdk` 和 `zod`，标注 Node.js `>=18`。桌面音乐功能还使用全局 `WebSocket`，源码记录的适配环境是 Windows、网易云音乐 `3.1.41.205529` 和 Node.js 24。来源为 `package.json`、`packages/phone-mcp/package.json` 和 `packages/phone-mcp/src/ncm.js`。

| 环境变量 | 默认值与用途 |
| --- | --- |
| `PHONE_ADB` | 优先使用显式路径，其次检查 `ANDROID_HOME`、`ANDROID_SDK_ROOT` 和平台常见位置，最后由 `PATH` 查找 `adb` |
| `PHONE_SERIAL` | 未指定时首次操作选择首个状态为 `device` 的设备，并缓存序列号 |
| `PHONE_SHOT_DIR` | 系统临时目录下的 `phone-mcp-shots`，保存截图、录屏和帧图 |
| `PHONE_MACRO_FILE` | 用户目录下的 `.phone-mcp/macros.json` |
| `PHONE_FFMPEG` | 可用的配置路径优先，否则由 `PATH` 查找 `ffmpeg` |
| `PHONE_MUSIC_OWNER_UID` | `ncm_inbox` 省略 `userId` 时使用，默认空字符串 |
| `ROOM_EMU_SERIAL` | 房间聊天专用设备，默认 `emulator-5554`，独立于通用设备选择 |

配置与设备选择见 `packages/phone-mcp/src/phone-mcp.js` 的 `findAdb`、`ensureDevice`、`findFfmpeg` 和 `emuAdb`。`PHONE_MUSIC_SELF_UID` 在该文件中被读取，当前处理器未使用其值。

## 安卓操作与媒体输出

`adb` 使用 `execFile`，常规命令默认超时 30 秒，缓冲区上限 8 MiB，返回 `{ok, out, err}`。`shell` 先确保设备已选定，再把 ADB 失败转为异常。查询设备列表和无线配对等全局命令不附带序列号。来源为 `packages/phone-mcp/src/phone-mcp.js` 的 `adb`、`ensureDevice` 和 `shell`。

| 工具 | 行为与返回 |
| --- | --- |
| `phone_status`、`phone_devices` | 查看 ADB 或设备列表。`phone_devices({use})` 更新进程中的目标序列号，赋值时不验证设备状态 |
| `phone_pair`、`phone_connect` | 使用安卓无线调试提供的配对与连接参数。连接成功后更新目标设备并查询屏幕尺寸 |
| `phone_dump`、`phone_tap_text` | 读取界面结构中的文本、描述和边界。前者默认最多列出 60 项，后者按子串匹配，索引超出时取最后一个匹配项 |
| `phone_tap`、`phone_swipe`、`phone_key` | 坐标点按、滑动和枚举按键。滑动时长默认 300 毫秒，范围为 50 至 3000 毫秒 |
| `phone_open_app` | 按包名尝试启动，并在输出命中错误判定时尝试解析启动组件或按关键字查找。`run` 合并标准输出和标准错误，`bad` 依赖输出文本判断 |
| `phone_text` | 可打印 ASCII 走原生输入。其他文本需要安装 ADBKeyboard，正常路径上尝试恢复原默认输入法 |
| `phone_screenshot` | 将 PNG 拉取到宿主机，返回路径和大小。大于零且小于 4 MiB 时附带图像 |
| `phone_record_screen` | 录制 1 至 60 秒，默认 10 秒。拉取 MP4 后请求抽取 2 至 12 帧，默认 6 帧。抽帧失败时返回已拉取的视频路径 |
| `video_frames` | 按接口设计接收媒体文件或直链，抽取 2 至 12 帧。当前入口缺少 `resolveImage` 定义，处理器会在解析来源时进入错误分支 |

表中行为见 `packages/phone-mcp/src/phone-mcp.js` 的同名工具。`runFfmpeg` 默认超时 120 秒，限制进程输出缓冲区为 4 MiB。录屏抽帧将图像宽度限制在 720 像素以内，返回生成的非空 JPEG。截图、录屏和抽帧文件保留在本地输出目录，入口未实现统一清理。

### 宏的存取与执行

```mermaid
flowchart TD
    A["校验参数并确定设备"] --> B{"是否列出已保存的宏"}
    B -->|是| C["读取名称与动作数量"]
    B -->|否| D["选择请求动作或读取命名宏"]
    D --> E{"是否保存"}
    E -->|是| F["写入宏文件并返回"]
    E -->|否| G["按顺序执行并等待"]
    G --> H["按需截图并返回执行摘要"]
```

`phone_macro` 支持 `tap`、`swipe`、`longpress`、`key`、`sleep` 和 `text`。请求中的 `actions` 要求 1 至 200 项，`repeat` 经取整限制在 1 至 200 轮，默认步间隔 400 毫秒、轮间隔 300 毫秒。`listMacros` 和 `playName` 的工具描述允许省略 `actions`，实际 Zod 模式仍要求该字段，且处理器在列举和保存前也会调用 `ensureDevice`。`saveAs` 写入动作、步间隔和时间戳后直接返回。来源为 `packages/phone-mcp/src/phone-mcp.js` 的 `phone_macro`、`loadMacros` 和 `saveMacros`。

`loadMacros` 在读取或解析失败时返回空对象，`saveMacros` 吞掉写入异常。宏中多数 ADB 动作未检查返回的 `ok`，完成摘要不等同于界面状态确认。宏文本走 `ensureIme`，该函数按进程缓存输入法检查约一分钟，宏执行时忽略其布尔结果。切换设备或调整输入法流程时，应核对缓存与目标设备的关系。来源为 `packages/phone-mcp/src/phone-mcp.js` 的 `phone_macro` 和 `ensureIme`。

## 网易云音乐

公开搜索、歌词和评论查询通过 HTTP 完成。桌面播放、一起听状态及私信读取依赖本机桌面客户端的调试会话与应用内部状态。`ensureCore` 查找并缓存桌面客户端内部核心模块，`clientEval` 读取状态或调用客户端侧接口，`dispatch` 发送播放动作。模块发现与状态字段都受客户端版本影响，歌曲加载器当前只尝试模块 `102`。来源为 `packages/phone-mcp/src/ncm.js` 的 `ensureCore`、`clientEval`、`dispatch` 和 `playSong`。

```mermaid
sequenceDiagram
    participant A as MCP 客户端
    participant B as 手机工具服务
    participant C as 音乐适配器
    participant D as 桌面客户端
    participant E as 公开歌词接口
    A->>B: 调用 ncm_now
    B->>C: 生成播放报告
    C->>D: 读取歌曲与当前歌词状态
    opt 可读取歌曲编号
        C->>E: 获取带时间轴的歌词
        E-->>C: 返回歌词数据
    end
    C-->>B: 返回播放状态与可用歌词
    B-->>A: 返回格式化文本
```

| 工具 | 参数与行为 |
| --- | --- |
| `music_lyrics` | 输入 `song` 和可选 `artist`，从最多 6 个搜索候选中按归一化歌名选择，去掉时间轴与常见署名后最多返回 40 行。这一路在入口中独立发起请求 |
| `ncm_search`、`ncm_comments` | 分别按 `keyword` 搜索和按 `songId` 查询热评与最新评论。`limit` 默认分别为 6 和 5，处理器限制在 1 至 20 |
| `ncm_now`、`ncm_room` | 分别读取歌曲、播放状态和可用歌词，以及房间编号、成员、时长和歌单数量。`ncm_now` 展示的是歌曲总时长，未返回播放位置 |
| `ncm_control` | 本地播放、暂停、下一首及上一首 |
| `ncm_room_control` | 房间同步播放控制。`NEXT`、`PREVIOUS`、`GOTO` 要求两个歌曲 ID，`position` 可选。底层 `roomControl` 还支持 `PROGRESS` 和 `playStatus`，MCP 模式未公开它们 |
| `ncm_play` | 优先使用 `songId`，否则用 `song` 和可选 `artist` 搜索。执行本地播放，在适用的房间状态下暂时关闭同步上报并安排恢复 |
| `ncm_inbox`、`ncm_msg_users` | 使用桌面客户端当前登录会话读取私信。历史条数默认 10、最多 30，列表固定请求 20 个会话 |
| `ncm_room_say` | 通过独立模拟器操作一起听界面，输入须去除首尾空白后非空且不超过 120 个字符串长度单位。界面导航依赖固定坐标和键盘可见性，截图与发送动作的结果未得到可靠验证 |

`earsReport` 优先基于客户端歌词行号定位，必要时按文本匹配，附近歌词仍按原行号截取。歌词请求失败时保留基础播放信息。`lyricText` 是适配器中的纯文本歌词辅助函数，`music_lyrics` 使用入口中的独立实现。`postComment` 和 `sendPrivate` 也是适配器导出，当前没有对应的 MCP 工具。来源为 `packages/phone-mcp/src/ncm.js` 的 `earsReport`、`lyricText`、`postComment`、`sendPrivate` 以及 `packages/phone-mcp/src/phone-mcp.js` 的同名工具注册。

## QQ 空间与限流

入口注册 `qzone_post`、`qzone_my_posts`、`qzone_feeds`、`qzone_user_posts`、`qzone_like`、`qzone_comment` 和 `qzone_recent_like`。`htmlToText` 去掉简单标签、替换部分实体并折叠空白，用于摘要显示。`snowluma` 发起带令牌的 JSON 请求，并要求 HTTP 成功且响应体的 `status` 为 `ok`。当前入口缺少 `loadSnowlumaToken`、`SNOWLUMA_HTTP` 和 `resolveImage` 的定义，相关调用会经各自处理器返回错误。独立空间包的实现另见专页。来源为 `packages/phone-mcp/src/phone-mcp.js` 的 `snowluma`、`htmlToText` 和上述注册。[QQ 空间 MCP](qzone_mcp.md)

| 限流实现 | 代码中的滚动窗口 | 实际接入 |
| --- | --- | --- |
| `rateCheck` | 写入每分钟 5 次、每 24 小时 40 次，观察每分钟 3 次、每 24 小时 80 次 | 注册代理安装时，名单中的设备工具已完成注册，现有处理器未被该代理包装 |
| `qzoneRateCheck` | 每分钟 3 次、每 24 小时 20 次 | 发帖、点赞和最近动态点赞共用 |
| `commentRateCheck` | 每 10 分钟 2 次、每 24 小时 10 次 | 评论及最近动态点赞的可选评论。工具描述仍写 1 次和 3 次 |
| `visitRateCheck` | 每 3 分钟 5 次、每 24 小时 40 次 | 访问指定用户空间 |

计数保存在进程内存，在处理器实际请求之前记录，因此后续失败仍可能占用额度。发帖描述的每分钟 1 次、每天 8 次与共享计数器实现不同。`qzone_recent_like` 先点赞再处理评论，评论失败时点赞可能已经生效。来源为 `packages/phone-mcp/src/phone-mcp.js` 的四个限流函数、注册代理和对应处理器。

## 验证与修改检查点

- `--selftest` 打印 ADB 版本、设备列表、截图目录和主机名，随后退出。它没有为 ADB 或设备状态设置失败断言，也不调用已注册的工具。来源为 `packages/phone-mcp/src/phone-mcp.js` 的 `--selftest` 分支及 `packages/phone-mcp/package.json`。
- `.github/workflows/ci.yml` 在 Windows 上使用 Node.js 24 执行 `npm run verify`，不安装工作区依赖。工作流明确将手机与空间包的自检排除在该校验范围外。构建与文档校验入口见仓库构建页。[仓库构建、持续集成与文档](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)
- 修改工具接口时同时核对 Zod 模式、工具描述、处理器实际分支和返回内容。调整限流时检查代理安装顺序与直接调用计数器的处理器。修改音乐适配时分别验证公开查询、桌面会话和模拟器聊天，因为三条路径的依赖和结果语义各自独立。

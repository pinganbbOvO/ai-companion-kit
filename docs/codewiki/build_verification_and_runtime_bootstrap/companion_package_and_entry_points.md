# 陪聊包与运行入口

`ai-companion` 提供两种接入方式：命令行入口 `packages/companion/src/index.js` 将 OneBot、唤醒策略、模型和回复发送串成一个 QQ 陪聊进程；库入口 `packages/companion/src/lib.js` 则导出这些组件和独立的会话原语，供宿主按需组合。导入库入口不会启动命令行服务。

## 包结构与公开接口

`packages/companion/package.json` 声明包名 `ai-companion`、版本 `1.0.0`、MIT 许可、ESM（`"type": "module"`）和 Node.js `>=18`。无必需的第三方依赖；`ws`（`^8.18.0`）列在 `optionalDependencies` 中。`main` 与 `exports["."]` 均指向 `src/lib.js`，`bin.companion` 指向 `src/index.js`。发布清单包含 `src`、`role.example.md`、`config.example.json` 和 `README.md`；本地 `config.json`、`role.md` 和运行数据不属于该清单。

```mermaid
flowchart LR
    P["包清单 package.json"] -->|bin.companion| C["命令行入口 index.js"]
    P -->|main 与根导出| L["库入口 lib.js"]
    L -->|导出配置与单轮处理| C
    C -->|构造并接线| R["Memory、Role、Brain、Waker、Humanizer、OneBot"]
    L -->|直接导出| R
    L -->|按需组合| M["AgentLoop、ConversationWindow、维护计划准备、Diary 与动作解析"]
    P -->|日记脚本与子路径| D["日记入口 diary.js"]
```

| 导入方式 | 接口 |
| --- | --- |
| `ai-companion` | `Memory`、`Role`、`Brain`、`Humanizer`、`ConversationWindow`、`AgentLoop`、`parseActions`、`parseRelativeReminder`、`Waker`、`Diary`、`OneBot`、`segsToText`、`loadConfig`、`handleTurn` |
| `ai-companion/memory`、`ai-companion/role`、`ai-companion/brain`、`ai-companion/humanize`、`ai-companion/wake` | 对应同名源文件 |
| `ai-companion/conversation-window`、`ai-companion/agent-loop`、`ai-companion/actions` | 对应同名源文件 |
| `ai-companion/onebot` | `src/transport-onebot.js` |
| `ai-companion/diary`、`ai-companion/diary-author` | `src/diary.js`、`src/diary-author.js`；后者只通过子路径公开，不由根入口重导出 |

导出清单没有 `./index` 子路径；库调用方从根入口获取 `loadConfig` 和 `handleTurn`。`index.js` 只有在解析后的 `process.argv[1]` 与当前模块文件路径相等时才调用 `main()`；`main` 本身不导出。CLI 直接组合基础组件，没有实例化库中导出的 `AgentLoop` 或 `ConversationWindow`，因此不能从库导出推断 CLI 也启用了相应的调度、媒体或维护流程。

## 本地运行与验证

从 `packages/companion` 目录运行前，可用 `packages/companion/config.example.json` 和 `packages/companion/role.example.md` 分别准备本地 `config.json` 和 `role.md`。示例配置的 `apiKey` 是占位符；若使用 `DEEPSEEK_API_KEY`，应移除该占位值或将其置空，否则配置中的值优先。发送模式还需要配置可访问的 OneBot 端点。

| 包脚本 | 实际命令 | 用途 |
| --- | --- | --- |
| `npm start` | `node src/index.js --config ./config.json` | 运行接收、生成与发送流程。 |
| `npm run check` | `node src/index.js --check --config ./config.json` | 初始化 `Memory` 和 `Role`，执行 `Role.lint()` 后返回；不会构造 `Brain` 或 `OneBot`。角色卡警告本身不会设置非零退出码。 |
| `npm run dry` | `node src/index.js --dry-run --config ./config.json` | 仍接收事件并执行 `Brain.reply()`，只打印生成结果，不经过 `Humanizer.say()`，也不执行发送后的 `waker.wake()` 和 `memory.touch()`。它不是离线测试，也不保证不写数据。 |
| `npm run diary` | `node src/diary.js` | 调用独立的日记入口。 |
| `npm run diary:auto` | `node src/diary.js auto` | 将 `auto` 子命令交给日记入口；参数和行为见[日记](../memory_reflection_and_state_maintenance/diary.md)。 |

根目录 `package.json` 将 `packages/*` 声明为工作区。可从仓库根目录执行 `npm run check --workspace ai-companion` 运行包级角色卡检查；不指定工作区的 `npm run check` 则运行 `scripts/check.mjs`。根目录 `npm run verify` 和 `npm test` 均调用 `scripts/verify.mjs`，用于仓库离线验证，而不是连接模型或 OneBot。参见[仓库构建、持续集成与文档](repository_build_ci_and_documentation.md)。

## 配置加载

`packages/companion/src/index.js::loadConfig(explicitPath)` 同步读取 UTF-8 JSON。`main()` 从 `--config` 后取路径；未提供有效路径参数时，默认查找相对于 `index.js` 的上一级目录中的 `config.json`。显式相对路径（包括脚本的 `./config.json`）相对于当前工作目录；`roleCard` 和 `dataDir` 中的相对路径则始终相对于所选配置文件所在目录。读取或 JSON 解析失败时打印警告并使用默认值，默认的角色和数据路径仍以所选配置文件目录为基准。该处理不提供配置结构校验。

| 字段 | 取值规则或默认值 |
| --- | --- |
| `apiKey` | 配置中的非空值 → `DEEPSEEK_API_KEY` → 空字符串；非检查模式下缺失仅打印警告。 |
| `baseUrl`、`model` | `https://api.deepseek.com/v1`、`deepseek-chat`。 |
| `roleCard`、`roleMaxChars`、`dataDir` | `role.md`、`12000`、`data`。 |
| `onebot.wsUrl`、`onebot.httpUrl`、`onebot.accessToken` | `ws://127.0.0.1:3001`、`http://127.0.0.1:3000`、空字符串。 |
| `names`、`keywords`、`ownerIds` | 缺省为空数组；`ownerIds` 的元素通过 `String` 转换。 |
| `wake.probability` | `0.05`；使用 `??`，保留显式的 `0`。 |
| `wake.groupAtOnly` | 默认为 `true`，仅显式 `false` 关闭。 |
| `wake.privateWindowMs`、`wake.groupWindowMs` | `1500`、`6000` 毫秒；使用 `??`，保留显式的 `0`。 |
| `humanize` | 默认 `{}`，直接传给 `Humanizer`。 |
| `dryRun` | 由 `process.argv` 中是否包含 `--dry-run` 决定；不是 JSON 配置项。 |

`packages/companion/config.example.json` 还包含 `diaryDir`、`diaryMaxChars`，但此处的 `loadConfig` 不返回这两个字段。库内嵌场景也应注意，直接调用 `loadConfig` 仍会读取进程参数中的 `--dry-run`。

## 启动与事件流

`main()` 先打印启动配置摘要，再创建 `Memory({ dir })` 和 `Role({ cardPath, maxChars })` 并输出角色卡检查警告。通过 `--check` 的提前返回分支后，才创建 `Brain`、`Humanizer`、`Waker` 和带 `onMessage` 回调的 `OneBot`。

```mermaid
flowchart TD
    A["接收标准化 OneBot 消息"] --> B["为首次见到的会话设置唤醒策略"]
    B --> C{"Waker 允许或发送者是主人？"}
    C -->|否| D["丢弃事件；群聊记录静音摘要"]
    C -->|是| E["按会话键加入批次并重置定时器"]
    E --> F["窗口到期后取出批次"]
    F --> G{"批次为空？"}
    G -->|是| H["结束"]
    G -->|否| I["调用 handleTurn"]
```

- 私聊默认采用 `active` 模式，设置 `anyMessage: true`。群聊默认采用 `diving` 模式，启用 `atMention` 和 `poke`；`groupAtOnly` 为 `true` 时，群策略关闭 `nameMention` 与 `question`，并将概率设为 `0`。即使 `shouldWake()` 返回不唤醒，配置中的主人也可进入批处理。
- `pending` 是按 `msg.key` 保存计时器的 `Map`。只有获准进入批次的事件才会清除旧计时器、调用 `waker.batch(msg)` 并重设私聊或群聊窗口。到期后用 `waker.flush(msg.key)` 取出批次；空批次直接返回。
- 计时器负责合并输入，不负责等待上一轮完成；回调不串行等待 `handleTurn()`。当前实现也没有在定时器触发后删除对应的 `pending` 条目。若修改并发、清理或会话调度，需区分此 CLI 路径与独立的 [AgentLoop 和会话窗口](../conversation_processing_and_delivery/conversation_turns_and_scheduling.md)。

## 单轮处理接口

`handleTurn({ bot, brain, human, memory, waker }, items, cfg)` 期望非空 `items`；CLI 在调用前检查这一条件。函数用 `Waker.joinBatch(items)` 合并文本，用最后一条消息的 `key`、`userId`、`name` 作为本轮会话和用户标识，并根据 `isGroup` 构造群聊或私聊情境。集成方可注入实现这些接口的对象，无需启动 `main()`。

```mermaid
sequenceDiagram
    participant T as 单轮处理 handleTurn
    participant B as 模型 Brain
    participant H as 发送器 Humanizer
    participant O as 传输 OneBot
    participant W as 唤醒器 Waker
    participant M as 记忆 Memory
    T->>B: reply({ key, userId, userName, text, situation })
    B-->>T: 返回回复文本
    alt 文本为空
        T->>T: 记录未回复并返回
    else 干跑
        T->>T: 打印回复并返回
    else 正常发送
        T->>H: say(out, { setTyping, send })
        H->>O: 通过回调设置输入状态、发送消息
        H-->>T: 返回发送条数和分段
        T->>W: wake(key)
        T->>M: touch(last.userId, { name: last.name })
    end
```

发送结果日志使用 `r.sent` 和各分段的前 18 个字符；其后才更新唤醒状态和联系人。若 `Brain.reply()` 或 `Humanizer.say()` 拒绝，异常由计时器回调记录为 `[出错]`，不会执行后续更新。直接执行入口时，`main()` 的拒绝会打印 `启动失败` 并以状态码 `1` 退出；运行期另注册 `unhandledRejection` 日志与 `SIGINT` 处理，后者直接以状态码 `0` 退出，不等待未完成轮次。

## 修改与验证建议

- 修改公开接口时对照 `packages/companion/package.json` 的 `exports` 与 `packages/companion/src/lib.js` 的重导出：增加根导出不会自动开放同名子路径。修改入口时保持导入不启动服务，并分别检查 CLI 与库导入路径。
- 修改配置时同步核对 `packages/companion/config.example.json`，尤其要覆盖从不同工作目录传入 `--config`、缺失或损坏的配置文件、环境变量回退以及 `0` 和 `false` 的保留规则。
- 修改单轮处理时，可用注入的替身断言空回复、干跑、正常发送及发送失败的回调顺序。依赖层的回归测试包括 `packages/companion/test/transport-onebot.test.mjs`、`packages/companion/test/reply-alignment.test.mjs` 和 `packages/companion/test/agent-loop-coalesce.test.mjs`；它们不是对此 CLI 接线的端到端验证。
- 修改模型或角色逻辑，参见[模型、角色与提示词预算](../conversation_processing_and_delivery/model_persona_and_prompt_budget.md)；修改发送接口，参见[回复规划与发送](../conversation_processing_and_delivery/reply_planning_and_delivery.md)；修改唤醒策略或发送后状态更新，分别参见[唤醒与主动联系策略](../presence_and_proactive_engagement/wake_and_proactive_contact_policy.md)和[记忆存储与记录契约](../memory_reflection_and_state_maintenance/memory_storage_retrieval_and_privacy/memory_storage_and_record_contract.md)。

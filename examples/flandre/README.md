# 芙兰 MVP

这是基于 `ai-companion-kit` 的第一版芙兰原型。它只验证三件事：角色语气、连续多轮聊天、按人保存记忆。

## 启动

在仓库根目录执行：

```bash
node examples/flandre/cli.js --check
set DEEPSEEK_API_KEY=你的 key
node examples/flandre/cli.js
```

PowerShell：

```powershell
$env:LLM_API_KEY = "你的 key"
$env:LLM_BASE_URL = "https://api.deepseek.com/v1"
$env:LLM_MODEL = "deepseek-chat"
$env:LLM_MAX_INPUT_CHARS = "24000"
node examples/flandre/cli.js
```

程序支持 DeepSeek 官方 API，也支持兼容 OpenAI Chat Completions 的中转站。示例配置已按当前中转站填写 `https://api.ai-pixel.online/v1`、`deepseek-v4.1-flash-1017` 和 12000 字符上下文上限；只需在本机的 `config.local.json` 或 `qq.config.local.json` 填一次 `apiKey`，以后不需要每次设置环境变量。环境变量仍可临时覆盖配置，旧的 `DEEPSEEK_API_KEY` 环境变量也兼容。

也可以复制 `config.example.json` 为 `config.local.json`，在里面填写 `apiKey`、`baseUrl` 和 `model`。`config.local.json` 和 `data/` 已被 git 忽略。

### 可选人格 A/B 提示

QQ 入口默认关闭额外人格提示：示例配置中的 `personaExtraPath` 是空字符串。要启用 A/B 版本，可使用候选文件 `examples/flandre/flandre.persona-extra.md`；它独立保存了 `docs/flandre-persona-derived.md` 里“可放入 system prompt 的精炼版本”，运行时不会解析研究稿。然后在 `qq.config.local.json` 中填写：

```json
{
  "personaExtraPath": "flandre.persona-extra.md"
}
```

它会作为 `Role` 的额外提示追加到角色卡前面；运行 `node examples/flandre/qq.js --check` 可以离线确认角色卡检查和补充提示加载状态。要回退到基线人格，把 `personaExtraPath` 改回 `""`（或删除该项）后再启动下一次 QQ 进程。配置了不存在、空的或不可读的文件时，程序会明确报错，不会静默地当成已启用。

## QQ 最小版本

如果已经有 NapCat、Lagrange 或 SnowLuma 提供 OneBot v11，可以使用专门的 QQ 编排入口：

```powershell
Copy-Item examples\flandre\qq.config.example.json examples\flandre\qq.config.local.json
notepad examples\flandre\qq.config.local.json
node examples\flandre\qq.js
```

Windows 用户也可以直接双击 [`start-qq.cmd`](start-qq.cmd)。它会先读取芙兰自己的实例锁，只在确认旧 PID 是本仓库的 `examples\flandre\qq.js` 后替换它，不会扫描或结束 SnowLuma/其他 Node 进程；若无法验证旧 PID，会停止并显示错误，不会误报重启成功。然后它从仓库根目录前台启动 `qq.js`。窗口保持可见，按 `Ctrl+C` 或关闭窗口即可停止；正常退出会自动关闭窗口，启动失败会保留窗口显示错误。再次双击就是重启。路径带空格时也可以正常工作。

这个入口借用了旧项目已有的模块，并加上轻量 `AgentLoop`：OneBot 负责收发，`Waker` 判断是否值得接话，`ConversationWindow` 合并连续消息，loop 按 turn 顺序消费消息，`Brain` 理解上下文，`Humanizer` 控制发送节奏。模型可以输出 `[[silent]]` 表示这次不回复；也可以单独输出 `[[remember:trait:内容]]`（类型还可用 `fact`、`topic`、`pending`）保存记忆，或 `[[schedule:毫秒:意图:稍后要做的事]]` 安排一次稍后回访，意图可用 `follow-up`、`check-in`、`reminder`。每条回复最多安排一个回访，回访本身不能继续安排下一次，避免无人参与时循环调用模型。回访任务保存在 `data/scheduled-*.json`，按会话分文件，进程重启后会恢复；停机期间已到期的任务会在启动后排入新一轮。群聊在同一窗口里出现多个发送者时，会按姓名区分内容，并避免把个人记忆或回访任务归给最后一位发言者。

每个会话最多保留 32 个待执行回访任务，可在 `qq.config.local.json` 的 `wake.maxScheduledTasks` 调整。

这不是把 DeepSeek Harness 整个嵌进来。Harness 的可借鉴部分是“消息进入 inbox，到了 turn 边界再统一消费”的编排思想；文件编辑、终端、工作流、子 agent 和任务插件都不属于这个聊天 MVP。

如果想用一个更接近聊天窗口的本地网页：

```powershell
Copy-Item examples\flandre\config.example.json examples\flandre\config.local.json
notepad examples\flandre\config.local.json
node examples\flandre\server.js
```

然后打开 <http://127.0.0.1:8787>。服务只监听本机地址，API key 不会发送到浏览器。

## 可以怎么试

先告诉她你的名字，再换几个话题：今天吃了什么、最近在玩什么、你要去睡觉了、你刚刚说过的小事。重新启动后问她是否还记得，观察她是否自然使用记忆，而不是机械复述。

建议先测试这些边界：

- 初次见面时不会假装和你很熟。
- 你说要忙或睡觉时，她会祝你休息，而不是索取陪伴。
- 没有主动提起红魔馆、幻想乡等背景设定时，她不会反复讲设定。
- 被问到没有接入的视觉、听觉或现实操作能力时，她会如实说明。
- 可以有童趣和好奇，但不靠危险威胁、排他关系或强行卖萌推进对话。

## 当前边界

这个 MVP 还没有接手机或语音。网页端是本机调试入口，QQ 端需要外部 OneBot 实现；回访任务会落盘并在进程重启后恢复，但发送仍要求 OneBot 和机器人进程可用。

聊天记录会保存在 `examples/flandre/data/people.json` 和 `turns.jsonl`。当前长期记忆是按话题保存的短摘要，不是完整可检索的聊天回放；网页还会在浏览器 `localStorage` 保留当前窗口的最近消息。清空长期记忆前请确认自己确实不需要这些记录；可以直接删除 `data/` 目录。

# 日记撰写与命令行

本文说明 `packages/companion/src/diary-author.js` 的模型生成逻辑，以及 `packages/companion/src/diary.js` 的本地存储 API 和 CLI。该模块将生成与持久化分开：`composeDiary` 返回结构化候选条目，不写文件；`Diary.add` 负责校验并追加；CLI 的 `auto` 命令负责组装上下文、调用模型并保存。

## 模块边界与依赖

```mermaid
flowchart LR
  cli["diary.js main / CLI"] --> author["diary-author.js composeDiary"]
  cli --> diary["Diary 存储与查询"]
  cli --> config["readModelConfig"]
  cli -. "auto: 动态导入" .-> memory["Memory.renderRecent"]
  author --> api["兼容 chat completions 的 HTTP 接口"]
  diary --> disk["index.jsonl 与按日 Markdown"]
  consumer["调用方 / prompt 上下文"] --> diary
```

`diary.js` 静态导入 `composeDiary` 和 `readModelConfig`，并在 `auto` 时动态导入 `Memory`。记忆模块仅提供近期记忆文本，日记使用独立目录与格式，不是记忆账本的别名。相关边界见[记忆存储与记录](memory_store_and_records.md)及[记忆检索与提示词预算](memory_retrieval_and_prompt_budget.md)。陪伴包以 `./diary`、`./diary-author` 分别导出这两个模块；包脚本定义于 `packages/companion/package.json`。

## 生成器接口

### `composeDiary(options)`

`composeDiary` 是异步函数，接收 `apiKey`、`baseUrl`、`model`、`roleText`、`memoryText`、`diaryText`、`avoidText`、`maxChars`、`timeoutMs`、`hint`、`temperature`、`now` 和 `angle`。默认接口为 `https://api.deepseek.com/v1`、`deepseek-chat`、正文上限 2000 字符、超时 90000 毫秒、温度 1.15。生成角度由 `angle` 指定或从内部 `ANGLES` 随机选取；提供 `now` 可固定提示中的时间。

请求以 `POST {baseUrl}/chat/completions` 发送，使用 Bearer API key、非流式 JSON 请求体，消息为 system 与 user 两条。系统提示包含最多 9000 字符的角色卡及输出约束；用户提示按顺序加入当前时间、已有日记、避免重复片段、记忆文本和可选 `hint`。函数本身不会检索记忆，也不会保存结果，所有上下文必须由调用方传入。

执行顺序及失败行为：

1. 缺少 `apiKey` 或 key 含非 ASCII 可打印字符时，在发请求前抛错。
2. 使用 `AbortSignal.timeout(timeoutMs)` 限制请求时间；网络或超时错误由 `fetch` 向上传播。
3. 非成功 HTTP 状态抛出含状态码及响应前 300 字符的错误；响应体不是 JSON 时抛出含前 200 字符的错误。
4. 缺少模型内容、解析后正文为空均抛错。正文超出 `maxChars` 时直接截断；`title`、`mood`、`tags` 不在生成器中做与存储层相同的长度限制。

### `parseLoose(raw)`

解析器先将输入转为字符串并去首尾空白，移除首尾 Markdown 围栏，再尝试从第一个 `{` 到最后一个 `}` 解析 JSON。对象字段按 `text`、`body`、`content` 顺序选择正文，另读 `title`、`mood` 与数组 `tags`。JSON 不可解析或未找到对象时，将清理后的整段输入作为 `text` 返回，其他字段为空。注意：它只判断对象类型，不验证字段 schema；最终正文是否为空由 `composeDiary` 检查。

### `readModelConfig(configFile)`

从 JSON 配置解析 `apiKey`、`baseUrl`、`model`、`roleCard`、`dataDir`、`diaryDir` 和 `diaryMaxChars`。路径相对配置文件所在目录解析；API key 优先级为配置 `apiKey`、环境变量 `DEEPSEEK_API_KEY`、空字符串。配置文件读取或 JSON 解析失败会抛错。模型及路径默认值可见 `packages/companion/src/diary-author.js`；示例配置在 `packages/companion/config.example.json`，其中提供 `diaryDir` 与 `diaryMaxChars`。

## 日记存储 API

### 记录与文件

`new Diary({ dir, maxChars = 2000, md = true })` 要求 `dir`，并递归创建目录。规范化后的条目包含 `{ t, day, time, title, mood, tags, text }`：`add` 去除正文首尾空白，正文必须非空且不能超过 `maxChars`；标题最多 40 字符，心情最多 8 字符，标签最多 8 个。`t` 有效时用作时间来源；`day`、`time` 显式值优先，否则由该时间本地时区计算。写入不会排序或去重。

存储是两种追加表示：

- `index.jsonl`：每条一行 JSON，是查询方法读取的数据源。
- `YYYY-MM-DD.md`：默认启用的按日可读副本，追加标题、时间/心情、正文及标签。

先追加 JSONL，再追加 Markdown。代码没有跨文件事务或回滚；如果第二步 I/O 失败，JSONL 可能已写入而 Markdown 未更新。构造时目录失败、文件读写失败等同步文件系统异常也可直接抛出。读取时缺失 JSONL 返回空列表，损坏的单行 JSON 被跳过，不会阻断其他行。

```mermaid
flowchart TD
  input["string 或 entry 对象"] --> validate["Diary.add: 清理与长度校验"]
  validate --> normalize["补齐 t / day / time 并限制元数据"]
  normalize --> jsonl["追加 index.jsonl"]
  jsonl --> mdcheck{"启用 md？"}
  mdcheck -->|是| md["追加 YYYY-MM-DD.md"]
  mdcheck -->|否| result["返回规范化条目"]
  md --> result
```

### 查询与导出

- `recent(n = 10)` 返回文件顺序中最后 `n` 条，较新条目位于数组后部。
- `day(day)` 按 `day` 字段精确筛选。
- `stats()` 返回条目数、首条日历日及时间戳、末条时间戳、不同日期数；空库返回 `count: 0`、日期/时间为 `null`、`days: 0`。
- `context(n = 3, days = 3)` 先取最后出现的最多 `days` 个不同日期，再从这些行中取最后 `n` 条，渲染为 prompt 文本；无匹配条目时返回空字符串。
- `dump()` 返回 `{ stats, entries }`，其中 `entries` 是读取到的全部有效行。

这些方法均按 JSONL 文件顺序工作，并不按时间戳重新排序。`context` 用于近期日记上下文，不等同于记忆检索或预算裁剪；更广的 prompt 组装机制见[记忆检索与提示词预算](memory_retrieval_and_prompt_budget.md)。

## CLI 与 `auto` 流程

包脚本入口为 `npm run diary -- ...` 和 `npm run diary:auto -- ...`（定义在 `packages/companion/package.json`）。直接执行 `node src/diary.js` 也会进入 CLI；作为模块导入时，文件末尾的直接调用判断阻止自动运行。CLI 选项解析器将 `--key value` 记作字符串、无值选项记作布尔值；位置参数保存在 `_`。

目录优先级为命令行 `--dir`、`DIARY_DIR`、当前工作目录下 `data/diary`。`auto` 模式配置文件优先级为 `--config`、`COMPANION_CONFIG`、相对模块路径的 `../config.json`。若显式指定 `--dir` 或 `DIARY_DIR`，该目录与默认 `maxChars` 的 `diary` 实例被使用；否则 `auto` 根据配置创建实例，采用 `cfg.diaryDir` 和 `cfg.diaryMaxChars`。

```mermaid
sequenceDiagram
  participant User as "CLI 调用方"
  participant Main as "diary.js main"
  participant Config as "readModelConfig"
  participant Memory as "Memory"
  participant Author as "composeDiary"
  participant Store as "Diary.add"
  User->>Main: auto [--config] [--dir] [hint]
  Main->>Config: 读取配置与解析路径
  Main->>Memory: 尝试读取近期记忆
  Memory-->>Main: renderRecent(n)
  Main->>Store: context(3, 3) 与 recent(4)
  Main->>Author: 传入配置、角色卡与上下文
  Author-->>Main: 解析后的日记对象
  Main->>Store: add(row)
  Store-->>Main: 追加记录并返回规范化条目
  Main-->>User: 打印保存结果
```

流程细节：角色卡读取失败时使用空文本；动态导入或记忆渲染失败被捕获并视为没有记忆。近期日记上下文使用 `context(3, 3)`，另以 `recent(4)` 拼出避免重复文本。`hint` 是 `auto` 后剩余位置参数拼接出的字符串。`composeDiary` 和最终 `add` 的错误没有在内部吞掉，CLI 最外层捕获后输出 `出错了：...` 并设置 `process.exitCode = 1`。

### 命令速查

| 命令 | 行为 |
| --- | --- |
| `auto [hint] [--config path] [--dir path] [--n count]` | 载入配置与可选记忆，生成并保存一条；`--n` 仅用于 `Memory.renderRecent`，默认 16。 |
| `add "正文" [--mood value] [--title value] [--tags a,b]` | 手动追加一条；正文由位置参数拼接。空正文打印用法并以状态码 1 退出。 |
| `list [-n 5]` | 打印最近条目，默认 5；空库打印提示。 |
| `day YYYY-MM-DD` | 打印指定日条目；没有条目时打印无内容提示。 |
| `context [-n 3] [--days 3]` | 打印可注入 prompt 的近期日记；实现读取 `a.days`，虽然用法摘要显示 `-d`，解析器会把它解析为 `a.d`，不会作为 `days` 生效。 |
| `stats` | 以缩进 JSON 打印统计信息。 |

未识别或缺少命令时打印用法。命令选项使用 `--name` 形式；表中短横线写法只用于反映源码帮助文本，选项解析器并不实现 `-n` 这种短选项。手动 `add` 使用由 `--dir`/`DIARY_DIR`/默认目录创建的初始实例。

## 与系统其他部分的关系及变更影响

日记模块不是对话响应管线的一部分。生成由独立模型请求完成，不复用 `Brain.reply`；`auto` 可选地消费 `Memory.renderRecent`，而保存后的日记可通过 `Diary.context` 由调用方注入 prompt。调整记录字段或 JSONL 读写会影响 CLI 查询、Markdown 镜像和 `dump()`；调整配置键会影响 `config.example.json` 与 `auto`；调整 `parseLoose` 或返回字段则需同步维护生成器消费者和 `Diary.add`。

`packages/companion/package.json` 声明 Node.js `>=18`、ES module 类型、两个导出路径和 `diary` 脚本。当前提供的 `packages/companion/test` 文件列表中没有专门的 diary 或 diary-author 测试；因此本文描述由给定实现与包配置直接支持，不声称存在专属回归测试。仓库级验证入口由根 `package.json` 的 `test`/`verify` 脚本指向 `scripts/verify.mjs`。

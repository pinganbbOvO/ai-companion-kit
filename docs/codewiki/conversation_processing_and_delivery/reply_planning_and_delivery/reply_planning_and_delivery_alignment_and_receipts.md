# 回复对齐、发送节拍与投递回执

本模块位于[回复规划与投递](../reply_planning_and_delivery.md)的文本发送路径：`planOutbound` 判断候选回复是否仍可发送，`Humanizer` 按顺序执行分段发送并归一化回执。规划通过不等于平台受理，平台受理也不等于用户已读。模块不调用模型、不直接访问网络，也不自动重试。

## 组件与数据流

```mermaid
flowchart LR
    A["调用方：候选回复与本轮消息快照"] --> B["切分候选文本"]
    B --> C["检查锚点并过滤分段"]
    A --> C
    C -->|沉默| D["不调用传输"]
    C -->|发送| E["按计划逐段执行"]
    E --> F["调用方注入的发送函数"]
    G["可选的会话节拍器"] --> F
    F -->|平台返回或异常| H["归一化单段回执"]
    H --> I["汇总计数与已投递文本"]
```

`packages/companion/src/reply-alignment.js` 提供锚点选择、修复意图检测、确定性规划与独立节拍器；`packages/companion/src/humanize.js` 提供切分、随机等待、串行发送和回执汇总。两者不直接调用彼此：调用方可以先用 `Humanizer.split` 生成候选分段，再将 `planOutbound` 返回的数组直接传给 `Humanizer.say`，避免二次切分。发送函数可由 [OneBot 传输适配器](reply_planning_and_delivery_onebot.md) 提供；批次冻结与事件元数据见[会话轮次与调度](../../overview.md)。

## 发送前对齐

### 锚点和修复模式

- `latestEntry(entries)` 对数组逐项选取候选。若两个候选的有限数值序号均存在且不同，选较大者；有序号的新候选优先于无序号的当前候选。其余情况比较双方可解析的时间（取 `receivedAt ?? time ?? frozenAt`），仍无法区分时选后项。注意，这不是全局的“有序号永远优先”：无序号的新候选仍可能在时间或数组位置比较中胜出。
- `anchorOf(entries)` 返回 `{ index, sequence, receivedAt, text }` 或 `null`。`text` 去除首尾空白；快照里的 `receivedAt` 只保留原条目中的字符串字段，不输出比较所用的备用时间，也不复制昵称或平台 ID。序号从 `receiveSequence ?? sequence` 取值并转换为有限数值，缺失或无效时为 `null`。
- `detectRepairIntent(text)` 只匹配明确措辞，例如“你理解错了”“我没说过”“怎么回事”，不是语义分类器。调用方需显式将检测结果作为 `repair` 传入；`planOutbound` 不自行检测，也不会生成道歉或修正文案。

### 规划顺序和返回契约

`planOutbound({ parts, entries, latestSequence, inputSequence, repair, config })` 返回 `{ action, parts, reasons, repair, anchorSequence, latestSequence, droppedSentences }`。`parts` 接受字符串或数组；`action` 只能是 `send` 或 `silence`。执行顺序如下：

| 阶段 | 实际行为 | 原因码 |
| --- | --- | --- |
| 检查新鲜度 | 批次序号取锚点序号，缺失时回退到 `inputSequence`。仅在双方序号可用且 `latestSequence` 严格更大时丢弃整轮。 | `superseded-anchor` |
| 逐句过滤 | 去掉要求用户定位错误的句子、特定元叙述、以陈述方式表达的推测，以及无法匹配原文的特定引语。同一句按此顺序命中即删。 | `locate-error-question`、`meta-line`、`ungrounded-guess`、`ungrounded-quote` |
| 截断后续分段 | 找到首个以问句结尾的保留分段，丢弃该段之后的分段。 | `question-boundary` |
| 限制分段 | 普通轮默认最多两段，修复轮默认一段；超出的尾段用空格并入最后一段，不丢弃正文。 | `part-cap` |
| 无可发送内容 | 返回空数组，不补固定台词；若此前没有过滤原因，标记为空回复。 | `empty-reply` |

`splitSentences` 按 `。！？!?…~；;` 后的位置切句并保留标点，保留句子直接拼回原分段。`endsWithQuestion` 去除尾部句号后识别 `?`、`？`、`吗`、`呢`。`droppedSentences` 只统计逐句过滤，不计整轮作废、问句截断或合并；`reasons` 去重并保留首次出现的顺序。原因码由 `ALIGNMENT_REASONS` 定义，修改时应考虑日志兼容性。

**实现边界：**源码注释将问句描述为轮次边界，但实际检查的是分段末尾；同段内“你还好吗？我还好。”不会因此被截断，也没有单独的问句计数器。`findUngroundedQuote` 检查特定“你说…”形式及 2–30 字符的引号内容，去掉指定标点和空白后按子串匹配。虽然相关注释提到“最新消息”，`planOutbound` 实际使用整个 `entries` 的文本；没有非空的拼接文本时跳过引用检查。属于修复承认的“我读岔了”本身不匹配元叙述过滤。

## 分段、等待与节拍

| 接口 | 默认值与行为 |
| --- | --- |
| `Humanizer.split(text, max)` | 默认 `burstMax: 4`。先按换行拆分，再尝试按句末标点拆分超过 40 个 Unicode 码点的段。若前段不足 6 个码点且合并后不超过 24 个，则直接拼接；超限的尾段用空格合并。不是硬性字符长度限制。 |
| `typingMsFor(text)` | 默认 `minMs: 1200`、`msPerChar: 85`、`maxMs: 6000`。先按码点数计算并限幅，再应用 `jitter: 0.2`；本地时间 02:00 至 07:00 前再乘以 `1.6`，最后取整，因此最终值可以超过 `maxMs`。 |
| `gapMs()` | 默认 `gapRange: [700, 2600]` 毫秒；以 `longGapChance: 0.25` 的概率额外叠加 `longGapRange: [3000, 9000]` 毫秒内的随机等待。 |
| `say(text, { setTyping, send, sleep })` | 字符串自动切分，数组仅逐项转字符串，不重新过滤或限段。每段先尝试开启输入状态、等待、关闭输入状态，再发送；成功后若还有后续段才等段间停顿。`enabled: false` 关闭输入状态和等待，不关闭切分或回执处理。 |
| `createSendPacer({ minGapMs, sleep, now })` | 默认下限 3000 毫秒。首次 `beforeSend()` 不等待；之后等待 `max(0, lastSendAt + minGapMs - now())`，用等待后的时钟更新 `lastSendAt`，返回计算出的等待毫秒数。 |

`createSendPacer` 默认使用 `Date.now()`，注入的 `now` 应返回数值型毫秒时间戳，供等待时间计算与 `lastSendAt` 更新使用。`packages/companion/src/autonomy/controller.js` 中同名的 `now` 返回 ISO 字符串，用于时间戳格式化。

`DEFAULT_ALIGNMENT` 中的 `maxParts` 和 `repairMaxParts` 由规划器使用（转数值、向下取整，最小为 1）；其中的 `minSendGapMs` 是节拍器的默认值，不会由 `planOutbound` 自动应用。需要按会话限制间隔时，由调用方在同一会话复用节拍器，在串行的发送函数内、调用传输前执行 `beforeSend()`。它记录放行时间，不记录平台确认时间；不为并发调用加锁，也不在等待后复查锚点。`Humanizer.say` 同样不接收取消信号；如需处理发送等待期间的新输入，须在调用方定义复查策略。

## 投递状态与汇总

```mermaid
sequenceDiagram
    participant C as 调用方
    participant H as 分段发送器
    participant T as 注入的发送函数
    C->>H: 传入已规划的分段数组
    loop 逐段处理，直到失败或未知
        H->>H: 可选的输入状态与等待
        H->>T: 发送当前段
        T-->>H: 返回结果或抛出异常
        H->>H: 归一化当前回执
    end
    H-->>C: 返回逐段回执和汇总
```

`normalizeDeliveryReceipt(result, thrown)` 的返回字段为 `status`、`ok`、`accepted`、`messageId`、`error`。`say` 另附零基 `index` 和原分段 `text`。状态集合由 `DELIVERY_STATUSES` 定义：

| 状态 | 判定 |
| --- | --- |
| `sent` | `{ ok: true }` 且提取到有效消息 ID。依次检查 `data.data.message_id`、`data.message_id`、`messageId`、`data.data.messageId`、`data.messageId`，取首个非空值（按空值合并语义），转字符串并修剪，拒绝空串、`0`、`undefined` 和 `null`。 |
| `accepted` | 返回布尔值 `true`，或 `{ ok: true }` 但无有效 ID。与 `sent` 一样，回执上的 `ok` 和 `accepted` 都为真。 |
| `failed` | 对象明确返回 `ok: false`，且未标记传输不确定。错误文案依次取 `error`、`wording`、`message`，最后用默认值。 |
| `unknown` | 发送抛出异常、结果无法识别，或 `{ ok: false }` 且 `category` 为 `transport-unknown` 或 `errorCode` 以 `transport-` 开头（前缀不区分大小写）。若失败对象提供非空字符串分类字段，保留在回执中。 |
| `skipped` | `say` 初始化的占位状态：前段失败或未知后，这些段未尝试发送。 |

空输入直接返回空汇总。非空输入没有有效 `send` 时，每段都记 `unknown`；有 `send` 时首个非成功回执终止循环，剩余段保留 `skipped`。`setTyping` 的异常被忽略，注入的 `sleep` 若拒绝则会让 `say` 拒绝，不会归一化成投递回执。不要把超时或未知当作平台明确拒绝；自动重发可能重复投递。

`summarizeDelivery(parts, receipts)` 按回执数而非计划分段数计算结果。`sent` 是兼容字段，等于 `confirmed + accepted`；`failed` 等于 `failedExplicit + unknown + skipped`，不能单独据此判定平台明确拒绝。`deliveredText` 仅按顺序用换行连接 `sent` 和 `accepted` 回执中的文本。`ok` 仅在至少有一条回执且全部计入投递时为真。`outcome` 的优先级如下：

1. 全部计入投递：全有 ID 为 `sent`，否则为 `accepted`。
2. 部分计入投递：`partial`，即使后续有未知段。
3. 无计入投递：有未知则为 `unknown`，否则有明确失败则为 `failed`，其余为 `empty`（包括无回执，或单独调用汇总时传入全跳过回执）。

例如三段中第一段有 ID、第二段返回 `transport-unknown`，第三段未调用发送函数：汇总为 `partial`，`confirmed: 1`、`unknown: 1`、`skipped: 1`、`failed: 2`，`deliveredText` 仅含首段。调用方应根据用途选用计数或逐段回执，不能把计划文本当作实际投递文本。调度台账另有状态定义，见[轮次循环与任务](../../overview.md)。

## 修改与验证

- 变更锚点、修复规则或分段边界时，先查 `packages/companion/test/reply-alignment.test.mjs`，其中有乱序序号、时间回退、批次失效、修复过滤、引语和跨段问句边界用例。修改同段问句或跨条引用行为时，应单独补测试，不把已有跨段或单条输入用例当成覆盖。
- 改节拍时，使用该测试文件的 `fakeClock` 注入 `now` 和 `sleep`；改回执时，用注入的发送函数分别断言有 ID、仅受理、明确失败和传输未知，并检查后续段是否真的没有被调用。调整传输错误码或 ID 形状时，一并检查 `packages/companion/src/transport-onebot.js` 与 `packages/companion/test/transport-onebot.test.mjs`。
- 在仓库根目录运行 `node --test packages/companion/test/reply-alignment.test.mjs packages/companion/test/transport-onebot.test.mjs` 做定向验证。根目录 `package.json` 声明 Node.js `>=18`，`npm test` 与 `npm run verify` 均调用 `scripts/verify.mjs`。全仓验证入口见[构建与验证](../../build_verification_and_runtime_bootstrap.md)。

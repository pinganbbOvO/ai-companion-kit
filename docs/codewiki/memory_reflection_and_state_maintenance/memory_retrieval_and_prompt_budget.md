# 记忆检索与提示词预算

本模块将指定主体的记忆读取为有出处、可排序的记录，并提供独立的文本预算工具。检索限制原始记录的数量与字符数；文本预算限制最终记忆块的长度。两者不是同一预算，也不会自动串联。

## 架构与依赖

```mermaid
flowchart LR
  A["记忆门面或只读快照"] --> B["尾窗口适配器"]
  B --> C["词面适配器"]
  D["其他同步检索来源"] --> C
  B --> E["宿主选择并筛选记录"]
  C --> E
  E --> F["记忆块预算与渲染"]
  F --> G["调用方可注入的文本"]
```

| 组件 | 职责 |
| --- | --- |
| `packages/companion/src/memory/tail-window-adapter.js` | 将旧账本和对话行转换为记录，或直接从新版存储取记录；隔离主体和会话，按时间顺序取样。 |
| `packages/companion/src/memory/lexical-adapter.js` | 在同步来源之上重新筛选并计算词面重叠；不使用向量、模型或网络。 |
| `packages/companion/src/memory/prompt-budget.js` | 对调用方已经审查的记录进行确定性选取与渲染，不承担授权。 |

存储版本和记录校验见[记忆存储与记录](memory_store_and_records.md)，旧数据转换见[记忆迁移](memory_migration.md)，模型请求层的预算见[模型请求规划](../conversation_processing_and_delivery/model_persona_and_prompt_budget/model_persona_and_prompt_budget_request_planning.md)。[学习数据集与快照](learning_dataset_and_snapshots.md)及[学习来源账本](learning_source_ledger.md)是独立模块；本文中的检索适配器与文本预算器不读取学习快照，也不以学习账本替代自己的出处检查。

## 接入与可观察契约

`createTailWindowAdapter({ memory, now })` 和 `createLexicalAdapter({ source, now })` 分别构造对应适配器；词面工厂还接受 `adapter` 别名或 `memory`，可包装 `dump()` / `recentTurns()` 来源或 `{ people, turns }` 快照。两者的 `retrieve(request)` 同步返回；上层可以 `await`，但词面适配器不接受返回 Promise 的来源。`now` 用于生成 `generatedAt`，不改变排序锚点。按 `packages/companion/package.json`，包采用 ES 模块、要求 Node.js 18 或更高，三个内部文件没有独立的包导出子路径。

检索请求使用版本 `1`、`subject: { personId, scope, conversationKey }`、`query: { text, kinds }`、`budget: { maxRecords, maxChars }` 与 `policy`。可用简写包括 `subjectId`、`scope`、`where`、`conversationKey`、`kinds`、`limit` 与 `maxChars`；`where` 接受字符串或数组。`requestId` 去除首尾空白，缺失或空白时为 `null`。类别筛选缺省表示不限；显式传入却没有任何受支持类别时返回空集。

结果包括 `schemaVersion`、`adapter`、`generatedAt`、`subject`、`records`、`budget`、`omitted`、`degraded`、`privacy` 和 `notes`。`privacy.denied` 是拒绝，不能当作扩大范围重试的信号；`degraded` 不表示结果一定为空。两个适配器默认 20 条、9000 个 UTF-16 代码单元；零不是禁用值，会回退到别名或默认值。费用是正文长度加上对话回复长度，不含最终渲染装饰；放不下的记录跳过，继续尝试较短记录。`omitted.reasons` 按 `privacy`、`out-of-scope`、`quarantined`、`low-confidence`、`budget` 顺序报告非零计数。

## 尾窗口：读取与排序

- `TailWindowAdapter` 在 `layoutVersion === 2` 且提供 `listRecords()` 时读取 `listRecords({ includeInactive: true })`，检查状态与隐私，保留原记录出处，复制常用元数据并重置评分。`status()` 报告的缺失、模式不匹配及其他失败分别映射到 `index-missing`、`schema-mismatch`、`adapter-error`。
- 旧布局从 `dump().people[personId]` 读取 `traits`、`facts`、`topics`、`pending`，以 `lastSeenAt` 近似观察时间，生成 `migration` 出处和 `0.3` 置信度。对话来自 `recentTurns()`；已归属的行生成 `host_verified` 出处与 `0.95` 置信度，未归属的行默认不纳入。旧记录的 `stableHash` 对以 `\u0001` 连接的字段做 32 位 FNV-1a 式散列，产生八位十六进制；请求内碰撞按出现顺序追加后缀。不要将其视为跨快照持久键或安全摘要。
- 评分恒为零。默认依次比较观察时间降序（缺失靠后）、类别序 `trait → fact → topic → pending → turn`、源索引降序、标识升序。`compareCandidatesOldestFirst` 直接取默认比较结果的相反数，包括缺失时间与并列规则；反转的是候选排序，不保证两种预算结果互为倒序。
- 可接受 `query.text`，但不搜索：非空文本产生 `index-missing` 和 `query-not-searched`，仍可返回尾窗口记录。结果的 `tail` 记录有效范围与顺序。尾窗口不实现词面适配器的置信度门槛或时间窗。

## 词面检索：从候选到结果

```mermaid
sequenceDiagram
  participant A as 调用方
  participant B as 词面适配器
  participant C as 同步来源
  A->>B: 提交主体、会话、查询与预算
  B->>C: 保留范围，使用空查询和放宽的候选预算
  C-->>B: 返回候选、遗漏计数或拒绝
  B->>B: 复核边界与状态，再评分、排序和限额
  B-->>A: 返回记录与结构化诊断
```

`LexicalAdapter` 请求最多 10000 条及 10000000 字符的上游候选，转发 `requester` 与 `trace`，对剩余候选自行执行类别与时间筛选。时间上下界包含边界；有效时间窗内排除无法解析观察时间的记录。`includeUnverified: false` 施加 `0.6` 下限，可被更严格的 `minConfidence` 提高；不显式传入时没有额外门槛。无效日期或置信度门槛留下诊断，不参与过滤。词面还接受 `interaction` 和 `task_ref`，但默认尾窗口来源不会产出这两类。

`compareCandidates` 先按总分降序，再按观察时间降序（未知靠后）、来源数组索引升序、标识升序。`query.text` 经 NFKC 与小写归一化后，按拉丁字母数字整词和 CJK 相邻双字切分；单字段落生成单字词，文档侧也索引单字。分数是命中的不同查询词数除以不同查询词总数，保留六位小数，`recency` 始终为零；不改写返回文本。尾窗口可提供仅有回复的对话，词面入口要求非空 `text`，所以不会用仅有回复的对话打分。

空查询或没有可用词返回 `index-missing`；有词但无命中只记 `no-lexical-match`，不标记降级。零分候选仍可占用剩余预算。`lexical.matchedRecords` 统计预算前的命中数，`lexical.order` 取决于最终是否返回正分记录。来源报告的 `index-missing` 被忽略；来源拒绝优先返回；其他降级、异常及无效结果可产生空结果，不会自动另读一个来源。词面合并上游遗漏原因计数，但不会合并上游的脱敏或墓碑计数。

## 主体与会话边界

无主体时返回 `privacy.denied`；显式要求 `includeQuarantined: true` 也拒绝，并附 `schema-mismatch`。新版尾窗口与词面筛选只接受 `active`、非受限且未脱敏、至少有一条出处引用的记录。删除、隔离、已被替代分别归入隐私、隔离、低置信度诊断。只有对话可在显式启用 `allowUnattributed` 时接受未归属记录。

会话条件针对对话，而非人物账本条目：`private`、`group`、`web`、`cli` 对应 `private`、`group`、`flandre-web`、`cli` 字符串前缀。新版尾窗口与词面路径要求每个对话出处符合所有已提供的会话条件；旧尾窗口将前缀过滤委托给 `recentTurns()`，再检查精确键。接入自定义来源时应传入可信主体及精确会话键，并维持这些读取约定。返回对象只复制部分嵌套结构，不应假定与来源完全深度隔离。

## 文本预算：选取与呈现

`budgetMemoryBlock(records, options)` 返回 `{ text, included, omitted, charsUsed, diagnostics, version, maxChars, maxRecords }`。默认 36 条、5000 个 UTF-16 代码单元，类别顺序为 `trait`、`fact`、`topic`、`pending`，不是逐类配额。它不检查主体、隐私、纠正状态或出处；只有调用方完成这些检查后才可传入。默认不接收 `turn`，若需渲染必须显式扩展 `kindOrder`，并在需要显示回复时提供 `render`。

```mermaid
flowchart TD
  A["已审查的记录"] --> B["排除空文本、未列类别和低置信度记录"]
  B --> C["按类别与输入顺序排列"]
  C --> D["可选：优先保留较新的共享经历"]
  D --> E["选取能装入预算的前缀"]
  E --> F["恢复呈现顺序并渲染"]
```

- `assemble` 按类别添加默认标签，组内用 `；` 连接，组间换行；自定义 `render(record)` 替代分组格式，各记录用换行连接。标签和分隔符都计入预算，保证 `charsUsed === text.length`。
- 与检索器不同，预算器在第一条放不下时关闭选取，余下候选全部记为 `budget`，即使其中有短记录。零上限有效。`preferRecentExperiences: true` 只在 `shared_experience` 原有的选取位置间按观察时间重排；时间必须有显式时区，时间相同或无效时以输入顺序破除并列。最终按原类别与输入顺序呈现。
- `omitted` 记录标识、类别与原因；无文本行只计入 `blank-record-skipped`。无标识行使用 `row:<index>`。诊断不复述正文；错误选项、非数组输入（`null` 或缺省除外）、非字符串渲染结果抛 `TypeError`，自定义渲染器的异常不会吞掉。

## 修改与验证

修改范围逻辑时同时检查尾窗口旧布局、新版记录与词面的来源复核；修改排序或字符计数时，同时检查并列时间、缺失时间、仅回复对话、长条目后接短条目、零预算及渲染标签占用。测试可注入固定时钟和只读快照，并分别断言记录标识顺序、`privacy`、`degraded` 和遗漏计数，避免只对最终文本做断言。修改记录类型或时间语义时，检查[记忆存储与记录](memory_store_and_records.md)和[模型请求规划](../conversation_processing_and_delivery/model_persona_and_prompt_budget/model_persona_and_prompt_budget_request_planning.md)的消费侧假设。

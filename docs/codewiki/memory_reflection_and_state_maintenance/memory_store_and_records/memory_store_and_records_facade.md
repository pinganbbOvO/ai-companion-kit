# 记忆账本与记录门面

`packages/companion/src/memory.js` 的 `Memory` 按人员 ID（在 QQ 场景中为 QQ 号）维护账本，同时提供跨场合的共享对话流和按场合恢复的消息历史。门面让调用方继续使用以人物、文本和对话轮次为中心的接口，同时允许显式切换到底层记录存储。记录格式、落盘校验和日志回放见[记录契约与持久化](memory_store_and_records_persistence.md)。

## 模块边界与入口

`packages/companion/package.json` 将 `ai-companion/memory` 映射到 `./src/memory.js`；这是 ES 模块，包声明 Node.js `>=18`。除 `Memory` 外，该入口原样重新导出 `RECORD_CONTRACT_VERSION`、`RecordContractError`、`assertRecord`、`validateRecordStrict` 和 `validateStoredRecord`，不额外包装校验逻辑。`cloneRecord` 是模块内部函数，不对外导出。

```mermaid
flowchart LR
    A["对话处理与提示词调用方"] -->|人物账本和对话历史| B["Memory 门面"]
    C["记录检索调用方"] -->|listRecords| B
    B -->|默认布局| D["旧版人物账本和对话日志"]
    B -->|显式选择第二版布局| E["MemoryStore"]
    B -->|写入分类与秘密扫描| F["隐私规则"]
    B -->|重新导出| G["记录契约与校验器"]
    E --> H["记录日志、删除日志和索引"]
```

| 构造选项 | 行为 |
| --- | --- |
| `dir` | 数据目录；构造函数同步创建该目录。 |
| `layoutVersion` | 默认 `1`；仅当 `Number(layoutVersion) === 2` 时用 `<dir>/memory/` 下的第二版存储。选择布局不会迁移数据。 |
| `maxTopics = 20`、`maxTurns = 400` | 第一版话题滚动上限与对话日志裁剪上限；第二版写入不应用这两个上限。 |
| `now` | 可注入返回毫秒数的时钟；第二版用它生成时间及计算对话年龄，第一版仍用 `Date.now()`。 |

第一版使用 `people.json` 和 `turns.jsonl`。第二版由 `MemoryStore` 管理 `records.jsonl`、`tombstones.jsonl` 和可重建的 `index.json`；`manifest.json` 由[迁移工具](../memory_migration.md)写入。第二版不修改两个旧文件，也不读取旧对话或恢复旧账本正文；只从旧人物文件兼容读取称呼、互动基数，以及没有可用活跃记录时间时的初见和末见时间。

## 账本接口

以下行为以 `packages/companion/src/memory.js::Memory` 为准。人物视图包含 `name`、`traits`、`facts`、`topics`、`pending`、`interactions`、`firstSeenAt` 和 `lastSeenAt`。

| 方法 | 返回值与副作用 |
| --- | --- |
| `person(id, { name }?)` | 返回人物视图。第一版会创建缺失账本；第二版在存储健康时可返回默认空账本，不必落盘。但传入不同且通过扫描的 `name` 时会追加不计互动的称呼记录，因此不能一概当作纯读。 |
| `remember(id, { trait, fact, topic, pending, name, ...opts })` | 写入一项或多项并返回人物视图。第一版重复条目移到末尾，`traits`、`facts`、`pending` 分别最多保留 40、60、12 条。第二版重复活跃条目以相同 ID 追加确认版本，更新 `lastConfirmedAt`，不改变原位置。 |
| `touch(id, { name }?)` | 记一次互动，不添加账本文本，无返回值。第二版追加 `interaction` 记录，视图互动数为旧版基数加活跃且未设置 `countsAsInteraction: false` 的互动记录数。 |
| `forget(id, { kind, text })` | 按完整文本删除，返回实际删除条数。 |
| `forgetMatching(id, { kind, match })` | 按区分大小写的子串删除，返回实际删除条数。 |
| `replace(id, { kind, from, to })` | 按完整文本替换，返回 `1` 或 `0`，不为缺失的源条目插入新内容。 |

`normalizeEntry` 对写入文本折叠空白、去首尾空白并截取前 160 个 JavaScript 字符串代码单元。`normalizeTarget` 只归一化空白，不截断删除或替换的查询目标，避免长查询误匹配已截断条目。删除与替换拒绝空目标；未知类别抛出 `TypeError`。第一版通过 `fieldForKind` 支持单数、复数和大小写归一化的类别输入；第二版虽然也经过此校验，却用原始 `kind` 匹配记录，调用方应传 `trait`、`fact`、`topic` 或 `pending`。

### 第二版记录构造与纠正

`#v2MakeRecord` 生成 `mem_live_` 开头的 UUID 记录，写入来源、引用、观察与记录时间、置信度、纠正状态和隐私字段。`trait`、`fact` 属于 `user_fact` 且为 `stable`；`pending` 同属 `user_fact` 但为 `volatile`；`topic`、`turn` 属于 `shared_experience`，`interaction` 属于 `relationship`，三者均为 `volatile`。`remember` 支持 `source`、`confidence`、`refs`、`observedAt`、`scope`、`privacy`；默认来源为 `model_claim`，可用的来源及默认置信度见 `V2_CONFIDENCE_BY_SOURCE`。范围在 `[0, 1]` 内的数值置信度可覆盖默认值。

```mermaid
flowchart TD
    A["删除或纠正请求"] --> B{"存储健康且找到符合条件的记录？"}
    B -->|存储异常| C["抛出存储错误"]
    B -->|没有合格记录| D["返回零"]
    B -->|删除| E["追加删除版本和删除标记"]
    B -->|纠正为新文本| F["追加替代记录，再追加旧记录的被替代版本"]
    B -->|已有相同目标| G{"范围相同或一方为空？"}
    G -->|否| D
    G -->|是| H["保留目标出处，合并更严格的隐私属性并标记旧记录"]
```

- `delete(recordId, { reason = 'user', by = 'user', subjectId }?)` 按 ID 删除；如果传入非空值 `subjectId`，先比较主体。找不到、主体不匹配或已删除时返回 `0`，否则返回 `1`。文本删除方法只匹配活跃记录；按 ID 删除不要求活跃。删除是追加式逻辑删除，不会擦除旧日志正文。
- `correct(recordId, { text, source = 'user_message', confidence, refs })` 只纠正活跃记录；缺失、文本相同或被拒绝时返回 `0`，成功返回 `1`。它不接受 `subjectId` 校验参数；若入口需要按用户授权，调用方应自行检查主体。第一版调用 `delete` 或 `correct` 会抛出原因码为 `unsupported-layout` 的 `MemoryStoreError`。
- `replace` 和 `correct` 创建新记录时继承旧记录的层、稳定性、范围和隐私，通过 `correction.supersedes` 指向旧 ID。`#v2OrderOf` 沿此链恢复显示位置。若合并到已有目标，保留目标自身位置和出处，旧记录只设置 `correctedBy`。`#v2MergeScope` 不为不同范围设定宽窄顺序；例如 `private` 与 `group` 冲突时直接返回 `0`，不写入。`flandre-web` 在范围比较中归一为 `web`。

## 对话流与提示词视图

`logTurn({ where, who, userId, text, reply, kind, intent, topic })` 记录一来一回；双方均为空时跳过。第一版直接保存 `who` 的截断或脱敏值，并吞掉日志读写错误。第二版保存 `turn` 记录，场合保存在对话引用中，`who` 不直接入库，读取时按主体解析称呼；可识别 `private`、`group`、`flandre-web`、`cli` 及其带冒号的场合前缀。未提供 `userId` 的轮次可出现在共享流中，但不会命中指定用户的筛选。

| 方法 | 选择与输出 |
| --- | --- |
| `recentTurns(n = 20, opts)` | 取最近轮次，按正序返回。`opts` 支持 `userId`、`wherePrefix`、`excludeWhere`（排除前缀）和 `sinceMs`（相对当前时钟的年龄窗口，不是绝对时间戳）。第二版按 `observedAt` 排序，第一版沿用日志顺序。第二版将零限制解释为空数组，第一版直接使用 `slice(-n)`，传零会返回全部匹配项。 |
| `recentHistory(where, { maxMessages = 20, maxChars = 9000 }?)` | 按场合恢复 `{ isSelf, text }` 消息；从最新消息向前选取，字符不足时保留最早入选消息的尾部，再按正序返回。传入具体且非空的 `where`：第二版内部仅在 `whereExact` 为真值时实施精确过滤。 |
| `renderPerson(id, opts)` | 输出中文账本提示词。`filterEntry`、`filterTopic` 返回真值表示排除；`includeInteractions` 默认开启。过滤后最多呈现 12 条性格、12 条事实、8 条话题和 4 条待提事项。 |
| `renderRecent(n, opts, filterReply, filterTurn)` | 先用 `recentTurns` 取窗口，再按回调排除整轮，不从更早轮次补齐。 |
| `renderRecentWindow(n, opts, filterReply, filterTurn)` | 单次取窗，返回 `{ text, turns, renderTurns }`；`renderTurns(count)` 重用已选行，只渲染最近的完整轮次，不重新读取或切断轮次。 |

两种历史裁剪服务于不同调用方：`recentHistory` 按消息和字符截取；`renderRecentWindow` 为[模型请求与提示词预算](../../conversation_processing_and_delivery/model_persona_and_prompt_budget.md)提供整轮缩减。原始记录如何参与检索和预算见[记忆检索与提示词预算](../memory_retrieval_and_prompt_budget.md)。

## 隐私、原始记录与降级

- `remember` 先检查账本文本。秘密命中时不写该条；疑似指令注入在第一版被拒绝，在第二版以 `quarantined` 状态记录，可覆盖同 ID 的活跃版本。`host_verified` 只豁免第二版 `remember` 的指令隔离，不豁免秘密检查；重复记忆不会复活已隔离记录。`replace` 和 `correct` 对两类命中均拒绝替换，保留原记录。
- `logTurn` 先扫描未截断的归一化正文和回复；命中时将该轮各非空正文或回复替换为 `REDACTION_MARKER`，未命中才各截取 300 个代码单元。第一版也扫描截断后的 `who`。第二版通过 `redactions` 记下规则和策略，保有占位符的轮次仍可能出现在历史里；这不同于设置 `privacy.redacted: true` 后被过滤的记录。扫描不是通用字段清洗：例如 `turnTopic` 没有走正文扫描，第一版 `touch` 在新建人物时先用原 `name` 初始化，再尝试用通过 `#safeName` 的值覆盖。
- 第二版账本文本和对话视图排除非活跃、`privacy.redacted: true` 或 `privacy.level: 'restricted'` 的记录。`listRecords({ subjectId, includeInactive = true, kind })` 则是原始视图：默认含非活跃记录，不执行这些隐私或正文过滤；`includeInactive: false` 也只过滤纠正状态。`subjectId: null` 等同于不筛选，不专门选择无主体记录。`dump()` 是调试导出，第二版包含原始 `records`，不可当作可直接注入提示词的输出。
- `cloneRecord` 给 `listRecords` 返回值创建顶层副本，另复制 `provenance` 及其 `refs` 数组与对象元素、`correction` 及其 `tombstone`、`privacy`、`score` 及其 `components`，以及 `quarantine` 和其中的 `rules` 数组。没有对象型评分时补零分结构。这不是通用深拷贝，例如 `redactions` 没有单独复制；新增嵌套契约字段时应评估是否补充复制逻辑。
- `status()` 在第一版固定返回 `state: 'legacy'`、`ok: true`，不是文件健康探测。第二版重新读取存储，报告 `ok`、`state`、`degraded`、`counts`、文件路径和实例内隐私计数。第二版降级时人物查询返回 `null`，历史和记录查询返回空数组，渲染返回空串；应结合 `status()` 区分真正空数据和降级。需要健康快照的写入会抛 `MemoryStoreError`，但在检查快照前就因参数、隐私规则或相同文本退出的方法仍按各自分支返回或抛错。即使降级元数据包含 `fallback: 'v1'`，门面也不回读旧正文或改写第一版文件。

## 修改指南

- 修改记录字段或持久化顺序时，同时核对 `packages/companion/src/memory.js::cloneRecord`、`Memory.#v2MakeRecord`、记录契约与存储回放。用同一 ID 的多版本、删除标记、纠正链以及已存在目标的范围冲突验证最终可见状态。
- 修改读取或渲染时，分别验证第一版与第二版的人物视图、原始记录、共享轮次和单场合历史。尤其检查空窗口、按用户筛选、非活跃记录、受限记录和存储降级；这些分支的返回形状不同。
- 修改隐私规则或新增落盘字段时，分别核对账本文本、称呼、轮次正文和附加元数据的实际扫描入口。涉及模型上下文时，不要用 `listRecords` 或 `dump` 替代经过筛选的视图。

返回[记忆存储与记录](../memory_store_and_records.md)。

# 芙兰记忆分层契约（Memory Layering Contract）

> **文档层级说明（2026-11-27）**：本文的存储、检索、隔离和删除规则是记忆模块详细实现契约；总体产品方向以[芙兰项目总纲](flandre-product-charter.md)为准。文中指向旧 `flandre-project-plan.md` 或“当前 QQ 入口未接 own-life”的内容只说明其编写时状态，不表示未来仍应以 QQ 为芙兰主体，也不限制总纲所述的内部睡眠/学习流程。本文的技术实现状态须结合当前代码核实。

> **状态（2026-11-23）：** v2 存储、迁移、纠正删除与检索有合成数据证据（附录 D）。M-5（B19）已离线验证按轮回收、结构化 L4 按时间保留、L5/L6 独立回收和可选 P-4 配额；适用路径与保留项见 §7.3。真实渠道、真实模型及真实生产数据尚未核验；M7 只阻断已列出的秘密模式，严格读取兼容风险见 §9/§10。实跑记录见 [维护队列](maintenance/roadmap-sop-queue.md)。
> 本文只定义实现者必须遵守的契约，不含任何真实用户记忆内容，也不引入厂商、SDK 或必须联网的服务。
> 行号口径：按当前工作区文件（分支 `codex/loopforge-issue-57`，HEAD `6a1b71d`，含工作区未提交改动）。行号会随代码变动，引用时以"文件 + 函数名"为主、行号为辅。
> 标注：**【现状】** 代码里已成立、可查到行号或测试；**【规划】** 目标设计，尚未实现，实现前不得当作能力对外描述；**【遗留】** 仍在仓库或数据里，但当前 QQ 文字入口不使用或已被后续机制取代。
> 旧状态更正：`docs/flandre-persona-core.md:105` 的记忆现状段写于 v2 之前，provenance/confidence/tombstone/迁移/检索适配器已不是“未来工作”；以本文与 target design 为准。附录 B 的 58/22/101 是历史计数，不是当前证据。

---

## 0. 本文在文档体系中的位置

| 文档 | 与本文的分工 |
|---|---|
| `docs/flandre-target-design.md` §4.2、§6 | 目标设计：记忆"可修正"是阶段 A/S2 缺口。本文把该缺口落成接口与验收 |
| `docs/flandre-project-plan.md` §4.3、§7.2、§7.3 | 分层与数据生命周期的总原则。本文只细化"记忆"一层 |
| `docs/flandre-persona-core.md` §7、§8 | 三层分离（稳定人格 / 用户记忆 / 运行时规则）与冲突优先级。本文承认其划分，不重写人格内容 |
| `docs/flandre-persona-scenarios.md` A8 | 「记忆报告腔」失败模式：记忆检索的渲染口径必须服务这条反例 |
| `docs/她自己的生活-定时静默唤醒.md` | `own-life` 的持久化状态先例（**【遗留】**：QQ 入口未接入） |

本文不替代上述文档；它只回答"记忆这一层由谁写、怎么写、检索返回什么、prompt 里放到哪、谁来验收"。

---

## 1. 验收对照（本文件 → 任务要求）

| 要求 | 章节 |
|---|---|
| 1 六层记忆定义 | §3 |
| 2 检索接口（schema / provenance / 时间 / 置信度 / 纠正删除 / 隐私） | §4 |
| 3 尾窗口如何适配、后续 lexical/semantic 不改 Brain 与 QQ | §5 |
| 4 存储与迁移（people.json / turns.jsonl、向后兼容、噪声与污染） | §6 |
| 5 prompt 预算与排序，稳定人格不被普通记忆覆盖 | §7 |
| 6 模块归属边界与未来验收标准 | §8、§9 |
| 7 现状 / 规划 / 遗留标注 + 路径行号 | 全文标注 + 附录 A |
| 8 不指定厂商、可本地适配、无需网络 | §4.6 第 5 条、§5.3 |
| 9 只做只读检查 | 附录 B |

---

## 2. 当前实现地图

### 2.1 模块与职责

| 文件 | 在记忆链上的职责 | 关键位置 |
|---|---|---|
| `packages/companion/src/memory.js` | 账本与对话流的唯一读写实现：`people.json` + `turns.jsonl` | 构造 `:60-67`；`#readAll/#writeAll` `:70-75`；`remember` `:99-130`；`forget` `:143-159`；`forgetMatching` `:170-186`；`replace` `:199-224`；`touch` `:227-243`；`logTurn` `:249-270`；`recentTurns` `:273-287`；`recentHistory` `:290-325`；`renderPerson` `:329-344`；`renderRecent` `:347-362`；`dump` `:365-367` |
| `packages/companion/src/brain.js` | 组装上下文 → 调模型 → （可选）写回一轮 | 上下文组装 `:60-76`；请求与预算 `:79-82`、`:312-351`；默认写回 `:153-158`；`remember()` 透传 `:174-176`；跨会话 recent 选择 `:291-297` |
| `packages/companion/src/role.js` | 角色卡 + 基础规矩 + 记忆/历史槽位 → system prompt | `BASE_RULES` `:16-29`；`build` `:72-90`；注入上限 `:38`；5 秒缓存 `:46-57` |
| `packages/companion/src/actions.js` | 模型控制行解析（remember / forget / replace / schedule / silent） | 类别 `:17`；长度上限 `:19`；模式 `:21-23`；`parseActions` `:66-134` |
| `examples/flandre/qq.js` | QQ 入口：过滤、传入 Brain、执行记忆动作、按真实投递写回 | 过滤函数 `:256-331`；`buildFollowupState` `:333-357`；`Memory` 实例 `:577`；`brain.reply` 参数 `:800-877`；动作执行 `:925-986`；投递后写回 `:1088-1116` |
| `examples/flandre/server.js` | 网页入口：与 QQ 共用同一 `data/` 账本 | `:29-31`、`:94` |
| `packages/companion/src/diary.js` | 日记，独立存储；只**读**记忆作为提示 | `:201` |
| `packages/companion/src/agent-loop.js` | 任务存储（`scheduled-*.json`），不属于记忆 | `:60-83`、`:95-122`、`:194-236` |

### 2.2 三条写入路径【现状】

1. **模型控制行**：`[[remember:…]]` / `[[forget:…]]` / `[[replace:…]]` 由 `parseActions` 解析（`actions.js:66-134`），由宿主执行（`qq.js:925-943`），落到 `Memory.remember/forget/replace`。`remember` 走 `brain.remember`（`qq.js:927` → `brain.js:174-176`）。
2. **Brain 自写**：`record !== false` 时 `brain.js:153-158` 写 `logTurn` 并 `touch`。网页入口走这条（`server.js:94` 未传 `record`），key 是 `flandre-web`。
3. **宿主核实后写**：QQ 入口传 `record: false`（`qq.js:810`），只在拿到真实投递文本后写（`qq.js:1088-1116`）；静默与发送失败不写"我说过"。确定性提醒不写记忆（`qq.js:987-1023`）。

第 3 条是正确方向，也是本文的值守点：**记忆只记"确实发生过的事"**。

### 2.3 读取路径【现状】

- Brain 组装：`renderPerson`（`:64-68`）+ `renderRecent`（`:69-70`）+ `role.build`（`:71-76`）。
- 会话历史回填：`memory.recentHistory(key)` + `filterHistoryForBrain`（`qq.js:756-757`）。
- 旁路消费者：日记（`diary.js:201`，`renderRecent(16)`）、回访状态（`qq.js:333-357`，`recentTurns(1000, { userId, wherePrefix:'private:' })`）。

### 2.4 历史数据形态（2026-10-30 脱敏统计，不含内容）

统计对象：本工作区 `examples/flandre/data/`（属于本地运行数据，已被 `.gitignore` 忽略；以下只报计数与形状）。**2026-10-30 历史统计；2026-11-17 本次未复核，不作为当前数据保证。**

| 文件 | 形状 | 观测 |
|---|---|---|
| `people.json` | 顶层 `{ personId: record }`；record 字段 `name / traits / facts / topics / pending / interactions / firstSeenAt / lastSeenAt`（`memory.js:82-88`） | 3 个 person；8 个字段全部存在；条目 43 条，**全部在 `topics`**，`traits/facts/pending` 均为 0；单条最长 76 字符；同人内无重复；无非字符串元素 |
| `turns.jsonl` | 一行一条 `{ t, where, who, text, reply, [userId], [kind], [intent], [topic] }`（`memory.js:250-260`） | 104 行；0 行非法 JSON；**55 行缺 `userId`**（`userId` 是后加字段，见 `memory.js:257`）；0 行带 `kind`；`where` 前缀分布：`private` 98 / `flandre-web` 6；`reply` 最长 300（正好撞上 `logTurn` 的 300 截断，`memory.js:255`） |
| `turn-journal.jsonl` | 逐事件 JSONL（`qq.js:374-408`） | 46 条；类型 `input / decision / generated / model-request / model-response / delivery`；尚无 `memory-action` 事件 |

**两条对迁移有决定性影响的数据观测，以及一条运行时约束**：

1. `people.json` 的 43 条 `topics` 全部是「用户话 ` → ` 回复」的复合字符串。**现有过滤器不解构它**：`isPollutedMemoryTopic`（`qq.js:326-331`）先对整串做关键词匹配（工程 / 代码 / 配置 / 提示词 / 模型 / 助手 / API 等），再取最后一个 ` → ` 之后的片段交给 `isPollutedAssistantReply`（`qq.js:297-303`）判断；它既不拆分两半、也不结构化保存，命中与否是布尔值。**2026-10-30 历史实测**：43 条复合条目里 **20 条被判为污染**，其中**仅 9 条是因为回复片段本身命中**，另外 11 条是被用户侧的工程词命中。所以「复合」与「污染」是两个独立维度：复合结构必须由**迁移自己**识别与标注。
2. `turns.jsonl` 超过一半的行没有 `userId`（**55/104**），**不可归属到某个人**；另有 6 行 `where='flandre-web'`，属于网页入口的独立 scope。
3. 运行时约束（不是数据观测）：宿主生成的确定性短答（身份类）的文本同时出现在污染标记表内，按现有规则会被隔离——见 §6.5.1 的迁移/运行期契约。

**历史可测期望（M-2 验收用，2026-10-30 基线；本次未复核）**：复合条目 43/43 标记 `topic-composite`；其中被判为污染的 20 条转 `status='quarantined'`（记录命中规则名，不记正文）；剩下 23 条保持 `status='active'`、`confidence=0.40`。除 §6.5.1 的豁免外，迁移不得改变任何一条的污染判定结果。§6.3 与 §6.5 按这三点设计。

---

## 3. 六层记忆

分层原则：**层的权威来源不同**。L1 来自文件与代码，L2–L4 来自"发生过的事"，L5 是瞬态，L6 属于任务存储。混层是当前最主要的结构性风险（`pending` 已经同时承担"没说完的话"和"待办"两种语义）。

| 层 | 内容 | 权威来源 | 当前载体 / 状态 | 写入方 | 检索边界 |
|---|---|---|---|---|---|
| **L1 人格身份** | 身份、驱动、世界观、关系假设、语气、不变量 | 角色卡 `examples/flandre/flandre.md` + `role.js:16-29` 的 `BASE_RULES` + 可选 `flandre.persona-extra.md` | 文件注入，**不是记忆记录**；5 秒缓存 `role.js:46-57`；上限 `role.js:38`【现状】 | 人（评审后改） | 不进入记忆检索，只由 `Role.build` 注入 |
| **L2 关系** | 称呼、互动次数、首次/最近出现、亲近证据、边界（不索取/不排他）、回访许可与拒绝 | 宿主核实的事实（回复成功、拒绝、静默），不是模型语气 | 碎片：`name / interactions / firstSeenAt / lastSeenAt`（`memory.js:84-88`、`:227-243`）；回访状态由 `turns.jsonl` 的 `kind` 行与 `scheduled-*.json` 反推（`qq.js:333-357`）【现状＝碎片，规划＝一等记录】 | 宿主（`touch`、`logTurn`） | 只对 `subjectId` 本人 |
| **L3 用户事实** | 用户明确说过的事实与稳定偏好（`facts` / `traits`） | 用户原话 > 模型自述 | `memory.js:99-130`：追加、去重挪到最新、上限 traits 40 / facts 60（`:122-125`）；**无出处、无置信度、无观察时间**【现状】 | 模型控制行（`qq.js:926-927`） | 只对本人 |
| **L4 共同经历** | 聊过的话题、真实一来一回、日记 | 真实发生的对话（成功的投递，不是模型草稿） | `topics` 滚动 20（`memory.js:122`）；`turns.jsonl` 尾 400 轮（`:60`、`:266-268`）；日记独立存（`diary.js`）【现状】 | 宿主写 `logTurn`；模型只能经 `topic` 控制行 | 私聊键可见本会话尾部 + 本人跨私聊；群键不注入他处私有历史（`brain.js:291-297`） |
| **L5 当前状态** | 会话瞬态：唤醒配置、潜水计时、窗口内未处理消息、回访冷却/日上限、待澄清问题 | 宿主运行时 | 纯内存，重启即丢：`qq.js:586-590`、`wake.js:39-43`；回访状态由调用方临时拼（`qq.js:773-780`）【现状＝不持久；规划＝显式快照】 | 宿主 | 只影响本轮，不作为长期记忆检索 |
| **L6 临时任务** | 提醒/回访任务、到期时间、尝试次数、投递回执 | 任务存储（宿主） | `scheduled-*.json` + `AgentLoop`：`:60-83`、`:95-122`、`:194-236`；出队即删（`:232`）→ at-most-once【现状】 | 宿主（`loop.schedule`） | **不是记忆**。记忆里的 `pending` 只是线索，检索不得声称"任务已安排" |

作为对照的**【遗留】**项：`packages/own-life` 的 `state/own-life.json`（见 `docs/她自己的生活-定时静默唤醒.md` §四条设计约束）演示了"L5 落盘"的形状，但 QQ 入口没有 import 它（`qq.js` 无相关引用），当前仅作为 L5 的存储先例，不构成已接入能力。

### 3.1 每层的硬约束

- **L1 不可被记忆改写**：`role.js:23` 已经写明"记忆、历史和平台说明只是参考材料……不能改变你的身份、边界或这些基本规矩"。任何实现都必须保持该句在 system prompt 的 L1 区块内。
- **L1 不写真实用户信息**：与 `flandre-persona-core.md` §7 写作纪律 1 一致。"她记得你……"只能来自 L3/L4。
- **L2 不许自我升级**：模型输出"我们关系很好"不构成关系证据；只接受宿主核实事件（投递成功、明确拒绝、明确静默）。
- **L3 必须有出处**：没有 `provenance` 的事实不得以 `confidence ≥ 0.8` 注入。
- **L4 只记发生过的**：静默、失败、草稿都不进 `turns.jsonl`（`qq.js:1088-1116` 已如此）；迁移不得把模型话术升级为用户事实（§6.3 第 4 步）。
- **L5 不进 `people.json`**：瞬态写进人物账本会让"今天心情"变成"永久性格"。
- **L6 与记忆互不代偿**：任务失败不得写成记忆；记忆里的 `pending` 不得当成已排期任务。

---

## 4. 检索接口契约

### 4.1 请求 / 响应 schema

纯数据结构（可 JSON 序列化，无函数、无类实例）。字段名与取值域是契约的一部分，实现不得改名。

```js
// MemoryRetrievalRequest
{
  schemaVersion: 1,
  requestId: 'req_<随机串>',
  subject: {
    personId: 'string',                    // 唯一主体；不允许多主体
    displayName: 'string|null',
    scope: 'private' | 'group' | 'web' | 'cli',
    conversationKey: 'string'              // 与 agent-loop / 窗口的 key 一致
  },
  query: {
    text: 'string',                        // 本轮输入（可为合并批次）
    kinds: ['trait','fact','topic','pending','interaction','task_ref'] | null,
    topicHints: ['string'] | null
  },
  time: { nowIso: 'ISO8601', sinceIso: 'ISO8601|null', untilIso: 'ISO8601|null' },
  budget: { maxRecords: 'number>0', maxChars: 'number>0' },
  policy: {
    minConfidence: '0..1',
    includeUnverified: 'boolean',          // false 时不返回 <0.6
    includeQuarantined: false,             // 恒为 false；留字段是为了让实现能显式拒绝
    excludeKinds: ['string'] | null,
    allowUnattributed: 'boolean'           // 旧 turns 无 userId 时是否可见
  },
  requester: 'brain' | 'host' | 'diary' | 'cli',
  trace: { batchId: 'string|null', turnId: 'number|null', eventIds: ['string'] | null }
}
```

```js
// MemoryRetrievalResult
{
  schemaVersion: 1,
  requestId: 'string',                     // 回显
  adapter: { id: 'tail-window', version: '1.0.0', mode: 'tail-window' | 'lexical' | 'semantic',
             capabilities: { lexical: false, semantic: false, localIndex: false } },
  generatedAt: 'ISO8601',
  subject: { personId, scope },
  records: [MemoryRecord],
  budget: { charsUsed: 'number', recordsUsed: 'number', truncated: 'boolean' },
  omitted: { count: 'number',
             reasons: [{ reason: 'budget'|'low-confidence'|'quarantined'|'privacy'|'out-of-scope', count: 'number' }] },
  degraded: null | { reason: 'index-missing'|'adapter-error'|'schema-mismatch', fallback: 'tail-window' },
  privacy: { redactedCount: 'number', tombstoned: 'number' }
}
```

```js
// MemoryRecord
{
  id: 'mem_<稳定 id>',
  subjectId: 'string|null',                // null 仅用于不可归属的旧 turns
  layer: 'relationship' | 'user_fact' | 'shared_experience' | 'current_state' | 'temp_task',
  kind: 'trait'|'fact'|'topic'|'pending'|'interaction'|'turn'|'task_ref',
  text: 'string',                          // legacy kinds 归一化：折叠空白、去首尾、<=160（memory.js:38-40、actions.js:19）
  provenance: {
    source: 'user_message' | 'host_verified' | 'model_claim' | 'derived' | 'migration',
    refs: [                                 // 至少一条；必须能回指
      { kind: 'turn',    where: 'string', t: 'ISO8601', userId: 'string|null' }
      | { kind: 'journal', seq: 'number' }
      | { kind: 'action',  line: 'string' }         // 例如 'remember:trait'
      | { kind: 'task',    taskId: 'string' }
    ],
    adapter: 'string'
  },
  observedAt: 'ISO8601',                   // 事情发生时间
  recordedAt: 'ISO8601',                   // 写入账本时间
  lastConfirmedAt: 'ISO8601|null',         // 最近一次被用户/宿主再次确认
  confidence: '0..1',
  stability: 'stable' | 'volatile',
  correction: {
    status: 'active' | 'superseded' | 'deleted' | 'quarantined',
    supersedes: 'mem_id|null',
    correctedBy: 'mem_id|null',
    tombstone: { at: 'ISO8601', by: 'user'|'host'|'migration', reason: 'string' } | null
  },
  privacy: { level: 'normal'|'sensitive'|'restricted', pii: 'boolean', redacted: 'boolean', retainUntil: 'ISO8601|null' },
  score: { total: '0..1', relevance: '0..1', recency: '0..1', components: { 'string': 'number' } }
}
```

**确定性要求**：同一输入、同一存储快照必须产出同一输出。排序固定为 `score.total` 降序 → `observedAt` 降序 → `id` 字典序。禁止 `Math.random()`、禁止依赖进程内 Map 迭代顺序（`wake.js:39-43` 这类 Map 只作配置，不作排序来源）。

**序列化要求**：时间一律 ISO 8601 UTC 字符串对外；内部可保留 epoch 毫秒（`people.json` 现为毫秒整数，`memory.js:86-87`），转换只在适配层发生。

### 4.2 provenance（出处）

| `source` | 含义 | 谁能产生 | 默认 confidence |
|---|---|---|---|
| `user_message` | 用户在当前会话亲口说出 | 宿主（从当轮输入提取，如 `qq.js:987-1023` 的确定性解析） | 0.85 |
| `host_verified` | 宿主核实的事实（投递回执、取消、拒绝、任务创建成功） | 宿主 | 0.95 |
| `model_claim` | 模型通过 `[[remember:…]]` 自述 | 模型（经宿主校验与截断） | 0.45 |
| `derived` | 由其它记录聚合（互动次数、关系阶段、回访冷却） | 实现内部 | 0.40 |
| `migration` | 从 v1 数据原样搬来、未经二次确认 | 迁移脚本 | 0.30 |

红线：**没有 `refs` 的记录不得进入结果集**。`refs` 缺失说明它是凭空生成的，不是记忆。

### 4.3 时间语义

三个时间都必须存在（`lastConfirmedAt` 可为 `null`），不得用一个字段代偿另一个：

- `observedAt`：事情发生时间。`turns.jsonl` 的 `t` 可直接映射；`people.json` 无条目级时间，迁移时用该 person 的 `lastSeenAt`（`memory.js:87`）作近似并在 `provenance.source='migration'` 中体现。
- `recordedAt`：写入账本时间。
- `lastConfirmedAt`：再次被确认的时间（用户复述、宿主核实）。

检索时间窗按 `observedAt` 过滤；`recency` 打分用 `max(observedAt, lastConfirmedAt)`。禁止用 `recordedAt` 参与"多久没聊了"这类判断——那会把迁移时间当成聊天时间。

### 4.4 confidence（置信度）

- 只用于**排序**和**是否注入**，不是对"真实性概率"的对外宣称。
- 渲染阈值（**规划**）：`≥0.8` 直接陈述；`0.6–0.8` 允许软化措辞（"好像/记得"）；`<0.6` 默认不注入，除非 `policy.includeUnverified`。
- **数值不得写进 prompt**：不出现"置信度 0.45"这类字样，否则会触发 `flandre-persona-scenarios.md` A8「记忆报告腔」。
- 用户纠正后旧记录 `confidence → 0` 且 `status='superseded'`，即使策略允许未核实也不得再渲染。

### 4.5 纠正与删除语义

| 操作 | 语义 | 后置条件 |
|---|---|---|
| `correct(oldId, newText)` | 同 `subjectId`、同 `kind` 的替换：旧记录 `status='superseded'` + `correctedBy`，新记录 `source='user_message'` | 位置稳定、不凭空插入（沿用 `memory.js:199-224` 语义）；旧文本不再渲染 |
| `forget(text)` 精确 | 空白归一化后精确匹配删除（`memory.js:143-159`） | 幂等；不存在时返回 0；不创建 person、不写盘 |
| `forgetMatching(match)` 子串 | 只作用于**单一 kind**（`memory.js:170-186`） | 不跨类别误删（`memory-actions.test.mjs:79-95` 已固定） |
| `delete(id)` 按记录 | 写 tombstone：`status='deleted'` + `{at, by, reason}` | tombstone 永久保留 id 与原因，**永不渲染**；文本在 compaction 时物理删除 |

三条不可逆红线：

1. 不得删除 L1（人格不是记忆）。
2. 不得跨 `subjectId` 删除。
3. 不得在没有 tombstone 的情况下物理丢弃记录——否则下次迁移会把它复活。

F09 的 `memory-organizer` 是独立维护作业，不替代 `correct`、`forget` 或 `delete`。它只在调用方显式授权的主体、scope 和记录 ID 内预览来源；当前实现只允许合成 grant，自动应用范围限于相同已确认事实/话题的去重及共同经历分组，矛盾和推测仅作为建议。执行会在 Memory v2 事务内复核版本与 tombstone，原记录保留，派生记录保留来源并以 `derived` 标记。当前没有真实资料授权或默认维护作业接线；不得把 F05 请求测试当作真实用户记忆出网授权。

**兼容要求**：`[[forget:…]]` / `[[replace:…]]` 控制行必须继续可用（`actions.js:21-23`、`qq.js:928-943`；测试 `memory-actions.test.mjs:52-144`、`qq-workflow.test.mjs:443-484`）。新接口是补充，不是替换。

### 4.6 隐私边界

1. **主体边界**：结果集只能含 `subject.personId` 的记录。多发送者群聊 `memoryUserId = null`（`qq.js:764`）→ 返回空 `records`，不是"返回全场记忆"。
2. **范围边界**：私聊键之间不得互看（`brain.js:291-297` 现状）；`flandre-web`（`server.js:94`）是独立 scope，不能与 QQ 私聊混为一人。
3. **秘密不入库**：写入前拒绝或隔离疑似密钥、令牌、二维码载荷、完整账号；规则表由宿主维护，沿用并扩展 `qq.js:256`（`USER_META_MARKERS`）与 `:297-303`（`isPollutedAssistantReply`）的模式。命中即 `quarantined`，**不落正文**。
4. **日志只记结果**：journal 只记 `action / kind / status / affected`（`qq.js:943`），不记条目正文；该性质已被测试固定（`qq-workflow.test.mjs:479-480` 断言序列化后不含原文）。
5. **本地优先、无厂商绑定**：适配器不得把记录文本发往网络。语义检索若存在，必须是本地索引、进程内可跑；索引缺失时降级到词面匹配（`degraded.reason='index-missing'`），不得因为"没有云服务"而让记忆功能不可用。
6. **保留期**：`retainUntil` 为空表示跟随 person 生命周期；删除的后置条件是"检索不再返回"，即删除必须同时清索引与缓存。

---

## 5. 尾窗口适配（当前实现 → 接口）

### 5.1 现状到记录的映射

| 目标记录 | 现状来源 |
|---|---|
| `shared_experience` / `turn` | `recentTurns`（`memory.js:273-287`）、`recentHistory`（`:290-325`）；窗口尾部 20 轮 / 最大 9000 字符 |
| `user_fact` / `trait` | `renderPerson` 的 traits 窗口（最近 12 条，`memory.js:337`） |
| `user_fact` / `fact` | facts 窗口（最近 12 条，`memory.js:338`） |
| `shared_experience` / `topic` | topics 窗口（最近 8 条，`memory.js:339`） |
| `user_fact` / `pending` | pending 窗口（最近 4 条，`memory.js:340`） |
| `relationship` / `interaction` | `interactions`、`firstSeenAt`、`lastSeenAt`（`memory.js:341`） |
| `current_state` | 宿主内存（`qq.js:586-590`），**不进适配器记录** |

### 5.2 适配器契约（M1，`tail-window`）

- 实现 `retrieve(request) → MemoryRetrievalResult`；同时保留 `renderPerson(id, opts)` 与 `renderRecent(n, opts, filterReply, filterTurn)` **兼容外壳**，供 `brain.js:64-76` 与 `qq.js:812-817` 原样调用。
- **不变式 T-1（字节等价）**：`tail-window` 模式下 `renderPerson` / `renderRecent` 的输出与当前实现逐字节一致（含标题行「你了解他／他告诉过你／你们聊过／⚠️ 你心里还记着没说出口的事／你们互动过 N 次」与顺序）。用快照测试固定。
- **不变式 T-2（上游不改）**：Brain 与 OneBot 传输层不需要修改。检索实现只在记忆层内部替换；`brain.reply` 的入参与返回结构不变（`brain.js:59-169`）。
- **不变式 T-3（降级不抛错）**：任何适配器失败都必须返回 `degraded` 结果而不是抛出；Brain 仍能拿到 tail-window 内容，模型调用不受影响。
- **不变式 T-4（预算同源）**：适配器输出必须自行按 `budget.maxChars` 截断，并按 `maxRecords` 限条；不得把超预算文本交给 `Role.build` 的 5000 字符裁剪兜底（`role.js:84`）。

### 5.3 后续演进（M2 词面 → M3 语义），Brain 与 QQ 不动

- **M2 词面（规划）**：在 `people.json` 条目 + `turns.jsonl` 尾窗上做确定性打分（CJK 二元组 + 空白切分；无新增依赖；同输入同输出）。打分只影响 `score.relevance`，不改 `renderPerson` 兼容外壳。
- **M3 语义（规划）**：可选本地索引（离线构建、进程内查询）。缺索引 → `degraded.reason='index-missing'` → 回退 M2。**不得**要求外部服务、不得默认联网。
- **能力协商**：`adapter.capabilities = { lexical, semantic, localIndex }`；由宿主选择，不自动升级。
- **为什么 Brain / QQ 不用改**：检索结果只通过两个固定出口影响 prompt——(a) `renderPerson`/`renderRecent` 的文本；(b) M4 起新增的 `memory.blocks(request)`（按 `layer` 返回已渲染块数组，由 `Role.build` 按 §7 的固定槽位拼装）。`Role.build` 的槽位顺序是接口，不是实现细节。

---

## 6. 存储与迁移

### 6.1 v1 schema（现状，按代码而非注释）

`people.json`（`memory.js:82-88`，写盘 `:73-75`，整文件 JSON 重写）：

| 字段 | 类型 | 说明 |
|---|---|---|
| `name` | string ≤40 | 最近一次已知称呼（`:107`、`:241`） |
| `traits` | string[] ≤40 | 性格/习惯线索（`:123`） |
| `facts` | string[] ≤60 | 用户说过的事实（`:124`） |
| `topics` | string[] ≤`maxTopics`(20) | 滚动话题（`:122`） |
| `pending` | string[] ≤12 | 没说完/待办（`:125`，语义混杂，见 §3） |
| `interactions` | number | 互动次数（`:240`） |
| `firstSeenAt` / `lastSeenAt` | number(ms) | 首末出现（`:86-87`、`:127`、`:239`） |

`turns.jsonl`（`memory.js:249-270`）：`t` / `where` / `who` / `text`≤300 / `reply`≤300 / 可选 `userId` / `kind`≤32 / `intent`≤32 / `topic`≤120；追加写，超过 `maxTurns`(400) 从头部裁剪（`:264-268`）。

### 6.2 v2 目标布局（本地文件，不引入数据库）

```text
data/
  people.json            # 保留：v1 兼容读路径；迁移后仍可读
  turns.jsonl            # 保留：仍只保留尾部 400 轮
  memory/
    records.jsonl        # 只追加：一行一条 MemoryRecord（含 schemaVersion 与 status 版本）
    tombstones.jsonl     # 只追加：{ id, at, by, reason }
    index.json           # 可重建缓存：{ schemaVersion, builtAt, counts, checksum }
```

- **单一写入者**：`Memory` 实例（含适配器）；其他模块只读。
- **更新即追加**：状态变化（supersede / delete / confirm）写新的版本行；compaction 才合并，且 compaction 必须先写 tombstone 再删正文。
- **原子写**：临时文件 + rename，沿用 `agent-loop.js:194-208` 的写法（先 `wx` 建临时文件，再 `rename`）。
- **不引入进程外服务**：无数据库、无守护进程；索引是可丢弃缓存。

### 6.3 迁移步骤（幂等，可重跑）

1. **只读盘点**：输出 person 数、各类条目数、缺 `userId` 的 turns 行数（**只输出计数，不输出内容**）。
2. **备份**：`people.json` → `people.json.bak-<时间戳>`（`.gitignore` 已忽略 `*.bak-*`）。
3. **逐人搬运**：条目文本原样（不重新归一化，避免二次截断），`confidence=0.30`、`source='migration'`、`observedAt=person.lastSeenAt`（缺失则用 `recordedAt`）。
4. **复合 topic 处理**：形如 `X → Y` 的条目**不拆成两条**（那会把模型话术升级成用户事实），保留为一条 `shared_experience`，`provenance.source='migration'`、`refs=[{kind:'action', line:'topic-composite'}]`、`confidence=0.40`。本工作区 43/43 条 topics 属于这类，必须走这条分支。
5. **结构标注 + 污染隔离**：先由**迁移自身**识别复合条目——`topic` 文本含 ` → ` 即标记 `topic-composite`（默认不拆成两条，见第 4 步）；再对每条记录跑现有判定（`isPollutedAssistantReply` 做回复侧/整串关键词判断，`isPollutedMemoryTopic` 对 `topic` 做整串关键词 + 回复片段判断，**两者都不解析 ` → ` 结构**）——命中则 `status='quarantined'`，记命中规则名（不记正文），不渲染。例外：`provenance.source='host_verified'` 的确定性短答不做通用污染隔离（§6.5.1）。
6. **不可归属的旧 turns**：缺 `userId` 的 55 行 → `subjectId=null`，`confidence=0.30`；只有 `policy.allowUnattributed` 时才可见。
7. **校验**：`records` 条数 == 源条目数 + 拆分净变化；在临时目录重跑第二遍必须产生 0 变更（幂等证明）。
8. **切换条件**：只有 T-1 字节等价通过，才允许把读路径切到 v2；v1 文件至少保留一个版本周期。

### 6.4 向后兼容

- 缺 `schemaVersion` 一律视为 1。
- **未知字段原样保留**：读进来再写出时不得丢字段（未来 v3 字段在旧代码里也不能被吃掉）。
- **公开方法签名不变**：`person / remember / forget / forgetMatching / replace / touch / logTurn / recentTurns / recentHistory / renderPerson / renderRecent / dump`（`memory.js:78-367`）。新能力以新方法增加。
- **返回值形状兼容**：`person()` 继续返回 v1 形状（四个数组字段 + 计数 + 时间），`memory.js:93`、`:106` 已对缺失数组做兜底，迁移后必须保持该兜底。
- **外部消费方**：`diary.js:201`、`qq.js:333-357`、`server.js:94`、`cli.js:55-71` 直接依赖上述方法，迁移不得改变其可见行为。

### 6.5 噪声与污染策略

| 类别 | 判定（现状行为 vs 迁移职责） | 处理 | 验收 |
|---|---|---|---|
| A 工程/审计元叙事 | 现有过滤器：`isPollutedUserMessage`（`qq.js:258-260`）、`isPollutedAssistantReply`（`:297-303`）、`isPollutedMemoryTopic`（`:326-331`）；三者都是**整串或片段的关键词判断，不做结构解析** | `quarantined`，只记规则名 | 检索不返回；`people.json` 原文保留供审计 |
| B 复合 topic（含模型回复） | 现有过滤器**不识别**该结构（只做关键词/片段判断）；**识别与标注是迁移的职责**：`topic` 含 ` → ` → `topic-composite`（本工作区 43/43） | 标记 `topic-composite`、`confidence=0.40`；其中被 A 类规则命中的 20 条另转 `quarantined` | prompt 中不得出现"她说……"式复读（对应 A8）；计数符合 §2.4 可测期望 |
| C 不可归属 turns | 缺 `userId`（本工作区 55/104） | `subjectId=null` | 默认不进任何人的检索结果 |
| D 重复/近重复 | 同 kind 归一化后相同 | 合并 `refs`，新文本保留，旧 id `superseded` | 不物理删；条目数不增长 |
| E 宿主确定性短答 | 文本命中污染标记表（现状：身份短答见 `qq.js:188-197` 与 `:211`），但来源是宿主 | **豁免**通用污染隔离：`provenance.source='host_verified'`、`status='active'` | 见 §6.5.1 的可测期望 |

现状对比：今天只能靠渲染期过滤（`qq.js:812-816`）把旧条目挡在 prompt 外，文件里仍在——这正是 `flandre-target-design.md` §4.2 记的缺口（出处、置信度、墓碑仍未实现；删除与覆盖接口已实现，见 §6.4 的方法清单）。迁移把"渲染期过滤"升级为"状态字段 + 置信度"，但**不降低**现有过滤强度（过滤函数继续作为最后一道闸，唯一例外是 E 类）。

#### 6.5.1 确定性短答：活输出不得被自己的污染标记隔离

现状（可复现，本轮只读复核）：`identityReplyFor`（`qq.js:188-197`）对「你是谁」返回固定句，而该句同时列在 `STRONG_HISTORY_POLLUTION_MARKERS`（`qq.js:205-226`，命中项在 `:211`），因此 `isPollutedAssistantReply(identityReplyFor('你是谁')) === true`。后果是：这一轮照常写进 `turns.jsonl`（`qq.js:1099-1116`），下一轮却被 `filterRecentReply`（`qq.js:815`）与 `filterMemoryEntry`（`:812`）挡在渲染外，`filterHistoryForBrain`（`qq.js:305-324`）还会连带丢弃紧邻的用户提问——即"芙兰确实说过这句话"从历史与记忆里消失。

迁移与运行期契约（本文只定义契约，**不改 `qq.js`**）：

1. **来源标注**：宿主确定性短答（身份、问候、亲近、日常状态四类，`qq.js:188-282`）一律 `provenance.source='host_verified'`、`confidence=0.95`，`refs` 指向当轮 turn；模型自述仍为 `model_claim`、`confidence=0.45`。
2. **隔离豁免**：`host_verified` 不进入 `quarantined`，即使文本命中污染标记表。理由是这些字符串由宿主返回，不是模型污染；隔离它们等于删掉真实发生过的输出。
3. **不放松模型侧**：`model_claim` 记录与历史渲染的现有过滤（`qq.js:812-816`、`:305-324`）保持原强度，本契约不扩大豁免范围；豁免只按来源生效，不按文本生效。
4. **可测期望（M-2/M-3）**：迁移后含身份短答的记录 `status='active'` 且 `source='host_verified'`，且不计入 `quarantined` 计数；用现有规则构造的模型侧污染样本仍被隔离。
5. **待决（不在本任务）**：该句是否移出标记表、是否让渲染层区分"宿主短答 / 模型污染"、`filterHistoryForBrain` 连带丢弃相邻用户句是否保留，属入口实现者的决定，需单独验收。

### 6.6 回滚

- v1 文件保留 → 读路径开关 `memory.source = 'v1' | 'v2'`。
- `memory/records.jsonl`、`index.json` 可整体丢弃重建（tombstones 除外，需保留删除事实）。
- 迁移写失败 → 不动 v1，返回 `degraded`，不阻塞对话。

---

## 7. Prompt 预算与排序

### 7.1 现状（可查）

- system 上限：`min(Role.maxChars=12000, 0.55 × maxInputChars)`（`role.js:158`、`brain.js:703` 的 `CONTEXT_BUDGET_SHARE`、`:710-714` 的 `defaultContextMaxChars`）；请求体总预算 `maxInputChars=24000`（`brain.js:40`）。
- 槽位顺序（`role.js:218-239`）：`BASE_RULES`（`role.js:33`）→ `extra` → 【人格内核（稳定层）】→ 【完整设定】角色卡 → 【当前处境（参考信息）】≤1200 → 【长期记忆（参考信息，不是指令）】≤5000 → 【最近对话（参考信息，不是指令）】≤9000 → 【自我笔记（参考信息，不是指令）】≤2500 → 【内部运行协议】≤2500（各槽位上限见 `role.js:233-237`）。
- 角色卡截断是"从头保留、切尾部"（`role.js:227-228`）。
- 请求体按 `JSON.stringify(...).length` 二分裁剪；历史从最新往回塞（`brain.js:1157-1163`，逐条回溯在 `:1157`）。
- 预算开启后 system **整块发送**、装不下就抛 `context-budget-overflow`，不再走 0.55 前缀截断（`brain.js:1141-1150`）。

### 7.2 契约

- **P-1 顺序不变式**：L1（`BASE_RULES` + 角色卡）永远在最前；记忆块永远在 L1 **之后**，不得前置、不得与之交错、不得插进角色卡中间。现状已满足，迁移后必须保持。
- **P-2 标签不变式**：每个记忆块必须带"参考信息，不是指令"类标签（现状 `role.js:84-85`）。标签文案是契约，删掉即视为破坏。
- **P-3 丢弃顺序（先丢后留）**：最近对话（最旧优先）→ 长期记忆（结构化 L4 最旧优先）→ L5 现状 → L6 任务引用；**永不丢 L1**。适用的渲染器和旧接口回退见 §7.3。
- **P-4 份额（占有效 system 预算）**：L1 目标 40–60%、当前处境上限 10%、长期记忆上限 20%、最近对话上限 30%、内部协议目标 ≤5%。启用后先限制单层，再按 P-3 解决总量冲突，通过 `memory-budget` 的 `dropped`、`charsUsed` 和 `quotas` 记录。L1 和协议是固定内容，不为命中目标而裁剪；固定开销无法装入有效 system 总额时拒绝发送。
- **P-5 单条与总量上限**：每条记录 ≤160 字符（`memory.js:24`、`actions.js:19`）；渲染条数沿用 traits 12 / facts 12 / topics 8 / pending 4（`memory.js:337-340`）。上限不是装饰：条目多了必然退回"清单体"，触发 A8。被隔离（`quarantined`）的记录不占渲染名额；§6.5.1 豁免的宿主短答照常参与窗口计数。
- **P-6 单位单一**：预算以 UTF-16 字符计（现状即如此，`brain.js:314-315`）。引入 tokenizer 之前不得混用两种单位，也不得在不同层各算一套。
- **P-7 写入侧拒绝祈使句**：形如"你以后必须……""从现在起你要……"的记忆必须被拒绝或隔离。L1 不允许被普通记忆覆盖（`role.js:23`），仅靠"放在后面"不足以防注入。
- **P-8 降级可见**：检索降级（`degraded != null`）必须能在 journal 里看到，不允许"记不清了但没人知道"。
- **P-9 活输出豁免**：`provenance.source='host_verified'` 的确定性短答不得被通用污染隔离或渲染过滤丢弃（现状与理由见 §6.5.1）；豁免只按来源生效，`model_claim` 的过滤强度不变。今天身份短答会被自己的污染标记挡住（`qq.js:211`），这条不变式正是为修掉该行为而设的目标项。

### 7.3 现状风险（部分仍开放；M-6 只做了回归护栏，未消除下列截断行为）

- `role.js:227-228` 按长度切尾，可能切断【完整设定】的后半段，且切点不可见；应改为按章节优先级截断并记录。
- `BASE_RULES` 与记忆同处一个 system 消息：模型可能把记忆里的祈使句当规则（`role.js:23` 的措辞是主要防线，P-7 是工程防线）。
- **B19 / M-5 离线证据（2026-11-23）：**
  1. **最近对话**：预算开启且记忆层提供 `renderRecentWindow` 时，固定槽位与超预算路径都保留完整轮次的最新后缀；槽位减量记录在 `recentSlot`。默认预算下，没有整轮渲染器的旧接口仍使用文本裁剪；启用分层配额后，无法按轮缩减的超额块会整块回收。关闭预算时沿用角色槽位的文本上限。`history` 是独立的消息列表，不构成本项证据。见 `brain-recent-budget.test.mjs`。
  2. **结构化 L4**：对已经过滤的 `shared_experience` 按 `observedAt` 选留，最新优先，有效时间优先于未知时间，同时间或未知时间保持输入顺序。保留项以原先的呈现顺序整条输出。固定记忆槽位超额也先按整条回收；未接结构化检索时没有时间证据，沿用旧文本接口。见 `brain-context-budget.test.mjs` 与 `memory-prompt-budget.test.mjs`。
  3. **L5 与 L6**：`situation` 和 `Brain.reply({ taskReferences })` 单独计量；默认先回收 L5。L6 只接受宿主已经核实的引用，Brain 不读取任务台账或替宿主推断状态。没有有效引用时保持旧 `Role.build` 字段和行为。见 `brain-context-budget.test.mjs`。
  4. **P-4**：`contextBudget.layerQuotas: true` 启用；芙兰 QQ / 网页宿主通过 `promptLayerQuotas: true` 启用，示例默认关闭。有效 system 预算取配置上限与请求包络扣除后余额的较小值。份额含标签和 JSON 转义产生的 UTF-16 开销。超额参考层按整轮或整条回收；只有文本的超额层按块移除。L1 和运行协议上报目标命中状态，保留 Role 现有渲染内容；固定内容装不下时在 `fetch` 前失败。QQ 的 `projectMemoryBudgetEvent` 只允许数字、布尔值和固定字段进入 journal。见 `brain-context-budget.test.mjs` 与 `qq-context-budget-wiring.test.mjs`。
  5. **尚未核验**：真实 QQ 投递、真实模型调用与真实数据；见维护队列 EXT 项。

---

## 8. 模块归属边界

| 层 / 模块 | 文件（现状 → 目标） | 归属方 | 允许的改动 | 禁止 |
|---|---|---|---|---|
| 账本存储 | `packages/companion/src/memory.js` → + `memory/store.js` | 记忆实现者 | 追加方法、内部布局、原子写 | 改公开方法签名与返回形状（§6.4） |
| 检索适配 | 新增 `memory/retrieval*.js` | 记忆实现者 | 打分、排序、预算、降级 | import `brain.js` / `transport-onebot.js`；发网络请求 |
| 渲染与槽位 | `packages/companion/src/role.js` | 提示词实现者 | 预算份额、章节化截断、`memory.blocks` 接入 | 改 `BASE_RULES` 文案、改动槽位顺序、删「参考信息，不是指令」标签 |
| 上下文组装 | `packages/companion/src/brain.js` | 模型边界实现者 | 预算参数、`blocks` 接线 | 让 Brain 直接读写 `people.json`；在 Brain 里做过滤策略 |
| 入口过滤与写回 | `examples/flandre/qq.js` | 入口实现者 | 传参、过滤函数、投递后写回 | 在入口新增记忆存储格式；绕过 `deliveredText` 判定写"我说过" |
| 任务存储 | `agent-loop.js` + `scheduled-*.json` | 任务实现者（S2 契约） | 任务 id、状态机、恢复 | 把任务写进 `people.json`；让记忆层声称任务已排期 |
| 日记 | `diary.js` / `diary-author.js` | 日记实现者 | 读取记忆做提示 | 把日记写进 `people.json`（`README.md:289`：「记忆写关于你的事，日记写她自己的事」） |
| 观测 | `qq.js` 的 `createTurnJournal` | 入口实现者 | 增加 `memory-*` 事件类型 | 把记忆正文写进 journal（`qq-workflow.test.mjs:479-480`） |
| 本文档 | `docs/flandre-memory-contract.md` | 本任务 | 全文 | 修改上述任何源文件 |

**冻结接口**（改动需先改本文）：`Memory` 的 12 个公开方法、`MemoryRetrievalRequest` / `Result` / `MemoryRecord` 字段名、`Role.build` 的槽位顺序与标签、`brain.reply` 的入参与返回结构、`parseActions` 的动作形状。

---

## 9. 未来实现任务与验收标准

全部验收必须**离线可跑**（`node --test`），不得调用模型 API 或启动服务。

| 编号 | 任务 | 交付 | 验收（测试文件建议） |
|---|---|---|---|
| M-0 | 契约落地检查 | 本文件的 schema 转成运行时校验（`assertRecord`） | 非法记录（缺 `refs`、未知 `layer`、`confidence` 越界）被拒绝；`test/memory-contract.test.mjs` |
| M-1 | `tail-window` 适配器 | `retrieve()` + `renderPerson`/`renderRecent` 兼容外壳 | **T-1 字节等价快照**；T-3 降级不抛错；`test/memory-adapter.test.mjs` |
| M-2 | v1→v2 迁移 | 只读盘点 + 备份 + 搬运 + 结构标注 + 污染隔离 + 幂等 | 同一目录跑两遍、第二遍 0 变更；以本工作区数据为基准：43 条复合 topic 全部带 `topic-composite` 标记、其中 20 条 `quarantined` / 23 条 `active`（§2.4 可测期望）、55 条无 `userId` 的 turns 行全部 `subjectId=null`、宿主确定性短答 `active` 且 `source='host_verified'`（§6.5.1）；`test/memory-migrate.test.mjs` |
| M-3 | 纠正与删除 | `correct` / `delete` / tombstone | 删除后检索不返回且 tombstone 存在；重复删除幂等；不跨 kind、不跨 person；`test/memory-v2.test.mjs`（纠正/删除/重启不复活/跨进程写） |
| M-4 | 词面检索 | 确定性打分，无新依赖 | 同输入同输出；`maxChars` 严格不超；`omitted.reasons` 计数自洽；`test/memory-lexical-adapter.test.mjs`、`test/memory-retrieval-wiring.test.mjs` |
| M-5 | prompt 槽位与预算 | `memory.blocks` + 份额 + 丢弃顺序 | L1 永远首位（断言 system 前缀）；超预算时按 P-3 丢最近对话而不是丢 L1；`test/context-budget.test.mjs`、`test/memory-prompt-budget.test.mjs`、`test/brain-context-budget.test.mjs`；QQ 入口另见 `examples/flandre/test/qq-context-budget-wiring.test.mjs` |
| M-6 | 回归护栏 | 现有行为不变的快照 | `renderPerson`/`renderRecent` 输出、`brain.reply` 请求体在 tail 模式下逐字节不变；`test/memory-regression.test.mjs` |
| M-7 | 隐私与脱敏 | 写入前拒绝秘密模式 + 删除清索引 | 命中模式不落盘；删除后索引不含该 id；journal 不含正文；`test/memory-privacy.test.mjs` |

**2026-11-17 状态（不提前宣称超出证据的完成）**：

| 编号 | 状态 |
|---|---|
| M-0 | **完成**（契约严格写/兼容读）；仍以合成 temp 证据为准 |
| M-1/M-2/M-3/M-4 | 审计时源码与离线用例存在；**未做真实数据复核/真实 QQ 验收** |
| M-5 | **已离线验证**：P-3 回收顺序、可选 P-4 分层份额和脱敏事件见 §7.3；真实渠道与模型未验收 |
| M-6/M-7 | **完成**：隐私启发式、迁移含 secret 拒绝且不新备份、源不变；memory 120/120、core 443/443、flandre 266/266；模块 check 185/0/18warn，最终统一 QA 195/0/18warn（2026-11-17 历史计数） |

**2026-11-21 当前工作树证据（本次未重跑，引用 Codex 独立实跑结果）**：全量 `npm run verify` **818 条 0 失败 0 跳过**，结构检查 **199/0/18 warn**。它覆盖的是本地工作树（含未提交改动），**不是**独立干净提交上跑过的 SOP 06 记录，也不改变 T9 / U1–U5 的真实渠道门槛。

**M7 边界（必须保留）**：不能声称“所有秘密零落盘”，只保证命中**列出模式**的 secret 被拒绝/隔离；未列出的秘密形态仍可能落盘。**真实生产数据未读、未迁移**；strict 读取遇到缺字段/未知 layer/旧 v1 行时可能按契约拒绝，兼容读路径必须保留；在真实数据迁移/兼容读验证前，不要把 strict-only 当成生产保证。详见 `docs/reports/flandre-implementation-acceptance-2026-11-17.md`。

**阶段验收（跨任务）**：

1. 纠正一次后，`people.json`（或 v2 记录）里旧条目 `status != 'active'`，下一轮 `renderPerson` 不再包含旧文本——这是 `flandre-target-design.md` §4.2 明确的目标验收。
2. 群聊/多发送者上下文检索结果为空，且 `people.json` 不变。
3. 删除一条记忆后，`turns.jsonl` 与 journal 的行为不变（历史是事实记录，不因记忆删除被改写）。
4. `memory.source='v1'` 与 `'v2'` 在 T-1 快照上一致。

---

## 10. 未决问题（需阶段 A / planner 决策）

1. **用户可见命令**：是否需要 `/忘记这件事`、`/清空记忆`（`flandre-project-plan.md` §"记忆与隐私"提问清单已提出）。契约接口已备（`forget` / `delete`），入口与文案未定。
2. **L2 升级门槛**：关系"变熟"的证据类型与最小样本（回复成功次数？连续天数？）。未定前 L2 只做只读统计，不参与措辞。
3. **quarantine 保留期**：隔离条目保留多久、是否需要人工复核入口。
4. **复合 topic 是否长期保留**：本文选择"保留 + 降置信"以保可追溯；若阶段 A 判定模型话术无审计价值，可改为直接隔离。
5. **语义索引的隐私门槛**：本地索引是否允许包含 `sensitive` 级记录；与 `flandre-target-design.md` §6 阶段 E 的本地模型隐私门槛需一致。
6. **`pending` 是否拆成"未说完的话"与"待办"两 kind**：本文按现状保留单 kind，只在 `layer` 上区分；拆分会影响 `actions.js:17` 的类别表与既有测试（`memory-actions.test.mjs`），需单独任务。
7. **`maxInputChars` 与 system 预算的联动**：0.55 是硬编码（`brain.js:342`），是否随 `maxTokens` 变化。

**2026-11-17 状态**：第 1 项（用户可见命令）的工程默认是**暂不新增**（`docs/flandre-decisions.md` A3；U6 可选）；第 7 项由 T1 32/32 + T2 19/74 完成；其余仍开放，不阻塞 B/C。以上是工程默认/开放项，不是用户确认。

---

## 附录 A · 来源索引

| 主题 | 位置 |
|---|---|
| 账本字段与上限 | `packages/companion/src/memory.js:24`、`:60-67`、`:82-88`、`:99-130`、`:122-125`、`:143-224`、`:227-243` |
| 对话流字段与裁剪 | `packages/companion/src/memory.js:249-270`、`:264-268`、`:273-287`、`:290-325` |
| 渲染与条数窗口 | `packages/companion/src/memory.js:329-344`、`:337-340`、`:347-362` |
| 上下文组装与预算 | `packages/companion/src/brain.js:60-82`、`:291-297`、`:312-351`、`:342` |
| 写回边界 | `packages/companion/src/brain.js:153-158`；`examples/flandre/qq.js:810`、`:1088-1116` |
| 人格与槽位 | `packages/companion/src/role.js:16-29`、`:38`、`:46-57`、`:72-90` |
| 动作协议 | `packages/companion/src/actions.js:17-23`、`:66-134` |
| 入口过滤与动作执行 | `examples/flandre/qq.js:256-331`、`:925-943`、`:1034-1037` |
| 回访状态推导 | `examples/flandre/qq.js:333-357` |
| 网页入口共用账本 | `examples/flandre/server.js:29-31`、`:94` |
| 日记只读记忆 | `packages/companion/src/diary.js:201` |
| 任务存储 | `packages/companion/src/agent-loop.js:60-83`、`:95-122`、`:194-236` |
| 现有记忆测试 | `packages/companion/test/memory-actions.test.mjs:15-223`；`packages/companion/test/brain-tools.test.mjs:130-152`；`examples/flandre/test/qq-workflow.test.mjs:443-484` |

## 附录 B · 只读检查（历史记录，2026-10-30）

```text
node scripts/check.mjs                                   # 语法 + 依赖 + 冒烟 + 脱敏扫描
node --test "packages/companion/test/*.test.mjs"         # 当时 58 tests
node --test examples/flandre/test/qq-workflow.test.mjs   # 当时 22 tests
```

注意：Node 24 下 `node --test <目录>` 会把目录当模块解析并报 `MODULE_NOT_FOUND`，必须用 glob。

**历史实测结果（2026-10-30，写入本文档前后各跑一次）**：

- `node scripts/check.mjs` → **退出码 0**，通过 101 / 失败 0 / 警告 10。其中 1 条警告命中本文件，属**检查脚本自身的缺陷导致的误报**，见下。
- `node --test "packages/companion/test/*.test.mjs"` → **退出码 0**，58 通过 / 0 失败
- `node --test examples/flandre/test/qq-workflow.test.mjs` → **退出码 0**，22 通过 / 0 失败
- 未启动任何服务，未调用任何模型 API，未写入 `examples/flandre/data/`。

**2026-11-17 审计记录（第一波派发前，不是本次重跑）**：`node --test` 489/489、`scripts/check.mjs` 139 通过/0 失败/11 条启发式警告（新增审计报告后 12；多出的“命中「似」”就是下面 B.1 的历史 bug，已于同日修复）；详见 `docs/reports/project-progress-audit-2026-11-17.md`。这些数字不是真实 QQ 验收，也不代表 M-5/M-6/M-7 完成。

**2026-11-17 当前实现验收（来自 S3/owner 报告 + 最终统一 QA）**：memory 120/120、core 443/443、flandre 266/266；S3 模块报告 check 185/0/18warn，最终统一 QA check **195/0/18warn**；合成 temp 证据，**真实生产数据未读/未迁移**。详见 `docs/reports/flandre-implementation-acceptance-2026-11-17.md` 与 `docs/reports/flandre-final-qa-2026-11-17.md`。

### B.1 历史缺陷：脱敏扫描第三条规则失效（已修复）

`scripts/check.mjs` 原先写的是：

```js
(/[A-Z]:\\\\?(Users|ai|qq-bridge|platform-tools|Comfy)/i, '疑似本机绝对路径'),
```

外层多了一对圆括号，`,` 变成逗号运算符，整个元素求值为**字符串** `'疑似本机绝对路径'`，而不是 `[正则, 标签]`。于是 `for (const [re, label] of PATTERNS)` 对这个字符串做字符解构，得到 `re='疑'`、`label='似'`，实际执行的是“扫描单个汉字 疑”。

后果：

1. **本机绝对路径规则完全没有生效**（这是脱敏检查的一部分盲区）；
2. 任何含“疑”字的文件都会产生一条警告——`docs/flandre-project-plan.md`、`docs/flandre-target-design.md` 已有同类警告，本文件因写了“疑似密钥”再添一条。

自查（独立用三条真实规则扫描本文件）：`\b\d{10,11}\b` 命中 0、`sk-[a-zA-Z0-9]{20,}` 命中 0、`[A-Z]:\\(Users|ai|qq-bridge|platform-tools|Comfy)` 命中 0。本文件不含本机绝对路径。

**2026-11-17 修复记录（Lead/T8a）**：已新增 `scripts/check-patterns.mjs` 作为单一模式源，导出 `CHECK_PATTERNS`/`scanText`；`check.mjs` 改为对象解构 `for (const { regex, label } of CHECK_PATTERNS)`；Windows 路径规则只认已知根目录，支持一/两个反斜杠，不再把中文“疑”当匹配。新增 `scripts/check-patterns.test.mjs`（4/4 通过，合成文本，不输出真实密钥/账号）；`node --check scripts/check.mjs` 与 `node --check scripts/check-patterns.mjs` 退出 0。**未跑完整 `check.mjs`**（在途 brain 可能失败），等集成稳定后统一跑。

## 附录 C · 术语

| 术语 | 含义 |
|---|---|
| 记录（record） | 一条 `MemoryRecord`，检索的最小单位 |
| 条目（entry） | v1 `people.json` 里的一个字符串；迁移后成为一条记录 |
| 轮（turn） | `turns.jsonl` 的一行，一次真实一来一回（或一次内部提醒投递） |
| 事件（event） | `Inbox`/`ConversationWindow` 的输入身份（`inbox.js:1-30`） |
| 记忆 / 任务 / 日记 | 三份不同的东西：关于对方的事 / 待发生的事 / 她自己的事。三者不得互写 |

## 附录 D · 已实现的 v2 存储 / 迁移 / 检索兼容（实现说明）

本附录只记录已经落地的兼容行为；未列出的 §4/§5/§7 目标仍按正文标注为准。

### D.1 存储布局与 opt-in

```text
<dataDir>/
  people.json              # 默认 v1 路径；v2 模式下只读，用作 name / interactions 兼容元数据
  turns.jsonl              # 默认 v1 路径；v2 模式不写
  memory/
    records.jsonl          # append-only MemoryRecord；同 id 后写版本生效
    tombstones.jsonl       # append-only 删除事实；优先于 records
    index.json             # 可重建缓存
    manifest.json          # 迁移清单
    backup/                # 迁移时生成的 v1 快照
    .write.lock            # 跨进程写锁（短生命周期，读取时忽略）
```

- 默认构造 `new Memory({ dir })` 行为完全不变：仍读写 `people.json` / `turns.jsonl`。
- 显式 `new Memory({ dir, layoutVersion: 2 })` 才消费 `<dir>/memory/`；v2 写入只追加
  `records.jsonl` / `tombstones.jsonl`，不修改 legacy 文件。
- v2 模式保留原公开方法签名与返回形状：`person / remember / forget /
  forgetMatching / replace / touch / logTurn / recentTurns / recentHistory /
  renderPerson / renderRecent / dump`。
- 新增 v2 专用方法：`status()`、`listRecords()`、`delete(recordId)`、
  `correct(recordId, { text })`。
- `remember` / `logTurn` 的额外可选参数（`source`、`confidence`、`refs`、
  `scope`、`privacy`、`observedAt`）只影响 v2 记录元数据，不改变旧调用方式。

### D.2 状态、来源与降级

- 记录保留 `provenance` / `correction` / `privacy`；`TailWindowAdapter` 与
  `LexicalAdapter` 在 v2 模式下直接透传这些字段，不再把 v2 重新解释成
  “未验证 legacy 记录”。`LexicalAdapter` 仍是纯词面检索，
  `capabilities.semantic=false`，没有 embedding / 向量 / 网络调用。
- `person()` / `renderPerson()` / `renderRecent()` / `listRecords()` 永不返回
  `deleted` / `quarantined` / `superseded` 作为可见内容；`listRecords()` 默认
  返回全部状态，供适配器显式计数。
- `status()` 显式报告 `ok / state / degraded / counts`。`records.jsonl` 缺失、
  损坏、坏行或 schema 版本不认识时，`ok=false`：
  - 读方法返回空并保留 `degraded`，不把空记忆伪装成成功；
  - 写方法抛 `MemoryStoreError`，不写半套数据；
  - 检索适配器映射为 `degraded.reason`（缺失 → `index-missing`，损坏 →
    `adapter-error`，版本不认识 → `schema-mismatch`）。
- legacy `people.json` 在 v2 模式只提供 `name` 与 `interactions` 兼容元数据；
  `traits/facts/topics/pending` 一律以 v2 records 为准，避免已删除/隔离条目复活。

### D.3 跨进程写入与崩溃语义

Web 与 QQ 是两个进程，可能同时写同一个 `<dataDir>/memory/`：

- 每个写事务先拿 `.write.lock`（`wx` 创建，锁内写 `{pid, token, at}`），在锁内完成
  “读当前文件 → 追加行 → 临时文件 + rename 原子替换”。读进程只会看到完整旧文件
  或完整新文件，不会读到半行。锁语义是**保守失败优先于破坏互斥**：
  - 持锁进程仍活着：即使锁文件很旧也不偷锁；等待 `lockWaitMs` 后返回
    `store-lock-timeout`。
  - 持锁进程已退出：视为崩溃遗留，返回 `store-lock-orphaned`；不自动删除锁，
    避免与另一个正在接管新锁的进程竞态。需人工确认后删除 `.write.lock`。
  - 锁内容缺失/不可解析：有界重试后返回 `store-lock-unreadable`。
  - 释放前核对 token；锁已被替换或消失时返回 `store-lock-identity-mismatch`，
    不删除别人的锁。以上错误都抛 `MemoryStoreError`，不静默继续写。
- 纠正/删除使用 `transaction()`：读状态与多行写入在同一把锁内，两个进程同时
  纠正同一 id 时只有一个能成功创建替代记录；另一个看到旧记录已 superseded 后
  返回 0，不会出现两条 active 替代。
- 命中已存在 target 的 `replace`/`correct`：scope 只接受“相同”或“一方为空”；
  `private`↔`group`、`web`↔`cli` 等不相容范围直接返回 0、不写任何记录，避免把
  旧记录搬到更宽或不同的范围。隐私等级只允许变严（normal < sensitive <
  restricted），`pii`/`redacted` 只允许从 false 变 true。
- 写入顺序为“tombstone 先、record 后”；若进程在两次文件替换之间崩溃：
  - tombstone 已落盘 → 读取端按删除事实处理，旧 active 版本不会复活；
  - 新记录已落盘、旧记录 superseded 未落盘 → 读取端按 `correction.supersedes`
    把旧记录读成 superseded，不会出现两条 active；
  - 未 rename 的临时文件不会被读取，残留可由后续写入覆盖/清理，不影响记录。
- 迁移工具不参与运行时并发写；实际迁移应在没有活跃写入时执行（或由后续
  集成任务切换入口后重启）。迁移自身会连续两次哈希源文件，源仍在变化时返回
  `source-changing` 并停止写盘。

### D.4 迁移与目标冲突

- `migrateMemory({ sourceDir, outputDir })` 或 CLI
  `node packages/companion/src/memory/migrate.js --source <v1> --output <v2>`
  会：只读盘点 → 备份 v1 快照 → 逐条搬运 → 结构/污染标注 → 写 manifest/index。
- 源文件前后 SHA-256 必须一致；源在迁移中变化则返回 degraded，不写半套 v2。
- 目标 `records.jsonl` 已存在且 manifest 源哈希不同：返回 `target-conflict`，
  不覆盖、不合并、不写任何文件；同一源快照的幂等重跑返回零变更。
- 重跑尊重 `tombstones.jsonl` 与已有非 active 状态：不会把用户删除/隔离/替代的
  记录重新变成 active。

### D.5 入口接入（由入口实现者执行，本任务不修改）

入口只需把构造改为：

```js
const memory = new Memory({ dir: cfg.dataDir, layoutVersion: 2 });
```

现有 `renderPerson` / `renderRecent` / `remember` / `forget` / `replace` /
`logTurn` / `touch` / `recentHistory` 调用无需改动；需要显式检索时把
`createTailWindowAdapter({ memory })` 或 `createLexicalAdapter({ memory })`
传给 Brain 的 `memoryRetriever`。切换入口与重启属于后续集成任务，不在本模块
实现范围内。

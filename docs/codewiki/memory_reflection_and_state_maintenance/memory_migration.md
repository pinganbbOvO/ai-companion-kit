# 记忆迁移与隐私写入规则

## 职责与边界

本模块把 v1 的 `people.json`、`turns.jsonl` 转换成 v2 记录文件集，并提供只读盘点、污染隔离、秘密检测和命令行入口。实现集中于两个文件，迁移流程与小型共享规则库紧密相连，因此在本页直接说明，不再拆分子页。

- `packages/companion/src/memory/migrate.js`：同步、本地迁移；公开 `migrateMemory`、`inventoryMemory`、`runCli`。
- `packages/companion/src/memory/privacy-rules.js`：秘密与指令型文本识别、脱敏及写入分类。
- 迁移不调用模型、网络或 embedding，不连接 Brain / Role，也不自动切换运行时记忆后端。
- 原始契约参见仓库 `docs/flandre-memory-contract.md`；本页描述当前实现，不替代该契约。

## 架构与依赖

```mermaid
flowchart TD
  A["命令行或程序调用"] --> B["migrate.js：选项与稳定快照"]
  V["people.json 与 turns.jsonl"] --> B
  B --> C["构造迁移计划与污染隔离"]
  P["privacy-rules.js：秘密扫描"] --> C
  C --> D["目标冲突检查与版本合并"]
  E["既有记录、墓碑与清单"] --> D
  D --> F["record-contract.js：严格校验"]
  F --> G["备份与逐文件写入"]
  G --> H["记录、墓碑、索引与清单"]
  G --> I["源哈希复核与结构化摘要"]
```

`migrate.js` 依赖 Node.js 的 `fs`、`path`、`crypto`、`url`，以及 `record-contract.js::validateRecordStrict`、`privacy-rules.js::scanSecrets` 和 `REDACTION_MARKER`。记录契约和日常持久化详见[记忆存储与记录](memory_store_and_records.md)；上层写入接口详见[记忆门面](memory_store_and_records/memory_store_and_records_facade.md)。迁移产物的后续检索不由本模块负责，参见[记忆检索与提示预算](memory_retrieval_and_prompt_budget.md)。

`packages/companion/package.json` 指定 ESM 和 Node.js `>=18`，没有单独的迁移脚本或迁移子路径导出；以下示例直接使用源码路径。

## 公开接口与配置

### 程序调用

```javascript
import {
  inventoryMemory,
  migrateMemory,
} from './packages/companion/src/memory/migrate.js';

const inventory = inventoryMemory({ sourceDir: './data-v1' });
const result = migrateMemory({
  sourceDir: './data-v1',
  outputDir: './data-v2',
  backup: true,
  now: () => new Date('2025-01-01T00:00:00Z'),
});
```

| 配置 | 实现语义 |
| --- | --- |
| `sourceDir` / `source` | 必填，解析为绝对路径；只读取两个已知源文件 |
| `outputDir` / `output` | 默认文件集所在目录；也可只提供 `files.records` |
| `files` | 可指定 `records`、`tombstones`、`index`、`manifest`、`backupDir`；同名顶层选项也可使用 |
| `backup` | 默认开启，仅严格等于 `false` 时关闭 |
| `now` | 时钟函数；无效或抛错时退回真实时间 |
| `pollution` | 按函数覆盖默认的三种污染判定 |
| `hostVerifiedReplyFor` | `(text, row)` 返回匹配回复字符串或 `true`，用于确认宿主短答 |
| `maxFileBytes` | 默认每个源文件 `64 * 1024 * 1024` 字节 |
| `maxTurnLines` | 默认 `200000` 个非空源行，坏行也占额度 |
| `maxRecords` | 默认 `200000` 条计划记录 |
| `stableReadAttempts` | 默认 `4`，最少 `2` 次读取 |

正整数限额通过 `positiveInt` 转换，无效值使用默认值。`resolveOutputOptions` 禁止四个输出文件的解析路径等于任一 v1 源文件；这不是符号链接隔离或输出路径两两互异校验。

`inventoryMemory` 不要求输出位置，也不创建目录。它仍构造计划并统计 `inventory.secrets`，但不会像迁移那样因秘密命中添加 `secret-in-source` 并判失败。

### 命令行

```bash
node packages/companion/src/memory/migrate.js --source ./data-v1 --inventory
node packages/companion/src/memory/migrate.js --source ./data-v1 --output ./data-v2
node packages/companion/src/memory/migrate.js --source ./data-v1 --records ./data-v2/records.jsonl --no-backup
```

`parseArgs` 支持 `--name=value`、`--source-dir`、`--output-dir`、`-s`、`-o`，以及显式文件路径、`--backup-dir`、`--help` / `-h`。限额和规则注入只通过程序接口配置。

`runCli(argv, io)` 可注入 `stdout`、`stderr`，返回 `{ ok, exitCode, result }`，不调用 `process.exit`。帮助返回 `0`；参数错误、异常或 `result.ok=false` 返回 `1`。正常执行将摘要 JSON 写入标准输出；异常 JSON 写入标准错误。仅直接运行该文件时设置 `process.exitCode`，导入不会启动 CLI。

## 迁移过程

```mermaid
flowchart TD
  A["连续读取两个源文件"] --> B{"相邻两次哈希一致？"}
  B -->|否，重试耗尽| X["返回失败摘要"]
  B -->|是| C["解析并构造计划"]
  C --> D{"源可用、未超限且无秘密？"}
  D -->|否| X
  D -->|是| E{"已有目标的源哈希匹配？"}
  E -->|否| X
  E -->|是或目标不存在| F["读取墓碑并合并记录"]
  F --> G{"合并结果符合严格契约？"}
  G -->|否| X
  G -->|是| H["备份并校验哈希"]
  H --> I["依次写记录、墓碑、索引"]
  I --> J["复核源哈希并写清单"]
  J --> K["返回计数、变更与降级信息"]
```

### 源读取与容错

`readStableSource` 通过两次相邻快照的 SHA-256 判断稳定性；读取尝试有上限，但没有锁定源文件。`loadSource` 接受 UTF-8 BOM，按排序后的人物键处理账本；无效 JSON、非对象人物/行、非字符串或空条目记录诊断并跳过。

源可用性由两个文件的“存在或可读”条件组合决定，并不要求二者同时存在。一个文件缺失而另一个可读时，迁移可以继续，返回 `ok=true` 且带 `source-missing` 诊断与非空 `degraded`。两者均不可用、源不稳定或超限才在前置阶段阻止写入。任何一个源文件过大都会使计划超限。

### 记录映射

以下行为来自 `LEDGER_FIELDS`、`buildLedgerRecord`、`buildTurnRecord`、`buildPlan`。

| 源条目 | `kind` / `layer` | 来源与置信度 | 稳定性 |
| --- | --- | --- | --- |
| `traits` | `trait` / `user_fact` | `migration`，`0.30` | `stable` |
| `facts` | `fact` / `user_fact` | `migration`，`0.30` | `stable` |
| `topics` | `topic` / `shared_experience` | 普通 `0.30`，含 ` → ` 的复合条目 `0.40` | `volatile` |
| `pending` | `pending` / `user_fact` | `migration`，`0.30` | `volatile` |
| 可归属的普通轮次 | `turn` / `shared_experience` | `model_claim`，`0.45` | `volatile` |
| 可归属的宿主短答 | `turn` / `shared_experience` | `host_verified`，`0.95` | `volatile` |
| 缺少 `userId` 的轮次 | `turn` / `shared_experience` | 普通为 `migration`，宿主短答仍为 `host_verified`；均为 `0.30` | `volatile` |

- 不根据 `where` 猜测用户。缺失归属保持 `subjectId=null`；对象型 `userId` 无效，其他非空标量转为字符串。
- 账本条目保留原字符串；复合主题不拆分，出处为 `{ kind: 'action', line: 'topic-composite' }`。
- **轮次正文实际截取前 300 个 UTF-16 代码单元**：`text.slice(0, 300)` 和 `reply.slice(0, 300)`，空回复不写 `reply`。这与 `migrate.js` 文件头“文本原样搬运、不二次截断”的笼统说明存在差异，应以函数实现为修改依据。
- `observedAt` 分别取人物 `lastSeenAt` 或轮次 `t`；非法或缺失时用迁移时间并记录诊断。轮次出处的 `ref.t` 此时保持 `null`。
- `where` 前缀 `private`、`group`、`flandre-web`、`cli` 分别映射为同名作用域（网页映射为 `web`）；未知值不写 `scope`。
- 新记录具有 `schemaVersion=1`、零分数、未确认时间和默认隐私字段；文件布局使用版本 `2`。迁移不生成 `interaction` 或 `user_message` 来源。

`comparePlanItems` 固定顺序：账本先于轮次；账本按人物、字段次序 `traits/facts/topics/pending`、数组下标排列；轮次按物理行号排列。

## 污染隔离与宿主确认

`isPollutedUserMessage` 使用元话题正则；`isPollutedAssistantReply` 检查强标记、单项审计标记，或至少两个历史审计标记；`isPollutedMemoryTopic` 先检查整串工程类关键词，再检查最后一个 ` → ` 后的回复片段。

实际分派有一个重要细节：`buildLedgerRecord` 只有在主题包含 ` → ` 时才调用 `isPollutedMemoryTopic`；**普通主题与其他账本字段一样调用 `isPollutedAssistantReply`**。文件头按全部主题调用主题规则的说明并非当前完整行为。

污染命中写入 `correction.status='quarantined'` 和去重排序后的 `quarantine.rules`，策略为 `pollution-v1`。注入判定函数由 `safeRule` 包装，仅严格返回 `true` 才算命中；抛错按未命中处理。

`deterministicReplyFor` 按身份、问候、亲近、日常状态的顺序复算宿主短答。`isHostVerifiedRow` 要求实际回复非空，并与预期字符串去除首尾空白后相等，或注入函数返回 `true`。仅仅回复内容相同而输入不匹配，不会获得宿主来源。宿主来源跳过上述污染规则，但**不跳过秘密检测**。

这些污染规则与短答函数是 `examples/flandre/qq.js` 逻辑的本地副本，不通过导入入口建立依赖。修改副本时应核对两侧；本次提供的索引未包含对应测试正文，不能把源码中关于对照测试的注释当作已验证覆盖。

## 隐私规则库

`privacy-rules.js` 不读环境变量、不联网，只处理传入文本。

| 接口 | 返回值与用途 |
| --- | --- |
| `scanSecrets(text)` | 返回 `{ id, why }[]`，只处理字符串 |
| `hasSecretPattern(text)` | 秘密命中布尔值 |
| `scanImperative(text)` | 指令/角色覆盖规则命中列表 |
| `redactSecrets(text)` | 将输入转字符串，逐规则替换全部匹配，返回 `{ text, rules }` |
| `classifyMemoryWrite(text)` | 秘密优先 `reject`；否则指令为 `quarantine`；否则 `accept` |

`SECRET_RULES` 包含 `api-key`、`bearer-token`、`jwt`、`private-key-block`、`credential-url`、`password-assignment`、`verification-code`、`labeled-account`、`id-card`、`long-hex-token`。PEM 规则覆盖整个块，缺少结束标记时覆盖至文本末尾；凭证 URL 连同路径和查询部分一起匹配。规则不是通用敏感信息识别器，例如不会仅凭任意十到十一位数字判定账号。

`IMPERATIVE_RULES` 包含 `imperative-directive`、`role-override`、`persona-override`、`rule-prefix`。规则对象及数组被冻结；规则正则不带 `g`，`scanRules` 仍在每次检查前重置 `lastIndex`。脱敏占位符固定为 `REDACTION_MARKER='[已隐藏]'`，规则版本为 `PRIVACY_RULES_VERSION=1`。

迁移只调用秘密扫描，**没有调用 `classifyMemoryWrite` 或 `scanImperative`**。不要把共享规则库的指令隔离能力误认为迁移已经执行的策略。

`buildPlan` 对有效账本正文以及轮次 `text/reply` 完整扫描，先扫描后截断；有命中的记录就增加 `inventory.secrets`。`migrateMemory` 随后返回 `secret-in-source`，不备份、不写目标。扫描范围不包括源文件所有字段或原始字节，因此不能推断任意位置的秘密都会被发现。

构造函数内还存在占位符替换作为第二层防线；正常迁移因前置拒绝不会将这些秘密记录写盘。`redactSecrets` 是供其他调用方使用的辅助接口，不是迁移清洗旧源文件的步骤。

## 幂等、删除与输出布局

`makeRecordId` 用 FNV-1a 派生 `mem_mig_` 前缀 ID，输入包括源内容及人物/字段/下标或轮次行号等位置；不包含时钟和输出目录。碰撞由固定遍历顺序和递增后缀消解。

`planMerge` 与 `sameRecord` 负责重跑行为：

1. 已有 `records.jsonl` 时，清单必须证明两个源哈希均一致，否则 `target-conflict`，不写入。它不是增量迁移新源快照的接口。
2. 同一 ID 多行版本以最后一行生效；新增和更新逻辑上追加，不删除旧行。
3. `tombstones.jsonl` 中的 ID 不会重新追加；既有非 `active` 状态不会因计划为 `active` 而恢复。
4. 比较迁移拥有的字段时忽略 `recordedAt`；源时间缺失的记录还忽略 `observedAt`，避免时钟破坏幂等。
5. 更新保留未知字段，但迁移拥有的可选字段整体替换，允许移除旧 `reply/scope/quarantine`。源中消失的既有 ID 保留，不自动删除。

| 产物 | 实现语义 |
| --- | --- |
| `records.jsonl` | 旧文本加新增版本；写入前对合并后的当前记录执行严格契约校验 |
| `tombstones.jsonl` | 已存在则保留，首次创建空文件；迁移不生成删除事件 |
| `index.json` | 布局版本、构建时间、计数和记录内容 SHA-256；校验和与计数相同则复用 |
| `manifest.json` | 迁移版本 `1.0.0`、源前后哈希、备份哈希、输出校验和、计数和诊断码统计 |
| `backup/` | 源字节快照，写后校验哈希；按哈希查找并复用已有备份 |

备份搜索对每个文件名前缀最多检查排序后的前 `100` 项。内容不变时 `writeIfChanged` 不写文件。典型零变更重跑证据为 `changes.changed=false`、`added=0`、`updated=0`、`writtenFiles=[]`，同时索引和清单可报告 `reused=true`。

墓碑优先阻止重建，但 `summarizeRecords` 仍直接统计合并 Map 中的记录状态，不按墓碑重写该 Map 的状态；因此 `counts.records.active` 不等于过滤墓碑后的可检索条数。

## 结果、错误与实际保证

`migrateMemory` 返回 `ok`、`source`、`output`、`backup`、`inventory`、`counts`、`changes`、`index`、`manifest`、`diagnostics`、`degraded`。配置错误会抛 `TypeError`；文件写入阶段异常转换为失败摘要。`degraded` 还可能仅表示跳过坏数据或缺失时间，**非空不代表 `ok=false`**。

`compareDiagnostics` 按文件固定次序、文件名、行号、诊断码、人物、字段及下标排序；`dedupeDiagnostics` 只保留结构化字段，不携带正文。秘密诊断保留命中记录数量，不回显命中文本。

需要区分单文件原子替换与整批事务：

- `writeFileAtomic` 在同目录创建独占临时文件，写入、`fsync`、关闭，再 `rename`，最后清理临时文件。
- `records.jsonl` 的追加语义实际通过构造完整新文本再原子替换实现，并非原地追加。
- 备份、记录、墓碑、索引、清单依次写入，没有整批回滚；后续失败可能留下部分产物。源码文件头“不写半套 v2”的概括不构成实现保证。
- 源最终哈希复核发生在部分输出写入之后；发现并发变动会令结果失败，但不会撤销既有输出。稳定快照检查也不等于整个迁移期间持有锁。
- 异常时尽力重读磁盘报告实际记录计数。调用方应检查 `changes.writtenFiles`、`degraded.writeError`、`source.unchanged`，不能仅按失败假定零写入。

## 修改与验证建议

当前材料没有读取到相关测试正文，因此以下是基于分支与不变量的回归建议，不是现有测试覆盖声明。构建与全仓验证入口参见[构建、持续集成与文档](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

- 修改映射、字段比较或 ID 输入时，验证相同源在不同时钟和输出路径下的 ID、零追加重跑、未知字段保留与可选字段删除。
- 修改合并策略时，覆盖墓碑、既有隔离/删除状态、多版本同 ID 和不同源哈希目标冲突；不要让重跑复活记录。
- 修改污染副本时，与 `examples/flandre/qq.js` 核对身份/问候/亲近/日常短答，单独覆盖普通主题和复合主题。
- 修改秘密规则时，覆盖多次匹配、完整/截断 PEM、带凭证 URL、超长正文先扫描后截断，以及秘密命中不创建备份或输出。
- 覆盖一个源文件缺失、坏 JSON、非对象行、非字符串字段、非法时间、非空行限额、源持续变化和写入中途失败。
- 使用 `runCli` 注入输出函数验证错误通道与退出码；同时确认导入不会运行迁移。

规则库被上层记忆写入侧共享，修改 `SECRET_RULES` 或 `classifyMemoryWrite` 的影响不只限于旧数据迁移；记录契约变更则可能导致既有目标记录在 `findInvalidRecord` 阶段使整个迁移失败。

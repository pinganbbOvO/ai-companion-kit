# 记忆存储与记录持久化

本模块说明 MemoryRecord 的运行时契约，以及 `MemoryStore` 的 v2 文件持久化实现。前者分别约束写入与读取，后者提供 JSONL 记录、删除墓碑、跨进程写事务和可重建索引；不负责记忆语义或入口逻辑。

## 职责与边界

| 组件 | 职责 | 主要接口 |
|---|---|---|
| `packages/companion/src/memory/record-contract.js` | 校验完整写入记录、历史读取记录和 tombstone | `validateRecordStrict`、`validateStoredRecord`、`assertRecord`、`validateTombstone` |
| `packages/companion/src/memory/store.js` | 对目录中的 JSONL 数据做读取、追加、删除优先级处理和索引刷新 | `MemoryStore.read`、`transaction`、`appendBatch`、`appendRecord`、`appendTombstone`、`readIndex` |

存储布局为 `records.jsonl`、`tombstones.jsonl`、可选缓存 `index.json`，以及本模块只读或忽略的 `manifest.json`。布局版本为 `STORE_LAYOUT_VERSION = 2`，记录 schema 版本常量为 `STORE_RECORD_SCHEMA_VERSION = 1`。契约背景由 `docs/flandre-memory-contract.md` 定义；本页描述实现行为，不替代该契约。

```mermaid
flowchart LR
  Caller["调用方"] --> Contract["record-contract.js 校验"]
  Contract --> Store["MemoryStore"]
  Store --> Records["records.jsonl 追加记录"]
  Store --> Tombstones["tombstones.jsonl 删除事实"]
  Store -.-> Index["index.json 可重建缓存"]
  Manifest["manifest.json"] -.-> Store
```

## 记录契约

### 严格写入与兼容读取

`validateRecordStrict` 用于写入/迁移边界，要求记录是普通对象且包含合法 `id`、`subjectId`、`layer`、`kind`、`text`、`provenance`、`correction`、`stability`、`confidence`、`privacy`、`observedAt` 和 `recordedAt`。它校验 layer、kind、source、status、stability、privacy 等枚举，confidence 在 0 到 1 之间，时间戳可由 `Date.parse` 解析，并要求 provenance 至少含一个 ref，且 refs 的 kind 有效。

`assertRecord` 在严格校验失败时抛出 `RecordContractError`，带有 `code` 和 `field`；成功时返回原记录，不做规范化或字段裁剪。`MemoryStore.#appendBatchLocked` 使用严格校验，拒绝时转成 `MemoryStoreError`，错误码 `invalid-record`。

读取端 `validateStoredRecord` 共享通用检查并校验已提供的可选字段，但对历史数据允许部分字段缺失。未知 schema 会报告 `unsupported-schema`；缺少 `schemaVersion` 按 1 处理。未知字段保留。某些无效字段（如未知 layer、confidence 越界、无效时间戳）仍会令该记录在读取中被拒绝。

`validateTombstone` 默认读取模式只要求对象及非空 `id`；严格模式另外检查可选的 `at` 时间戳、`by`（`user`、`host`、`migration`）和 `reason` 类型。写入使用严格模式，读入则兼容旧墓碑。

### 枚举与诊断

记录契约导出 `RECORD_LAYERS`、`RECORD_KINDS`、`RECORD_SOURCES`、`RECORD_STATUSES`、`RECORD_STABILITIES`、`RECORD_PRIVACY_LEVELS`、`RECORD_REF_KINDS` 和 `RECORD_SCOPES`。校验失败以 `{ code, field }` 形式表示；存储读取会把这些 code 作为诊断项记录，不暴露记录正文作为诊断内容。

## MemoryStore 读写行为

### 读取快照

`read()` 同步返回快照，不因文件读取或内容损坏抛给调用方（构造参数错误除外）。返回值包含 `ok`、`state`、`degraded`、`records`、`byId`、`tombstones`、`tombstoneIds`、`firstSeq`、`lastSeq`、`counts`、`checksum` 和 `diagnostics`。

- `records.jsonl` 每个非空行解析为 JSON 对象；坏 JSON 行和非对象行产生 `invalid-line` / `invalid-record` 诊断，并导致 `corrupt`。
- 读取不到记录文件时状态为 `missing` 或 `unreadable`，并给出 `{ fallback: 'v1' }` 降级信息。
- 遇到 schema 不支持时，在原状态为 ready 的情况下变为 `schema-mismatch`；其他契约错误令状态变为 `corrupt`。未知 schema 的行不进入 `byId`。
- 对同一 `id`，后写的合法记录覆盖当前值；`firstSeq` / `lastSeq` 记录该 ID 首次和末次合法出现的序号，结果列表依首次出现顺序排序。
- tombstone 是删除事实：应用到相同 id 的当前记录时，将返回记录的 `correction.status` 覆盖为 `deleted`，并补出 tombstone 元数据。墓碑优先于仍存在的 active 记录。
- 更正恢复逻辑检查记录 `correction.supersedes`：若它指向当前为 active 的旧记录，则读取视图将旧记录改为 `superseded` 并设置 `correctedBy`。即使新记录后来被删除，旧记录也不会因此复活。

`checksum` 是原始 `records.jsonl` 文本的 SHA-256，不是排序后快照的摘要。`counts` 包含记录数、行数、状态计数、tombstone 数及按 kind、layer、source 分类的计数。

### 追加与事务

`appendBatch({ records, tombstones })` 通过 `transaction` 取得跨进程 `.write.lock`，锁内先完整校验批次，再写文件。先追加 tombstones，再追加 records；每个文件通过临时文件、`fsync` 和 rename 替换，追加时保留既有文本并修复末尾换行。空批次返回 `{ records: 0, tombstones: 0, bytes: 0 }`。非空批次返回追加条数和字节数。`appendRecord`、`appendTombstone` 是单项便捷接口。

`transaction(fn)` 将 `{ read, appendBatch }` 传给回调；事务内的 `appendBatch` 不会再次加锁，因此可在同一锁保护下读取状态并根据该快照执行多行更新。事务结束时尽力刷新索引，然后释放锁。调用方需注意：索引刷新是 best-effort，索引失败不会使记录写入失败；锁获取、释放或记录文件写入失败会抛 `MemoryStoreError`。

锁文件内容包含 PID、随机 token 和时间。活进程持锁时最多等待 `lockWaitMs`（默认 5000ms），超时错误码为 `store-lock-timeout`；发现已退出进程留下的锁则报 `store-lock-orphaned`，实现不自动删除该锁。不可读锁超时报告 `store-lock-unreadable`。释放时核对 token，避免删除其他进程的锁；身份或释放异常也会抛错。相关错误码还包括 `store-lock-failed`、`store-lock-identity-mismatch`、`store-lock-release-failed`、`store-read-failed`、`invalid-record` 和 `invalid-tombstone`。

```mermaid
sequenceDiagram
  participant C as 调用方
  participant M as MemoryStore
  participant L as 写锁
  participant T as tombstones.jsonl
  participant R as records.jsonl
  participant I as index.json
  C->>M: transaction 或 appendBatch
  M->>L: 创建并持有 .write.lock
  M->>M: 锁内读取并严格校验批次
  M->>T: 先原子追加墓碑（若有）
  M->>R: 再原子追加记录（若有）
  M->>I: 尝试刷新可重建索引
  M->>L: 核对 token 后释放
  M-->>C: 返回结果或抛出 MemoryStoreError
```

### 索引

`index.json` 存储 `schemaVersion`（布局版本）、`builtAt`、`counts` 和记录文件 checksum。只有 `read()` 返回 ready 时才写索引；写入异常被忽略。`readIndex()` 仅尝试解析并返回普通对象，缺失、损坏或非对象时返回 `null`。索引不是记录真相来源，可从 JSONL 重建。

## 组件交互与系统关系

```mermaid
flowchart TB
  Write["写入请求"] --> Strict["validateRecordStrict / validateTombstone strict"]
  Strict --> Batch["MemoryStore.appendBatch"]
  Batch --> Lock["跨进程锁与锁内事务"]
  Lock --> Disk["JSONL 文件原子替换"]
  Disk --> Rebuild["read() 重建快照与诊断"]
  Rebuild --> Index["best-effort index.json"]
  Read["读取请求"] --> ReadStore["MemoryStore.read"]
  ReadStore --> Stored["validateStoredRecord / tombstone 兼容校验"]
  Stored --> View["按 ID 合并、应用删除与更正规则"]
  View --> Caller["快照、状态、计数和诊断"]
```

本层直接依赖 Node.js `node:fs`、`node:path` 和 `node:crypto`，不依赖数据库、网络或进程内唯一缓存。上层门面 `memory.js` 的 `cloneRecord` 见[记忆存储与记录门面](memory_store_and_records_facade.md)；记忆检索适配器与提示预算见[记忆检索与提示预算](../memory_retrieval_and_prompt_budget.md)。迁移工具可能读取或写入相关布局，见[记忆迁移](../memory_migration.md)。这些链接页面分别描述其自身职责，不在此重复其实现。

学习数据管线是独立的另一套来源账本与快照：`LearningDatasetProvider` 从 `SourceLedger` materialize 来源，并发布到 `LearningSnapshotStore`；它不是此处 `MemoryStore` 的接口或文件格式，参见[学习数据集与快照](../learning_dataset_and_snapshots.md)及[学习来源账本](../learning_source_ledger.md)。

## 变更影响与开发注意事项

- 修改契约枚举或必填字段会影响 `MemoryStore.#appendBatchLocked` 的所有写入者，也可能改变旧文件在 `read()` 中的接受情况；同步检查记录构造、迁移路径及相关契约文档。
- 修改 tombstone 优先级、版本覆盖或 supersedes 恢复逻辑会影响删除与更正的读取视图，不能只调整写入方法。
- 调整锁、追加顺序或原子写入实现会改变跨进程互斥及崩溃窗口；保留“先校验、后写”“墓碑先于记录”的次序约束。
- 若改变索引字段或布局版本，需评估所有 `readIndex()` 消费方；不能将索引当作权威记录源。
- 错误处理应区分读取降级（结构化 `state` / `diagnostics`）和写入失败（抛出 `MemoryStoreError`），不要吞掉写失败并报告成功。

仓库根目录 `package.json` 将 `test` 指向 `node scripts/verify.mjs`、`check` 指向 `node scripts/check.mjs`，运行时要求 Node.js `>=18`。实现文件对应测试未在本页提供的核心代码清单中列出，因此这里不声称某个具体测试覆盖了上述行为；变更时使用仓库验证入口并检查 `packages/companion` 中相关记忆测试。

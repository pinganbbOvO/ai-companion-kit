# 记忆存储与记录契约

本模块保存按人物标识组织的账本，以及独立的共享对话流。`Memory` 提供兼容接口和面向提示词的视图；`MemoryStore` 维护 v2 文件；记录契约在读取和写入边界执行不同强度的结构校验。检索排名和提示词预算不由存储层决定。

## 架构与入口

```mermaid
flowchart TD
    A["对话循环与上下文调用方"] --> B["Memory：人物账本与对话视图"]
    B -->|默认布局| C["people.json 与 turns.jsonl"]
    B -->|显式选择布局 2| D["MemoryStore：读取快照与追加写入"]
    B -->|写入内容分类| P["隐私规则"]
    D --> E["记录与墓碑契约"]
    D --> F["records.jsonl 与 tombstones.jsonl"]
    D --> G["index.json：可重建缓存"]
    B -->|原始记录| H["检索适配器"]
```

`packages/companion/package.json` 声明 Node.js `>=18`、ES 模块及 `ai-companion/memory` 导出，对应 `packages/companion/src/memory.js`。该入口导出 `Memory` 并重新导出记录版本常量、错误类和记录校验函数；`memory/store.js` 是内部实现，不是声明的包子路径。`new Memory({ dir })` 默认使用 v1；`new Memory({ dir, layoutVersion: 2, now })` 在 `<dir>/memory/` 下读取 v2，`now` 可注入毫秒时钟。布局版本 2 与记录的 `schemaVersion: 1` 是两个不同概念。构造 v2 实例不会创建 `records.jsonl` 或自动迁移数据。

## 子模块

- [记忆接口与兼容视图](memory_store_and_records/memory_store_and_records_facade.md)：说明 `Memory` 如何在两个布局之间分派调用、聚合人物账本，以及为对话恢复和提示词提供视图。
- [文件持久化与记录契约](memory_store_and_records/memory_store_and_records_persistence.md)：说明 `MemoryStore` 的快照重建、写锁和批量提交，以及记录和墓碑在读写边界的校验差异。

## 接口与关键边界

| 入口 | 行为 |
| --- | --- |
| `person`、`remember`、`touch` | 返回或更新按人物标识聚合的账本；`touch` 增加互动计数。在 v2 中，传入新的有效称呼也可能让 `person` 写入一条不计次数的互动记录。 |
| `forget`、`forgetMatching`、`replace` | 按精确文本删除、按子串删除或按精确文本替换。匹配目标折叠空白但不截断；新账本文本折叠空白、去首尾并截至 160 个代码单元。v2 删除或替换时，建议使用单数 `kind`：公共类别校验接受部分复数别名，但内部 v2 匹配直接比较传入的 `kind`。 |
| `delete`、`correct` | v2 专用的按记录标识删除或纠正；通常返回 `1` 表示修改、`0` 表示无变更。`delete` 可传 `subjectId` 来校验归属；v1 调用抛 `unsupported-layout`。 |
| `logTurn`、`recentTurns`、`recentHistory` | 记录和读取共享对话；`recentTurns` 支持地点前缀、排除前缀、时间窗和人物过滤，`recentHistory` 按会话恢复消息并按条数和字符数裁剪。v1 在写入时修剪对话文件，默认 `maxTurns` 为 400；v2 不使用该设置裁剪日志。 |
| `renderPerson`、`renderRecent`、`renderRecentWindow` | 生成文本视图；`renderRecentWindow` 只取一次行集合，后续可按完整轮次渲染最新后缀，不会重新读盘。 |
| `status`、`listRecords`、`dump` | `status` 提供布局和健康信息；v2 的 `listRecords` 默认包含非活跃记录，可按主体或类别过滤；`dump` 还包含原始记录，不适合作为直接注入提示词的文本。 |

v2 人物账本只展示活跃、非受限、未标记为已脱敏且非空的条目；按文本去重，纠正创建新标识时沿用原条目的位置。人物兼容元数据可从 `people.json` 读取称呼、互动基数和启用条件下的首末时间，但不会读取旧文件的账本文本，也不会从 `turns.jsonl` 恢复对话。`listRecords` 不等同于渲染视图：`includeInactive: false` 只筛状态，不筛隐私级别。`cloneRecord` 复制已知的嵌套结构，例如出处引用、纠正墓碑、隐私对象、评分分量和隔离规则数组，但不是通用深拷贝。

`Memory.remember` 拒绝命中秘密规则的账本文本；对命中祈使规则的文本，v1 拒绝，v2 一般写入隔离状态。`host_verified` 仅豁免该隔离分支，不豁免秘密拒绝，也不会恢复已隔离记录。`replace` 和 `correct` 拒绝两类命中；`logTurn` 对完整的规范化消息和回复先扫描，再决定将非空字段整体替换为占位符，或截至 300 个代码单元。占位符可出现在对话视图中：`redactions` 元数据与 `privacy.redacted` 是不同字段。相关规则见[记忆迁移与隐私规则](memory_migration.md)。

## 持久化、校验与故障语义

`packages/companion/src/memory/store.js::MemoryStore.read` 从日志重建快照：同一标识最后一个有效版本胜出，墓碑覆盖记录状态，然后通过 `correction.supersedes` 抑制仍活跃的旧记录；即使替代记录已被删除，旧记录也不会因此恢复。快照包含序号、计数、诊断和记录日志的 SHA-256 校验和。`index.json` 只在健康快照上尽力刷新，不作为读路径的数据来源；`manifest.json` 由迁移工具维护，不参与快照重建。

```mermaid
sequenceDiagram
    participant M as 人物记忆接口
    participant S as 文件存储
    participant F as 日志文件
    M->>S: 删除或纠正：进入 transaction
    S->>S: 获取写锁并读取当前快照
    M->>S: 提交 appendBatch
    S->>S: 校验并序列化整批数据
    opt 有墓碑
        S->>F: 先替换墓碑日志
    end
    opt 有记录
        S->>F: 再替换记录日志
    end
    S->>S: 尽力更新索引并释放写锁
```

日志是逻辑追加，物理实现是读旧文件、追加内容后通过临时文件 `fsync` 与 `rename` 逐文件替换；不存在两份日志一起提交的保证。墓碑优先是删除恢复的关键。删除是逻辑删除，不擦除历史正文。事务回调必须同步，锁内应使用 `tx.appendBatch`，不要调用会再次加锁的公开写入方法。`.write.lock` 的活进程超时、孤儿锁和不可读锁分别返回 `store-lock-timeout`、`store-lock-orphaned`、`store-lock-unreadable`；孤儿锁不会自动移除。

`packages/companion/src/memory/record-contract.js::assertRecord` 在严格校验成功时原样返回记录，失败抛带 `code` 和 `field` 的 `RecordContractError`；存储批写则使用 `validateRecordStrict`，将校验失败报告为 `MemoryStoreError`（`invalid-record` 或 `invalid-tombstone`）。读取接受部分字段缺失的历史记录，但仍要求非空标识、已知纠正状态及非空出处引用数组；严格写入另校验主体类型、层、类别、来源、引用类型、置信度、隐私级别和必需时间。两种模式都不重写未知字段。`validateTombstone` 默认只要求对象及非空 `id`，严格模式额外校验提供的 `at`、`by`、`reason`。

`records.jsonl` 缺失、不可读、损坏或包含不支持的记录版本时，底层快照仍可带部分结果，但必须检查 `ok`。`Memory` 的 v2 读取返回空结果（如 `person` 返回 `null`），需要健康快照的写操作拒绝继续；`degraded.fallback: 'v1'` 不表示自动回退。注意当前实现中，墓碑文件缺失被允许；非 `ENOENT` 的墓碑读取错误也只进入诊断，不单独使快照降级，而坏墓碑行会使原本健康的快照变为 `corrupt`。直接调用底层追加接口不会执行 `Memory` 的健康检查或文本隐私分类。

## 修改影响与验证重点

- 调整记录字段或枚举时，同步检查运行时记录构造、迁移、检索和维护写入；对严格写入拒绝与历史读取兼容分别验证。参见[记忆迁移](memory_migration.md)和[记忆检索与提示词预算](memory_retrieval_and_prompt_budget.md)。
- 调整纠正时，覆盖新标识继承原位置、替代记录被删除后不复活，以及合并目标时保留其出处、只收紧隐私、拒绝不兼容的非空范围。维护派生记录的调用链参见[记忆整理](state_and_maintenance/state_and_maintenance_memory_organization.md)。
- 调整共享对话流时，验证主体和地点筛选、先扫描后截断、完整轮次的预算裁剪，以及 v2 缺失或损坏时不读取旧对话文本。消费端参见[模型、人设与提示词预算](../conversation_processing_and_delivery/model_persona_and_prompt_budget.md)。
- 学习数据的来源授权、数据集提供与快照生命周期不由 `MemoryStore` 管理。修改共用记录契约或维护入口时，分别核对[学习来源账本](learning_source_ledger.md)与[学习数据集和快照](learning_dataset_and_snapshots.md)的边界，不要把学习快照当作记忆日志索引。

# 学习数据集与快照

本模块把受授权的来源账本材料整理为可预览、可追溯的数据集快照，并将快照持久化到文件系统。它只产出数据集快照，不执行模型训练；核心边界由 `LearningDatasetProvider`、`SourceLedger` 和 `LearningSnapshotStore` 构成。

## 职责与边界

- `packages/companion/src/learning/dataset-provider.js`：协调账本读取、数据集预览/构建和快照保存，并通过来源快照状态执行失效判定。
- `packages/companion/src/learning/source-ledger.js`：提供授权与边界限定的材料登记、物化和来源快照有效性查询；其详细接口见[学习来源账本](learning_source_ledger.md)。
- `packages/companion/src/learning/snapshot-store.js`：负责学习数据集快照 JSON 文件的发布、读取和失效标记。
- `packages/companion/src/maintenance/learning-dataset.js`：实现 `previewLearningDataset`、`buildLearningDatasetSnapshot` 等变换与汇总；维护作业侧的整体关系见[状态与维护](state_and_maintenance.md)。

本模块不负责对话记忆检索或记忆记录格式；相关实现见[记忆存储与记录](memory_store_and_records.md)。

## 组件与依赖

```mermaid
flowchart LR
  Job["job: query、grant、options"] --> Provider["LearningDatasetProvider"]
  Provider --> Ledger["SourceLedger"]
  Provider --> Transform["previewLearningDataset / buildLearningDatasetSnapshot"]
  Provider --> Store["LearningSnapshotStore"]
  Ledger --> SourceFile["source-ledger.json"]
  Store --> SnapshotFile["{snapshotId}.json"]
  Store --> MarkerFile["{snapshotId}.invalidated 失效标记"]
  Maint["maintenance/learning-dataset.js"] --> Transform
```

依赖方向由 provider 注入的 `ledger` 与 `store` 端口确定，而非 provider 自行创建后端。构造函数要求账本具有 `materialize`、`readSnapshot`，存储具有 `publish`、`read`；缺失时同步抛出 `TypeError`。`LearningSnapshotStore` 要求非空 `directory` 字符串，`onPersist` 若提供必须是函数。

## 输入与数据流

`loadDatasetInput(job)` 首先要求 `job.query` 与 `job.grant`。调用账本 `materialize` 时，查询参数合并 `profile: job.profile ?? job.query.profile`，授权对象单独传入。之后把每条材料映射成变换记录：`id`、`text`、`kind`、`status`、最终 profile、包含 `source` 和 `refs` 的 provenance，以及 `sourceEventId`、`sourceVersion`。变换选项继承 `job.options`，并设置 profile 和 `transformationVersion`（缺省为字符串 `1`）。返回值包括记录、选项、预览，以及 `{ sourceSnapshotId, parameters }` 来源 lineage。

```mermaid
sequenceDiagram
  participant Caller as 调用方
  participant Provider as LearningDatasetProvider
  participant Ledger as SourceLedger
  participant Transform as 数据集变换
  participant Store as LearningSnapshotStore
  Caller->>Provider: loadDatasetInput(job)
  Provider->>Ledger: materialize(query, grant)
  Ledger-->>Provider: snapshotId、parameters、records
  Provider->>Transform: previewLearningDataset(records, options)
  Transform-->>Provider: preview
  Provider-->>Caller: records、options、preview、lineage
  Caller->>Provider: publish(job)
  Provider->>Transform: buildLearningDatasetSnapshot(records, options)
  Transform-->>Provider: snapshot
  Provider->>Store: publish(snapshot + lineage)
  Store-->>Provider: snapshotId、path
  Provider-->>Caller: 保存结果、preview、outcome、modelTraining
```

预览本身不写快照；变换策略、排除原因与 manifest 字段应以 `packages/companion/src/maintenance/learning-dataset.js` 为准。构建出的快照包含 `mode: 'snapshot'`、样本与 manifest。provider 把来源 lineage 附加到快照后交由 store 保存，并返回 `outcome: 'dataset-snapshot-only'`、`modelTraining: 'not-run'` 和预览。`createdAt` 来自 job。

## 快照持久化与错误处理

`LearningSnapshotStore.publish` 只接受 `mode === 'snapshot'` 且带 `snapshotId` 的对象，否则抛出 `TypeError`。目标为 `<directory>/<snapshotId>.json`；先递归创建目录，再以 `wx` 和 `0o600` 创建同目录随机临时文件，写入 JSON、同步并关闭文件，可选调用 `onPersist(snapshot, { temp, target })`，再进入 `withSnapshotTarget` 队列提交。异常路径会关闭句柄、尽力删除临时文件，然后原样抛出错误。文件操作错误（如读取不存在快照的 `ENOENT`）由 Node 文件系统 API 传播。

`publish` 在创建目录后先调用 `read(snapshotId)`；仅将 `ENOENT` 视为不存在，其他错误继续传播。已有快照失效时跳过写入，仍返回 `{ snapshotId, path }`，不会通过重新发布恢复有效状态。实际写入由 `#persist` 完成，临时路径为 `${target}.${randomUUID()}.tmp`。

`withSnapshotTarget` 在同一进程内按快照 JSON 的绝对路径排队，Windows 上对键转为小写。同一路径下，`read` 的 JSON 读取及标记检查、快照 JSON 的提交、失效标记的 `rename` 共用队列。临时文件准备和 `onPersist` 在队列外执行，队列也不提供跨进程互斥。

快照 JSON 在队列内、`rename` 前再次检查失效标记。若标记已提交，`#persist` 删除本次临时文件并跳过替换。此时 `publish` 仍返回 `{ snapshotId, path }`，该返回值不表示文件已更新。若发布先完成提交，之后提交的标记仍会使后续读取只返回失效元数据。

`read(snapshotId)` 解析对应 JSON；若其中状态为 `invalidated`，或 `lstat` 检测到 `<snapshotId>.invalidated`，只返回 `mode`、`profile`、`snapshotId`、`manifest`、`lineage` 和 `status: 'invalidated'`，不返回样本。标记检查仅忽略 `ENOENT`。`invalidate(snapshotId)` 先读取快照，尚未失效时通过同一 `#persist` 流程写入独立标记文件，内容为 `{ snapshotId, status: 'invalidated' }`；已失效时不写入，始终返回该状态对象。原 JSON 不被擦除或重写，因此读取裁剪不等于磁盘样本文本清理。测试证明 `onPersist` 失败时原文件保持不变、临时文件被清理。

## 来源失效流程

`LearningDatasetProvider.read(snapshotId, grant)` 先读取学习快照，再调用账本 `readSnapshot(snapshot.lineage.sourceSnapshotId, grant)`；即使学习快照已失效，也先执行账本查询。来源快照缺失时抛出消息为 `source snapshot unavailable`、`code: 'source-snapshot-unavailable'` 的错误，不写失效标记。学习快照已失效时只返回上述元数据；否则来源为 `active` 时返回完整快照，来源非 active 时先调用 `store.invalidate`，再返回失效元数据。账本读取可能因授权或存储错误失败，此时错误向调用方传播。

`LearningDatasetProvider.invalidate(snapshotId, grant)` 委托 `this.read`，仅返回 `{ snapshotId, status }`，其中 status 为 `invalidated` 或 `active`；它不会强制使来源仍有效的快照失效。自定义 store 在来源非 active 的路径上还须实现 `invalidate`，但构造函数不检查此方法。

```mermaid
flowchart TD
  Start["read(snapshotId, grant)，invalidate 委托此入口"] --> Read["store.read(snapshotId)"]
  Read --> Check["ledger.readSnapshot(lineage.sourceSnapshotId, grant)"]
  Check --> Missing{"来源快照缺失？"}
  Missing -->|是| Error["抛出 source-snapshot-unavailable"]
  Missing -->|否| Invalid{"学习快照已失效？"}
  Invalid -->|是| Done["返回失效元数据，不含样本"]
  Invalid -->|否| Active{"来源状态为 active？"}
  Active -->|是| Keep["返回完整快照，不写文件"]
  Active -->|否| Mark["store.invalidate(snapshotId)"]
  Mark --> Done
```

## 关键不变量与变更影响

1. 数据集输入必须通过 `SourceLedger.materialize`，且需提供 grant；绕过该入口会破坏此模块现有的授权/来源快照集成边界。
2. 学习快照携带 `lineage.sourceSnapshotId`，失效判定依赖该字段与 ledger 的 `readSnapshot` 接口。修改 lineage 形状需同步修改 provider、来源账本集成及 `learning-dataset-flow` 测试。
3. `snapshotId` 由维护端构建函数决定；存储使用它作为文件名。调整变换输入或 ID 计算会影响内容寻址、重建识别及历史文件定位。
4. 发布端口接受快照并返回存储结果；provider 在该结果上追加预览和固定 outcome 标记。此标记不代表训练发生。
5. `SourceLedger` 将来源快照 lineage 与所选材料关联，而学习快照文件存储样本；两者生命周期并非同一文件。查看[学习来源账本](learning_source_ledger.md)了解账本持久化和授权边界。

## 测试与验证

`packages/companion/test/learning-dataset-flow.test.mjs` 展示材料经预览后形成 profile-scoped 持久快照、重复发布具有相同 ID、重开 store/ledger 后可读取、来源墓碑使快照失效、不同 profile/subject 隔离，以及 `onPersist` 失败时不破坏已发布内容。它也验证构造端口不完整时的拒绝与来源仍 active 时保持 active。

`packages/companion/test/maintenance-learning-dataset.test.mjs` 覆盖预览排除记录不泄露其文本、输入不被修改、确定性快照和 profile 区分、digest/manifest 标记以及汇总条目校验。相关入口为 `packages/companion/package.json` 中的测试脚本；完整运行方式以该 manifest 为准。

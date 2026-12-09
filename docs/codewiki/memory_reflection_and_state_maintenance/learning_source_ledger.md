# 学习来源账本

`SourceLedger` 将宿主提供的学习材料登记为带来源、版本和授权边界的事件。它按用途提供当前有效的材料视图，并记录快照引用了哪些事件，以便在更正、排除或删除时追踪影响。它不采集消息、不清洗文本、不调用模型，也不执行训练。核心实现和错误类型 `SourceLedgerError` 均位于 `packages/companion/src/learning/source-ledger.js`。

## 组件关系

```mermaid
flowchart LR
    A["可信宿主：提供材料、授权与存储目录"] -->|登记、更正或撤回| B["SourceLedger：校验、查询与失效传播"]
    B -->|读写事件与快照血缘| C["本地来源账本"]
    D["LearningDatasetProvider：准备和发布数据集"] -->|物化来源视图、检查血缘| B
    D -->|发布产物、更新状态| E["LearningSnapshotStore：数据集快照存储"]
```

`LearningDatasetProvider.loadDatasetInput` 调用 `materialize`，将来源记录映射为数据集输入，并把 `sourceSnapshotId` 与规范化查询参数带入下游血缘。`LearningDatasetProvider.read(snapshotId, grant)` 读取已发布的数据集快照，再用 `readSnapshot` 检查来源；来源缺失时抛出 `source-snapshot-unavailable`，来源非 active 且产物尚未失效时调用 `LearningSnapshotStore.invalidate`。`LearningDatasetProvider.invalidate` 委托此读取流程并返回状态。来源账本既不主动调用下游，也不擦除已发布产物中的样本文本；快照存储的 `invalidate` 写入独立的 `<snapshotId>.invalidated` 标记，不重写原 JSON，后续读取仅返回失效元数据而不返回样本。相关实现见 `packages/companion/src/learning/dataset-provider.js` 和 `packages/companion/src/learning/snapshot-store.js`，详见[学习数据集与快照](learning_dataset_and_snapshots.md)。维护侧 `summarizeLearningDatasetLedger` 汇总的是数据集快照，不直接读取来源账本，见[生命周期与维护任务](state_and_maintenance/state_and_maintenance_lifecycle_and_jobs.md)。数据集维护作业可通过 `JobInputStore` 读取带 `lineage` 的输入，并在保存快照检查点前使用 `readSnapshot` 检查来源快照仍为 active；这条路径不同于独立 `LearningDatasetProvider` 发布快照及后续失效标记流程。

## API 与输入契约

| 接口 | 行为与返回值 |
| --- | --- |
| `new SourceLedger({ directory, clock, lockWaitMs, isSecret })` | 使用既有的宿主专用目录，不创建目录。`clock` 默认返回当前 ISO 时间；`lockWaitMs` 默认 `1000`，须为非负安全整数；`isSecret` 默认返回 `false`。 |
| `append(input, grant)` | 登记新事件、提交更正或识别重复提交。返回 `{ eventId, materialIds, status, duplicate, affected }`；`affected` 包含排序后的 `materialIds` 和 `snapshotIds`。 |
| `read(query, grant)` | 返回当前视图记录数组，不写盘。 |
| `materialize(query, grant)` | 返回 `{ snapshotId, parameters, records, options: { profile } }`；仅持久化快照血缘。 |
| `readSnapshot(snapshotId, grant)` | 返回 `{ snapshotId, status, profile }`，不返回历史记录或文本；找不到该边界下的快照时返回 `null`。 |
| `exclude(eventId, grant)` / `tombstone(eventId, grant)` | 从指定事件定位同一来源的所有版本并撤回，返回 `{ status, materialIds, snapshotIds }`。 |

**边界与授权。** 事件和 `grant` 都包含 `{ subjectId, window: { channel, conversationKey }, scope }`，四项须精确匹配，没有通配。宿主负责签发可信授权；账本不认证调用方。只有 `allowSensitive: true` 才允许访问敏感记录。普通查询过滤不可见记录；直接操作已定位的事件，或查询同一边界内含敏感事件的快照时，权限不足会报 `access-denied`。

**登记字段。** `eventId`、`eventVersion`、`sourceId`、`sourceVersion`、`materialVersion`、`kind` 都是非空且无首尾空白、不含 U+0000 至 U+001F 的字符串标签。`refs` 和 `profiles` 必须为非空标签数组；`derivedFrom` 默认为空数组，成员是来源事件的 `eventId`；这三个列表都会去重并排序。`supersedes` 默认为 `null`；输入 `status` 可省略或为 `active`。`text` 必须包含非空白内容，但原样保存。`receivedAt` 必填；原始时间 `observedAt` 可省略或用 `occurredAt` 提供，两者同时存在时必须相等。时间字符串须与 `Date.toISOString()` 的结果一致。

| 用途 `profile` | 允许的 `source` |
| --- | --- |
| `interaction`、`memory`、`topic`、`training` | `inbound`、`delivered-outbound` |
| `diagnostic` | `generated-undelivered`、`model-hypothesis` |
| `evaluation` | `synthetic-eval` |

每个显式声明的用途都必须与来源相容。分类依据是调用方提供的 `source`，账本不会验证投递回执；`training` 也只是选择用途。涉及发送状态时，参见[回复规划与投递](../conversation_processing_and_delivery/reply_planning_and_delivery.md)。

**隐私与保留。** `privacy` 可以是级别字符串，或包含 `level`、`pii`、`redacted`、`retainUntil` 的对象。级别默认 `normal`，布尔标记默认 `false`，保留期限默认 `null`。`restricted` 和声明有个人身份信息但未脱敏的材料一律拒绝。登记前会扫描规范化记录的所有字符串值（不限于 `text`），使用内置凭据模式与同步 `isSecret` 分类函数。只有严格返回 `false` 才表示自定义分类通过；抛错时拒绝登记。分类不替换文本，也不验证声明的脱敏效果。`retainUntil` 必须严格晚于当前时刻才视为有效；自然到期仅影响有效性判断，不清除磁盘文本、不主动改写快照状态。

## 版本、血缘与撤回

```mermaid
flowchart TD
    A["规范化、授权与秘密扫描"] --> B{"事件标识是否已存在"}
    B -->|是| C["比较指纹：返回重复结果或拒绝冲突"]
    B -->|否| D{"同边界下是否已有该来源"}
    D -->|是| E["校验最新版本与更正规则，在内存中作废旧版本及派生链"]
    D -->|否| F["要求未声明被替代事件"]
    E --> G["校验派生来源与当前记录的有效期"]
    F --> G
    G --> H["追加事件并发布更新后的账本"]
```

- **幂等键是全账本的 `eventId`。** 指纹为规范化记录 JSON 的 SHA-256。已经登记的同一事件在授权与指纹均匹配时不重写文件，返回当前持久状态与首次写入时保存的 `affected`；即使已退休也不会重新激活。自然到期不改变持久状态，所以重复结果的 `status: 'active'` 不代表仍可查询。相同标识配不同指纹报 `event-id-conflict`。
- **更正按边界与 `sourceId` 定位。** `supersedes` 必须指向最近追加且仍有效的同来源版本；无来源历史时不得指定它。更正保留 `kind`、原始时间和规范化后的 `derivedFrom`，使用历史未用过的 `materialVersion`。`sourceVersion` 可以保持不变，改变时不得复用该来源的历史值。`eventVersion` 是必填标签，但没有独立的顺序或唯一性约束。
- **不得放宽来源政策。** 更正和派生均须保持相同的 `source`，用途只能取原记录用途的子集，隐私级别不得降低，不能清掉已设为 `true` 的 `pii` 或 `redacted`；原记录有期限时不能去掉或延后期限。每个 `derivedFrom` 指向的事件都须存在、获授权且有效；更正触发的内存失效也参与该检查。校验失败时不发布内存变更。
- **显式失效会删除账本中的 `text`。** 更正将旧版本标为 `superseded`；排除或删除从任一版本定位同边界同来源的所有版本，将根事件设为 `excluded` 或 `deleted`。`deleted` 不会被后续排除降级。传播沿 `derivedFrom` 遍历后续事件，将仍为 `active` 的后代标为 `invalidated`，清除受影响事件的文本，并将引用它们的来源快照标为 `invalidated`。元数据和指纹仍保留；返回的影响标识并不等于下游已完成清理。

## 视图与快照身份

`read` 与 `materialize` 共用 `view`。查询必须给出 `profile`；可用 `kinds` 指定种类（空数组匹配不到任何种类），用非负安全整数 `limit` 限制条数。记录先按有效期、边界、隐私和用途过滤，再按材料标识排序，并附加 `id`、`profile`、`status: 'active'` 及 `provenance: { source, refs }`。材料标识是 `[eventId, profile]` 序列化后的 SHA-256，因此同一事件在不同用途中的标识不同。默认顺序不是消息时间或写入时间。

指定 `ratios` 时，必须同时提供 `limit`；各 `kind` 的权重须为非负安全整数，总权重非零，且 `limit * 总权重` 必须是安全整数。`select` 先分配向下取整的配额，再按最大余数补齐，余数相同按种类键的初始字典序决胜。按材料标识顺序取各类记录，不给配置外种类分配名额，也不补足缺样种类的配额，所以可能返回不足 `limit` 条。

```mermaid
sequenceDiagram
    participant A as 数据集提供器
    participant B as 来源账本
    participant C as 数据集快照存储
    A->>B: materialize(query, grant)，选择当前记录并登记血缘
    B-->>A: 返回来源快照标识、参数和记录
    A->>C: publish(snapshot)，保存带血缘的数据集产物
    Note over B,C: 来源更正或撤回不会主动更新数据集产物
    A->>C: read(snapshotId)，取得来源快照标识
    A->>B: readSnapshot(sourceSnapshotId, grant)，复查当前有效性
    alt 来源快照缺失
        Note over A: 抛出 source-snapshot-unavailable
    else 来源快照已失效
        A->>C: invalidate(snapshotId)，为尚未失效的产物写入标记
    else 来源快照仍有效
        B-->>A: 返回有效状态，不返回样本文本
    end
    Note over A,C: 已失效产物仅返回元数据，不返回样本
```

`materialize` 对边界键、规范化查询参数和选中记录一起计算快照标识。相同输入得到相同标识且不会重复写入血缘；参数或记录改变可能产生新标识。落盘的快照条目只有标识、边界摘要、用途、事件标识列表和状态，没有样本文本副本。`readSnapshot` 按边界查找并逐条检查引用事件的权限；有效状态还要求快照未被标记失效且引用记录当前有效。已有快照不因额外材料加入而重新执行选择。

## 持久化与故障处理

`load` 读取 `source-ledger.json`。初次 `lstat` 返回 `ENOENT` 时视为空账本；非普通文件（包括符号链接）报 `invalid-store-path`。文件结构为 `{ version: 1, state: { events, snapshots }, checksum }`；校验和是状态 JSON 的 SHA-256，只校验一致性，不是身份认证，也不是完整的逐项模式校验。有效材料以明文保存在账本中，目录权限由宿主管理。

`#write` 在独占创建的 `source-ledger.json.lock` 下重新读盘、执行变更；有变更时，`publish` 将完整状态写入同目录中独占创建的随机临时文件，同步文件后关闭并重命名替换目标。锁和临时文件均以 `0o600` 请求创建。锁竞争以约 10 毫秒间隔重试，超过等待期限报 `store-lock-timeout`；实现不回收残留锁。释放时比较锁句柄与路径的设备、inode 后才关闭并删除。读取不获取锁；发布未同步父目录，不应将此流程视为断电恢复保证。锁释放异常可能发生在发布成功之后，不能仅凭报错断言未写入。

| 场景 | 代表性 `SourceLedgerError.code` |
| --- | --- |
| 参数或分类不合法 | `invalid-label`、`invalid-timestamp`、`unknown-profile`、`source-profile-mismatch`、`invalid-limit`、`invalid-ratios` |
| 隐私与权限 | `access-denied`、`restricted-material`、`secret-classification-failed`、`expired-material` |
| 来源与版本冲突 | `event-id-conflict`、`source-version-conflict`、`invalid-correction`、`inactive-origin`、`lineage-policy-conflict`、`source-not-found` |
| 存储与并发 | `invalid-store-path`、`corrupt-store`、`store-read-failed`、`store-write-failed`、`store-lock-failed`、`store-lock-timeout`、`store-lock-release-failed` |

构造参数错误同步抛出；异步接口以拒绝的 Promise 报错。调用方应按 `code` 区分策略拒绝和存储问题，不要把损坏文件或读盘异常当作空账本。

## 修改与验证

- 修改规范化字段、排序或哈希输入前，检查重复登记指纹、材料标识和快照标识的兼容性；修改来源类别时，同步核对数据集提供器映射和维护侧用途策略。
- 修改授权、保留期或撤回逻辑时，分别验证普通视图与 `readSnapshot`，并覆盖多版本来源、派生链和下游显式失效；不要只断言返回数组为空，也应检查持久状态与文本是否保留。
- `packages/companion/test/source-ledger.test.mjs` 覆盖重复登记、用途隔离、配额、血缘撤回、敏感授权、有效期、并发写入、损坏存储和发布失败清理。改动与数据集的接口时也检查 `packages/companion/test/learning-dataset-flow.test.mjs`。

```sh
node --test packages/companion/test/source-ledger.test.mjs packages/companion/test/learning-dataset-flow.test.mjs
npm run verify
```

`packages/companion/package.json` 将包声明为 ESM，要求 Node.js `>=18`，未声明来源账本子路径导出；仓库内测试使用相对路径导入。根 `package.json` 的 `test` 和 `verify` 都调用 `scripts/verify.mjs`；`.github/workflows/ci.yml` 在 Windows、Node.js 24 上运行离线 `npm run verify`。参见[仓库构建、持续集成与文档](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

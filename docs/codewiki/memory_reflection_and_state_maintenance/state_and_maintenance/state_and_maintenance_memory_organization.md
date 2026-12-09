# 记忆整理

记忆整理模块将限定授权范围内的记忆交给模型提出结构化操作，再由确定性代码校验并执行。模型只能引用既有记录，不能提供新正文；精确去重与共同经历分组可以落盘，冲突与假设只产生建议。

实现集中在 `packages/companion/src/maintenance/memory-organizer.js`。该模块仅接受 `grant.synthetic === true` 的调用，不能据此推断真实用户数据已获授权、真实渠道已接入或后台任务会自动运行。

## 职责与系统边界

```mermaid
flowchart LR
  A["调用方：作业与合成授权"] --> B["读取来源版本"]
  B --> C["只读预览"]
  C --> D["模型：提出操作"]
  D --> C
  C --> E["执行：重新校验与准备写入"]
  E --> F["记忆存储：事务与批量追加"]
  E --> G["回执端口：检查点与重放"]
  H["隐私规则与记录契约"] --> C
  H --> E
```

直接依赖及职责：

| 依赖 | 本模块使用方式 | 修改影响 |
| --- | --- | --- |
| `node:crypto` 的 `createHash` | 为记录、来源集合、计划、授权边界及目标编号生成 SHA-256 摘要 | 摘要输入变化会影响旧计划验证、版本比较和重放 |
| `memory/privacy-rules.js` 的 `classifyMemoryWrite` | 来源正文与派生正文必须返回 `accept` | 隐私规则变化会改变模型可见来源及执行结果 |
| `memory/record-contract.js` 的 `RECORD_SCOPES`、`validateRecordStrict` | 校验授权范围及来源记录 | 契约变化会改变来源资格；写入端也会严格校验 |
| `memoryStore` | 读取快照、事务内复核、批量追加 | 必须保留快照字段与同步事务接口 |
| `model.complete` | 仅在 `preview` 中调用 | 请求预算、输出协议或错误码变化需同步测试 |
| `receipts` | 按 `jobId` 保存与读取检查点 | 回执持久化决定重启后的作业识别与恢复 |

存储细节见[记忆存储与记录契约](../memory_store_and_records.md)，模型适配见[模型请求规划](../../conversation_processing_and_delivery/model_persona_and_prompt_budget/model_persona_and_prompt_budget_request_planning.md)。任务接线见[生命周期与维护作业](state_and_maintenance_lifecycle_and_jobs.md)。当前 `packages/companion/src/maintenance/job-handler.js::createMaintenanceJobHandler` 支持 `memory-organize`，从 `JobInputStore` 读取输入和检查点，并通过 `memoryOrganizerPorts` 调用本模块的预览与执行流程。下列接口仍由本模块导出，作业接线及检查点恢复细节见[生命周期与维护作业](state_and_maintenance_lifecycle_and_jobs.md)。

## 对外接口与端口

以下三个函数由 `memory-organizer.js` 导出；其他函数均为内部实现。

| 接口 | 输入 | 正常输出与副作用 |
| --- | --- | --- |
| `readSourceVersion({ subjectId }, ports)` | 主体及授权 | 返回 `{ status: 'ready', sourceVersion }`，不写入 |
| `preview({ jobId, subjectId, sourceVersion, signal }, ports)` | 作业、来源版本、可选取消信号 | 异步返回 `ready` 计划；调用模型，但不写记忆或回执 |
| `execute(plan, ports, { signal } = {})` | 预览计划、可选取消信号 | 同步返回执行回执；在存储事务内读取和写入 |

`ports` 的实际约定：

- `grant`：`{ synthetic: true, subjectId, scope, recordIds }`。主体必须匹配，`scope` 属于 `RECORD_SCOPES`，`recordIds` 为最多 40 项的数组。授权编号用集合去重，但没有要求数组本身去重。
- `memoryStore.read()`：返回含 `ok`、`byId: Map`、`tombstoneIds: Set` 的快照；`execute` 还需要 `transaction(callback)`，其参数提供 `read()` 与 `appendBatch({ records })`。
- `model.complete(request, { signal })`：返回含字符串 `text` 的结果；仅预览需要。
- `receipts.read(jobId)`、`receipts.write(jobId, checkpoint)`：执行必需的同步端口，本模块不指定其目录或文件格式实现。
- `clock()`：可选，供 `nowAt` 构造有效日期；缺省使用 `Date.now()`。日期无效引发的异常由外围阶段捕获。

`label` 要求字符串长度为 1–200、首尾无空白、不含 U+0000–U+001F。主体、作业编号、授权记录编号及传入版本使用该校验。传入版本并非先检查为十六进制，而是随后与实际摘要比较。

## 授权、资格与来源版本

### 选择与使用分离

`context` 建立主体、范围和编号集合；`permitted` 要求记录的 `subjectId`、`scope` 精确匹配。

`selection` 选择并按 `id` 排序：

1. 授权编号集合内的记录；
2. 同主体、同范围，且 `provenance.adapter === 'memory-organizer-v1'`、所有引用的 `recordId` 都在授权集合内的派生记录。

第二类记录参与版本计算，但 `eligibility` 不允许其再次作为整理来源。版本选择也不排除私密或非活跃记录，因此授权集合内这些记录的变化仍可能使计划过期。

`eligibility` 按顺序返回首个拒绝原因：

| 原因 | 条件 |
| --- | --- |
| `source-not-authorized` | 缺失、不在授权编号集合、主体或范围不匹配 |
| `source-deleted` | 快照墓碑集合包含记录，或记录带有 `correction.tombstone` |
| `source-inactive` | `correction.status !== 'active'` |
| `source-private` | 非 `normal`、含 PII、已脱敏、有脱敏规则，或保留期限不严格晚于当前时间 |
| `source-ineligible` | 严格契约不通过、来自本整理适配器、正文为空白，或正文隐私分类不是 `accept` |

只有通过该检查的记录才会发送给模型。`conflict`、`hypothesis` 也必须通过资格校验，但不需要满足写入类操作的确认来源限制。

### 摘要与证据

`stableJson` 递归排序对象键，保留数组顺序；`hash` 对结果计算 SHA-256。

- `version` 的输入为适配器标识、主体、范围、排序后的授权编号及完整选择记录。
- `planId` 的输入为 `{ jobId, subjectId, sourceVersion, operations }`。
- `accessId` 的输入为主体、范围及排序后的授权编号。
- `evidence` 包含 `recordId`、整条记录摘要 `recordVersion`、原始 `refs`、三个时间字段、来源及置信度。

`preview` 返回的 `sources` 只覆盖操作引用且复核时仍合格的来源。`execute` 不把该字段视为权威输入，而是重新读取记录；计划摘要也不包含 `sources`。

## 预览流程与模型协议

```mermaid
sequenceDiagram
  participant A as 调用方
  participant O as 整理模块
  participant S as 记忆存储
  participant M as 模型端口
  A->>O: readSourceVersion
  O->>S: read
  O-->>A: 来源版本
  A->>O: preview
  O->>S: read 并验证版本与资格
  O->>M: complete：合格来源与结构化操作约束
  M-->>O: 操作列表文本
  O->>O: 解析并规范化操作
  O->>S: read 并再次验证版本与资格
  O-->>A: 只读计划与来源证据
```

`preview` 在调用模型前及模型完成后都检查来源版本，发现变化返回 `rejected / stale-source`，并携带当前 `resultVersion`。合格来源少于两条时返回 `insufficient-sources`。

模型请求固定为：

| 字段 | 值或内容 |
| --- | --- |
| `purpose` | `memory-organize` |
| `maxInputChars` | `16000` |
| `maxOutputTokens` | `1500` |
| 用户消息 | 每条仅含 `id`、`text`、`layer`、`kind`、`observedAt`、`source` |
| 系统约束 | 记录视为数据；只返回操作；禁止提供新正文或事实 |

预算由端口接收，本模块并不自行裁剪来源正文。返回的 `text` 必须为字符串且不超过 12000 个字符；解析后的顶层只能有一个键，并由 `parseOperations(parsed.operations)` 校验操作数组。

`parseOperations` 的约束：最多 16 个操作；允许空数组；每项只能有 `kind`、`sourceIds`、可选 `preferredId`；来源编号为 2–6 个互异且合格的标签，规范化时排序。`preferredId` 只能用于 `conflict` 且必须属于来源编号。任一项非法会使整个预览返回 `retryable / invalid-output`，不会只忽略该项。

## 操作语义与派生记录

`prepareChanges` 按操作顺序读取同一快照，分别收集 `writes`、`changes`、`suggestions`、`rejections`。

| 操作 | 执行约束 | 结果 |
| --- | --- | --- |
| `merge` | 来源均为 `user_message` 或 `host_verified`；首条层为 `user_fact` 或 `shared_experience`、种类为 `fact` 或 `topic`；全部层、种类和正文完全相同；来源未被前面的合并消耗 | 新建派生记录，并将所有来源追加为 `superseded` |
| `experience` | 来源均为 `user_message` 或 `host_verified`，且层均为 `shared_experience` | 新建共同经历记录，不更改原来源状态 |
| `conflict` | 来源资格有效 | 仅输出带证据的建议；`preferredId` 不触发事实修改 |
| `hypothesis` | 来源资格有效 | 仅输出带证据的建议 |

正文相等是严格字符串相等，不做语义、空白或大小写归一化。来源确认依据是 `provenance.source`，不是置信度阈值或 `lastConfirmedAt` 是否非空。

`derivedRecord` 生成的字段规则：

- 编号为 `mem_organized_` 加上 `[operation.kind, operation.sourceIds]` 的摘要，不包含作业编号。
- `merge` 保留首条正文、层及种类；`experience` 生成 `shared_experience / topic`，将按来源编号顺序排列的不同正文用 ` / ` 连接。
- 来源固定为 `derived`，适配器固定为 `memory-organizer-v1`；引用为 `kind: 'action'`、`line: 'memory-organize'`，附来源证据及 `planId`。
- `observedAt` 取最早来源时间，`recordedAt` 为当前时间，`lastConfirmedAt` 为 `null`；置信度取 `0.4` 与所有来源置信度的最小值。
- 只有合并且所有来源均为 `stable` 时派生记录才为 `stable`，否则为 `volatile`。
- 合并的 `correction.supersedes` 只指向首条来源，但所有来源均写入 `superseded`、`correctedBy` 指向新编号；共同经历的 `supersedes` 为 `null`。
- 隐私标记为普通、无 PII、未脱敏；`retainUntil` 取来源中最早的非空期限，没有期限则为 `null`。

目标编号已存在、已被墓碑删除、本批次重复、正文超过 600 个字符或正文分类不是 `accept`，均返回该项 `unavailable-destination`。这不会覆盖既有目标，也不会重新启用删除编号。

## 执行、检查点与重放

```mermaid
flowchart TD
  A["验证计划与授权，重算计划摘要"] --> B["进入记忆事务并读取快照"]
  B --> C{"存在作业回执？"}
  C -->|是| D{"计划与授权边界相同？"}
  D -->|否| E["拒绝：作业冲突"]
  D -->|是| F{"已提交或全部目标已写入？"}
  F -->|是| G["补写提交标志，过滤失效建议并重放"]
  F -->|否| H{"存在部分目标？"}
  H -->|是| I["可重试：提交不完整"]
  H -->|否| J["验证来源版本"]
  C -->|否| J
  J --> K["准备写入与逐项拒绝"]
  K --> L["先保存检查点"]
  L --> M["批量追加记录"]
  M --> N["保存已提交回执"]
```

`execute` 先校验计划状态、编号和操作结构，再重算 `planId`；改变操作而不更新摘要会返回 `invalid-plan`。摘要是内容一致性检查，不是签名或外部身份认证。

事务内先读取旧回执，再决定是否校验原始来源版本：

1. 同一 `jobId` 对应不同 `planId` 或 `accessId`：返回 `job-conflict`。
2. 已提交回执，或其所有变更目标均存在且引用含相同 `planId`：返回旧回执并附 `replayed: true`；必要时补写提交标志。
3. 只有部分目标存在：返回 `retryable / incomplete-commit`，不自动补齐。
4. 没有已落地目标时，要求当前来源版本仍与计划相同，再重新准备写入。

检查点为 `{ planId, accessId, receipt, committed }`。有写入时，先保存 `committed: false`，执行 `appendBatch`，最后保存 `committed: true`；无写入时直接保存已提交回执。回执保存和记忆写入不是一个跨存储原子提交，恢复逻辑用于识别“记录已落盘但最终回执未保存”的情况。

重放时只重新过滤 `suggestions`：来源被删除、到期或不再合格的建议被移除。`changes` 与 `resultVersion` 保留原回执值，不代表重放时的新快照；重放成功也不重新验证原始来源版本。

底层 `MemoryStore.transaction` 提供跨进程写锁，`appendBatch` 严格校验后进行文件替换；不能将其理解成回执端口也参与同一原子事务。具体文件和锁错误语义见[记忆存储与记录契约](../memory_store_and_records.md)。

## 结果、拒绝与取消

通用早退结果由 `result` 生成：`{ status, changes: [], rejections, resultVersion }`，不保证含 `suggestions`。正常执行回执含 `status`、`changes`、`suggestions`、`rejections`、`resultVersion`。

- 无逐项拒绝：`completed`，即使操作列表为空。
- 有拒绝且至少有一项变更或建议：`partial`。
- 有拒绝且没有任何变更或建议：`rejected`。
- 操作拒绝包含 `{ index, reason }`，其中 `index` 为从零开始的操作位置；阶段失败通常只有 `{ reason }`。

主要阶段错误：

| 阶段 | 状态与原因 |
| --- | --- |
| 读取版本授权失败 | `rejected / not-authorized` |
| 预览参数或授权非法 | `rejected / invalid-input-or-grant` |
| 执行计划或授权非法 | `rejected / invalid-plan-or-grant` 或 `invalid-plan` |
| 读取快照失败或非正常快照 | `retryable / storage-unavailable` |
| 模型端口缺失 | `retryable / unavailable` |
| 模型异常 | 已知 `error.code` 原样映射；未知为 `model-failed` |
| 模型输出不符协议 | `retryable / invalid-output` |
| 执行缺少回执端口 | `retryable / receipts-unavailable` |
| 执行事务、写入或回执异常 | `retryable / storage-or-receipt-failed` |

已知模型错误为 `unavailable`、`invalid-config`、`timeout`、`aborted`、`invalid-output`、`rate-limited`、`transport-error`。`aborted` 或已取消信号映射为 `cancelled / aborted`。

取消检查覆盖入口、模型返回后及执行写入前的边界。执行可在保存未提交检查点后、追加记录前取消；没有实现提交完成后的回滚，也不应把取消结果解释为任意时刻都能撤销写入。

## 测试与修改建议

行为证据来自 `packages/companion/test/memory-organizer.test.mjs`：

| 测试覆盖 | 关键断言 |
| --- | --- |
| 只读预览与混合操作 | 预览不改记录、不写回执；执行只落盘去重及经历分组；冲突与假设保留为建议 |
| 来源隔离 | 受限、已删除、异主体、异范围及未授权来源不发送也不使用；非合成授权被拒绝 |
| 来源过期 | 模型运行期间或预览后写入墓碑，均产生 `stale-source` |
| 丢失完成回执 | 重开 `Memory` 后可恢复重放；同作业不同计划返回 `job-conflict`；不重复写记录 |
| 异常与恢复 | 限流、非法输出、取消和批量写入失败返回明确结果；写入失败后可重试 |
| 存储读取与非法计划 | 读取异常、模型后复核异常、未知操作均有显式失败结果 |
| 建议重放 | 首次提交后删除来源，重放不再返回该建议 |

针对性验证命令：`node --test packages/companion/test/memory-organizer.test.mjs`。仓库根 `package.json` 的 `npm test` 与 `npm run verify` 均运行 `scripts/verify.mjs`，该脚本递归发现 `.test.mjs`；运行环境声明为 Node.js `>=18`。完整校验边界见[仓库构建、持续集成与文档](../../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。上述为可运行入口和已有断言说明，不代表本次文档生成已执行测试。

修改时优先保持以下不变量：

1. 新增操作需同步修改 `KINDS`、模型提示、`parseOperations`、`prepareChanges` 及测试，避免合法解析却意外进入写入分支。
2. 修改 `selection`、`stableJson`、适配器标识或证据结构时，检查旧计划、来源版本、目标编号及回执兼容性。
3. 调整授权或隐私规则时，分别测试模型发送前、模型完成后、执行前及建议重放的检查点。
4. 修改合并或落盘顺序时，验证原来源状态、确定性目标编号、失败后重开存储及最终回执丢失恢复。
5. 若增加运行时接线，显式实现作业输入、授权和持久化回执端口；不要仅新增作业种类名称便宣称整理已集成。

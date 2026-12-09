# 主题规划与存储

本模块由 `topic-planner.js` 的候选生成流程和 `topic-store.js` 的校验、持久化流程组成：前者把有边界的来源材料转成预览或保存请求，后者确保材料仍有效、状态迁移合法并以受限文件格式存储。它属于维护与状态子系统；生命周期、作业入口和记忆整理的整体关系见[状态与维护](../state_and_maintenance.md)。

## 模块职责与结构

```mermaid
flowchart LR
  I["规划输入"] --> P["createTopicPlanner"]
  P --> R["TopicStore.readMaterials"]
  R --> L["SourceLedger.read"]
  P --> M["模型 provider.complete"]
  M --> V["提案校验与证据绑定"]
  V --> S["TopicStore.savePlan"]
  S --> F["topic-store.json"]
  S --> L
  Q["TopicStore.readTopics / updateStatus"] --> F
  Q --> L
```

`packages/companion/src/maintenance/topic-planner.js` 负责输入归一化、材料筛选、模型请求、输出校验、预览与执行；`packages/companion/src/autonomy/topic-store.js` 负责来源材料读取、主题/任务持久化、状态更新和来源失效处理。两者共同依赖 `../memory/privacy-rules.js` 的 `classifyMemoryWrite`，不应把隐私策略复制到调用方。

## 规划器接口和数据流

公开工厂 `createTopicPlanner({ provider, store })` 返回异步 `preview(input, { signal })` 与 `execute(input, { signal, preview })`。

1. `inputFor` 要求有效 `jobId`、`contextVersion`、`personaVersion`、非空且长度受限的 `personaReference`，以及至少一个目标窗口。来源授权和目标窗口通过 `topicGrants` 校验：subject 必须一致、授权最多四项且不可重复。请求版本由 subject、上下文/人格版本、人格文本、授权和目标窗口摘要生成，用于幂等和预览绑定。
2. `prepare` 读取授权下的 `topic` 材料。`modelInput` 排除不可用于任何未拒绝联系窗口的材料，至多选取 24 条并限制序列化输入大小；每条记录带可用窗口索引。全体窗口均为 `declined` 时返回 `contact-declined`，没有选中材料则返回 `no-material`。
3. `propose` 调用 `provider.complete`，用途为 `topic-planning`，约束 JSON Schema、输入字符上限和输出 token 数；解析结果后由 `makePlan` 再做本地校验。计划最多六条，每条最多三个不同来源 ID；标题不得是疑问句、不得触发物理经历声明正则或隐私拒绝规则，并且来源必须确实可用于目标窗口。标题经 NFKC、小写、空格规整后按目标边界去重。主题 ID 根据边界/标题键和证据摘要确定。
4. 联系状态为 `none` 的主题初始为 `ready`，其他允许状态初始为 `shelved`。`preview` 返回 `status: 'preview'` 并将计划放入私有 `WeakMap`，批准对象须原样传回 `execute`，且 job 和 request version 必须一致；自行构造的相似对象不会通过检查。
5. `execute` 先查已有 job。相同 job 与请求版本返回既有结果并标记重复；版本不匹配报冲突。否则使用已批准预览或重新规划，并调用 `savePlan`。`no-material` 与 `contact-declined` 在执行时作为 blocked 结果返回，不写入主题计划。

```mermaid
sequenceDiagram
  participant Caller as 调用方
  participant Planner as 规划器
  participant Store as TopicStore
  participant Ledger as 来源账本
  participant Provider as 模型提供方
  Caller->>Planner: preview 或 execute
  Planner->>Store: readMaterials grants
  Store->>Ledger: read topic 材料
  Ledger-->>Store: 来源记录
  Store-->>Planner: 已校验材料
  Planner->>Provider: complete topic-planning
  Provider-->>Planner: JSON 提案
  Planner->>Planner: 校验标题、窗口、来源并生成计划
  Planner->>Store: savePlan 含 requestVersion 与 signal
  Store->>Ledger: 再读材料并检查证据新鲜度
  Store-->>Planner: 保存结果或错误
  Planner-->>Caller: preview、completed、blocked 或 failed
```

## TopicStore 持久化与不变量

`new TopicStore({ directory, sourceLedger })` 要求非空目录和带 `read` 方法的账本；文件固定为目录下 `topic-store.json`。`load` 接受 schemaVersion 1、整数版本、topics/jobs 数组及匹配 SHA-256 checksum 的状态；文件不存在时初始化空状态。文件非普通文件、超出 2 MiB、JSON/校验损坏会映射为 `corrupt-store`，其他读取问题为 `store-read-failed`。

写操作由进程内按文件路径维护的 `queues` 串行化。修改后全局 state version 加一，再以独占创建的临时文件（权限 `0o600`）、写入、同步并 rename 发布；写失败报 `store-write-failed`。容量限制包括 4096 jobs、512 topics、64 pending topics 和 2 MiB 文件。队列只在当前进程共享，代码并未提供跨进程锁。

`readTopicMaterials` 对每个授权窗口读取最多 64 项，并验证边界、profile/status/source、ID/版本、引用、时间戳及重复 ID。隐私级别必须为 normal、PII/redacted 为 false，文本非空且不超过 2048 字符，并通过隐私分类接受，才纳入可用材料。底层读取异常映射为 `source-unavailable`，结构不合格为 `invalid-source`。`savePlan` 在持久化前重新读取来源，要求每个主题的证据摘要仍与现有材料一致，否则拒绝 `stale-sources`。

`readTopics(query, { sourceGrants })` 仅在 `contact` 缺省或为 `none` 时返回该边界下 `ready` 主题，并剔除证据已过期的条目。最多返回 24 项、默认 limit 12，并将 JSON 输出限制在 8192 字节；返回版本是状态版本与当前 items 的摘要。跨组使用受 `topicCanUse` 限制：同一 subject 下非 group 边界可跨边界使用；只要任一侧是 group，则必须边界完全相同。

主题状态迁移由 `TRANSITIONS` 固定：`ready` 可转 `used`、`shelved`、`rejected`、`retired`；`shelved` 可转 `ready`、`rejected`、`retired`；`used`/`rejected` 只能转 `retired`，`retired` 不可再转。`updateStatus` 要求 `expectedVersion` 匹配；转回 `ready` 时重新验证来源。改变状态会递增主题版本。`invalidateSources` 对指定 subject 的 pending（ready 或 shelved）主题，只要证据命中给定材料 ID，就退役主题。

```mermaid
stateDiagram-v2
  [*] --> ready
  [*] --> shelved
  ready --> used
  ready --> shelved
  ready --> rejected
  ready --> retired
  shelved --> ready
  shelved --> rejected
  shelved --> retired
  used --> retired
  rejected --> retired
```

## 错误与边界

规划器把错误转换为结构化 `{ status, code }`：模型/存储不可用为 `blocked`，已知校验、超时、来源冲突、容量或存储故障通常为 `failed`；未识别异常成为 `planner-failed`。具体错误码包括 `invalid-input`、`invalid-output`、`invalid-source`、`stale-preview`、`job-id-conflict`、`aborted` 等。存储直接方法则以带 `code` 属性的 `topicError` 拒绝 Promise；调用者应按错误码处理，而非依赖错误消息文案。

## 修改影响与测试

- 调整边界、授权或跨组规则时，需同步检查 `topicBoundary`、`topicGrants`、`topicCanUse`、规划器窗口筛选和两阶段来源验证，避免规划时允许而读取/保存时拒绝。
- 改变输入/输出模式或标题约束时，更新 `TOPIC_SCHEMA`、`modelInput`、`makePlan` 与预览/执行幂等测试；Schema 约束不是本地验证的替代品。
- 改动状态、容量、文件格式或原子发布时，注意既有 `topic-store.json` 的 schemaVersion/checksum 兼容性及状态 expectedVersion 调用方。
- 主要行为测试位于 `packages/companion/test/topic-planner.test.mjs`，应覆盖模型输出、证据新鲜度、预览绑定、幂等 job、状态迁移和来源失效。全包测试入口见 `packages/companion/package.json`；仓库级验证入口与文档校验见 `package.json`。本页不声称测试之外的部署或跨进程保证。

## 相关文档

- [状态与维护概览](../state_and_maintenance.md)：生命周期、维护作业与其他维护组件。
- [记忆存储与记录契约](../memory_store_and_records.md)：记忆记录与持久化契约。
- [记忆迁移与隐私规则](../memory_migration.md)：隐私分类及迁移相关实现。
- [自主决策契约](../../presence_and_proactive_engagement/autonomy_decision_contracts.md)：自主模块中的事件、提案和决策上下文接口。

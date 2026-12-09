# 生命周期与维护作业

本页说明 `lifecycle.js` 的纯状态转换，以及维护作业处理器如何生成学习数据集预览和快照。它不负责调度执行、持久化或消息投递；这些边界对修改调用方尤其重要。

## 模块边界与依赖

```mermaid
flowchart LR
  Caller["调用方 / 作业执行器"] --> Life["lifecycle.js 生命周期 reducer"]
  Caller --> Handler["maintenance/job-handler.js"]
  Handler --> Dataset["maintenance/learning-dataset.js"]
  Dataset --> Output["预览与快照结果"]
  Life --> Effects["wake-requested 或 defer-input effects"]
  Life --> State["新生命周期状态"]
```

生命周期 reducer 只接受事件并返回新状态及 effects。维护处理器从作业输入存储读取输入，可处理 `learning-dataset`、`memory-organize` 和 `topic-plan`，并检查取消信号；未配置输入存储时，`learning-dataset` 仍可走旧的 `loadDatasetInput(job)` 路径。数据集流程可校验来源谱系，保存预览与快照检查点。状态与维护主题规划、内存组织的更广边界见[状态与维护总览](../state_and_maintenance.md)、[主题规划与存储](state_and_maintenance_topic_planning_and_store.md)及[内存组织](state_and_maintenance_memory_organization.md)。独立 provider 从来源账本物化记录，生成预览并发布含来源谱系的数据集快照；快照存储以 JSON 文件读写，并可在来源快照失效时将数据集快照标记为 invalidated。发布结果注明不运行模型训练。接口与实现见[学习数据集与快照](../learning_dataset_and_snapshots.md)。

## 生命周期状态模型

`packages/companion/src/lifecycle.js::createLifecycleState` 建立 `{ status, jobs, changedAt, wakeRequest }`，初始为 `active`、空作业和空唤醒请求。`cloneState` 对状态对象、作业数组及唤醒请求做浅拷贝，转换不会原地改写传入状态；作业内部的嵌套值不做深拷贝。

状态值为 `active`、`deep-sleep`、`light-sleep`。作业状态允许 `queued`、`running`、`blocked`、`failed`、`completed`、`canceled`。只有 `queued` 和 `running` 被视为可运行；睡眠时存在任一此类作业则进入 `deep-sleep`，否则进入 `light-sleep`。因此被阻塞或已结束的任务本身不会令状态保持深睡眠。

```mermaid
stateDiagram-v2
  [*] --> active
  active --> deep_sleep: "sleep 且存在 queued 或 running"
  active --> light_sleep: "sleep 且无可运行作业"
  deep_sleep --> active: "light-sleep 条件下的唤醒不适用"
  light_sleep --> active: "wake-signal 或 ordinary-message"
  deep_sleep --> deep_sleep: "输入产生 defer-input"
  light_sleep --> deep_sleep: "作业替换或更新后出现可运行作业"
  deep_sleep --> light_sleep: "作业替换或更新后无可运行作业"
```

图中 `deep_sleep`、`light_sleep` 表示源代码字符串 `deep-sleep`、`light-sleep`。`jobs-replaced` 和 `job-updated` 仅在非 `active` 状态重新计算睡眠状态；不会自动令 active 状态休眠。

## 事件转换与效果

`transitionLifecycle(state, event, { now })` 校验状态与事件，再复制状态并按事件类型处理：

| 事件 | 转换行为 | Effect |
|---|---|---|
| `sleep` | 规范化给定作业，按可运行作业计算睡眠状态，并清空 `wakeRequest` | 无 |
| `jobs-replaced` | 完全替换作业；非 active 状态重算睡眠状态 | 无 |
| `job-updated` | 按 `jobId` 更新状态、`updatedAt`，可选写入 `result` / `error`；非 active 状态重算 | 无 |
| `wake-signal` | `light-sleep` 转为 active 并记录唤醒请求；`deep-sleep` 不改变状态 | 前者 `wake-requested`，后者 `defer-input` |
| `ordinary-message` | `light-sleep` 转 active；`deep-sleep` 保持原状态；active 不变 | 前者 `wake-requested`，后者 `defer-input` |

```mermaid
sequenceDiagram
  participant C as 调用方
  participant R as transitionLifecycle
  participant S as 状态副本
  C->>R: state, event, now
  R->>R: 校验 state 和 event
  R->>S: cloneState
  R->>S: 按事件应用确定性转换
  R-->>C: { state, effects }
```

`wake-requested` 和 `defer-input` 是描述性输出，并非 reducer 内部执行的动作。唤醒请求包含 `eventId` 与 `receivedAt`；缺省 `receivedAt` 使用 `now`。输入的 `eventId` 会转成去空白字符串，但空值不会被拒绝。只有状态变化或 `sleep`、`jobs-replaced`、`job-updated` 事件会刷新 `changedAt`；重复输入导致状态不变时不会刷新。

### 作业规范化与错误

作业必须是非数组对象，`jobId` 和 `kind` 经字符串化、去空白后不能为空；状态必须在允许集合中，缺省为 `queued`。`createdAt`、`updatedAt` 缺省取 `now`；无效或负数 `attempts` 归一为 `0`。`result`、`error` 仅在输入值非 `undefined` 时保留。作业数组必须唯一 `jobId`。

非法状态、事件、作业字段或重复 ID 抛出 `TypeError`；更新不存在的 ID 抛出 `RangeError`。事件处理不捕获这些异常。`job-updated` 不修改 attempts，也不会清除既有 `result` / `error`（未提供新值时由对象展开保留）。`LIFECYCLE_STATES` 与 `LIFECYCLE_JOB_STATUSES` 导出冻结的枚举数组，可作为调用方校验依据。

## 维护作业处理器

`packages/companion/src/maintenance/job-handler.js::createMaintenanceJobHandler({ loadDatasetInput, inputStore, memoryOrganizerPorts, topicPlanner, sourceLedger, signal })` 返回异步作业处理函数，并可从每次调用参数接收 `signal`。它先拒绝训练类及未支持的 kind，再检查取消信号；配置 `inputStore` 时按 `jobId` 读取输入，读失败、缺失或 kind 冲突均阻断。支持 `learning-dataset`、`memory-organize` 和 `topic-plan`：数据集输入可由旧版 `loadDatasetInput(job)` 提供，或从输入存储读取并保存快照检查点；内存组织通过检查点恢复预览计划并执行；主题规划调用 `topicPlanner.execute`。对于这些执行结果，handler 按允许的 status 校验；blocked 和 cancelled 结果转为 `MAINTENANCE_BLOCKED` 异常，并在有结果时附于 `error.result`。

```mermaid
flowchart TD
  Job["维护作业"] --> Kind{"kind 是否支持？"}
  Kind -- "否" --> Reject["抛出 MAINTENANCE_BLOCKED"]
  Kind -- "是" --> Active["检查取消信号"]
  Active --> Store{"inputStore 可用？"}
  Store -- "否：learning-dataset" --> Legacy["读取旧版 provider 输入"]
  Store -- "是" --> Read["按 jobId 读取输入与检查点"]
  Read --> Valid{"输入存在且 kind 匹配？"}
  Valid -- "否" --> Reject
  Legacy --> Dataset["校验输入并构建预览与快照"]
  Valid -- "是：learning-dataset" --> Dataset
  Valid -- "是：memory-organize" --> Memory["预览或恢复计划，再执行"]
  Valid -- "是：topic-plan" --> Topic["调用 topicPlanner.execute"]
  Dataset --> Check["检查结果状态"]
  Memory --> Check
  Topic --> Check
  Check --> Result["返回结果或阻断异常"]
```

所有阻断都通过 `Error` 抛出，且 `error.code` 为 `MAINTENANCE_BLOCKED`；`blocked(reason, result)` 在提供 result 时将其附到 `error.result`。未知 kind 报 `unsupported-maintenance-kind: <kind>`；训练类 kind 使用 `maintenance-training-not-enabled`。输入存储不可用、读取失败、输入缺失、kind 冲突和取消均有对应 reason；旧版 provider 缺失或抛错也会阻断。结果状态不在该 kind 的允许集合时，handler 抛出带结果的错误；blocked 结果和取消结果转为阻断错误。

## 数据集规划、隐私筛选与摘要

`packages/companion/src/maintenance/learning-dataset.js` 的 `makePlan`（内部函数）先验证记录为对象且 ID 非空、唯一，再按以下条件排除：显式排除 ID；状态为 `deleted`、`quarantined`、`superseded`；隐私级别无效或为 `restricted`；来源/refs provenance 缺失；kind 不在可选白名单；profile 不匹配；清洗后的文本为空。记录默认状态为 active、隐私为 normal。`sensitive` 未被此筛选逻辑排除。

选中记录按 source ID 排序，文本空白规整为单空格。SHA-256 与稳定 JSON 用于 `inputDigest`、`sourceDigest`、source fingerprint、快照 ID 和 artifact digest。预览只含来源标识、摘要、计数及排除原因，不含排除样本文本。快照包含选中样本和 lineage manifest；manifest 明确 `outcome: 'dataset-snapshot-only'`、`modelTraining: 'not-run'`。这些函数不写文件、不改内存、不训练或加载模型。

`summarizeLearningDatasetLedger` 对 snapshot 输入做只读摘要，按 profile、snapshot ID 排序，并列出 profile 集合；拒绝非数组或不具备 snapshot mode/manifest 的条目。它将每项 `modelTraining` 固定标记为 `not-run`，不汇总样本内容。

## 测试与变更影响

当前提供的核心代码和模块树没有列出这些组件对应的测试文件，因此本页不宣称具体测试覆盖。改动 lifecycle 状态/事件枚举时，应同步检查所有构造事件及消费 effects 的调用方；改动数据集筛选、稳定排序或摘要字段时，应检查 handler 的返回消费者及[学习数据集与快照](../learning_dataset_and_snapshots.md)中的 provider/store 契约。
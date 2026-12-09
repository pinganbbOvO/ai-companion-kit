# 记忆、反思与状态维护

`memory_reflection_and_state_maintenance` 的实现位于 `packages/companion/src`。模块为对话提供人物记忆、共享对话记录和可注入提示词的上下文，并支持独立的日记生成与查询。维护侧处理生命周期状态、记忆组织和主题规划，并将经授权的学习材料整理为带来源血缘的数据集快照。

## 架构与数据流

`memory.js` 中的 `Memory` 默认使用 v1 布局，显式选择 `layoutVersion: 2` 后由 `memory/store.js` 中的 `MemoryStore` 从记录和墓碑日志重建快照。检索适配器按主体和会话筛选候选，调用方审查后再交给 `budgetMemoryBlock` 渲染。检索限额按记录正文和回复计费，渲染限额还计入标签与分隔符。日记的 `auto` 命令可选读取近期记忆，由 `composeDiary` 生成候选，再由 `Diary.add` 保存。

```mermaid
flowchart LR
  M["Memory 记忆门面"] -->|默认布局| V["人物账本与对话日志"]
  M -->|显式选择 v2| S["MemoryStore 记录与墓碑"]
  M --> R["尾窗口或词面检索"]
  R --> C["调用方审查记录"]
  C --> B["budgetMemoryBlock 裁剪与渲染"]
  B --> P["提示词上下文"]
  M -->|可选近期记忆| A["日记 auto 命令"]
  A --> G["composeDiary 生成候选"]
  G --> D["Diary.add 保存条目"]
```

`lifecycle.js` 的 reducer 根据事件返回状态和效果，维护作业处理器通过作业输入存储读取输入并调用数据集、记忆组织或主题规划能力；数据集路径可检查来源快照并保存检查点。记忆组织通过存储事务提交经验证的计划并生成收据，主题存储按边界及来源证据版本校验提案。`LearningDatasetProvider` 经 `SourceLedger` 读取授权材料，发布带血缘的数据集快照，结果标记为 `modelTraining: 'not-run'`。来源撤回后，下游快照由调用方触发复查，再按来源状态更新。

```mermaid
flowchart LR
  E["生命周期事件"] --> L["生命周期 reducer"] --> F["状态与效果"]
  M["授权记忆快照"] --> O["记忆组织计划"] --> R["存储事务与收据"]
  J["维护任务"] --> P["LearningDatasetProvider"]
  P -->|读取授权材料并复查血缘| S["SourceLedger 来源账本"]
  P -->|发布快照并更新状态| D["LearningSnapshotStore"]
  T["主题规划"] --> U["TopicStore"]
  U -->|核对来源证据版本| S
```

## 核心组件文档

- `memory.js` 和 `memory/store.js` 提供兼容接口、文件持久化与记录校验。调整记录字段时，需同步检查检索、迁移和维护写入。 [记忆存储与记录](<memory_reflection_and_state_maintenance/memory_store_and_records.md>)
- `memory/tail-window-adapter.js`、`memory/lexical-adapter.js` 和 `memory/prompt-budget.js` 定义候选筛选、排序和文本预算。 [记忆检索与提示词预算](<memory_reflection_and_state_maintenance/memory_retrieval_and_prompt_budget.md>)
- 旧布局转换与迁移清单由迁移侧维护。 [记忆迁移](<memory_reflection_and_state_maintenance/memory_migration.md>)
- `diary-author.js` 与 `diary.js` 分别负责模型生成和本地存储，后者也提供 CLI。 [日记撰写与命令行](<memory_reflection_and_state_maintenance/diary_authoring_and_cli.md>)
- `lifecycle.js`、`maintenance/` 与 `autonomy/topic-store.js` 覆盖状态归约、任务入口、记忆组织和主题存储。 [状态与维护](<memory_reflection_and_state_maintenance/state_and_maintenance.md>)
- `learning/source-ledger.js` 管理授权视图、版本与撤回传播。`packages/companion/test/source-ledger.test.mjs` 覆盖用途隔离、血缘撤回和并发写入。 [学习来源账本](<memory_reflection_and_state_maintenance/learning_source_ledger.md>)
- `learning/dataset-provider.js` 与 `learning/snapshot-store.js` 协调预览、发布和失效标记。`packages/companion/test/learning-dataset-flow.test.mjs` 覆盖快照发布、重新读取与来源撤回后的失效。 [学习数据集与快照](<memory_reflection_and_state_maintenance/learning_dataset_and_snapshots.md>)
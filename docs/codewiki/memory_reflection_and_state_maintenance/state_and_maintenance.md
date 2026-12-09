# 状态与维护

本模块覆盖 companion 的生命周期状态归约、维护任务执行入口、记忆组织提案，以及按边界隔离的主题规划和持久化。代码分布于 `packages/companion/src/lifecycle.js`、`maintenance/`、`autonomy/topic-store.js`。生命周期 reducer 本身不执行任务或持久化；维护子系统将受限的模型输出转换为可验证计划，再由存储/事务端提交。

## 架构与数据流

```mermaid
flowchart TD
  L["生命周期事件"] --> R["lifecycle reducer"]
  R --> E["状态与 effects"]
  J["维护任务"] --> H["job handler"]
  H --> D["数据集预览与快照"]
  O["授权记忆快照"] --> MP["记忆组织 preview"]
  MP --> ME["execute 与事务收据"]
  G["来源材料与边界授权"] --> TP["主题规划 preview / execute"]
  TP --> TS["TopicStore 校验、去重与持久化"]
```

```mermaid
flowchart LR
  LC["生命周期与任务"] --> LD["学习数据集"]
  MO["记忆组织"] --> MS["记忆存储与记录契约"]
  TP["主题规划"] --> TS["主题存储"]
  TS --> SL["来源账本与隐私规则"]
```

主题及记忆组织共用隐私分类逻辑；记忆组织依赖 `memory/record-contract.js` 和记忆存储事务，主题存储读取来源账本并以来源证据版本检查陈旧数据。对应记忆接口详见[记忆存储与记录](memory_store_and_records.md)、[记忆检索与提示预算](memory_retrieval_and_prompt_budget.md)、[记忆迁移](memory_migration.md)；来源账本详见[学习来源账本](learning_source_ledger.md)。

## 子模块

- [生命周期与维护任务](state_and_maintenance/state_and_maintenance_lifecycle_and_jobs.md)：状态转换、维护作业输入与检查点、学习数据集预览/快照，以及任务阻断错误。
- [记忆组织](state_and_maintenance/state_and_maintenance_memory_organization.md)：授权来源选择、模型计划验证、幂等事务提交及收据重放。
- [主题规划与存储](state_and_maintenance/state_and_maintenance_topic_planning_and_store.md)：来源材料筛选、主题提案验证、边界/状态管理、原子文件保存与来源失效处理。

## 修改与验证提示

核心实现以纯函数校验和显式 ports/store 协作：调整数据契约时应同步检查调用方、持久化格式与幂等逻辑。生命周期状态集合及 job 状态定义见 `lifecycle.js`；数据集快照明确标记 `modelTraining: 'not-run'`，不等同于训练流程。主题存储有大小、数量、材料数和状态转换限制；记忆组织提交依赖事务与 receipts 的协调。包使用 Node.js ESM，要求 Node.js `>=18`，包脚本见 `packages/companion/package.json`。本页基于给定核心组件与该 manifest；未据此推断未列出的测试覆盖或部署保证。

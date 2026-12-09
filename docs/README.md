# 维护者索引

本页只做一件事：**你要做什么 → 读哪个文件**。内容都写在各自文件里，这里不复述。

| 你手上的事 | 去这里 |
|---|---|
| 改完代码想确认没弄坏东西 | `npm run verify`；判断标准见 [quality-baseline.md](quality-baseline.md) |
| 修改实现代码后更新给编码 Agent 使用的源码说明 | `npm run docs:generate`；新旧说明的权威切换、迁移验收与 PR 新鲜度门禁见 [code-docs/README.md](code-docs/README.md) |
| 不知道某个模块归谁、数据怎么流 | 全仓生成基线验收前读 [architecture.md](architecture.md)；之后按 [code-docs/README.md](code-docs/README.md) 的模块迁移状态读取对应说明 |
| 想确认某个能力在 Web / QQ 上到底算不算"可用" | [capability-matrix.md](capability-matrix.md) |
| 为后续 AI 会话确认芙兰总目标、约束与推进顺序 | [flandre-product-charter.md](flandre-product-charter.md) |
| 起服务、看日志 | [runbooks/start.md](runbooks/start.md) |
| 备份、迁移、恢复，或演练一次恢复 | [runbooks/backup-restore.md](runbooks/backup-restore.md) |
| 发版、回滚 | [runbooks/release.md](runbooks/release.md) |
| 做一次真实 QQ T9 验收（操作顺序、停手条件、脱敏留证） | [runbooks/flandre-t9-acceptance.md](runbooks/flandre-t9-acceptance.md) |
| 某个决定要不要重开讨论 | [decisions/README.md](decisions/README.md) |
| 写一份带日期的验收记录 | [reports/README.md](reports/README.md) |
| 按 LoopForge SOP 走一次维护 | [maintenance/sop-inputs.md](maintenance/sop-inputs.md) |
| 按总纲领取可独立派发的任务、核对依赖与验收 | [maintenance/flandre-task-pack/README.md](maintenance/flandre-task-pack/README.md) |
| 核对旧 K01–V07 七项基础批次的交付证据 | [maintenance/flandre-implementation-backlog.md](maintenance/flandre-implementation-backlog.md) |
| 查看路线图小目标、适用 SOP 和剩余前置条件 | [maintenance/roadmap-sop-queue.md](maintenance/roadmap-sop-queue.md) |
| 查看芙兰交付目标、优先级与验收标准 | [maintenance/flandre-delivery-okr.md](maintenance/flandre-delivery-okr.md) |
| 查人格与提醒工具选择的评测用例和评分规则 | [maintenance/flandre-persona-tool-eval-cases.md](maintenance/flandre-persona-tool-eval-cases.md) |

## 权威顺序

1. **用户在当前对话中的明确决定**决定产品方向；[芙兰项目总纲](flandre-product-charter.md)汇总已确认方向，并规定实施边界。
2. **详细契约**定义各模块如何实现总纲目标；若其中的旧产品默认与总纲冲突，以总纲为准，并在任务证据中记录冲突及最小对齐改动。
3. **代码与测试**是当前行为的事实来源；`npm run verify` 的退出码是离线门禁。代码和测试证明“现在怎样”，不推翻用户已确定的“应该怎样”。
4. **决策底稿、路线图与 OKR**记录曾经的工程取舍、执行阶段和验收状态；里面标为“工程默认”“待用户确认”的条目不是用户决定。标为历史/过期的状态不得当作当前进度。
5. **历史报告、研究稿和教程**只提供其日期、范围内的证据或背景，不自动定义当前架构、模型供应商或产品方向。
6. **LoopForge**记录执行与审批，不是产品契约来源或测试依据。

容易混淆的旧资料：`flandre-project-plan.md` 已标记为历史讨论稿；`快速开始`、`完整教程` 和 `小黑盒/` 中的 DeepSeek、DSH、旧桥接步骤属于旧项目教程，不是当前芙兰的模型或运行指引。研究稿是静态研究，不证明当前能力。

产品级契约仍在原有文件里，本文档只链接：`flandre-memory-contract.md`（记忆）、`flandre-task-admin.md`（任务工具）、`flandre-target-design.md`（目标设计）、`flandre-presence.md`（在场）、`flandre-decisions.md`（决策原文）、`flandre-execution-plan.md`、`flandre-persona-core.md` / `flandre-persona-scenarios.md` / `flandre-persona-anti-patterns.md`（人格）。

## 目录约定

```text
AGENTS.md               AI 协作入口（短，只有命令与硬边界）
docs/README.md          本页：维护者索引
docs/architecture.md    模块职责、数据流、改动落点
docs/quality-baseline.md 不许退步的条目 + 每条的验证方式 + 已知限制
docs/capability-matrix.md 渠道 × 能力 × 状态 × 证据
docs/runbooks/          启动 / 备份恢复 / 发布 / T9 真实验收
docs/decisions/         决定、理由、否决方案、重开条件
docs/reports/           带日期的实际验收记录
docs/maintenance/       LoopForge SOP 的输入与产物约定
```

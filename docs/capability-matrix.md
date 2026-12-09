# 能力矩阵（渠道 × 状态 × 证据）

状态只有四种，别混：

- `已离线验证`：有测试真实跑过该代码路径（不代表真实渠道可用）。
- `已接线未验收`：代码与接线测试都在，但没在真实渠道/浏览器里走过。
- `规划`：目标设计里有，代码未接。
- `未接入`：本渠道没有这块能力。

**真实渠道验收一律待用户产品决策后执行**；任何"已验收"必须有 `reports/` 里的一份带日期记录。

本批本地核心、深浅睡眠与渠道接线的权威进度见 [实施任务账本](maintenance/flandre-implementation-backlog.md)，过程与命令证据见 [恢复验收记录](reports/flandre-implementation-recovery-2026-11-27.md)。库级能力通过不能代替渠道组合验收。

## 内部维护（库级）

| 能力 | 状态 | 证据 | 限制 |
|---|---|---|---|
| 深睡眠执行维护，完成或受阻后进入浅睡眠 | 已离线验证 | `packages/companion/test/lifecycle.test.mjs`、`agent-loop-lifecycle-host.test.mjs`、`agent-loop-maintenance-integration.test.mjs` | 合成作业和临时账本；渠道组合验收见实施账本 |
| 学习数据清洗、来源版本与结果持久化 | 已离线验证 | `maintenance-learning-dataset.test.mjs`、`maintenance-job-handler.test.mjs`、`agent-loop-maintenance-integration.test.mjs` | 显式输入 provider；缺输入记 blocked；不扫描真实数据、不训练 LoRA |
| 主动提案 speak/wait/silence 校验 | 已离线验证 | `packages/companion/test/proactive-decision.test.mjs` | 只校验外部提案，不能证明模型自然度或自主话题生成；渠道接线见实施账本 |
| 运行时模型 HTTP 适配与结构化输出 | 已离线验证 | `packages/companion/test/runtime-provider.test.mjs` | fake fetch；没有真实供应商调用验收 |
| 由模型生成 speak/wait/silence 提案 | 已离线验证 | `packages/companion/test/interaction-decision.test.mjs` | F04→F05→F07 合成链路；尚未接入默认唤醒或渠道投递 |
| 有来源的记忆整理预览与应用 | 已离线验证 | `packages/companion/test/memory-organizer.test.mjs` | 合成 Memory 与显式 grant；未注册为维护作业，未授权真实资料 |
| 有来源的话题规划与窗口状态 | 已离线验证 | `packages/companion/test/topic-planner.test.mjs` | 合成来源与临时 TopicStore；未注册为维护作业，规划不发送消息 |
| 稳定人格/关系/窗口习惯参考投影 | 已离线验证 | `packages/companion/test/persona-context-flow.test.mjs` | Role 支持有界参考文本；主宿主未接线，F14 情绪保持 unavailable |

## 陪伴核心

本批 CLI / QQ / Web 接线已完成离线组合验收（实施账本 7/7）：不同合成渠道账号显式绑定同一记忆主体，共享长期事实、隔离窗口历史；深睡眠暂存、唤醒决策、失败后保留与下一轮消费、单次投递终态均有 `examples/flandre/test/i06-shared-entry-wiring.test.mjs` 的 32 项回归。CLI 可以不连接 QQ 独立启动。真实模型决策 provider 尚未验收；没有该 provider 时首次唤醒默认等待，不代表已实现自然主动聊天。命令与限制见 [组合验收记录](reports/flandre-implementation-recovery-2026-11-27.md)。

| 能力 | Web | QQ | 证据 | 说明 |
|---|---|---|---|---|
| 多轮对话与上下文预算 | 已离线验证 | 已离线验证 | `packages/companion/test/context-budget.test.mjs`、`brain-context-budget.test.mjs`、`examples/flandre/test/qq-context-budget-wiring.test.mjs` | 预算上限有断言 |
| 人格与身份边界 | 已离线验证 | 已离线验证 | `role-dialogue.test.mjs`、`persona-core-integration.test.mjs`、`qq-alignment.test.mjs`、`persona-web-wiring.test.mjs` | 自然度需人工评估 |
| 连续消息 / 打断 / 合并 | 已离线验证 | 已离线验证 | `agent-loop-coalesce.test.mjs`、`agent-loop-lifecycle.test.mjs`、`inbox-window.test.mjs` | 未做真实网络注入 |
| 记忆读写与检索 | 已离线验证 | 已离线验证 | `memory-v2.test.mjs`、`memory-retrieval-wiring.test.mjs`、`lexical-retrieval-wiring.test.mjs` | 检索为词法级适配器 |
| 记忆迁移 v1→v2 | 已离线验证 | 已离线验证 | `memory-migrate.test.mjs` | 仅合成样本 |
| 媒体（表情/图片） | 已离线验证 | 已离线验证 | `media-pipeline.test.mjs`、`media-contracts.test.mjs` | 真实素材发送未验收 |

## 主动性 / 在场

| 能力 | Web | QQ | 证据 |
|---|---|---|---|
| 在场状态与会话 | 已离线验证 | 已离线验证，默认关闭 | `presence-session.test.mjs`、`presence-persistence.test.mjs`、`presence-qq-adapter.test.mjs` |
| 在场状态持久化与重启 | 已离线验证：保留冷却，不重放旧气泡 | 已离线验证：保留冷却、每日额度和投递台账 | `web-presence-persistence.test.mjs`、`qq-presence-wiring.test.mjs` |
| 对话跟进与重启 | 已离线验证在场互动策略 | 已离线验证：从对话和任务台账重建 | `presence-interaction.test.mjs`、`followup-restart.test.mjs` |
| 主动联系（安静时段 / 次数上限 / 取消） | 已离线验证 | 已离线验证，仅私聊 owner；真实长时观察待授权 | `qq-presence-wiring.test.mjs`、`presence-web-wiring.test.mjs`、`scripts/acceptance/run.mjs --offline --suite=C` |
| 定时静默唤醒（她自己的生活） | 未接入 | 未接入 | 独立包 `packages/own-life/test/own-life.test.mjs` 有离线测试，不能证明芙兰宿主接入 |
| 状态查询 API | 已离线验证 | — | `companion-status-presence-api.test.mjs`、`server-workflow.test.mjs` |

## 工具与外部能力

| 能力 | 状态 | 证据 |
|---|---|---|
| 工具注册 / 确认 / 空实现分离 | 已离线验证 | `tool-registry.test.mjs`、`tool-confirmation.test.mjs` |
| 任务管理（提醒的创建/取消/失败） | 已接线未验收 | `qq-task-admin.test.mjs`、`task-admin-tools.test.mjs`、`task-outcome-wiring.test.mjs` |
| 模型真的会选工具 | **未评估** | 需真实模型预算；`scripts/eval-flandre-persona-ab.mjs` 是入口，未在 CI 跑 |
| 作用域守卫（群聊边界） | 已离线验证 | `qq-scope-guard.test.mjs` |
| 手机控制 MCP | 未评估 | `npm run phone:test`（selftest，未纳入本轮） |
| QQ 空间 MCP | 未评估 | `npm run qzone:test`（selftest，未纳入本轮） |

## 配置 profile

| 场景 | 配置 | 状态 |
|---|---|---|
| 最小心智模型（关检索） | `examples/flandre/config.example.json` 默认 | 与检索相关的能力降级；示例默认值等于"新用户开箱行为" |
| 开启词法检索 | 同一文件里检索开关 | 已离线验证其接线；真实效果未验收 |

改动示例默认值等于改动产品行为，按 `quality-baseline.md` 的 B1/B2/B4 看待。

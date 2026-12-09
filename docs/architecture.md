# 架构与改动落点

只写**改东西之前必须知道的事实**：谁负责什么、一次消息怎么流过、改动该落在哪。行号会漂移，按键名/文件名定位。

产品方向以 [芙兰产品总纲](flandre-product-charter.md) 为准；新任务见[总纲实施任务包](maintenance/flandre-task-pack/README.md)，旧基础批次接线与验收证据见[七项账本](maintenance/flandre-implementation-backlog.md)。库模块存在不等于各渠道已完成接入。

## 顶层

```text
packages/companion    库：记忆、角色、模型循环、拟人化、在场、媒体、工具注册
packages/own-life     遗留周期提示器，未接入芙兰；不是当前深浅睡眠/自主生活实现
packages/phone-mcp    手机控制 MCP（ADB），有 selftest
packages/qzone-mcp    QQ 空间 MCP（说/看/赞/评），有 selftest
packages/qzone        一次性开空间的小工具
examples/flandre      本地 CLI（cli.js）、QQ 窗口（qq.js）、Web 窗口（server.js）、角色卡、共享配置
scripts               维护脚本：自检、统一入口、本地测试台、验收矩阵、人格评估、重启
tools                 给不懂命令行的人用的 .bat / install-node.ps1
docs/                 维护文档（本目录）与产品级契约
```

## companion 库内部分层

| 文件 | 职责 | 改这里会波及 |
|---|---|---|
| `src/lib.js` / `src/index.js` | 对外导出面 | 所有消费者；`check.mjs` 会断言导出名 |
| `src/brain.js` | 模型循环、工具调用、网络重试、上下文裁剪 | 成本、延迟、工具真实执行 |
| `src/agent-loop.js` | 消息批处理、定时任务、turn 边界、关闭语义 | 连续消息、打断、重启语义 |
| `src/lifecycle.js` | 活动、深睡眠维护、浅睡眠及唤醒的纯状态迁移 | 宿主睡眠、维护作业状态；不调用模型或投递 |
| `src/maintenance/learning-dataset.js` | 分口径学习数据预览、清洗与来源版本快照 | 学习材料；不是 LoRA 训练，不读取真实数据目录 |
| `src/maintenance/job-handler.js` | 将显式输入 provider 接到真实清洗函数，返回可持久化 preview/snapshot | AgentLoop 内部维护；缺输入/未知作业/未启用训练记录 blocked |
| `src/proactive-decision.js` | 校验外部提供的 speak/wait/silence 提案 | 时效、拒绝和去重；不生成话题、不自动投递 |
| `src/autonomy/context-builder.js` / `decision-provider.js` | 构建有界决策快照，并用 F05 生成 speak/wait/silence 提案 | 提案生成已离线验证；默认唤醒、控制器和渠道仍未接线 |
| `src/autonomy/interaction-ledger.js` / `source-ledger.js` | 持久互动事实、来源版本和有效性投影 | 合成材料已离线验证；不读取真实运行数据 |
| `src/maintenance/memory-organizer.js` | 有来源的记忆整理预览与事务应用 | 合成授权下离线验证；尚未注册到维护作业 |
| `src/autonomy/topic-store.js` / `src/maintenance/topic-planner.js` | 规划、保存及按来源版本读取窗口话题 | 合成来源下离线验证；不生成投递内容或发送消息 |
| `src/autonomy/persona-context.js` | 读取稳定人格并投影有界关系/窗口习惯参考 | Role 可渲染参考信息；主宿主尚未接线，情绪仍可为 unavailable |
| `src/inbox.js` / `conversation-window.js` / `context-budget.js` | 收件箱、会话窗口、预算 | 上下文正确性与 token 成本 |
| `src/memory.js` + `src/memory/` | v1 门面；v2 存储、迁移、记录契约、隐私规则、检索适配器 | **用户记忆数据**，改动风险最高 |
| `src/role.js` | 角色卡 → system prompt + 体检 | 人格边界 |
| `src/humanize.js` | 拟人化切分与打字延迟 | 观感，不影响语义 |
| `src/wake.js` / `followup-policy.js` | 唤醒判定、跟进的取舍 | 主动性边界 |
| `src/reply-alignment.js` | 回复与上下文的对齐 | 人格一致性 |
| `src/presence*.js` + `src/presence/` | 在场状态、会话、QQ 适配、持久化 | 主动联系与重启语义 |
| `src/media/` | 媒体能力、契约、管线、存储 | 表情包/图片链路 |
| `src/tools/` | 工具注册表与确认 | 工具能力与安全确认 |
| `src/diary*.js` | 日记写入 | 用户可见产物 |

## 一次 QQ 消息的最小路径

`qq.js`（OneBot 接入 / 唤醒判定 / 确定性短答 / 污染过滤）→ `agent-loop`（合并、排队、turn 边界）→ `conversation-window` + `context-budget`（带什么上下文）→ `memory`（检索与写回）→ `role` + `brain`（提示与模型）→ `actions` / `tools`（真实执行）→ 投递结果记录。

要点：**模型生成、工具执行、消息投递是三个独立状态**，未发出的内容不能记成已送达。

## 数据与配置

- 真实配置：`examples/flandre/core.config.local.json` 为共享模型配置，`config.local.json`、`qq.config.local.json` 为渠道配置（均 git 忽略，凭据内容不进入提交与文档）。`runtime-config.js` 解析共享模型身份；显式空模型/地址不能回退旧供应商。
- 示例配置：`*.config.example.json`——默认值会决定"新用户开箱行为"，改动等于产品行为改动。
- 运行时数据：`data/`（git 忽略）。记忆 v1 是 `people.json` + `turns.jsonl`；v2 是 `records.jsonl` / `tombstones.jsonl` / `index.json` / `manifest.json` / `backup/`。

## 改动落点判据

- 只影响一个渠道的表现 → `examples/flandre` 的接线层。
- 影响所有消费者的语义 → `packages/companion/src` 对应模块，并同步其 `test/`。
- 主动话题、等待或沉默的选择 → 总纲与 `proactive-decision` 的提案/校验边界；人格决策不能用定时概率替代。`wake/followup-policy` 保留其已有唤醒/显式提醒安全门职责，不把遗留 `own-life` 当新宿主。
- 只影响维护流程 → `scripts/` 与 `docs/`。

## 现有维护脚本

| 脚本 | 用途 | 是否联网/调模型 |
|---|---|---|
| `scripts/verify.mjs` | 统一离线入口：发现全部测试 + 结构检查 + 文档结构 | 否 |
| `scripts/check.mjs` | 语法 / 导入 / 行为冒烟 / 脱敏扫描 | 否 |
| `scripts/check-patterns.mjs` | 脱敏规则唯一事实源（含阻断级别） | 否 |
| `scripts/flandre-test-dashboard.mjs` | 本地 127.0.0.1 只读测试台，固定 profile，输出脱敏 | 否 |
| `scripts/acceptance/` | 离线验收矩阵与"未覆盖就明说未覆盖"的框架 | 否（模型是 stub） |
| `scripts/eval-flandre-persona*.mjs` | 人格对照评估 | **是**，需要真实模型与预算 |
| `scripts/restart-flandre.mjs` | 重启辅助 | 否 |

真实渠道验收清单：`scripts/acceptance/real-qq-checklist.md`（当前只跑 dry-run 计划，不发送）。

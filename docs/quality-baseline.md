# 不许退步的基线

这是**验收约定**，不是功能愿望清单。每条写清：用户能看到的后果、今天的证据、层级、适用范围、已知限制。

- 证据一律给**命令或测试文件**，不给"通过率"这种会过期的数字。
- 层级只有三种：`结构`（能解析/存在/形状对）、`行为`（离线跑真实代码路径）、`真实验收`（真模型 / 真渠道 / 真浏览器）。**结构 ≠ 行为 ≠ 真实验收**。
- 只有"已验收"的能力才是基线；尚未交付的记 `未接入` 或 `规划`，**不能写成"已退化"**。

## 基线条目

| # | 保护面 | 契约（违反即是回归） | 证据（今天的命令/文件） | 层级 | 适用范围 | 已知限制 |
|---|---|---|---|---|---|---|
| B1 | 记忆删除 | 被删除的事实不会因普通检索或恢复流程悄悄复活；tombstone 优先于 records | `packages/companion/test/memory-v2.test.mjs`、`memory-contract.test.mjs`、`scripts/memory-restore-drill.test.mjs` | 行为 | 记忆 v2 | 备份里仍留有删除前的快照，恢复后必须重放 tombstone，见 `runbooks/backup-restore.md` |
| B2 | 记忆隔离 | 不同用户的数据不串；无 userId 的记录不得猜测归属 | `packages/companion/test/memory-privacy.test.mjs`、`memory-regression.test.mjs` | 行为 | 记忆 v1→v2 | 真实多账号场景未验收 |
| B3 | 迁移完整性 | 迁移前有可校验备份；源文件哈希前后一致；二次运行零变更 | `packages/companion/test/memory-migrate.test.mjs` | 行为 | 记忆 v1→v2 | 未对真实用户数据跑过；只跑合成样本 |
| B4 | 任务工具诚实 | 不能只说"已提醒"却没有任务；工具失败不得记成功 | `packages/companion/test/tool-registry.test.mjs`、`examples/flandre/test/qq-task-admin.test.mjs`、`task-outcome-wiring.test.mjs` | 行为 | QQ + Web | 模型**真的会不会选工具**未评估（需真实模型预算） |
| B5 | 投递终态 | 生成、执行、投递三种状态分开记；未发出不得记为已送达 | `packages/companion/test/transport-onebot.test.mjs`、`examples/flandre/test/qq-workflow.test.mjs`、`qq-model-failure.test.mjs` | 行为 | QQ | 真实 QQ 端到端未验收 |
| B6 | 主动性边界 | 安静时段、次数上限、取消、去重仍然有效；重启语义明确 | `packages/companion/test/presence-runtime.test.mjs`、`presence-session.test.mjs`、`examples/flandre/test/followup-restart.test.mjs` | 行为 | QQ + Web | 真实时间跨天未验收（用假时钟） |
| B7 | 人格边界 | 已认可的身份与边界保持；不得靠单句模板假装自然 | `packages/companion/test/role-dialogue.test.mjs`、`persona-core-integration.test.mjs`、`examples/flandre/test/qq-alignment.test.mjs` | 结构 + 行为 | 全渠道 | 自然度只能人工评估；字符串断言不能代表质量 |
| B8 | 并发与恢复 | 连续消息、打断、重复回执不重复执行高影响操作 | `packages/companion/test/agent-loop-coalesce.test.mjs`、`agent-loop-lifecycle.test.mjs`、`inbox-window.test.mjs` | 行为 | 全部 | 真实网络断线未注入 |
| B9 | 成本与延迟 | 无界工具循环/重试被阻断；上下文有预算上限 | `packages/companion/test/context-budget.test.mjs`、`brain-context-budget.test.mjs`、`examples/flandre/test/qq-context-budget-wiring.test.mjs` | 行为 | 全部 | 真实 provider 用量未纳入统计 |
| B10 | 密钥不进提交 | 高置信凭据形状即阻断 | `scripts/check-patterns.test.mjs`、`scripts/secret-gate.test.mjs`（含独立扫描门禁 exit 0→1 与 check 失败数恰好 +2 的证明） | 结构 | 全仓库 | 形状识别有误判可能；真实密钥只允许存在于 git 忽略的 `*.config.local.json` |
| B11 | 检查不失真 | 零发现、发现未跑、发现不可读、非预期 skipped/todo/cancelled、无汇总都不能算通过；PARTIAL 不得冒充基线 | `scripts/verify-entry.test.mjs`、`scripts/sanitization-gate.test.mjs` | 结构 | 维护入口 | 远端 CI 与分支保护未验证 |
| B12 | 内部维护与睡眠 | 深睡眠普通消息暂存并保留原时间；可执行维护完成或受阻后进入浅睡眠；已完成结果重启不重做，在途作业不能被并发 sleep/resume 覆盖或重复执行 | `packages/companion/test/lifecycle.test.mjs`、`agent-loop-lifecycle-host.test.mjs`、`agent-loop-maintenance-integration.test.mjs` | 行为 | AgentLoop 宿主核心 | 临时账本与合成数据；真实宿主及渠道组合验收另见实施任务账本 |
| B13 | 学习材料诚实 | 使用真实 P03 清洗、排除 deleted/restricted/其他口径，保存来源和版本；输入缺失及未启用训练记 blocked，数据快照不得称为训练完成 | `packages/companion/test/maintenance-learning-dataset.test.mjs`、`maintenance-job-handler.test.mjs`、`agent-loop-maintenance-integration.test.mjs` | 行为 | P03 / I05 | 不读取真实数据、不训练或切换 LoRA |

## 已知告警基线（机器可读，逐条对照）

`scripts/warning-baseline.json` 是**逐条**基线：每条记 `(规则 id, 文件, 命中次数)`，共 19 条 / 56 次命中，全部是 `windows-path` 与示例 `qq-number`。

`npm run check` 的判定：

- 基线里没有的条目 → **新增告警，失败**；
- 基线里有但命中次数变了 → **数量变化，失败**；
- 基线里有但已经不再命中 → **过期条目，失败**（修好了就删掉那条）。

重新生成（生成结果必须人工审查后再提交，不要"更新到绿"）：

```bash
# 打印：stdout 只有一个可 JSON.parse 的对象（不写文件、不含颜色与标题）
node scripts/check.mjs --print-warning-baseline

# 落盘：cmd.exe / bash
node scripts/check.mjs --print-warning-baseline > scripts/warning-baseline.json

# 落盘：PowerShell（`>` 会写成 UTF-16/BOM，Node 再读会解析失败）
node scripts/check.mjs --print-warning-baseline | Set-Content -Encoding utf8 scripts/warning-baseline.json
```

这样不会出现"总数量没变、但来源被换掉"的掩盖。真实凭据形状不在基线机制内，命中即阻断。

**豁免面**：没有任何文件被整体跳过。`README.md` 只豁免**低置信告警**（它的示例里有本机路径），高置信凭据在 README 里照样扫描并阻断——文档不能成为泄漏旁路。

注意：测试与脚本里出现的合成路径/账号必须**在运行时拼装**，否则本仓库自己的测试文件就会成为新的告警来源。

## 明确未覆盖（不得当成已通过）

- 真实模型调用：人格自然度、工具选择、话术质量 —— 需预算，人工触发，见 `scripts/eval-flandre-persona-ab.mjs`。
- 真实 QQ / SnowLuma 链路收发、重连、限速恢复。
- Web 浏览器实际交互与持久化。
- 远端 CI 真跑、GitHub 分支保护状态。
- 恢复 RPO/RTO、备份中已删除事实的保留期、主渠道优先级：**待用户产品决策**，不得由测试数字推定。

## 加一条基线时

1. 先写"用户能看到的后果"和一条能变红的命令；
2. 跑一次并记录当天结果到 `reports/`；
3. 只有真实验收过才升到 `真实验收` 层级；
4. 只锁**有价值的少数**：不锁 TODO 数量、行数、测试计数这类可以用"改善数字"糊弄的指标。

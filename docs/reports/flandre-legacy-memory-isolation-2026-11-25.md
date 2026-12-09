# M02 · 无来源旧近期轮次保守隔离（独立离线候选）

- 日期：2026-11-25
- 任务：M02（`docs/maintenance/flandre-next-task-queue.md` 中的“为无来源旧记录建立保守隔离读策略”）
- 状态：**独立离线产品候选，待正式 LoopForge 验收**。本文不冒充平台 Run、LoopForge 验收或真实 QQ/模型验收。
- 范围：只覆盖本候选；不负责其他会话、其他工作树或队列状态。

## 1. 候选与隔离边界

| 项 | 值 |
| --- | --- |
| 固定基线来源 | `%LOCALAPPDATA%/Flandre/releases/shared-p1-20261125` |
| 固定 Git SHA | `8924b6ce2158a73b3bd2bb895d0bea300a8b9395` |
| 独立候选目录（Git 外目录） | `%LOCALAPPDATA%/Flandre/candidates/m02-legacy-isolation-20261125` |
| 候选分支 | `candidate/m02-legacy-isolation`（与固定 SHA 同一提交，未提交） |
| 候选 .git | 独立克隆，自带 `.git`；不是归档工作树或主工作树的 worktree |
| 主树新增文件 | 仅本报告 `docs/reports/flandre-legacy-memory-isolation-2026-11-25.md` |

未触碰归档工作树与主工作树的既有文件；未提交、未推送、未部署；未调用真实模型或 QQ；未读真实数据/配置；未改队列；未改旧测试。

## 2. 产品改动

只改候选中的：

- `examples/flandre/temporal-memory.js`（+22 行，读路径过滤）
- 新增 `examples/flandre/test/temporal-memory-legacy-isolation.test.mjs`

未改 `packages/companion/src/memory/retraction.js`；旧模式、历史写入与账本写入均未改。

### 2.1 代码核对结论与收紧规则

`retraction.js` 的 `blockedHistoryTurnKeys` 只在 `where + userId + eventId` 全等时排除整轮；完整旧值兜底只能命中逐字相同的文本。没有稳定 `eventId` 的旧历史无法与任何一次纠删建立可核对关联，因此“有来源纠删”本身不能证明历史无来源轮次没有被改写。

据此采用任务允许的收紧规则：

> 只要当前用户当前 scope 或关联共享 scope 中存在**已纠正 / 已删除的结构化事实**（`fact` / `trait` / `topic` 的 `correction.status` 为 `superseded` 或 `deleted`，或带 tombstone），`readTemporalRecent` 就过滤该 scope 近期窗口内**没有稳定 `eventId`** 的 chat 轮次。

触发信号只看已纠删事实 / tombstone：

- `quarantined`（隔离清空）不触发；
- 单纯时间过期不触发（过期是检索期属性，不改 `correction.status`）；
- 有来源原轮仍由既有来源索引阻断；
- 其他有来源轮、其他用户、非关联 scope 不受影响；
- 共享 Web + QQ 账本中一条已纠删事实会同时隔离两个入口的无来源轮次，但不跨用户。

### 2.2 明确取舍

- 触发后，升级前最近十分钟内（最多十轮）没有 `eventId` 的近期原话会一并从模型读取中消失，即使它与被纠删事实无关。
- 这是保守隔离：宁可暂时失去无法归因的旧上下文，也不让可能被改写过的旧说法继续进入提示词。
- 不声称已对旧值做语义清洗；长期侧仍不开放原话召回。
- 只有新的、带稳定 `eventId` 的宿主写入轮次会继续正常出现。

### 2.3 宿主写入 eventId 路径核查

- Web：`examples/flandre/server.js` 每轮生成 `turnId = randomUUID()`，经 `brain.reply({ turnId })` 写入；`packages/companion/src/brain.js` 的 `memory.logTurn` 把它写成 turn ref 的 `eventId`。新 Web chat 轮次带稳定 id。
- QQ：`examples/flandre/qq.js` 的 `scopeEventId` 在适配层未给 `eventId` 时，用 `key + messageId + receivedAt` 派生非空稳定身份；窗口把身份带回消息快照，`handleBatch` 用 `last.messageId || last.eventId` 写入 turn。新 QQ 用户 chat 轮次带稳定 id。
- 主动/排程轮次（`proactive-followup` / `reminder` 等）可能没有 `eventId`，但它们本来就被 `(!row.kind || row.kind === 'chat')` 排除在近期历史之外，不受本次隔离影响。
- 残余边界：若未来某条合成 chat 路径既没有 `messageId` 也没有 `eventId`，在触发隔离后会被丢弃；当前 Web/QQ 用户 chat 写入路径未发现该缺口。

## 3. 验证顺序、命令与退出码

全部在候选目录执行；日志与机器可读证据在候选 `evidence/`。下表中的路径均为相对候选目录或环境变量路径，不含真实用户绝对路径。

### 3.1 产品改动后：语法 / 导入 / lint / 旧 CI（先于新增测试）

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 01 | `node --check examples/flandre/temporal-memory.js` | 0 | 语法通过 |
| 02 | `node --input-type=module -e "await import('./examples/flandre/temporal-memory.js')"` | 0 | 导入与导出通过 |
| 03 | `git diff --check` | 0 | 无空白错误 |
| 04 | `npm run check` | 0 | 241 通过 / 0 失败 / 18 条既有告警 |
| 05 | `node --test examples/flandre/test/temporal-memory-invalidation.test.mjs examples/flandre/test/temporal-memory-mode.test.mjs` | 0 | 9/9 |
| 06 | `npm run verify`（旧 CI） | 0 | 85 个文件、1032 条；结构 241/0/18 |

### 3.2 新增最小有效测试

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 07 | `node --check examples/flandre/test/temporal-memory-legacy-isolation.test.mjs` | 0 | 语法通过 |
| 08 | `node --test examples/flandre/test/temporal-memory-legacy-isolation.test.mjs` | 1 | 首次夹具复用了被纠删事实的 `eventId`，该有来源轮被既有来源索引正确阻断；属夹具问题，不是产品失败 |
| 08b | 同上（改用独立 `eventId`，并显式断言原轮仍被阻断） | 0 | 3/3 通过 |

新增测试覆盖：

1. 已纠正事实触发无来源轮隔离；有来源原轮仍被阻断；其他有来源轮、其他用户、非关联 scope 正常；新写入的带 `eventId` 轮次保留。
2. tombstone 触发隔离；`quarantined` 与单纯过期不触发。
3. 共享 Web + QQ 账本中一条已纠删事实同时隔离两个入口的无来源轮次，但不跨用户。

### 3.3 固定基线覆盖率（LCOV + 变更可执行行）

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 09 | `node --test --experimental-test-coverage --test-coverage-include=examples/flandre/temporal-memory.js --test-reporter=lcov --test-reporter-destination=evidence/m02.lcov examples/flandre/test/temporal-memory-legacy-isolation.test.mjs` | 0 | LCOV 生成 |
| 09b | 同上（最终仅包含变更文件；首次额外包含未变更的 `retraction.js`） | 0 | 最终 LCOV 只含 `temporal-memory.js` |
| 10 | `node scripts/acceptance/git-diff-coverage.mjs --base 8924b6ce2158a73b3bd2bb895d0bea300a8b9395 --candidate-root . --lcov evidence/m02.lcov --threshold 98 --json evidence/diff-coverage.json` | 1 | 首次因 LCOV 多出未变更 `retraction.js` 记录触发 `LCOV_STALE_RECORD`，fail-closed；并非变更行未覆盖 |
| 10b | 同上（使用只含变更文件的最终 LCOV） | 0 | **11/11 可执行变更行，100%，门槛 98%** |

最终覆盖率证据：`evidence/diff-coverage.json`，`status=pass`，`numerator=11`，`denominator=11`，`missingLines=0`，`problems=[]`。

### 3.4 全量回归与离线 B

| # | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 11 | `npm run verify`（含新测试） | 1 | 仅因证据 `diff-coverage.json` 含真实绝对路径，被结构检查判为新增告警；非测试失败 |
| 11b | 同上（证据路径已脱敏为 `<candidate>` 后） | 0 | 86 个文件、1035 条；结构 242/0/18 |
| 12 | `node scripts/acceptance/run.mjs --offline --json evidence/offline-b.json` | 0 | **B 18/18 通过，0 失败，0 未覆盖，150 步全通过**；C/D/E 未选，真实 QQ 清单未执行 |
| 13 | `npm run verify`（最终树） | 0 | 86 个文件、1035 条；结构 242/0/18 |
| 14 | `npm run check`（最终树） | 0 | 242 通过 / 0 失败 / 18 条既有告警 |
| 15 | `npm run check`（证据清单更新后） | 0 | 242 通过 / 0 失败 / 18 条既有告警 |

离线 B 证据：`evidence/offline-b.json`，`mode=offline`，`exitCode=0`，`totals={selected:18,passed:18,failed:0,notCovered:0,steps:150,failedSteps:0}`。`realQqManualChecklist.executed=false`，离线桩不能替代平台验收。

## 4. 候选证据

候选目录 `evidence/` 保存：

- `01`–`15` 各步骤日志；`commands.log` 逐条记录时间、标签、退出码与命令；
- `m02.lcov`、`diff-coverage.json`；
- `offline-b.json`；
- `m02-product.patch`、`m02-new-test.patch`；
- `manifest.txt`（固定 SHA、HEAD、Node/npm 版本、`git status`、`git diff --stat`、文件清单）。

证据中的候选绝对路径已替换为 `<candidate>`，避免把本机路径写进可扫描文件；精确路径见本报告第 1 节。

## 5. 边界与结论

- 本候选是 M02 的**独立离线产品候选**，不等同于 LoopForge 平台 Run，也不等同于真实 QQ、真实模型或真实验收。
- 未提交、未推送、未部署；未改队列；未改真实数据/配置；未改旧测试。
- 旧模式、历史与账本写入保持不变；改动仅影响 temporal-rag 的近期历史读取。
- 已知取舍：关联 scope 一旦出现已纠删结构化事实，所有无稳定 `eventId` 的近期 chat 轮次都会被保守隔离；这是有意选择，待正式 LoopForge 验收时确认是否符合产品预期。
- 其他会话、其他工作树与队列状态不由本候选负责。
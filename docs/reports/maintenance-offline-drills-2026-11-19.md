# 维护离线验收演练报告（2026-11-19）

这是**实际运行记录**，不是承诺。按 `docs/reports/README.md` 四段式；没跑的写在 §5"未覆盖"，不写"应该没问题"。

## 1. 范围与版本

| 项 | 值 |
|---|---|
| 仓库 | `D:\2024_code\Apython_code\ai-companion-kit` |
| 分支 / HEAD | `codex/flandre-mvp-checkpoint` / `77cc499` |
| 起始工作树 | 20 个已跟踪修改 + 91 个未跟踪条目（`git status --porcelain` 共 111 条）。**运行期间被另一会话持续改动，见 §2.5** |
| 运行时 | Node v24.14.1 / npm 11.11.0 / Windows |
| git 操作 | **没有** add / commit / stash / push / checkout / reset / clean |
| 演练数据 | 全部合成（v1 假 people/turns、S-xx 合成输入、桩模型/桩传输），只写入 `os.tmpdir()` 临时目录并清理；**未读写 `data/` 与 `examples/flandre/data/`，未读写 `*.config.local.json`** |
| 本轮产物 | 仅新增本报告文件；未改任何源码、脚本、测试、文档（工作树里其他改动都是并发会话的） |

## 2. 跑了什么（命令 + 退出码 + 观察）

### 2.1 合成记忆恢复演练（B1/B3 证据，`runbooks/backup-restore.md` 的"唯一被验证过的顺序"）

| 命令 | exit | 观察 |
|---|---|---|
| `node scripts/drill-memory-restore.mjs` | **0** | 15 项检查全 ✅ |
| `node --test scripts/memory-restore-drill.test.mjs` | **0** | 1 条测试（演练纳入 verify 门禁的证明） |

15 项断言逐条：

| id | 断言内容 | 结果 |
|---|---|---|
| migrate-first-ok | 首次迁移 `ok=true` | ✅ |
| migrate-backup-written | `people.json.bak-*` / `turns.jsonl.bak-*` 已写入 backup/ | ✅ |
| store-ready | v2 store `state=ready`，6 条 records | ✅ |
| records-present | 6 条 active | ✅ |
| migrate-idempotent | 二次迁移 `changed=false`，`written=[]` | ✅ |
| target-fact-found | 定位到含"养了一只猫"的合成记录 | ✅ |
| delete-visible | tombstone 后 `status=deleted` | ✅ |
| corruption-fails-closed | records.jsonl 被破坏 → `state=corrupt`，`fallback=v1`，不静默丢数据 | ✅ |
| backup-usable-as-source | 备份文件名可定位、可作迁移源 | ✅ |
| naive-restore-succeeds | 天真恢复（只迁回备份）迁移本身成功 | ✅ |
| naive-restore-resurrects-deleted | **反例**：天真恢复后已删除的猫事实复活为 active | ✅（按预期复活） |
| tombstone-recorded | 运行时 tombstones.jsonl 有 1 条 | ✅ |
| restore-then-replay-deletes-again | 重放 tombstone 后猫事实不再 active | ✅ |
| restore-keeps-other-facts | 未删除的"在做一个陪伴项目"仍在 | ✅ |
| v1-source-untouched | v1 源文件 SHA-256 前后一致 | ✅ |

计数：`initialActiveRecords=6`、`tombstonesReplayed=1`。两个已知反例都复现了：只回滚备份会复活已删除事实；只改 `memoryLayoutVersion` 不可作为恢复方案（见 runbook）。

### 2.2 离线 B/C 验收矩阵（行为层，B4/B5/B6/B8 证据）

| 命令 | exit | 观察 |
|---|---|---|
| `node scripts/acceptance/run.mjs --offline` | **0** | B 套件 **18/18 通过**，0 failed，0 not-covered |
| `node scripts/acceptance/run.mjs --offline --suite=C` | **0** | C 套件 **6/6 通过**，0 failed，0 not-covered |

B 套件逐场景（全部 passed）：

| ID | 场景 | 关键验证 |
|---|---|---|
| B-01 | 普通问候 | 固定短答/模型路径符合现状；不误触工具；只发一次 |
| B-02 | 连续三条 | 同批保留、按序、只回一次 |
| B-03 | 对方去忙 | 不索取、不排程、短答或沉默 |
| B-04 | 用户纠正 | 修复轮带修复指令与真实历史 |
| B-05 | 记忆引用 | 只注入已保存事实，不跨人 |
| B-06 | 明确提醒创建→到期→发送 | taskId 贯穿创建/投递/台账，不口头成功 |
| B-07 | 模糊提醒 | 先澄清/拒绝，不猜时间与事项 |
| B-08 | 新消息 + 提醒同到 | 用户消息不被覆盖，提醒不丢 |
| B-09 | 重启恢复 + 落盘失败 | 不重复、不丢、保留 dueAt/lateByMs；fail-closed |
| B-10 | 工具失败 | 结构化错误，不伪造任务完成 |
| B-11 | 模型超时 | 可观察、提示冷却、不伪造回复 |
| B-12 | 断线/重连 | 状态可观察；同一 eventId 不重复消费 |
| B-13 | 部分发送/unknown | 已确认不重试；unknown 不自动重发 |
| B-14 | 群聊/非 owner 拒绝 | Brain/记忆/任务/发送 0 次；双层守卫 |
| B-15 | 记忆删除/纠正 | 不复活、不跨人、journal 只记结果 |
| B-16 | 预算丢弃顺序 | L1 不丢；recent→memory→situation；诊断无正文 |
| B-17 | journal/投递分离 | 生成≠发送；失败/未知不写成 sent |
| B-18 | 配置/作用域守卫 | 缺 owner / 非法配置 fail-closed |

C 套件逐场景（全部 passed）：C-03（presence 默认关闭）、C-04（sent/accepted 分离且都占额度）、C-06（重启后额度与台账恢复）、C-07（quietHours 保留不发、过期不补发）、C-08（过时 intent 被拒）、C-09（失败/unknown 只结算一次、不写成功台账）。

runner 负向证明（门禁能变红，不伪装通过）：

| 命令 | exit | 观察 |
|---|---|---|
| `node scripts/acceptance/run.mjs`（缺 `--offline`） | **2** | 拒绝运行："Refusing to run without --offline" |
| `node scripts/acceptance/run.mjs --offline --suite=D` | **1** | D-02 NOT COVERED，如实退出 1，不冒充通过 |
| `node scripts/acceptance/run.mjs --offline --scenario=B-99` | **2** | unknown-scenario 参数错误 |
| `node scripts/acceptance/run.mjs --offline --json=data/x.json` | **2** | unsafe-report-path，**未写入** `data/` |

门禁自测（框架自身也被测）：`node --test scripts/acceptance/matrix.test.mjs scripts/acceptance/acceptance.test.mjs` → exit **0**，21 条测试 0 失败，覆盖"默认规则、B/C/D 分别计数、dry-run 生成器、CLI 契约、退出码、报告脱敏、拒绝写 data/"。

### 2.3 QQ checklist dry-run（T9 准备工具，不是真实验收）

| 命令 | exit | 观察 |
|---|---|---|
| `node scripts/acceptance/real-qq-checklist.mjs --dry-run` | **0** | 打印安全承诺 + 8 个记录字段 + **R-01…R-12 共 12 步**；`executed=false`；未发送任何消息 |
| `node scripts/acceptance/real-qq-checklist.mjs --list` | **0** | 仅列出 12 步 ID/标签 |
| `node scripts/acceptance/real-qq-checklist.mjs`（无参数） | **2** | 拒绝执行，要求 `--dry-run`/`--list` |
| `node scripts/acceptance/real-qq-checklist.mjs --dry-run --send-now` | **2** | unknown argument，拒绝执行 |
| `node scripts/acceptance/real-qq-checklist.mjs --dry-run --json=data/should-refuse.json` | **2** | 拒绝把 dry-run 计划写入 `data/`，**未写入** |

打印出的安全承诺与实际行为一致：只使用合成输入（S-xx）、记录只填标量/脱敏摘要、不读取 `qq.config.local.json` / `config.local.json` / `data/`、不连接 OneBot、不发消息、不调模型、不访问网络；真实收发授权由人在现场单独处理。**12 步只是生成步骤，不代表真实 QQ 已验收**（见 §5.3）。

### 2.4 发布前门禁（`runbooks/release.md` 的本机等价命令）

| 命令 | exit | 观察（落盘时最后一次复跑，见 §2.5） |
|---|---|---|
| `npm run verify` | **0** | 62 个测试文件 / **781 条测试条目**，失败 0，skipped 0，todo 0 |
| `npm run check`（verify 内含，同一次） | **0** | 结构检查 通过 196 / 失败 0 / 警告 18（与 `warning-baseline.json` 逐条基线一致，无新增/变化/过期） |
| 维护文档结构（verify 内含） | **0** | 5 份文档、25 处链接与 npm 脚本引用全部存在（起点 24；增加的那处来自并发改动，不是本报告——本报告不在该检查范围内） |

781 条计数分解（逐文件实测，状态为 §2.5 最后一行的时刻）：

| 分组 | 文件数 | 测试条目 | 本会话内是否被并发改动 |
|---|---|---|---|
| examples/flandre/test | 18 | 271 | **是**（266→267→271） |
| packages/companion/test | 33 | 443 | 条目数未变（但**源码与测试文件被并发修改**，见下） |
| packages/own-life/test | 1 | 1 | 否 |
| scripts | 7 | 41（4+3+14+1+6+4+9，多次复跑稳定） | 否 |
| scripts/acceptance | 3 | 25（21 + 新增 `t9-reminder.test.mjs` 4 条） | **是**（2→3 文件，21→25） |
| **合计** | **62** | **781** | — |

`scripts/flandre-test-dashboard.test.mjs` 当前 **14 条**，2026-11-17 报告记为 13 条；按 `docs/reports/README.md` "不用历史数字证明今天"，此处以今天逐文件实测为准。

### 2.5 并发漂移与运行时间线（本报告最重要的一条限制）

**同一工作树在本轮运行期间被另一个会话持续修改。** 因此本轮所有"测试条目数"都是**某个时刻的快照**，不是可复现常量；只有**退出码**在每次复跑中稳定为 0。

观测到的漂移链（全部由并发改动造成，本报告未改任何源码/测试）：

| 时刻 | 事件 | flandre | acceptance | 合计 |
|---|---|---|---|---|
| 约 23:00（起点） | 本轮首轮实测 | 266 | 21（2 文件） | **772**（61 文件） |
| 23:12:40 | 并发新增 `examples/flandre/test/qq-context-budget-wiring.test.mjs` | 267 | 21 | **777**（62 文件） |
| 23:17:32 | 并发新增 `scripts/acceptance/t9-reminder.test.mjs` | 267 | 25（3 文件） | **777** |
| 23:25:24 | 并发修改 `examples/flandre/test/qq-task-admin.test.mjs` | 271 | 25 | **781** |
| 落盘前最后复跑 | 同上 | 271 | 25 | **781** |

并发的另一类改动（不改变本轮结论，但必须写清）：`git status` 显示 `packages/companion/src/` 下 `actions.js`、`agent-loop.js`、`brain.js`、`conversation-window.js`、`humanize.js`、`memory.js`、`role.js`、`transport-onebot.js` 及 `test/agent-loop-inbox.test.mjs`、`test/inbox-window.test.mjs` 处于**未提交修改**状态。这意味着：

- 本轮 `verify` 绿的是**那个时刻的工作树**，不是 `77cc499` 这个提交；
- 本报告**不能**被引用为"提交 `77cc499` 已通过全部检查"；
- 并发改动的正确性由**它们自己的 owner** 负责；本报告不为它们背书，也没有为它们改过一个字。

**没有为了"修绿"改任何东西**：每次 verify 都是直接 exit 0，没有出现需要"修"的失败。

## 3. 三类结论（不混层）

- **结构**：62 个测试文件被 `verify.mjs` 动态发现并全部运行；`check.mjs` 结构检查 196 通过 / 0 失败；维护文档 5 份、25 处引用存在；告警基线 18 条逐条一致。
- **行为**（离线跑过真实代码路径）：781 条测试条目全过（含记忆 v2、任务台账、投递状态机、presence 状态机、验收框架自身）；恢复演练 15 项断言全过（迁移、幂等、fail-closed、恢复后重放 tombstone、v1 哈希不变）；B 18/18、C 6/6 全过；dry-run 生成器 0/2 的退出码契约符合文档。
- **真实验收**：**本轮 0 次**。没有调真实模型、没有发 QQ 消息、没有连 OneBot、没有开浏览器、没有访问网络（runner 对非 `http://offline.invalid/` 的 fetch 强制抛 `OFFLINE_FETCH_BLOCKED`，本轮全部通过即证明没有外联）。

## 4. 触碰的基线（对照 `docs/quality-baseline.md`）

| 基线 | 本轮补的证据 | 层级 |
|---|---|---|
| B1 记忆删除 | 恢复演练 15 项（tombstone 优先于 records；恢复后必须重放） | 行为 |
| B3 迁移完整性 | migrate-idempotent / migrate-backup-written / v1-source-untouched | 行为 |
| B4 任务工具诚实 | B-06 / B-07 / B-10 | 行为 |
| B5 投递终态 | B-06 / B-09 / B-11 / B-12 / B-13 / B-17；C-04 / C-09 | 行为 |
| B6 主动性边界 | C-03 / C-06 / C-07 / C-08 | 行为 |
| B8 并发与恢复 | B-02 / B-08 / B-09 / B-12 / B-13 | 行为 |
| B11 检查不失真 | verify skipped=0 / todo=0；`--suite=D` 如实 exit 1 不伪装 | 行为 |

未触碰的条目（B2、B7、B9、B10）本轮没有专门新证据，但它们的既有证据仍在 781 条测试内随 verify 复跑通过。

## 5. 未覆盖与限制（明确"未验证"，不是"应该没问题"）

1. **真实备份从未创建、从未验证**。本轮只跑了合成演练；`data/` 的真实备份（含 sha256 清单）不存在本轮证据。演练里那个 backup/ 是合成数据的临时产物，不是真实备份。
2. **真实数据恢复未演练**。`runbooks/backup-restore.md` 的四步顺序只在合成临时目录上逐条断言过；对真实 `data/` 执行恢复**尚未发生**，本轮也**不允许**发生。
3. **真实 QQ / 真实现场未验收**。R-01…R-12 只是 dry-run 生成的步骤，`executed=false`。真实 OneBot 连接、真实收发、重连、限速恢复、真实多账号，全部未验证。离线桩不能当平台验收。
4. **真实模型未调用**。人格自然度、模型是否真的会选工具、话术质量——需要预算并人工触发 `scripts/eval-flandre-persona-ab.mjs`，本轮未运行。离线绿不代表人格没退化。
5. **恢复 RPO/RTO 与已删除事实保留期**：仍是产品决策，本轮不设数字、不推定。
6. **远端 CI / 分支保护未验证**：`ci.yml` 只被结构断言；GitHub 上是否真跑过、是否拦得住合并，本轮未查。
7. **依赖可重建性未验证**：仓库无提交锁文件，本轮只能记录当时 `node_modules` 状态，不能承诺"已锁定"。
8. **Node 版本单一**：本轮只在 Node v24.14.1 上实测过；CI 用的 windows-latest 版本由 GitHub 决定。

## 6. 发布记录建议（复制到发布时填写）

```text
日期：2026-11-19
改动摘要：仅新增本报告；无源码/脚本/配置改动
触碰的基线条目（B1..B11）：B1、B3、B4、B5、B6、B8、B11（见 §4）
npm run verify：exit=0 / 62 文件 781 条测试条目 / skipped 0 / todo 0 / 结构检查 196 通过 0 失败 18 警告（快照时刻见 §2.5）
真实渠道验收：未验收（dry-run 已生成步骤 R-01…R-12，未执行）
未验证项：见 §5 全部 8 条，尤其真实备份、真实数据恢复、真实 QQ、真实模型
回滚方式与已验证程度：代码回滚未演练；数据恢复只在合成数据上演练过，真实数据恢复未验证
```

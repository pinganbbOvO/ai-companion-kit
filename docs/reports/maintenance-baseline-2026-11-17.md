# 首轮维护落地报告（2026-11-17，v3 含收尾审查修正）

这是**实际运行记录**，不是承诺。命令都跑过；没跑的写在"未覆盖"里。

> 版本状态：**v3**（2026-11-17 收尾审查后修正）。v2 修正了起始计数与规则数量、落地了跳过策略与逐条告警基线；v3 补上两处实现缺口（基线生成命令的纯 JSON 输出、README 不再是泄漏旁路）并同步维护文档口径，见 §7。平台登记请以 v3 为准。

## 1. 范围与版本

| 项 | 值 |
|---|---|
| 仓库 | `D:\2024_code\Apython_code\ai-companion-kit` |
| 分支 / HEAD | `codex/flandre-mvp-checkpoint` / `77cc499` |
| 起始工作树 | **19** 个已跟踪修改 + 73 个未跟踪条目（git status 共 92 条） |
| 完成时工作树 | **20** 个已跟踪修改 + **129** 个未跟踪文件（`-uall` 展开共 149 条）；本轮新增 24 个文件，块级修改 3 个已存在文件 |
| 运行时 | Node v24.14.1 / npm 11.11.0 / Windows |
| git 操作 | **没有** add / commit / stash / push / checkout / clean |
| 指纹清单 | `docs/reports/maintenance-dirty-state-2026-11-17.sha256.txt`（149 条状态中 147 个文件参与指纹，排除清单自身与本报告；摘要 `sha256:9336f592c9fbd0c5c1a45866fce26636e4d901965e25efefda2b94ac3ab4b2d6`） |

**不能因为测试绿就说"整个项目可重建"**：没有提交锁文件，且工作树含大量未提交改动，任何"提交"都不等于今天这份绿。

## 2. 改了什么（只动维护面）

| 文件 | 动作 | 目的 |
|---|---|---|
| `scripts/verify.mjs` | 新增 | 统一入口：扫描发现全部 `*.test.mjs`、跳过策略、读取失败 fail closed、结构检查、文档结构 |
| `scripts/scan-secrets.mjs` | 新增 | **可独立运行的**密钥扫描门禁（不依赖仓库结构，退出码 0/1 可单独验证） |
| `scripts/check-patterns.mjs` | 块级修改 | **新增 5 条**高置信凭据规则，并把**既有 `api-key` 提升为阻断级**；新增 `BLOCKING_PATTERN_IDS` / `severityOf` / `scanTextDetailed`。原有 3 条规则的定义与对外形状未改动（文件本身已变更） |
| `scripts/check.mjs` | 块级修改 | 脱敏检查分级（凭据 `bad()` 阻断 / 路径与账号逐条对照基线）；报告只给 `路径:行号 + 规则名 + 次数` |
| `package.json` | +2 行 | `verify` / `test` 指向同一入口 |
| `scripts/warning-baseline.json` | 新增 | 机器可读逐条告警基线：18 条 `(规则, 文件, 次数)`，共 53 次命中 |
| `AGENTS.md` | 新增 | 短入口：命令、硬边界、指向维护文档 |
| `docs/README.md` | 新增 | 维护者索引（按任务选文件） |
| `docs/architecture.md` | 新增 | 模块职责、数据流、改动落点、现有脚本能力表 |
| `docs/quality-baseline.md` | 新增 | B1–B11 准入条目 + 告警基线机制 + 明确未覆盖 |
| `docs/capability-matrix.md` | 新增 | 渠道 × 能力 × 状态 × 证据 |
| `docs/runbooks/{start,backup-restore,release}.md` | 新增 | 启动诊断 / 备份恢复 / 发布回滚 |
| `docs/decisions/README.md` | 新增 | D-001…D-008，含否决方案与重开条件 |
| `docs/reports/README.md` | 新增 | 报告四段式与禁止项 |
| `docs/maintenance/{sop-inputs,sop-artifacts}.md` | 新增 | LoopForge SOP 的输入项与交回产物 |
| `.github/workflows/ci.yml` | 新增 | 单平台单版本必过 job + 聚合结果 |
| `scripts/{verify-entry,secret-gate,sanitization-gate,ci-workflow,memory-restore-drill}.test.mjs` | 新增 | 把门禁自身纳入测试 |
| `scripts/drill-memory-restore.mjs` | 新增 | 合成数据恢复演练（临时目录） |

未触碰：`packages/**/src|test`、`examples/flandre/**`、`README.md`、`scripts/acceptance/**`、`scripts/flandre-test-dashboard.mjs`、LoopForge 目录、全局 Codex 配置。

## 3. 跑了什么（含退出码）

### 3.1 起始基线（改动前，同一工作树）

| 命令 | exit | 观察 |
|---|---|---|
| `node scripts/check.mjs` | 0 | 通过 185 / 失败 0 / 警告 18 |
| `node --test` companion 33 文件 | 0 | 443 条测试 |
| `node --test` flandre 18 文件 | 0 | 266 条测试 |
| `node --test` scripts 2 文件 | 0 | 18 条测试 |
| `node --test` acceptance 2 文件 | 0 | 21 条测试 |
| `node --test` own-life 1 文件 | 0 | 1 条测试（内含 20 个断言） |

**计数口径**：起始 56 个测试文件，`node --test` 汇总 **749 条测试条目**——这是"测试条目"，不是断言数；一个条目内部可以有多个 `assert`。不要把 749 说成"749 条断言通过"。

### 3.2 完成时（`npm run verify`，一次跑完）

| 分组 | exit | 条目 | skipped / todo |
|---|---|---|---|
| `examples/flandre/test`（18 文件） | 0 | 266 | 0 / 0 |
| `packages/companion/test`（33 文件） | 0 | 443 | 0 / 0 |
| `packages/own-life/test`（1 文件） | 0 | 1 | 0 / 0 |
| `scripts`（7 文件） | 0 | 40 | 0 / 0 |
| `scripts/acceptance`（2 文件） | 0 | 21 | 0 / 0 |
| 结构检查 `scripts/check.mjs` | 0 | 通过 195 / 失败 0 / 警告 18 | — |
| 维护文档结构 | 0 | 5 份文档、23 处链接与 npm 脚本引用 | — |
| **合计** | **0** | **61 个测试文件 / 771 条测试条目** | **0 / 0** |

### 3.3 门禁能不能变红（负向证明，非纸面）

| 演练 | 做法 | 结果 |
|---|---|---|
| 失败测试 | 临时放 `assert.equal(1,2)` 的测试文件 | `verify --only scripts` exit **1**；删除后 exit 0 |
| **跳过测试** | 临时放一个 `test.skip(...)` 的测试文件 | 全量分组 `counts.skipped=1` → 该组 `violations` 含 `skipped=1`、`ok=false`；partial 模式只报不判（`scripts/verify-entry.test.mjs`） |
| 合成密钥（独立门禁） | `node scripts/scan-secrets.mjs <目录>`：先干净目录，再注入拼接生成的 `sk-` 令牌 | **0 → 1**（干净 exit 0，注入后 exit 1，输出含 `cfg/leak.js:1 命中「疑似 API key」(api-key ×1)`，不含匹配值） |
| 合成密钥（集成） | 假仓库跑 `check.mjs`：对照失败数 N → 注入后 N+2（每条命中 1 条 + 汇总 1 条） | 精确断言 `+2`，并出现专用失败行；**不以"任何非零"当证明** |
| 新增告警（路径） | 空基线假仓库写入一行本机路径 | exit **1**，`新增告警 docs/guide.md:1 命中「疑似本机绝对路径」(windows-path ×1)` |
| 新增告警（账号） | 空基线假仓库写入一行合成账号 | exit **1**，`新增 1`，报告不含匹配值 |
| 告警次数变化 / 过期 | 基线记 1 次实际 2 次；基线条目不再命中 | 两种情况均 exit **1**（`告警数量变化` / `基线过期`） |
| 目录不可读 | 注入 `EACCES` 的 readdir | `collectTestFiles` 记录错误，`verify` 整体失败（fail closed） |
| fixture 不误判 | 只有 `BEGIN` 头、或换行写成字面量 `\n` 的 PEM；中文"疑" | 不阻断 |
| 恢复语义 | `node scripts/drill-memory-restore.mjs` | exit 0，15 项检查全过；含两个反例：天真恢复会复活已删除事实、只改 `memoryLayoutVersion` 不可作为恢复方案 |

### 3.4 层级划分（不要混）

- **结构**：语法、导出名、脱敏规则形状、告警基线对照、文档链接、CI 文件内容断言 → 只证明"写成什么样"。
- **行为**：61 个测试文件里的离线用例真实跑了代码路径（含工具注册、投递状态机、记忆迁移、在场状态、恢复演练）。
- **真实验收**：**本轮 0 次**。没有调模型、没有发 QQ、没有开浏览器。

## 4. 未覆盖与限制

1. 真实模型：人格自然度、模型是否真的会选工具、话术质量——需要预算，入口是 `scripts/eval-flandre-persona-ab.mjs`，未运行。
2. 真实渠道：QQ（SnowLuma/OneBot）收发、重连、限速恢复；Web 页面实际交互。
3. 恢复指标：RPO / RTO、备份里保留多久已删除事实 —— **待用户产品决策**，本轮不设数字。
4. 依赖可重建：仓库无提交锁文件（被 gitignore），CI 与本地都无法用 `npm ci` 复现依赖；CI 因此刻意不装依赖（离线门禁只 import Node 内置模块与仓库内相对路径）。
5. 远端 CI 与分支保护：`ci.yml` 只是**结构**被断言过；GitHub 上是否真跑、是否拦得住合并，本轮未验证。
6. `scripts/flandre-test-dashboard.mjs` 的 `full` profile 仍然漏 5 个测试文件；按约定**不改它**，漏跑问题由 `npm run verify` 解决。
7. 记忆迁移与恢复只在合成样本上跑过；真实用户数据未迁移、未读取。

## 5. 告警基线怎么判

`scripts/warning-baseline.json` 逐条记录 `(规则 id, 文件, 命中次数)`：18 条 / 53 次，全部是 `windows-path` 与示例 `qq-number`。

- 基线里没有 → **新增告警，失败**
- 命中次数变了 → **数量变化，失败**
- 不再命中 → **过期条目，失败**（修好了要删掉那条）

生成：`node scripts/check.mjs --print-warning-baseline`（只打印，必须人工审查后提交）。真实凭据形状不在基线机制内，命中即阻断。

## 6. 需要用户决策的事

1. 首批 5–10 个"已认可场景"——决定行为基线收哪些用例。
2. 主渠道（Web / QQ），各自哪些能力算"可用"——决定 `docs/capability-matrix.md` 里哪些能升到"已验收"。
3. 记忆恢复可接受时间与新数据损失边界；备份中已删除事实的保留期。
4. 是否引入提交锁文件（会改变所有协作者的安装流程）。
5. 是否允许真实模型预算做一次人格/工具选择对照。

## 7. v2 修订记录（交接审查后）

| # | 审查指出 | 处理 |
|---|---|---|
| 1 | B11 写"非预期跳过不能通过"，但 verify 只看 exit 0，`test.skip` 可全绿 | 落地跳过策略：全量模式 `skipped/todo/cancelled` 必须为 0，无汇总、零条目、目录不可读均失败；`--only` / `--skip-check` 输出标 PARTIAL 且退出码按调试处理；有真实临时 skip 用例测试 |
| 2 | `discoverTests` 吞 readdir 错误 → 静默漏测 | 改为 `collectTestFiles` 返回 `{files, errors}`，非忽略目录读取失败即上报并使 verify 失败 |
| 3 | 报告写"20+73=92"，应为 19+73；"6 条新规则"实为新增 5 条 + 提升既有 `api-key`；不应笼统声称共享文件字节未变 | 本文 §1、§2 已更正：起始 19、新增 5 条 + 1 条提级、原 3 条规则定义与形状未改但文件本身已变更 |
| 4 | 代码把任意警告都打印"已知基线"，"数量只减不增"只是人工约定 | 改为机器可读逐条基线：新增/次数变化/过期都失败，附四条合成负测（本机路径、账号、次数变化、过期） |
| 5 | `secret-gate` 对照假仓库本已 exit 1，"exit 0→1"未被证明；不该以任何非零当证明 | 新增可独立运行的 `scripts/scan-secrets.mjs`（0→1 可单独验证）；集成测试改为断言 **失败数恰好 +2** 与专用失败行；fixture 不误判另测 |
| 6 | （自查补充）测试内合成字面量会污染自身基线 | 合成密钥/路径/账号一律运行时拼装，落地为决策 D-008 |

新增决策：D-006（跳过即失败）、D-007（逐条告警基线）、D-008（合成样本运行时拼装）。

### 7.1 v3 追加修正（收尾审查）

| # | 审查指出 | 处理 |
|---|---|---|
| 7 | 文档推荐的 `node scripts/check.mjs --print-warning-baseline > scripts/warning-baseline.json` 不可用：脱敏块之前已有大量 `console.log` 与行为检查，stdout 不是纯 JSON，重定向会写出不可解析文件 | 把生成逻辑提到 `walk()` 之后、任何 `head()` 之前的**早期纯 JSON 分支**：`process.stdout.write` + `process.exit(0)`。实测 stdout 可 `JSON.parse`（18 条，与已提交基线逐条同序同值），不含 `▸`/`✅`/ANSI；本命令**只打印不写文件**（基线文件哈希未变）。文档补 PowerShell 提醒（`>` 会写 UTF-16/BOM，应用 `Set-Content -Encoding utf8`） |
| 8 | `ALLOW` 把 `README.md` 整个跳过，高置信密钥也被放行，与 B10 冲突 | 取消整体跳过：**没有任何文件被整体跳过**；`README.md` 只豁免**低置信告警**，高置信凭据照扫照拦。实测仓库当前 0 条阻断命中，基线仍 18 条（README 的 1 条路径告警被豁免）。新增负测：README 里写合成 `sk-` 令牌 → `check.mjs` exit 1，报 `README.md:2 命中「疑似 API key」(api-key ×1)`，且不回显值 |
| 9 | `docs/maintenance` 里旧口径"告警数量只减不增"与 v2 实现不一致 | 改为逐项基线审查：新增条目 / 次数变化 / 过期条目均失败，"总数不变也可能换了来源" |

v3 复测：`node --test scripts/*.test.mjs` → 40 条 0 失败；`npm run check` → 通过 195 / 0 失败 / 18 警告，基线 18/18、新增 0、变化 0、过期 0；`npm run verify` → exit 0，61 文件 / **771 条测试条目**、skipped 0 / todo 0。

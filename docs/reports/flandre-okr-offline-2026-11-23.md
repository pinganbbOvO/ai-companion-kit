# 芙兰 OKR：冻结候选的离线验收（2026-11-23）

候选 `flandre-p0-20261123`。原工作树：`codex/loopforge-issue-57`，源 HEAD `6a1b71d072a019de98a4ddf65b77fe92e321a17f`，20 个修改、139 个未跟踪文件（逐文件计数，暂存为空）。冻结树 238 个文件，99 个已跟踪文件全部保留。节点 `v24.14.1`，Windows。候选清单摘要为 `74016f532ae7cd9974938463983ea3a4176904d103600fbf4f33c7988c2086a2`。这是包含现有本地变更的快照；源 HEAD 是代码回溯点，单独检出该 HEAD 不能重现快照。

证据保存在本机 LoopForge 维护目录 `runs/flandre-p0-20261123/`。其中 `snapshot.json` 绑定源 HEAD 与候选，`baseline-manifest.json` 逐文件记录 SHA-256；`baseline/` 和 `work/` 为冻结与验证副本。复制前核对 Git 已跟踪或未忽略文件范围；真实配置、数据、日志、依赖目录未进入候选。所有验证结束后，对完整 `work/` 重新计算清单，文件数与摘要均未改变。配置参考为 `examples/flandre/config.example.json` 和 `examples/flandre/qq.config.example.json`。

| 层级 | 实跑命令或动作 | 退出码与证据 |
|---|---|---|
| 结构 | LoopForge 快照 helper 的 `createSnapshot`、`validateBaseline`；比对源、冻结和验证副本清单 | 0；摘要一致，`snapshot.json`、`baseline-manifest.json` |
| 离线行为与结构 | `npm run verify -- --json` | 0；65 文件、832/832，失败、跳过、取消、todo 均为 0；结构 201 通过、既有告警 18、新增 0；`p0-verify.json`（含 npm 命令头） |
| 离线行为 | `node scripts/acceptance/run.mjs --offline` | 0；B 18/18、150 步；`p0-b.json` |
| 离线行为 | `node scripts/acceptance/run.mjs --offline --scenario=E-01` | 0；E-01 1/1、25 步；`p0-e01.json` |
| 离线行为 | `node scripts/acceptance/run.mjs --offline --suite=C` | 0；C 6/6、87 步；`p0-c.json` |
| 合成行为与契约 | `node scripts/acceptance/run.mjs --offline --scenario=D-01,D-03,D-04,D-05,E-02,E-03,E-04` | 0；7/7、118 步，无失败或未覆盖。覆盖转写桩、合成失败回退、低置信度记忆、附件元数据及工具确认、超时、拒绝；`p2-p3-offline.json`。D-02 真实 ASR 未运行 |
| 修订后最终回归 | `npm run verify` | 0；65 文件、832/832；结构 201 通过、0 失败、18 条既有告警；维护文档结构 5 文件、27 处链接/命令全部存在 |
| 结构 | `node scripts/acceptance/real-qq-checklist.mjs --dry-run --json=<证据目录>/p0-t9-dry-run.json` | 0；12 步，`mode=dry-run`、`executed=false`；未发送 |
| 合成恢复 | `node scripts/drill-memory-restore.mjs --json` | 0；15/15，含旧格式迁移与再读、幂等、备份重放、已删事实不复活；6 条初始事实、重放 1 条删除标记、v1 源哈希不变；进程全程 149 毫秒，`p1-memory-restore.json` |
| 离线依赖 | `node local/maintenance-sops/offline-deps.mjs selftest --cache <现有离线缓存>` | 0；缓存 2015 文件，合成内存与 stdio 两种握手通过，清理成功；`p0-mcp-cache-selftest.json` |
| 候选启动契约 | LoopForge `applyOfflineBundle` 后，以 `probeMcpStdioHandshake` 对候选 `phone-mcp` / `qzone-mcp` 只做 `initialize` 和 `tools/list`，再运行 `revertOfflineDependencies` | 0；分别列出 33、7 个工具；未调用工具，移除依赖无残留；`p0-mcp-candidate-stdio.json` |

平台 05 实际运行 `run-1795417773474453321` 在 `prepare` 退出 1。`windows-admission.json` 记录 `ok=false`、`parent=read`、`child=read`：Windows 执行器及其子进程都读到了工作区外的合成文件，未冻结平台候选，后续节点未执行。恢复条件：LoopForge 维护端提供可绑定本候选、能阻止父子进程读取宿主文件的 Windows 执行器，保留隔离自检，再重新启动平台验收。现成 06 Windows Sandbox 路径只接受 06 审查过的基线或其交接回执，不能将本机证据登记成平台通过。

05 `recovery` 中旧版 `qzone-mcp --selftest` 会寻找真实令牌，有令牌时会查询真实账号；`phone-mcp --selftest` 会枚举 ADB 设备。续跑 05 前应使这些步骤在无宿主配置、无设备、无网络的环境中运行，或改用范围相同但明确不接触账号与设备的探针。本次只执行了合成恢复和上表的离线握手。

主动陪伴可复用 C 矩阵的本地证据：`C-03` 默认关闭，`C-04` 投递终态与额度，`C-06` 重启保留上限，`C-07` 安静时段，`C-08` 作废旧回访，`C-09` 未确认不重试。KR 2.3 仍需在阶段 B 退出并获准后，用指定测试账号观察至少七天。起跑时记录候选摘要、时区、安静时段和日上限；每天只保留主动触发、跳过、已确认投递、未知投递和违规次数，另记一次受控重启及前后额度变化。安静时段违规、超限、发往非授权对象、重启后旧回访复活都须为零；未观察到应发送或应跳过的实际样本时延长观察。

**真实验收未执行。** T9、真实模型对照、真实备份验证仍对应 EXT-01/02/03。没有 Git 候选提交、远端 CI 构建或部署；149 毫秒只是本机合成样本的测量值。

## 追加：P1-03a 可复用 HTTP 硬上限门（离线组件）

本节记录共享门禁组件与现有 6 场景 A/B 接线的独立验收。24 案例的后续离线验收见下一节；真实模型对照仍未运行。

| 项目 | 证据 |
|---|---|
| 生产文件 | `scripts/acceptance/http-attempt-gate.mjs`（新建）。端点规范化后精确比对；核对通过后、调用 transport 前同步预占；强制 `redirect: 'error'` 并拒绝跨端 `response.url`；门禁错误只带固定 code/消息，不含 URL、凭据或原始错误。 |
| 调用方接线 | `scripts/eval-flandre-persona-ab.mjs`。共享计数器替代原 `requestCount`；保留 12 次上限、成功/失败报告、端点限制与 Brain 内部重试计量；门禁构造失败在临时目录与 `globalThis.fetch` 替换之前返回。 |
| 假传输测试 | `scripts/acceptance/http-attempt-gate.test.mjs`，7/7 通过（并发抢最后额度、网络错误/5xx 逐次消耗、端点拒绝先于消费、默认与显式重定向均为 `error`、不透明响应、跨端 `response.url`、快照脱敏）。 |
| Node 原生覆盖（只绑定 helper） | `node --test --experimental-test-coverage --test-coverage-include=scripts/acceptance/http-attempt-gate.mjs scripts/acceptance/http-attempt-gate.test.mjs` 退出 0；行/分支/函数均 100%；LCOV `LF:135`、`LH:135`。 |
| 可执行行交叉核对 | 用仓库 `analyzeSource` 只计 helper 可执行行：84/84 命中。该口径与 Node LCOV 的 135 行不同（V8 把文件头等行也计入范围），两者都只覆盖 helper，不含 A/B CLI 行。 |
| A/B CLI 离线回归（合成配置 + 假 fetch，HTTP 200） | 退出 0；`HTTP 请求 12/12`、状态全 200、transport 实际调用 12 次；报告无 URL/密钥。 |
| A/B CLI 离线回归（持续 503） | 退出 1；`HTTP 请求 2/12`，Brain 重试耗尽后报 HTTP 503 并停止；报告无 URL/密钥。 |
| A/B CLI 离线回归（每次首试网络错误、次试成功） | 退出 1；`HTTP 请求 12/12` 时预算耗尽（状态 `ERR / 200` 交替），transport 实际调用 12 次；报告无 URL/密钥。 |
| 结构检查 | `npm run check` 退出 0：203 通过、0 失败、18 条既有告警（基线 18/18，无新增）。 |
| 最终回归 | `npm run verify` 退出 0：66 个测试文件、839 条测试，失败/跳过/todo 均为 0；结构检查 203 通过；维护文档 5 份、27 处引用存在。 |

**限制**：CLI 回归在进程内替换 `fs.readFileSync` 与 `globalThis.fetch`，从未读取真实 `examples/flandre/config.local.json`、未联网、未调用模型、未发送 QQ。覆盖率的 100% 只针对 helper 文件；A/B CLI 行未计入，不能把本行写成"整个 diff ≥98%"。`attemptsPerCase`、24 条分母、结构化汇总、授权上限判定与"预算耗尽立即停"的编排语义仍属 P1-03b，等 EXT-02 授权后才可实跑。

## 追加：P1-03b，24 案例离线评测器

2026-11-23，证据来自源工作树 `codex/loopforge-issue-57`（HEAD `6a1b71d` 加本地改动），冻结候选未变。可见 Baton `hrun-mwt4k94s-aa3208` 实现，并由 Codex 独立复验。LoopForge 06 已发布 v5、没有人工审批节点；它保护 `scripts/`，本项走维护/修复验证，未登记为平台 06 交付。

| 命令或检查 | 退出码与证据 |
|---|---|
| `node --test scripts/eval-cases/eval-cases.test.mjs` | 0，18/18；固定分母、最差形态、诚信门、缺证据不通过、脱敏、重试和预算耗尽均有断言。 |
| `node scripts/eval-cases/run.mjs --offline --budget 36` | 0，24 案例、26 形态、10/10 编排检查、36/36 次合成 HTTP 尝试。24 案均因质量证据不足阻塞，结论「不能签收」。 |
| 同一 CLI 加 `--transport-retry --budget 40` | 0，37/40 次，C-23 的一次模型调用耗两次 HTTP 尝试，10/10 编排检查。 |
| 同一 CLI 加 `--transport-retry --budget 36` | 1（预期负例），36/36，剩余 1 案未执行；未超额度。 |
| `node --check`（评测器目录 8 个文件）、逐文件空白检查、`git diff --check` | 均退出 0。未跟踪的评测器文件单独检查。 |
| `node --test --experimental-test-coverage --test-coverage-include=scripts/eval-cases/*.mjs --test-coverage-exclude=scripts/eval-cases/*.test.mjs --test-reporter=lcov --test-reporter-destination=<临时 LCOV> scripts/eval-cases/eval-cases.test.mjs` | 0；将 7 个新增生产文件及同次 LCOV 交给仓库 `git-diff-coverage.mjs` 的 `evaluateCoverage`，退出 0，可执行行 1312/1312（100%，门槛 98%）。仅评测器新增生产文件。 |
| `npm run check`、`npm run verify` | 均退出 0；67 文件、857 项测试，无失败、跳过或 todo，结构 211 通过，18 条既有告警，维护文档 27 处引用存在。 |

评测器经 Brain 原生 `tool_calls` 执行合成宿主工具；不是 QQ 宿主或真实外部工具。记忆纠错和重读用临时合成数据。真实 A/B 接线、真实样本评级、QQ 投递、设备调用和部署均未做。P1-04 另以 35 条定向测试复验 Web 与 QQ 在场台账及跟进重启，命令见维护队列。

## 追加：P0-06a，本机锁文件预演

2026-11-23，Node v24.14.1、npm 11.11.0。只复制根和 5 个 workspace 的包清单到系统临时目录。空目录直接用 `npm install --package-lock-only --offline --ignore-scripts --no-audit --no-fund` 退出 1（官方 registry 的 MCP SDK 元数据缺缓存）。利用已验证的 LoopForge 缓存中 95 个 tarball 重建临时锁文件后，`npm ci` 可退出 0，却没有安装 `ws`，说明退出码不检查可选依赖是否齐全。

另从现有 npm 缓存用 `ws@8.23.0` 的缓存元数据及 tarball 补齐完整性校验，将 96 份归档写入临时 npm 缓存。最终 `npm ci --offline --ignore-scripts --no-audit --no-fund --cache=<临时缓存>` 退出 0，安装 101 个包（含 5 个 workspace 连接）；使用 Node 导入 MCP SDK Client、zod 和 WebSocket，退出 0，3/3。锁文件前后 SHA-256 相同：`4c53baee673dcb1a44f31f1ae12ef5001f7ca881f71b07f7384650fde01802c0`。锁文件副本保存在 `%LOCALAPPDATA%/LoopForge/maintenance-sops/evidence/flandre-okr-20261123/p0-06a-package-lock.json`，复制后摘要相同。未联网获取包或运行依赖安装脚本、设备/账号自检。远端可获取性、安装流程采纳和部署尚未验收。

## 追加：P1-03c，双侧离线评测

2026-11-23，Baton `hrun-mwt5dttp-46f972` 完成实现；Codex 在源工作树复跑。交替执行 A/B，两侧分别隔离临时状态，各保留 24 案例、26 形态的固定分母，共享一个 HTTP 尝试上限。双侧输入均由合成宿主提供，三份 CLI 报告均为「不能签收」。

| 命令或检查 | 退出码与证据 |
|---|---|
| `node --test scripts/eval-cases/eval-cases.test.mjs` | 0，23/23，覆盖顺序、独立状态、低于预算下限拒绝开始、预算耗尽与双侧分母。 |
| `node scripts/eval-cases/run.mjs --offline --sides 2 --budget 72` | 0，18/18 编排检查，72/72 次合成 HTTP 尝试，每侧 36 次。 |
| `node scripts/eval-cases/run.mjs --offline --sides 2 --transport-retry --budget 74` | 0，18/18，74/74，每侧 37 次。 |
| `node scripts/eval-cases/run.mjs --offline --sides 2 --transport-retry --budget 72` | 1（预期），72/72，每侧各一案未执行，未越额。 |
| `node --check`（8 个评测器文件）、Brain 直接导入、逐文件空白检查及 `git diff --check` | 均退出 0。 |
| 同 P1-03b 的 Node LCOV 命令及 `evaluateCoverage` | 均退出 0，与 P1-03b 归档比较的改动可执行行 192/192；7 个评测器生产文件合计 1448/1448。Node 分支覆盖 88.56%，两项行覆盖均为 100%。 |
| `npm run verify` | 0，67 文件、862 项，失败/跳过/todo 为 0；结构 211 通过、18 条既有告警；维护文档 27 处引用存在。 |

证据目录同 P0-06a：`p1-03c-normal.json`、`p1-03c-retry.json`、`p1-03c-exhaust.json`、`p1-03c.lcov`。不改变冻结候选，不代表真实模型评分、QQ 验收或 LoopForge 06 平台交付。

## 追加：P0-04a，冻结候选冷解包复验

2026-11-23，对 `flandre-p0-20261123` 的冻结清单逐路径核验后，用 `tar.exe -czf <archive> -- <清单路径>` 打包，在独立空目录用 `tar.exe -xzf <archive>` 解包，均退出 0。解包后与门禁结束后分别复核：238 个文件的路径、大小、SHA-256 均吻合，无额外文件；原冻结树保持不变。

从解包根运行 `node scripts/verify.mjs --json` 退出 0，65 文件、832/832，失败、跳过、取消和 todo 均为 0，结构 201 通过、18 条既有告警；`node scripts/acceptance/run.mjs --offline` 与同命令加 `--scenario=E-01` 均退出 0，18/18 与 1/1。证据目录为 `evidence/flandre-okr-20261123/p0-04a-AkuRXy/`；归档 `flandre-p0-20261123.tar.gz` 的 SHA-256 为 `fe05a67e3d5d18824d3a9eba1c42fe210e5edaef6b2cfec33710775f054eecdf`，`receipt.json` 记录每步退出码。这个归档验证的是候选字节可以恢复，P0-04 仍需 Git 提交和干净检出。

## 追加：P1-03d/e，入口回归与合成人格对照

2026-11-23，Baton `hrun-mwt5wzfz-2cff04` 实现。Codex 复跑两个专项合计 34/34（旧入口 8，评测器 26），语法和空白检查均退出 0。旧入口用子进程预加载假传输并拦截真实配置读取，验证 12 次正常尝试、持续 503 重试一次后停止、预算耗尽不再发请求、输出不含合成凭据或端点。

`node scripts/eval-cases/run.mjs --offline --sides 2 --budget 72 --persona-variant` 退出 0，20/20 编排检查、72/72 次合成尝试、25 对提示差异符合预期、0 对不符。C-24b 在请求前被拒绝，不计入对数。Baton 另复验 `--transport-retry` 的 74 次预算成功和 72 次预算失败，退出 0、1，均未越额。`npm run verify` 退出 0，68 文件、873 条，结构 212 通过、18 条既有告警。

复算 LCOV：24 案评测器 7 个生产文件共 1573/1573 条可执行行命中；旧入口本次新增的配置注入可执行行 4/4。旧入口尚未被 Git 跟踪，按整文件计入的正式可执行行结果为 284/329，低于 98%，离线回归登记不等于 06 门禁通过。未运行真实模型，KR 2.1 未签收。

## 追加：P0-04b，新版冻结候选回归

2026-11-23，LoopForge 快照 helper 在 `runs/flandre-p0-20261123-refreshed-dHq2y5/` 冻结 251 个文件，源 HEAD 仍为 `6a1b71d`。候选 SHA-256 为 `6b28d737dcaf61beb0200315e98aeb3099abfe14cbdcdb40b9d6d3d47cc2c4e9`。复制前按 Git 跟踪或未忽略路径核对快照范围；验收后 `baseline/`、`work/` 逐文件清单一致。原 238 文件快照保留。

`node scripts/verify.mjs --json` 退出 0，68 文件、873/873，失败、跳过、取消和 todo 均为 0，结构 212 通过、18 条既有告警。`node scripts/acceptance/run.mjs --offline`、加 `--suite=C`、加 `--scenario=E-01` 均退出 0，分别 18/18、6/6、1/1。T9 dry-run 退出 0，`executed=false`。见 `local-verify-receipt.json` 及同目录命令输出。重新读取平台 Run 控制状态为 `failed`、无可用动作，P0-05 尚未恢复；未写 Git 索引或引用、未运行真实渠道或部署。

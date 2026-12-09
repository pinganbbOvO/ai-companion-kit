# 路线图 × SOP 可继续执行队列

> **新任务入口（2026-11-28）**：总纲实施任务统一见[任务包](flandre-task-pack/README.md)。本页旧批次的零待办、受阻和完成数只在其原范围内有效，不抵扣新包任务；引用本页旧 A 编号时须附文件名，避免与新包验收 A 类混淆。

> **适用范围（2026-11-27）**：本队列记录 2026-11-23 的维护批次与其后续历史状态，不是芙兰全部产品需求的权威路线图。“本批 0 项离线待办”、旧分支/HEAD、阶段 B/C 门槛及 own-life 暂缓不能推导为当前没有可做工作或自主生活仍需旧授权。当前目标和排序见[芙兰项目总纲](../flandre-product-charter.md)；开始任务前重新核实队列、LoopForge G06 和当前工作树状态，并为总纲下新增的独立产品增量建立队列项及验收证据。
> 队列正文中指向 `C:/Users/...` 或 `D:/...` 的 5 个证据链接是维护者本机外部归档路径，不是仓库内可移植文件；其他会话无法访问时应将其记为外部证据不可用，不要把链接存在误当成已核验。

## 6.2 Sol 接手处（2026-11-23 起逐项更新）

基线：`codex/loopforge-issue-57`，HEAD `6a1b71d` **加本地未提交和未跟踪文件**。本轮在该目录运行 `node scripts/verify.mjs`：退出 0，65 个文件、826 条测试，失败/跳过/todo 均为 0；结构检查 200 通过、18 告警。以下是下一批可交付事项；后文 §1–11 是路线图及历史证据，同一能力不重复计数。

**本批：0 项离线待办，3 项等待外部条件，5 项已关闭。** 按编号依次领取离线项。其他工作树的提交是复用线索；先比较目标目录实际行为与测试，再移入所需改动或补缺，不整树覆盖。

| 编号 | 状态 | 交付物与完成判据 |
|---|---|---|
| SOL-01 | 完成（文档） | 2026-11-23：同步下方 B19 和 [记忆契约 §7.3](../flandre-memory-contract.md)。启用预算且有整轮渲染器时按轮丢最旧，无整轮渲染器时走文本裁剪。`node --test packages/companion/test/brain-recent-budget.test.mjs` 退出 0，8/8，失败、跳过、todo 均为 0；`npm run verify` 退出 0，826/826，结构 200 通过、18 告警。 |
| SOL-02 | 完成（离线） | 2026-11-23：结构化 L4 共同经历超预算时优先保留较新整条记录；同时间或未知时间保持输入顺序，诊断不含正文。`node --test packages/companion/test/brain-context-budget.test.mjs packages/companion/test/memory-prompt-budget.test.mjs` 退出 0，35/35，失败、跳过、todo 均为 0。 |
| SOL-03 | 完成（离线） | 2026-11-23：比较 `eed7a46`，L5 与宿主传入的 L6 独立计量；只容纳一层时先丢 L5，稳定人格原样保留，未传有效 L6 时角色构建接口兼容。`node --test packages/companion/test/context-budget.test.mjs packages/companion/test/brain-context-budget.test.mjs packages/companion/test/brain-recent-budget.test.mjs` 退出 0，47/47，失败、跳过、todo 均为 0。 |
| SOL-04 | 完成（离线） | 2026-11-23：对照 `b0784ca` 落实可选 P-4 分层份额；验证层上限、整轮整条收敛、总额回收顺序、稳定层溢出拒发和 QQ 日志脱敏。`node --test packages/companion/test/brain-context-budget.test.mjs packages/companion/test/brain-recent-budget.test.mjs packages/companion/test/context-budget.test.mjs packages/companion/test/memory-prompt-budget.test.mjs examples/flandre/test/qq-context-budget-wiring.test.mjs` 退出 0，73/73，失败、跳过、todo 均为 0。见 [记忆契约 §7.3](../flandre-memory-contract.md)。 |
| SOL-05 | 完成（离线） | 2026-11-23：[实跑报告](../reports/b-offline-acceptance-2026-11-23.md)。`node scripts/acceptance/real-qq-checklist.mjs --dry-run` 退出 0，生成 12 步，`executed=false`；`node scripts/acceptance/run.mjs --offline` 退出 0，B 组 18/18 通过，失败和 `not-covered` 为 0；`node scripts/acceptance/run.mjs --offline --scenario=E-01` 退出 0，1/1 通过；`npm run verify` 退出 0，832/832，无失败、跳过或 todo，结构 201 通过、18 告警。T9 真实投递仍待授权。 |
| EXT-01 | 待授权 | T9：用户授权真实 QQ 对象、范围和时段后，操作者按手册逐段记录实际回执并签收；阶段 B 退出另需离线全绿和无 P0。 |
| EXT-02 | 待决策 | 真实模型质量：确定预算与模型后，按 §9.2 的人格/工具选择对照留评测记录。离线假模型不能关闭此项。 |
| EXT-03 | 待决策 | 真实数据兼容与恢复：依 §6、§9.2 确定旧数据处理、备份恢复指标与授权范围，完成隔离恢复核对并记录结果。 |

C/D/E 扩展、CI、锁文件及 checkpoint 等其余路线图事项继续按 §2、§6–9 的原编号和前置条件管理，未计入本批。没有授权时不启动真实渠道、不提交。

### 交付 OKR 执行批次（2026-11-23）

**本批：0 项离线待办，2 项等待外部条件，19 项已关闭。** 此表记录 [交付 OKR](flandre-delivery-okr.md) 的子任务，与上表 SOL/EXT 计数分开。原冻结候选的 P0 门禁为 65 测试文件/832 条；新版冻结候选为 68 测试文件/873 条、结构 212 通过、维护文档 27 处引用存在，失败/跳过/todo 均为 0，18 条既有告警。

| 编号 | SOP | 状态 | 交付物与完成判据 |
|---|---|---|---|
| P0-01 | MAINT / 05 `prepare` | 完成（本机快照） | 2026-11-23：LoopForge 快照 helper 的 `createSnapshot` + `validateBaseline` 退出 0；238 个文件，99 个已跟踪文件无遗漏，源、冻结副本与验证副本的清单摘要一致。候选 `flandre-p0-20261123`，源 HEAD `6a1b71d`，SHA-256 `74016f532ae7cd9974938463983ea3a4176904d103600fbf4f33c7988c2086a2`，Node v24.14.1。包含未提交改动；可复现 Git 提交仍待归档。平台 `run-1795417773474453321` 的 `prepare` 退出 1：Windows 隔离自检发现父、子进程可读工作区外的合成文件；需 LoopForge 恢复有效隔离后重跑 05。 |
| P0-02 | PRE-REL | 完成（本机离线） | 2026-11-23：在 `flandre-p0-20261123` 上 `npm run verify -- --json` 退出 0，65 个测试文件，832/832，失败、跳过、取消、todo 均为 0；结构 201 通过、18 条既有告警。`node scripts/acceptance/run.mjs --offline`（B 18/18）、同命令加 `--scenario=E-01`（1/1）及加 `--suite=C`（6/6）均退出 0，无失败或未覆盖。补充：合成缓存自检和候选两项 MCP 握手均退出 0，未调用工具，候选摘要未变。见[本批证据与 05 阻塞](../reports/flandre-okr-offline-2026-11-23.md)。 |
| P0-03a | PRE-REL | 完成（离线） | 2026-11-23：在 `flandre-p0-20261123` 上 `node scripts/acceptance/real-qq-checklist.mjs --dry-run --json=<候选证据目录>/p0-t9-dry-run.json` 退出 0，12 步，`mode=dry-run`、`executed=false`。无发送、无签收。 |
| P0-03 | EXT-01 | 待授权 | 按手册在已归档候选上真实 QQ 验收并签收。 |
| P0-04 | MAINT / PRE-REL | 完成（本地 Git 归档） | 2026-11-23：`codex/flandre-p0-archive-20261123` 提交 `eeb3ab76dcc317817bd75ff36098b53db6068ba3`，父提交 `6a1b71d`，251 个文件与新版快照清单路径完全一致；Git blob 差异为 66 个文件的 CRLF/LF 转换及一个测试文件末尾空行删除。干净检出清单 SHA-256 `d18e7110bc8bc75ca7498b5758860c9d19abe76a0497fba1ed84c971f38d2b06`。`git diff --cached --check`、`node scripts/scan-secrets.mjs --quiet .` 均退出 0；从干净检出运行 `node scripts/verify.mjs --json` 退出 0，873/873、0 失败/跳过/todo/取消；`node scripts/acceptance/run.mjs --offline`（B）、另加 `--suite=C` 及 `--scenario=E-01` 分别退出 0，18/18、6/6、1/1；T9 dry-run 退出 0，`executed=false`。原工作树未暂存或提交，候选只在本地。 2026-11-23 本机源码回退演练：独立目录 `git clone --no-hardlinks --no-local --no-single-branch`；`git checkout --detach` 按 `eeb3ab7 → 6a1b71d → eeb3ab7` 切换，均退出 0，三次检出均干净，回切后 Git tree 与起点一致。父提交缺 `verify` 脚本（退出 1），其 `npm run check` 退出 0，101 通过、0 失败、8 告警。回执 `hrun-mwtb9ax9-ffaed8`，测试环境回滚仍由 P0-06 验收。 |
| P0-04a | MAINT / PRE-REL | 完成（本机冷解包） | 2026-11-23：`tar.exe -czf` 按冻结清单打包、`tar.exe -xzf` 在空目录解压，均退出 0。解包后及门禁后，238 个文件逐路径与原清单一致。`node scripts/verify.mjs --json` 退出 0，832/832；`node scripts/acceptance/run.mjs --offline` 和同命令加 `--scenario=E-01` 均退出 0，18/18 与 1/1。原版归档与回执见[报告](../reports/flandre-okr-offline-2026-11-23.md)。 |
| P0-04b | MAINT / PRE-REL | 完成（新版快照离线） | 2026-11-23：LoopForge `createSnapshot` / `validateBaseline` 检查新版候选 251 个文件，`node scripts/verify.mjs --json` 退出 0，873/873；`node scripts/acceptance/run.mjs --offline`（B）、另加 `--suite=C`、另加 `--scenario=E-01` 均退出 0，18/18、6/6、1/1；T9 dry-run 退出 0，`executed=false`。前后清单一致，候选与回执见[报告](../reports/flandre-okr-offline-2026-11-23.md)；Git 归档及复验见 P0-04。 |
| P0-05 | PRE-REL / 05 离线证据包 | 完成（平台离线） | 2026-11-23，无审批定义 `ac-sop-release-evidence-v1` 的[正式 Run](http://[::1]:8090/#/runs/run-1795440085612256374) `succeeded`，7/7 节点退出 0，绑定候选 `eeb3ab7` 与 P0-04 的清单摘要。`node scripts/verify.mjs --json` 在断网 Windows Sandbox 通过 873/873，0 跳过。`node scripts/acceptance/run.mjs --offline` 及追加 `--suite=C` 分别通过 B 18/18、C 6/6。两项候选 MCP 离线 stdio 握手、`node scripts/drill-memory-restore.mjs` 和两项 MCP `--selftest` 全部通过。`gate` 和 `deliver` 退出 0，平台发布 15 个压缩分块。用 `node -` 核对[本机完整证据包](/D:/2024_code/OpenSourceProjects/LoopForge/data/maintenance-sops/runs/run-1795440085612256374/delivery-full.json) 的 67 个文件哈希，载荷 SHA-256 `b1f9dc559997c52600d9160dd26371ffac1685ebc45f0795c0a06ac16227fd86` 与平台清单一致。Baton `hrun-mwt97rch-1fc804` 相关测试 70/70。旧 `run-1795417773474453321` 隔离失败和旧 `run-1795437274145035254` 等审批的记录保留。真实发布验收继续按 P0-03、P0-06 和 EXT 跟踪。 |
| P0-06 | PRE-REL | 待远端前置 | 候选 Git 归档后，持仓库和测试环境权限生成可下载构建；验证测试环境部署、冒烟、回滚。现有 CI 定义只跑离线门，并且仓库没有锁文件；离线缓存握手不能证明依赖从干净环境可重建。 |
| P0-06a | MAINT / PRE-REL | 完成（本机锁文件预演） | 2026-11-23：用包清单和经 tarball 完整性核对的缓存构造临时锁文件；独立目录 `npm ci --offline --ignore-scripts --no-audit --no-fund`（指定隔离缓存）退出 0，101 个包、5 个 workspace 连接；SDK、zod、`ws` 导入 3/3，锁文件哈希不变。缺 `ws` 时 `npm ci` 也可退出 0，故保留独立导入断言。见[报告](../reports/flandre-okr-offline-2026-11-23.md)。仓库锁文件采纳仍属 M4，干净远端构建仍属 P0-06。 |
| P0-06b | PRE-REL | 完成（本机 Web 发布及回退预演） | 2026-11-23：`git -c core.autocrlf=false archive --format=tar.gz` 打包 `eeb3ab7` 和 `6a1b71d` 均退出 0，Node 解包后逐文件对照 Git blob 通过 251/251、99/99；用合成配置依次启动候选、父版、候选，三轮 loopback GET 冒烟各 7/7，进程均清理。候选 SHA-256 `49fa881b6e5909779985a2d86aba26bb16065d205bb9ed75f41b99f0b85cd3af`。[本机回执](/C:/Users/wmc/AppData/Local/LoopForge/maintenance-sops/evidence/flandre-okr-20261123/p0-06b-20261123-ee0b19/receipt.json)，Baton `hrun-mwtbgxic-846eb7`。测试环境部署和回滚仍由 P0-06 验收。 |
| P0-06c | MAINT / PRE-REL | 完成（CI 工件草案及本机复验） | 2026-11-23：草案用固定 SHA 打包并在解包目录跑门禁。Windows `tar.exe` 会损坏中文路径，改用 `git -c core.autocrlf=false archive --format=zip` 与 `Expand-Archive` 后，路径与 Git blob 字节吻合 251/251。`python verify-workflow-local.py <候选目录> <证据目录> <pwsh路径>` 退出 0，无效 ref 与 SHA 不符分别按预期拒绝。`node scripts/verify.mjs --json` 退出 0，873/873、0 失败/跳过/取消/todo。ZIP SHA-256 `4c389a8543a159cc4c28fa1b32cc86631c32487049a724df24eb4999e05bbe31`。锁文件静态审查通过 5 个 workspace、96 个带完整性校验的官方 registry 归档。 [草案](/C:/Users/wmc/AppData/Local/LoopForge/maintenance-sops/evidence/flandre-okr-20261123/p0-06c-ci-draft/flandre-source-candidate.yml) · [本机回执](/C:/Users/wmc/AppData/Local/LoopForge/maintenance-sops/evidence/flandre-okr-20261123/p0-06c-ci-draft/local-workflow-receipt.json) · [锁文件审查](/C:/Users/wmc/AppData/Local/LoopForge/maintenance-sops/evidence/flandre-okr-20261123/p0-06c-ci-draft/lock-review.json)。远端上传与干净环境安装待 P0-06 / M4。 |
| P1-01 | MAINT / 可见 Baton | 完成（评测规格） | 2026-11-23：[24 个合成案例与评分口径](flandre-persona-tool-eval-cases.md)，定向自检 S-01 至 S-14 全通过，`npm run check` 退出 0（201 通过、18 条既有告警）；Baton 最终回执 `hrun-mwsxxcdl-efd4e8`。20/24 质量门独立于完整取证和诚信门。现有旧脚本不是 24 案例执行器；实现执行器和共享 HTTP 硬上限后，按 EXT-02 授权跑真实模型。 |
| P1-02 | PRE-REL | 完成（合成恢复） | 2026-11-23：在 `flandre-p0-20261123` 上 `node scripts/drill-memory-restore.mjs --json` 退出 0，15/15，进程全程 149 毫秒。6 条初始事实，回放 1 条删除标记后已删事实不复活，其他事实保留，v1 源哈希不变。证据 `p1-memory-restore.json`；不据此承诺真实恢复阈值，EXT-03 继续等待。 |
| P2/3-01 | PRE-REL | 完成（离线桩与契约） | 2026-11-23：`node scripts/acceptance/run.mjs --offline --scenario=D-01,D-03,D-04,D-05,E-02,E-03,E-04` 退出 0，7/7、118 步，无失败或未覆盖；候选证据 `p2-p3-offline.json`。这些场景不包含 D-02 真实 ASR、主线语音对话、真实本地模型或外部工具执行。 |
| P1-03a | DAILY / FIX | 完成（离线组件） | 2026-11-23：新增 `scripts/acceptance/http-attempt-gate.mjs`（端点核对后、transport 前同步预占；强制 `redirect:'error'`；跨端 `response.url` 拒绝；门禁错误不含 URL/凭据），现有 `scripts/eval-flandre-persona-ab.mjs` 接入同一计数器，保留 12 次额度、成功/失败报告与 Brain 内部重试计量；门禁构造失败在临时目录与 fetch 替换前返回。假传输测试 `scripts/acceptance/http-attempt-gate.test.mjs` 7/7；`node --test --experimental-test-coverage --test-coverage-include=scripts/acceptance/http-attempt-gate.mjs scripts/acceptance/http-attempt-gate.test.mjs` 退出 0，helper 行/分支/函数均 100%（LCOV `LF:135`/`LH:135`；按可执行行口径 84/84）。A/B CLI 以合成配置 + 假 fetch 离线回归：200 路径退出 0、12/12；持续 503 退出 1、2/12；每次首试网络错误退出 1、12/12 预算耗尽。`npm run check` 退出 0（203 通过、18 条既有告警）；`npm run verify` 退出 0（66 文件、839 条、结构 203 通过）。未读真实配置、未联网、未调模型、未发 QQ；CLI 行未计入覆盖率，不据此宣称整个 diff ≥98%。24 案例编排仍属 P1-03b。 |
| P1-03b | MAINT / FIX（06 保护 `scripts/`） | 完成（离线） | 2026-11-23：`node --test scripts/eval-cases/eval-cases.test.mjs` 退出 0，18/18；`node scripts/eval-cases/run.mjs --offline --budget 36` 退出 0，24 案例、26 形态、10/10 编排检查，36/36 次合成 HTTP 尝试；加 `--transport-retry` 且预算 40 时退出 0、37/40 次，预算 36 时按预期退出 1、36/36 次且 1 案未执行。7 个新增生产文件 LCOV 按仓库变更覆盖算法计 1312/1312；`node --check` 8/8，空白检查通过；`npm run check` 退出 0（211/0/18），`npm run verify` 退出 0（67 文件、857 项）。[命令与证据](../reports/flandre-okr-offline-2026-11-23.md#追加p1-03b24-案例离线评测器)。无真实模型双侧执行，未评人格质量，EXT-02 不关闭。 |
| P1-04 | MAINT | 完成（文档及离线复验） | 2026-11-23：对照宿主代码更新[能力矩阵](../capability-matrix.md)和[在场说明](../flandre-presence.md)，明确 QQ 默认关闭、Web 与 QQ 分开持久化、`own-life` 仍独立。`node --test examples/flandre/test/qq-presence-wiring.test.mjs examples/flandre/test/web-presence-persistence.test.mjs examples/flandre/test/followup-restart.test.mjs` 退出 0，35/35，无失败、取消、跳过或 todo；真实 QQ 长时观察待 KR 2.3。 |
| P1-03c | MAINT / FIX | 完成（双侧离线） | 2026-11-23：`node --test scripts/eval-cases/eval-cases.test.mjs` 退出 0，23/23；`node scripts/eval-cases/run.mjs --offline --sides 2 --budget 72` 退出 0，每侧 24 案例/26 形态，18/18 编排检查，共 72/72 次尝试；加 `--transport-retry` 时预算 74 退出 0，74/74，预算 72 按预期退出 1，72/72 且每侧一案未执行。`node --check` 8/8、`git diff --check` 退出 0；LCOV 按仓库算法核对改动可执行行 192/192、评测器全部 1448/1448；`npm run verify` 退出 0，862/862。见[命令与证据](../reports/flandre-okr-offline-2026-11-23.md)。无真实模型、无人格评分，EXT-02 仍待授权。 |
| P1-03d | FIX | 完成（离线回归） | 2026-11-23：`node --test scripts/eval-flandre-persona-ab.test.mjs` 退出 0，8/8；正常 12/12，503 重试后 2/12 停止，网络错误用尽 12/12 后停手，配置和请求均为合成。新增配置注入的可执行行 4/4；入口未跟踪，按整文件计算的正式覆盖率 284/329，未达 98%，不能登记为 06 交付。 |
| P1-03e | MAINT / FIX | 完成（合成对照） | 2026-11-23：`node --test scripts/eval-cases/eval-cases.test.mjs` 退出 0，26/26；`node scripts/eval-cases/run.mjs --offline --sides 2 --budget 72 --persona-variant` 退出 0，72/72、20/20 编排检查、25 对 Brain 请求各含预期差异，零不符，每侧仍 24 案。`node --check` 10/10，`git diff --check` 退出 0；LCOV 按仓库算法核对评测器生产文件 1573/1573；`npm run verify` 退出 0，873/873。真实模型和盲评仍待 EXT-02。 |

**每做完一项就更新本表：** 开始时将该行改为「进行中」；验收通过后改为「完成（离线/文档/真实）」，在同一行追加日期、测试或报告路径、命令及结果，同步上方计数，再领下一项。失败或受阻就记录失败证据、恢复条件和负责人，保留未完成状态。换工作树时先核对基线并保留既有记录。

> 性质：**维护索引，不是测试、不是承诺**。它把 2026-11-17 历史审计、执行计划路线图、U1–U7 决策、维护基线未验项，逐项对照**当前工作树**（首版 2026-11-19；2026-11-21 复核 B19/M6/T9）收成一张可继续执行的清单：每项标适用 SOP、完成状态、验收依据、下一动作。
> 事实来源优先级：**代码 + `npm run verify` 退出码 > 带日期报告 > 本清单**。本清单只做索引与排序，任何"通过"都以命令/测试文件为准（见 `docs/quality-baseline.md`、`docs/reports/README.md`）。
> 首版纪律（2026-11-19）：只新增本文件；不改其他文件；不读真实配置 / `data/` / 日志；不联网、不调真实模型、不发 QQ；不 `git add/commit`。该轮所有状态均来自**已有代码、测试与带日期报告**的对照，不是重新跑真实平台。
> 2026-11-21 MAINT 收口：按 `MAINT` 只校正事实——对照产品代码复核 B19 证据边界、同步 M6（提交 `6a1b71d`）与 T9 清单修复，并修正"下一动作"里已过期的一处；仍不暂存/不提交、不联网、不读真实数据、不发真实消息。

---

## 0. 怎么用这份清单

### 0.1 五类 SOP（每项只标一个主 SOP）

| 代号 | SOP | 什么时候用 |
|---|---|---|
| `INIT` | 初始化 | 某能力/区域第一次建立基线：首份决策记录、首个验收矩阵、首次接线 |
| `DAILY` | 日常增量 v2 | 已上线区域的小步增改：加一条测试、接一个适配器、修一处接线 |
| `MAINT` | 可维护性检查 | 不产生产品行为的盘点：重跑 `npm run verify`、对照本清单、文档漂移、扫描基线核对 |
| `FIX` | 缺陷修复 | 已有测试能变红的真实缺陷；断言/阈值变更必须单列理由 |
| `PRE-REL` | 发布前离线验收 | 打 checkpoint/发版前的离线门：`npm run verify` + `node scripts/acceptance/run.mjs --offline` + `node scripts/check.mjs` |
| `—` | 无五类适用 | **真实平台人工验收**（真实 QQ / 真实模型 / 真实浏览器），不在五类离线 SOP 内，走 `docs/runbooks/flandre-t9-acceptance.md`，且需授权 |

### 0.2 三种完成状态

- `完成(离线)` / `完成(文档)`：当前工作树有代码 + 离线测试或文档证据，**只到"行为"或"结构"层，不是真实渠道**。
- `可离线推进`：不需要授权，现在就能做，产物仍是离线证据。
- `待授权`：需要用户拍板（预算 / 供应商 / 硬件 / 真实 QQ 发送 / 读真实数据 / 提交）。
- `前置`：被别的门槛卡住（阶段 B 未退出、C 门未过、U 项未决），现在做只会扩大产品面。

层级口径沿用 `quality-baseline.md`：**结构 ≠ 行为 ≠ 真实验收**，三者不混写。

### 0.3 本清单不做什么

- 不把离线绿写成"阶段 B 通过"；B 的硬证据是 T9 真实 QQ。
- 不把 D/E 接口桩写成"上线能力"；不因仓库存在 `phone-mcp`/`qzone`/`own-life` 就判 D/E 有进度。
- 不读真实配置 / `data/` / 日志正文，不回显密钥、QQ 号、ownerId、真实原话。

---

## 1. 先分清「旧审计」与「后续实现」

2026-11-17 的 `docs/reports/project-progress-audit-2026-11-17.md` 是**当时**只读审计，之后执行计划（`docs/flandre-execution-plan.md`）已派发 S1–S8/T1–T11 补了大量离线实现。**不要拿旧审计的缺口当今天的现状，也不要拿今天的离线实现当旧审计的"已完成"。** 两者分界如下：

| 旧审计当时判为缺口 | 后续实现（当前工作树证据） | 仍真正未做 |
|---|---|---|
| B19 记忆 prompt 预算 M-5（丢弃顺序 + `memory-budget` 事件）缺失，记 0.5 | SOL-01 至 SOL-04 已验按轮回收、结构化 L4 按时间保留、L5/L6 独立回收和可选分层份额 | 旧文本接口和宿主输入边界见记忆契约；真实渠道仍归 T9 |
| B29 无统一场景评测矩阵，记 0.5 | `scripts/acceptance/`（B 18 场景 / 150 steps；B-01…B-15 与 15 类逐一映射；D-01 离线 ASR 成功桩、D-03 离线 TTS 失败回退桩、D-04 低置信度记忆边界桩、D-05 附件元数据安全边界契约；E-02 确认、E-03 超时、E-04 未知工具 fake tool）已建并纳入最终 QA | D-02 真实 ASR 仍 not-covered（U1）；真实 ASR/TTS/vision 未接（U2）；phone/qzone/高风险工具未接（U3） |
| C05 presence 未接 QQ | `packages/companion/src/presence/qq-adapter.js` + `qq.js` `presenceQQ`（默认关闭、仅 owner） | 真实 QQ 主动消息质量（待授权） |
| C06 presence 不持久化 | `presence/persistence.js`、`session.js`、`web-presence-persistence.test.mjs` | 真实长时/跨天（待授权） |
| C08 回访状态跨重启无直接测试 | `examples/flandre/test/followup-restart.test.mjs` | 真实跨天节奏（待授权） |
| `scripts/check.mjs` PATTERNS 逗号运算符 bug | `scripts/check-patterns.mjs` 单一模式源 + `check-patterns.test.mjs`（T8a） | 形状误判为固有风险（B10 已知限制） |
| D/E 完全未启动 | D0/E0 离线契约+桩（`packages/companion/src/media/**`、`tools/**`，T7 71 项） | D1–D3 / E1–E3 真实供应商/授权（待授权） |

**仍未被后续实现覆盖的硬缺口（不要把离线当已过）**：T9 真实 QQ 人工验收、C09 own-life 接入、真实数据迁移/兼容读、真实模型质量、checkpoint 归档。

---

## 2. 硬门：阶段 B 未退出前，C/D/E 不扩产品功能

这是贯穿全表的约束，任何 C/D/E 行都必须先满足它：

- **B 退出判据**（`execution-plan.md` §9.1）：B-01–B-18 离线全绿 **且** T9 真实 QQ 清单通过 **且** 无 P0 缺陷。今天只到"离线全绿"，**T9 未开展 → B 未退出**。
- 因此 C 的 `presenceQQ.enabled` **保持默认关闭**（`qq.js` 已如此实现）；C09 不接入；D1–D3/E1–E3 不实现，只保留 reviewable 桩。
- 任何"顺手把 C/D/E 接进生产"的动作都视为越界，即使代码已就绪。B 退出 + 对应用户授权（U1/U3/U4/U5/U7）后，才另开任务。

---

## 3. 历史审计阶段判定（A–E）

| 阶段 | 审计(11-17)判定 | 当前工作树 | 适用SOP | 验收依据 | 下一动作 |
|---|---|---|---|---|---|
| A 架构确认 | 未通过（决策未闭环，负责人/暂缓理由缺失） | `docs/flandre-decisions.md` 已把 A1–A8 收敛为"锁定/工程默认（可逆）/待用户确认"；退出条件"有负责人+暂缓理由"在文档层已满足 | `INIT`→`MAINT` | `flandre-decisions.md`、`execution-plan.md §8` | 保持；A3/A4/A5 的用户可选确认随 U6 走 |
| B 文字稳定化 | 未通过（本次真实验收 0/31） | 离线实现大幅加强（B01–B28 离线绿、B19 块级预算子集已复核、B29 补上），**真实 QQ 未验收** | `PRE-REL`（离线门）→`—`（T9） | final-qa 749/749、runner 24/237；`runbooks/flandre-t9-acceptance.md` | 走 T9：先 dry-run 清单 + 离线矩阵，再申请 U5 最小授权 |
| C 主动行为 | 未通过/未启动 | C01–C08 离线实现（Web 持久化、QQ adapter 默认关闭、回访重启测试）；C09 未接；C10 未验 | `PRE-REL`→`—` | `presence*.test.mjs`、`qq-presence-wiring.test.mjs`、`followup-restart.test.mjs` | **前置 B**；B 退出前只做离线核对，不开启 `presenceQQ` |
| D 语音多模态 | 未启动（D01–D04 全 0） | D0 契约+离线桩已建（`media/**`、`media-*.test.mjs`）；真实 ASR/TTS 未接 | `PRE-REL`→`—` | `media-contracts.test.mjs`、`media-pipeline.test.mjs` | **前置 B + U1**；仅保留桩 |
| E 外部工具/本地模型 | 未启动（E01–E04 全 0） | E0 注册表/确认/审计+桩已建（`tools/**`、`tool-registry/confirmation.test.mjs`）；E-02 确认、E-03 超时、E-04 未知工具 fake tool 场景已入 runner；未接 phone/qzone/高风险工具 | `PRE-REL`→`—` | `tool-registry.test.mjs`、`tool-confirmation.test.mjs`、`scripts/acceptance/` | **前置 B + U3/U4**；仅保留桩 |

> 阶段 A 单列、不进 B–E 百分比分母；"工程默认"是可逆工程选择，**不是用户决定**（见 decisions.md 顶部声明）。

---

## 4. 阶段 B 能力项 B01–B32

> 审计列给"当时实现/自动化/验收(R=0=未开展)"；当前列给**今天工作树**的实际状态。证据以文件路径与 final-qa 计数为准。

| ID | 能力 | 审计(11-17) | 当前工作树 | 适用SOP | 下一动作 |
|---|---|---|---|---|---|
| B01 | 只接 owner 私聊；群聊/非白名单入口拒绝并留结构化记录 | I1 V1 R0 | `完成(离线)` — `qq-scope-guard.test.mjs` | `PRE-REL` | 随 T9 真实核对（只读配置） |
| B02 | 连续消息批次冻结、保序、晚到进下一批 | I1 V1 R0 | `完成(离线)` — `inbox-window.test.mjs`、`agent-loop-coalesce.test.mjs` | `PRE-REL` | T9 段A R-02 |
| B03 | 同会话串行、排队收拢 | I1 V1 R0 | `完成(离线)` — `agent-loop-inbox.test.mjs` | `PRE-REL` | T9 |
| B04 | 重复投递不重复消费、eventId 稳定 | I1 V1 R0 | `完成(离线)` — `inbox-window.test.mjs` | `PRE-REL` | T9 段C（受控重启） |
| B05 | 失败批次保留，仅显式 replay 重放 | I1 V1 R0 | `完成(离线)` — `agent-loop-inbox.test.mjs`、`qq-workflow.test.mjs` | `PRE-REL` | T9 |
| B06 | 沉默是合法结果，不补台词 | I1 V1 R0 | `完成(离线)` — `qq-workflow.test.mjs` | `PRE-REL` | T9 段A R-03 |
| B07 | 分段回执 sent/accepted/failed/unknown/skipped | I1 V1 R0 | `完成(离线)` — `transport-onebot.test.mjs`、`qq-workflow.test.mjs` | `PRE-REL` | T9 段B（回执） |
| B08 | journal 分层（input/generated/decision/tool/delivery/error） | I1 V1 R0 | `完成(离线)` — `qq-workflow.test.mjs` | `PRE-REL` | T9 留证 |
| B09 | 模型超时/网络/配额失败可观察、提示冷却、不伪造 | I1 V1 R0 | `完成(离线)` — `qq-model-failure.test.mjs` | `PRE-REL` | 离线故障注入覆盖；真实不主动诱发 |
| B10 | 四段人格内核只进稳定层、有上限 | I1 V1 仅历史 | `完成(离线)` — `persona-core-integration.test.mjs`、`persona-web-wiring.test.mjs` | `PRE-REL` | S6 浏览器基本验收已过；真实长时待授权 |
| B11 | 人格补充 opt-in、fail-closed、与内核独立 | I1 V1 仅历史 | `完成(离线)` — `persona-web-wiring.test.mjs`、`qq-alignment.test.mjs` | `PRE-REL` | 同上 |
| B12 | 角色卡 lint、槽位顺序、各自上限 | I1 V1 | `完成(离线)` — `role-dialogue.test.mjs`、`persona-core-integration.test.mjs` | `PRE-REL` | 保持 |
| B13 | 自然度/反模式 A/B 评测资产（小样本） | I1 V0.5 仅历史 | `待授权` — 旧入口已有离线自动回归，24 案离线单变量对照见 P1-03d/e | `—` | 需 EXT-02 授权完成真实模型接线、对照和评分 |
| B14 | 四类账本、上限、去重、只写已发生 | I1 V1 R0 | `完成(离线)` — `memory-actions.test.mjs`、`memory-v2.test.mjs` | `PRE-REL` | T9 只读"条数/类别" |
| B15 | 按人/会话隔离、群聊不写个人记忆 | I1 V1 R0 | `完成(离线)` — `memory-adapter.test.mjs`、`memory-privacy.test.mjs` | `PRE-REL` | T9 段D 只读核对 |
| B16 | 纠正/忘记/替换、tombstone、重启不复活 | I1 V1 仅历史 | `完成(离线)` — `memory-v2.test.mjs`、`memory-actions.test.mjs`；**真实数据未读** | `PRE-REL`→`—` | 真实数据验证待授权 |
| B17 | v1→v2 迁移（只读盘点/备份/搬运/幂等/冲突拒绝） | I1 V1 仅历史 | `完成(离线)` — `memory-migrate.test.mjs`；仅合成样本 | `PRE-REL`→`—` | 真实迁移待授权 |
| B18 | 检索适配器 tail-window/lexical、隐私拒绝、默认降级 | I1 V1 仅历史 | `完成(离线)` — `memory-lexical-adapter.test.mjs`、`lexical-retrieval-wiring.test.mjs` | `PRE-REL` | 真实效果待授权 |
| B19 | 记忆 prompt 槽位/标签/预算、按 P-3 丢弃并可见 | I0.5 V0.5（旧审计） | `完成(离线)`：SOL-01 至 SOL-04，适用路径见记忆契约 §7.3 | `PRE-REL` / `DAILY` | 真实 QQ/真实模型仍走 T9 |
| B20 | 任务状态机、稳定 taskId、history、幂等 | I1 V1 仅历史 | `完成(离线)` — `agent-loop-lifecycle.test.mjs` | `PRE-REL` | T9 段B |
| B21 | 触发前落库 processing、未确认留活动区 | I1 V1 仅历史 | `完成(离线)` — `agent-loop-lifecycle.test.mjs` | `PRE-REL` | T9 段B |
| B22 | 离线到期恢复分类、保留 dueAt/lateByMs | I1 V1 仅历史 | `完成(离线)` — `agent-loop-lifecycle.test.mjs`、`qq-workflow.test.mjs` | `PRE-REL` | T9 段C R-10 |
| B23 | 重启不重复、超 maxScheduled 显式 pending、坏记录诊断 | I1 V1 仅历史 | `完成(离线)` — `agent-loop-lifecycle.test.mjs` | `PRE-REL` | T9 段C |
| B24 | unknown 不自动重发、显式对账才查/重试 | I1 V1 仅历史 | `完成(离线)` — `task-outcome-wiring.test.mjs`、`qq-workflow.test.mjs` | `PRE-REL` | 真实不主动诱发（R-09 标未核验） |
| B25 | 明确失败有限重试、4xx/unknown 不盲重试 | I1 V1 仅历史 | `完成(离线)` — `task-outcome-wiring.test.mjs` | `PRE-REL` | 同上 |
| B26 | 取消写墓碑、终态幂等、重启不复活 | I1 V1 仅历史 | `完成(离线)` — `agent-loop-lifecycle.test.mjs`、`qq-task-admin.test.mjs` | `PRE-REL` | T9 段B R-08 |
| B27 | 模型可见提醒创建/查询/取消、作用域白名单 | I1 V1 仅历史 | `完成(离线)` — `task-admin-tools.test.mjs`、`qq-task-admin.test.mjs` | `PRE-REL` | T9 段B |
| B28 | OneBot 连接中断/重连有界、journal 不泄漏 | I1 V1 仅历史 | `完成(离线)` — `qq-workflow.test.mjs`；10/31 事故为历史证据 | `PRE-REL` | 真实断线不主动诱发（R-11 标未核验） |
| B29 | 统一场景评测矩阵 | I0.5 V0.5 | `完成(离线)` — `scripts/acceptance/` B 18 场景 / 150 steps；B-01…B-15 与 §9.1 的 15 类逐一映射；D-01 离线 ASR 成功桩、D-03 离线 TTS 失败回退桩、D-04 低置信度记忆边界桩、D-05 附件元数据安全边界契约、E-02 确认、E-03 超时、E-04 未知工具 fake tool 已加入矩阵 | `PRE-REL` / `DAILY` | `可离线推进`：计划 §9.3 E-04 高风险工具需 U3；D-02 真实 ASR 需 U1（T9 runbook 的编号与 `--json`/dry-run 口径已对齐，见 `runbooks/flandre-t9-acceptance.md` §2.1/§2.2） |
| B30 | 真实 QQ 文字闭环人工验收 | R0（未开展） | `待授权` — 需 U5 最小授权（对象/内容/条数/时间窗/停手） | `—` | 先跑 dry-run 清单，再申请授权走 T9 |
| B31 | 真实故障注入（断线/超时/落盘失败/部分发送/重启） | R0（未开展） | `待授权·前置` — 现场只"观察"不主动破坏；状态机由离线 B 矩阵覆盖 | `—` | 真实项标"未核验"；不得因未核验宣布 B 通过 |
| B32 | 阶段 B 产品决策（补发/过期/unknown窗口/重放/下次私聊提示） | 未记录 | `完成(文档)` — 已并入 A4/A5 为工程默认，不计分 | `INIT` | 用户可选确认；变更走 decisions.md 变更记录 |

---

## 5. 路线图任务 T1–T11（执行计划）

| 任务 | 审计/计划状态 | 当前工作树 | 适用SOP | 验收依据 | 下一动作 |
|---|---|---|---|---|---|
| T1 Context/Memory Budget 模块 | 32/32 | `完成(离线)` | `PRE-REL` | `context-budget.test.mjs`、`memory-prompt-budget.test.mjs` | 保持 |
| T2 Brain/Context 集成 | 最终 19 项（相关 74） | `完成(离线)` | `PRE-REL` | `brain-context-budget.test.mjs` | 保持；B19 只复核到块级子集（§4 B19、契约 §7.3） |
| T3 Presence 持久化/Session/QQ adapter | 44/44；presence 101 | `完成(离线)` | `PRE-REL` | `presence-persistence/session/qq-adapter.test.mjs` | 保持（默认关闭） |
| T4 验收/故障框架 | B18/150+C6/87=24/237；D 套件 5 场景（D-01/D-03/D-04/D-05 离线桩/契约 covered + D-02 not-covered）；E 套件 4 场景（E-01…E-04 covered） | `完成(离线)` | `PRE-REL` | `scripts/acceptance/`、`matrix.test.mjs`、`t9-reminder.test.mjs` | `可离线推进`：计划 §9.3 E-04 高风险工具需 U3；D-02 真实 ASR 需 U1（T9 runbook 的编号与 `--json`/dry-run 口径已对齐，见 §2.1/§2.2） |
| T5 核心 QQ 集成 | 新增 36；flandre 266 | `完成(离线)`（presenceQQ 默认关闭、仅 owner） | `PRE-REL` | `qq-*.test.mjs`、final-qa | 走 T9 真实核对 |
| T6 Web/Presence 集成 | 8791 隔离浏览器基本验收 | `完成(离线)`（基本浏览器）；**真实浏览器重启/长时未做** | `PRE-REL`→`—` | `web-presence-persistence.test.mjs`、`presence-ui.test.mjs` | `待授权`：真实浏览器长时验收 |
| T7 D/E 契约与桩 | 71 | `完成(离线)` — 仅桩；E-02/E-03/E-04 fake tool 场景已入 runner | `PRE-REL` | `media-*.test.mjs`、`tool-*.test.mjs`、`scripts/acceptance/` | **前置 U1/U3/U4**；不称上线 |
| T8 文档治理 | 完成 | `完成(文档)` | `MAINT` | 文档一致 | 随代码变动持续校对 |
| T8a 扫描 PATTERNS 修复 | 完成 | `完成(离线)` — `check-patterns.mjs` + 4/4 测试 | `FIX` | `check-patterns.test.mjs` | 保持；不改排除项掩盖命中 |
| T9 真实 QQ 验收（用户主导） | 未开展（只有 dry-run 清单） | `待授权` — 需 U5；清单生成器已修（缺 `--json` 路径时退出 2，且只打印不执行），**本轮只跑过 dry-run，没有任何真实发送** | `—` | `runbooks/flandre-t9-acceptance.md`、`real-qq-checklist.mjs --dry-run` | 维持 U5 门：dry-run + 离线矩阵可离线跑；真实发送需最小授权（对象/内容/条数/时间窗/停手） |
| T10 C09 own-life 接入 | 暂缓 | `前置` — own-life 未 import 进 `qq.js`/`server.js` | `—` | 需 B/C 门 + U7 | 不派发；条件满足后另开 |
| T11 S3 续派 M0/M6/M7 | 完成（合成 temp） | `完成(离线)` — memory 120/120、core 443/443；**真实数据未读** | `PRE-REL`→`—` | `memory-*.test.mjs` | 真实迁移/兼容读待授权 |

**波次/QA**：W1–W3 完成；W4（T9）待授权；S5 最终统一 QA `完成(离线)`（6 组 749/749、runner 24/237、check 195/0/18warn，见 `flandre-final-qa-2026-11-17.md`）。

---

## 6. 维护基线未验项

### 6.1 首轮维护报告的 7 项「未覆盖」（`reports/maintenance-baseline-2026-11-17.md` §4）

| # | 未验项 | 当前状态 | 适用SOP | 下一动作 |
|---|---|---|---|---|
| M1 | 真实模型：人格自然度/工具选择/话术质量 | `待授权`（需模型与预算） | `—` | 24 案例离线编排已验；授权后另接双侧真实执行与盲评，旧 `scripts/eval-flandre-persona-ab.mjs` 只覆盖 6 场景 |
| M2 | 真实渠道：QQ（SnowLuma/OneBot）收发、重连、限速恢复；Web 实际交互 | `待授权`（T9） / Web `完成(离线)`基本验收 | `—` | 走 T9 runbook |
| M3 | 恢复指标 RPO/RTO、备份中已删事实保留期 | `前置`（待用户产品决策） | `—` | 待 U 决策；`runbooks/backup-restore.md` 先给口径 |
| M4 | 依赖可重建（尚无提交锁文件） | `待授权·前置`（是否引入锁文件改变安装流程） | `MAINT` | P0-06a 已完成缓存重建与导入检查。P0-06c 核对了候选包清单和锁文件，当前 `.gitignore` 第 3 行仍忽略 `package-lock.json`，采纳时调整该条、加入锁文件，再用空缓存验证 `npm ci` 和三项导入。 |
| M5 | 远端 CI 真跑 + 分支保护 | `前置`（需联网 + 仓库权限，本轮禁止联网） | `MAINT` | 待外部确认；本地只断言 `ci.yml` 结构 |
| M6 | `flandre-test-dashboard.mjs` full profile 漏 5 个测试文件 | `完成(离线)` — 提交 `6a1b71d`：full profile 改为委托 `scripts/verify.mjs`（扫描全部 `*.test.mjs` + check/docs），dashboard 不再维护平行文件清单；`flandre-test-dashboard.test.mjs` 已固定"full 只 spawn `scripts/verify.mjs`" | `FIX` | 保持；不恢复平行清单（其他 profile 与固定 profile-id 边界不变） |
| M7 | 记忆迁移/恢复只在合成样本，真实数据未迁移/未读 | `待授权`（读真实数据） | `—` | 授权后另开迁移/兼容读验证 |

### 6.2 质量基线 B1–B11 的已知限制（未验部分）

| 基线 | 今天的证据层级 | 已知未验 | 适用SOP | 下一动作 |
|---|---|---|---|---|
| B1 记忆删除不复活 | 行为 | 备份恢复后需重放 tombstone（场景未真跑） | `PRE-REL` | 保持 `memory-restore-drill` 离线演练；真实恢复待授权 |
| B2 记忆隔离 | 行为 | 真实多账号未验收 | `—` | 待授权 |
| B3 迁移完整性 | 行为 | 仅合成样本 | `—` | 待授权 |
| B4 任务工具诚实 | 行为 | 模型**是否真会选工具**未评估 | `—` | 待模型预算（M1） |
| B5 投递终态 | 行为 | 真实 QQ 端到端未验收 | `—` | T9 |
| B6 主动性边界 | 行为 | 真实跨天（假时钟） | `—` | 待授权长时 |
| B7 人格边界 | 结构+行为 | 自然度只能人工评估 | `—` | 人工评估（需授权） |
| B8 并发与恢复 | 行为 | 真实网络断线未注入 | `—` | 离线覆盖；真实不诱发 |
| B9 成本与延迟 | 行为 | 真实 provider 用量未统计 | `—` | 待授权 |
| B10 密钥不进提交 | 结构 | 形状识别有误判可能（固有） | `MAINT` | 换更精确规则时同步 `check-patterns` 测试 |
| B11 检查不失真 | 结构 | 远端 CI/分支保护未验证（同 M5） | `MAINT` | 同 M5 |

### 6.3 告警基线的维护约定（常驻可维护性检查项）

- `scripts/warning-baseline.json` 现为 **18 条 / 53 次**（全部 `windows-path` + 示例 `qq-number`）。新增/次数变化/过期都算失败（B11）。
- 重新生成必须人工审查后提交：`node scripts/check.mjs --print-warning-baseline`（只打印，PowerShell 落盘用 `Set-Content -Encoding utf8`）。
- **本清单文件本身不得引入新告警**：不写绝对 Windows 路径、不写 QQ 号、不写凭据形状。

---

## 7. U1–U7 用户输入（只有这些需要用户拍板）

| ID | 需用户决定 | 未确认时的默认（已生效） | 适用SOP | 下一动作 |
|---|---|---|---|---|
| U1 | 语音 ASR/TTS 供应商、费用、隐私/留存 | 只做 D0 契约+桩；`voice.enabled=false` | `—` | 用户决策后才派 D1–D3 |
| U2 | 图片/文件理解供应商、费用、隐私 | 只读元数据 + `provider-required`，不解析内容 | `—` | 用户决策后才做 |
| U3 | phone/qzone 等外部工具授权、设备/服务、不可回滚动作确认 | 只做 E0 注册表+桩，不接入 | `—` | 用户决策后才做 E1–E2 |
| U4 | 本地模型硬件/费用/隐私门槛 | 不评测、不接入 | `—` | 用户决策后才做 E3 |
| U5 | 是否允许真实 QQ 发测试消息（对象/内容/条数/时间窗） | 不发；只 dry-run + 离线矩阵 | `—` | 用户给出最小授权后走 T9 |
| U6 | 是否新增 `/忘记`、`/清空记忆` 命令（可选） | 不新增；保留自然语言 + 控制行 | `DAILY` | 用户要了就另开小任务（不阻塞 B） |
| U7 | 是否在 C 阶段启用 own-life | 默认关闭；保留独立包 | `—` | B/C 门 + 用户确认后另开 T10 |

> U1–U4 不阻塞 T1–T8 离线工作；U6/U7 是可选产品选择，不阻塞。见 `docs/flandre-decisions.md §5`。

---

## 8. Checkpoint 归档队列（未提交，待授权）

当前工作树含大量未提交改动（已跟踪修改 + 未跟踪新增）；按 `AGENTS.md` 无用户明确要求不提交。建议 checkpoint（`execution-plan.md §10.2`）：

| CP | 内容 | 当前状态 | 适用SOP | 下一动作 |
|---|---|---|---|---|
| CP0 | 计划/决策文档 | 可审查（未暂存） | `PRE-REL` | 用户决定是否 `git add -- <明确路径>` |
| CP1 | W1 模块（T1/T3/T4/T7）+ 新测试 | 候选就绪（离线 QA 绿） | `PRE-REL` | 逐路径 review + `git check-ignore -v` |
| CP2 | T2/T6 集成 + 现有测试 | 候选就绪 | `PRE-REL` | 同上 |
| CP3 | T5 集成 + 离线验收全绿（B 候选） | 候选就绪 | `PRE-REL` | 同上 |
| CP4 | T9 真实 QQ 验收通过（B 门槛） | `待授权` | `—` | 需 U5 |
| CP5 | C 的 QQ presence 默认开启 | `前置`（B 后） | `—` | B 退出 + 用户授权 |
| CP6 | D/E 桩可审查（不称上线） | 候选就绪 | `PRE-REL` | 只审查，不称上线 |

**checkpoint 纪律**：没有用户明确要求，不暂存或提交。可以先在隔离副本冻结候选、记录逐文件 SHA-256；不纳入 `data/`、日志、真实配置和私密内容。

---

## 9. 下一动作排序（先可离线，再授权）

已完成/已核的离线工作（首版 2026-11-19，2026-11-21 补 M6 与证据边界）：

- **初始化**：冻结了首版改动前的隔离候选（219 个文件，附 SHA-256 清单），在副本通过 772 项测试。它是回溯基线；后续修复另行回归。
- **可维护性检查**：逐项建立本表，维护索引提供入口；`npm run verify` 是全量门禁。dashboard 的 `full` 自提交 `6a1b71d` 起**委托** `scripts/verify.mjs`，不再维护平行文件清单（M6 已修）。
- **日常增量**：B19 补 QQ 真实入口到假模型的块级预算证据（只到 `recent → memory → situation` + L1 不丢 + 事件字段 + 无正文；整条 P-3/P-4 未实现）；B29/T4 增加提醒查询与取消的离线补充场景 `E-01`、需确认工具 fake tool `E-02`、工具超时 `E-03`、未知工具拒绝 `E-04`、D0/T7 的离线 ASR 成功桩 `D-01`、TTS 失败回退桩 `D-03`、低置信度记忆边界桩 `D-04`。
- **缺陷修复**：QQ 的任务循环携带可信会话标识，新提醒能按同一会话查询和取消。历史空标识台账未迁移，仍需单独决定兼容方案。
- **缺陷修复**：T9 清单导出缺少 JSON 路径时退出 2，便于维护者发现留证没有生成（只打印，不执行）。
- **可维护性检查（2026-11-21）**：全量 `npm run verify` 由 Codex 独立实跑 **818 条 0 失败 0 跳过**、结构 **199/0/18 warn**。这是**当前本地工作树**（含未提交改动）的证据，不是独立干净提交上跑过的 SOP 06，也不改变 T9 / U1–U5 的真实渠道门槛。
- **发布前离线验收**：[合成恢复和 B/C 演练记录](../reports/maintenance-offline-drills-2026-11-19.md)。真实 QQ、真实备份、恢复指标仍未验收。

### 9.1 现在就能做（不授权、只产离线证据）

1. `MAINT` 常驻：每轮改完跑 `npm run verify`（exit 0、skipped/todo=0、逐条核对告警基线）并更新本清单。
2. `MAINT` 文档漂移：随接线和验收变化更新 `flandre-presence.md`、`capability-matrix.md`。

### 9.2 需要用户授权/决策（阻塞真实门槛）

1. **U5 → T9 真实 QQ 验收**：B 退出的唯一硬证据。先 `node scripts/acceptance/real-qq-checklist.mjs --dry-run` + `node scripts/acceptance/run.mjs --offline`，再申请最小授权。
2. **M1/U4 → 真实模型**：依 [24 案例规格](flandre-persona-tool-eval-cases.md)准备双侧真实执行与盲评；双侧合成编排已验收，真实执行与评分仍待完成。
3. **U1/U2/U3 → D/E 真实供应商/外部工具**。
4. **M3/M4/M5 → 产品决策**（RPO/RTO、锁文件、远端 CI）。
5. **真实数据迁移/兼容读**（M7/B16/B17/T11）。
6. **Checkpoint 归档**（CP0–CP3、CP6）。

### 9.3 现在不能做（前置未满足）

- 开启 `presenceQQ` / C09 接入 / D1–D3 / E1–E3 —— 全部前置 **B 退出**（见 §2）。

---

## 10. 汇总计数（本清单覆盖面）

> 每行按**主状态**计一项（三个主状态之和 = 项数）；"次级可离线动作"另列，不重复计数。

| 分区 | 项数 | 已完成(离线/文档) | 可离线推进(主) | 待授权/前置(主) | 次级可离线动作 |
|---|---:|---:|---:|---:|---|
| 历史审计阶段 A–E | 5 | 1（A 文档） | 0 | 4（B/C/D/E 真实门槛未过） | — |
| 阶段 B 能力项 B01–B32 | 32 | 29（28 离线 + B32 文档；B19 见 SOL-01 至 SOL-04） | 0 | 3（B13/B30/B31） | B29 可补离线断言；B16/B17 真实数据待授权 |
| 路线图 T1–T11 | 11 | 9 | 0 | 2（T9 授权 / T10 前置） | T4 扩展离线场景 |
| 维护基线未验 M1–M7 | 7 | 1（M6 已由 `6a1b71d` 修复） | 0 | 6（M1/M2/M3/M4/M5/M7） | — |
| 质量基线 B1–B11 已知限制 | 11 | —（见 §6.2，多数"行为"层已成） | — | 真实层待 U 授权 | — |
| U1–U7 | 7 | 0 | 0 | 7 | — |
| Checkpoint CP0–CP6 | 7 | 0 | 5（CP0–CP3、CP6 候选就绪） | 2（CP4/CP5 授权/前置） | — |

> 计数只表示"清单条目归类"，**不是项目完成度百分比**；不把离线绿当真实通过（沿用审计 §3 口径：三类别不混算）。"已完成(离线)"只到行为/结构层，不代表真实渠道或阶段 B 通过；B19 的适用路径见 §4 与记忆契约 §7.3。

---

## 11. 本清单自身的验收（如何判断这份文件合格）

- **结构/链接**：新增文件不进入 `scripts/verify.mjs` 的 `DOC_LINK_TARGETS`，不改动既有文档链接；`npm run check` 的告警基线应保持 18/53 不变（本文件不含绝对路径/QQ 号/凭据形状）。
- **内容口径**：每行都有「适用 SOP + 状态 + 验收依据 + 下一动作」；旧审计 vs 后续实现有专节（§1）；C/D/E 的产品面约束有专节（§2）。
- **可继续执行**：拿到本文件的人应能按 §9.1 直接开做离线项、按 §9.2 向用户申请授权项、按 §9.3 明确"现在不能做"。
- **边界**：首版那轮未读真实配置/`data/`/日志，未联网/真实模型/QQ，未提交；2026-11-21 的 MAINT 收口同样未暂存/未提交，只校正本文件与另外两份文档里的事实表述。

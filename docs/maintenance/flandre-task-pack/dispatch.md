# LoopForge 派发、合入与验收

## 1. 派发前

绝对源目录为 `D:/2024_code/Apython_code/ai-companion-kit`。G06 在 WSL 候选中执行时，派单填入 MCP 实际返回的绝对 Run 根与 `candidate/` 根；不能让实现 Agent 回到源目录写入。

历史记录：任务包编写时，旧 workflow `ac-sop-git-increment-flandre-20261127` 的 product/tests 角色为 `gpt-6.2-sol / high`，prepare 绑定旧 ref `refs/loopforge/flandre-i06-baseline-20261127`，因此不能用于新基线任务。

2026-11-28 首批派发状态（MCP 实际核验）：

- 新快照：`0516e2b1fcfac4ebcfb3812cc50acd76bfad9551`，本机 ref `refs/snapshots/g06-20261128-batch1`，G06 绑定 `refs/loopforge/flandre-f-batch1-20261128`。
- workflow `ac-sop-git-increment-flandre-20261128-batch1`：published revision 9。
- 批次专用 product/tests Agent：`ac-sop-git-increment-product-f-batch1`、`ac-sop-git-increment-tests-f-batch1`，均为 Codex / `gpt-6.2-sol` / `medium`。
- F02 Run `run-1795864510983867875`：Run `succeeded`；prepare、product、lint、compile、old-ci、tests、test-scope、test-syntax、coverage、final-ci、deliver 全部通过。product/tests 实际模型均为 Codex `gpt-6.2-sol`；覆盖率 200/200（100%）；候选 SHA-256 `230b6ca48a377db0d6dc36d11bda266333fa3bf3543ed13f08c24314943cf203`，patch SHA-256 `54e17309229c19dc7d880ed1ff8d73577e97ea29f03ac3f6f01d9918f6becce0`，封装提交 `9278f4be3c3755b1631d814e518e683e279d77f6`。差异仅为 `packages/companion/src/autonomy/contracts.js` 与 `packages/companion/test/autonomy-contracts.test.mjs`；本机定向 11 项、全量回归及交付门禁通过。现为候选待集成，不等于产品验收。
- F05 旧 Run `run-1795864511105886774`：prepare 首轮固定基线测试有 1 项失败；重试因旧候选目录已存在而 clone 失败。Run `failed`，未进入实现节点，原始日志保留。新 Run `run-1795865509043338186` 已使用相同固定基线和新候选目录启动，当前等待 prepare 结果。
- F01 Codex 会话 `01a221e3-902e-7461-b8bb-88f2fb21ee13` 已完成。报告位于 `docs/reports/flandre-emotion-source-audit.md`：限定检索 282 个文件，35 行命中、16 个文档，未找到五维原定义；F14 继续条件阻塞。两条历史相对路径需另行核实，不把限定检索结论扩大为全历史不存在。

派发或控制 Run 前仍须读取最新 definition、Run 和 control 状态。下游任务按 README 依赖图滚动派发，不能复用不含已验收上游的旧快照。

调度负责人先核实源工作树差异，生成包含已验收上游增量和本任务文档的安全快照：排除真实配置、data、凭据和临时运行文件，保留源 HEAD/索引及他人改动。使用每批独立不可变 ref，并为本批准备绑定该 ref 的 G06 定义/修订；不移动旧 I06 ref 或共享远端 ref。每个 Run 的 baseline.json 必须与派单 SHA 相同。

已发布工作流修改可能影响其他 Run；优先复制为批次专用定义，登记 workflow ID/revision、固定快照 SHA，所有该批 prepare 完成前保持 ref 可用。不能让候选从旧 main 或只有 HEAD 的不完整树开工。

2026-11-28 集成推进记录：F02 bundle 与 patch 哈希已对照 LoopForge 交付产物核实，父提交等于首批冻结基线，差异严格只有任务卡授权的产品文件和新增测试。F01 报告已从隔离调查 worktree 复核后纳入。CodeWiki 已增量生成 `autonomy_decision_contracts.md`，更新 `metadata.json` 与 `module_tree.json`；`docs:check --base refs/snapshots/g06-20261128-batch1` 通过。F02 定向测试 11 项通过，`npm run check` 通过（230 项、0 失败、19 条已登记告警）。F01/F02 的工程状态仍待集成快照复核；本次不代表产品签收。

## 2. 把什么交给一个 Sol 会话

复制以下模板，填写具体任务，附上文档内容或确保候选确实包含它们：

```text
角色：Codex / gpt-6.2-sol / medium，实现本任务，不接管其他任务。
任务 ID：<ID>
绝对源目录：D:/2024_code/Apython_code/ai-companion-kit（仅调度负责人使用）
绝对 Run/候选目录：<MCP 实际返回的绝对目录>
源快照 SHA：<已冻结 SHA>
任务卡 / 共享契约版本及指纹：<冻结在该快照内的版本>
上游已验收产物：<任务 ID、候选 SHA、合入该快照的证据>
G06：<批次 workflow ID、revision、product/tests 实际模型回执>
必读：AGENTS.md、docs/flandre-product-charter.md、
  docs/maintenance/flandre-task-pack/{README,contracts,dispatch,integration}.md、
  docs/maintenance/flandre-task-pack/tasks/<ID>.md，以及卡内引用的详细契约。
实现任务另从 docs/codewiki/overview.md 定位本卡触及模块的生成页，
按接口/状态/错误路径定向检索，并对照候选源码与测试；生成页是行为索引，
不覆盖产品契约。旧规划、教程和历史记录只在任务卡/权威索引明确需要时读取，
不作为实现任务的默认上下文。
目标与验收：以任务卡为准，逐条对应证据。
写入范围：复制任务卡产品文件清单；新测试清单单独列出。
权限：仅隔离候选；合成材料、stub、临时目录和离线检查。
边界：真实配置/数据、运行时付费调用、真实 QQ、部署、源目录
  git add/commit/push 均不由本派单授权。
交付：G06 门禁与 delivery 包、integration.md 的文档影响清单；
  回执标出实现、验证、阻塞、
  未覆盖项及下一责任人。最终产品验收由用户签署。
```

F01、F26 是调查/交接文档任务，由 Sol 直接走文档维护；A 类按任务卡进入真实验证，不能伪装成 G06 离线产品增量。F02–F25 的产品/测试实现走 G06（F14 先满足原定义门，F22 为专属验收代码增量）。

## 3. 产品节点与测试节点分工

现有 G06 product 节点只允许改产品，tests 节点只允许本次新测试，均不改文档、旧测试、门禁、依赖或 Git 元数据。本包按这个真实限制编写：

- product 节点实现卡的产品路径；tests 节点按卡列出的新测试路径独立验证。
- 共享契约文档由派发方先放进基线。需要同步文档时，候选提交“建议更新与证据”，集成负责人回写，不要求节点越权。
- 旧测试若暴露真实回归，先修产品保持契约；如确需改变旧测试表达的新接口，由集成负责人明确证据、拆出适配任务并配置允许范围，不能让 tests 节点自行修改旧测试。
- 包导出由 F17 负责。当前 `scripts/check.mjs` 只要求已有五个基础导出，不要求导出列表完全相等，新增导出不需要先改检查。若未来实际版本要求同步导出断言，由集成负责人另行复核维护，产品 Agent 不绕过禁止改门禁的范围。
- 若 G06 的实际只读依赖安装/旧 CI 无法支持某卡，在派发前修正执行环境契约；不要在卡运行后用“跳过全量”解决。

G06 保持静态/语法、旧 CI、新测试、变更行覆盖率 **≥98%**、同一候选全量回归与打包链路。各阶段可返工，但不得降门槛、删断言或扩大排除来变绿。

F22 是纯新增测试例外：产品节点零差异，覆盖率按门禁返回 `not-applicable`，不能填 100%。本机参考源码 `D:/2024_code/OpenSourceProjects/LoopForge/local/maintenance-sops/git-increment.mjs` 的 `isProtected` 禁改全部 `scripts/`，且 coverage 阶段接受 `not-applicable`；因此 F22 测试放在 `examples/flandre/test/`。Windows 参考目录缺少同级覆盖率分析器，不能据此声称部署环境完整；派发前核对 WSL 实际门禁、分析器和版本，不在本轮修改或运行它们。

## 4. 运行期间

通过原生 MCP 创建和读取 Run；控制前先读 control。让工作流推进节点。若当前没有 wait 工具，穿插独立工作后按合理间隔读取状态，不模拟 UI、不手工轮询节点来冒充工作流执行。

已有负责本卡的 Run 时先检查其控制状态和候选，不重复启动同一卡。连不上时保留 MCP 原始错误、服务是否监听等最小证据；不擅自换 API/headless 执行器。

阻塞卡保留分母、原因、证据、恢复条件及责任人，继续无依赖卡。源代码语义/所有权变化交给集成负责人；密钥、费用、真实数据和外部副作用的范围变化留给用户。

## 5. 合入和签收

1. 核对任务 ID、baseline、任务卡/契约版本、实际路径、product/tests 模型、门禁计数及候选 SHA。
2. 检查 delivery manifest、patch/bundle 哈希、候选 diff、任务语义与强制文档影响清单。换行转换时分别记录原始字节与规范化内容哈希。
3. 按 [integration.md](integration.md) 在独立集成候选中同时准备已复核代码、测试及文档；保持源工作区其他修改和索引。产品问题交回所属 G06 修复。
4. 集成负责人做代码与文档的语义对应复核及定向检查；一个组合批次完成后跑 `npm run verify -- --json` 和适用场景。原报告只证明原候选，不能覆盖合入后的新树。
5. 串行回写这一完整变更集及证据，记录实际命令、退出码、测试数、覆盖分子/分母和真实验证边界。完成一致性复核后才冻结新基线、标记工程验证通过并放行下游；不能先宣告完成再另排文档债。
6. 交用户验收；用户未签收时保留“用户验收待定”。A04 不接受执行 Agent 自签。需要普通提交/推送时另遵循用户授权。

报告推荐放在 `docs/reports/flandre-task-pack/<ID>-<日期>.md`，附必要机器报告；同日多次尝试用 attempt 后缀，失败证据保留。任务卡中的新测试名是计划写入路径，尚不存在属于正常初态；执行后必须实际发现并运行，不能靠文件名存在验收。

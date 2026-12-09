# 多 Agent 的代码、文档与基线一致性

> 本规则适用于本包全部任务。它是派发与集成的强制检查清单，目前没有自动执行本清单的程序；执行负责人必须逐项留下证据。链接、字段和测试可以机械检查，产品语义是否一致仍需复核，最终产品验收由用户决定。

## 1. 谁可以写什么

各实现 Agent 只写自己的隔离候选及任务卡授权的文件，不共同写源工作目录。一个任务只有一个有效写入负责人；换人前交出旧候选的写入职责。相同基线上的独立模块可以并行，共享文件按 contracts.md 的顺序串行。

每批只有一个集成负责人，负责共享契约、架构/能力文档、任务状态和最终基线。其他 Agent 提交文档影响清单，不能各自改同一本总纲或宣告全项目状态。集成负责人需要换会话时，一并交接未合入候选、文档待办、文件锁与有效基线，接任后才继续发布。

## 2. 给每个 Agent 固定的读取版本

派单附不可变源快照 SHA、任务卡版本/指纹、共享契约版本/指纹、已合入依赖及文件归属。以上文档必须实际包含在候选里。Agent 读取自己的冻结版本，不边做边跟随别人正在修改的源目录。

允许同一批独立任务使用同一基线。上游完成后，只有通过本规则的集成快照才能作为新任务输入；G06 Run 成功、候选存在或代码已经复制到源目录，均不单独满足依赖。

## 3. 每次交付强制提交文档影响清单

G06 的 product/tests 节点仍遵守原有写入限制。以下内容放在任务回执或运行产物中，由集成负责人写入正式文档，不要求节点越权改文档。

```text
任务 / 源快照 / 候选 SHA：
任务卡、契约版本或内容指纹：
实际行为变化：<触发条件、之前行为、现在行为>
影响文档：
  - 路径 / 章节：
    原描述及问题：
    建议新描述：
    对应实际代码、测试、命令与证据：
对外接口 / 配置 / 持久化格式是否变化：
受影响的上游、下游任务或正在运行的 Run：
未实现 / 未验证 / 受阻部分：
无需更新文档时的具体理由：
```

没有变化的文档不机械重写；“无影响”须说明依据。建议文字只作为待复核材料，不能凭 Agent 自报直接替换契约。

| 变化类型 | 集成负责人必须检查的资料 |
|---|---|
| 跨卡接口、状态字段、持久化语义 | contracts.md、生产者和消费者任务卡；必要时 architecture.md |
| 人格、记忆、主动性、睡眠、投递行为 | 总纲对应条目、详细产品契约、quality-baseline 对应验收方法；不得降低门槛迁就实现 |
| 实际能力或接线完成程度 | capability-matrix、coverage.md、任务账本及本次证据 |
| 配置、启动、恢复或用户命令 | 示例配置、启动/恢复手册及任务使用说明 |
| 依赖、写入范围或授权条件 | 本包任务表、相关任务卡及尚在运行的消费者派单 |

## 4. 合入与发布基线的顺序

1. **候选待复核**：核对 G06 delivery、代码范围、真实行为、门禁与文档影响清单。缺清单或语义不符时回交原负责人，尚不增加完成数。
2. **集成待对齐**：在独立集成候选中应用已批准代码/测试及相应文档修订。核对其与原 G06 产物的差异，产品代码修正交回所属 G06，不用文档“适配”错误行为。
3. **一致性复核**：逐条对应需求→实际入口/实现→测试/报告→当前文档。检查接口、配置、状态名、缺失能力和版本说明；执行与变化相称的检查及组合批次回归。
4. **源目录串行回写**：集成负责人持有本批回写职责时应用这一组已复核的代码、测试、文档与记录，保留他人改动。期间不从变化中的源目录派发新任务。
5. **发布新基线**：核对源树与集成候选的本批文件一致后，记录源码指纹、文档指纹、验证与未覆盖范围，再冻结不可变快照。此时才将任务标为工程验证通过，并解除下游依赖。
6. **用户验收待定**：工程验证不代替用户产品签收；按 A04 记录用户决定。

“一起交付”指同一个受控集成变更集和基线，不意味着未经授权执行 git add/commit/push。文档尚未对齐或检查失败时，保持待复核状态；旧有效基线继续用于不受影响的独立任务。

每次发布至少记录：

```text
任务 ID / G06 候选与交付包指纹：
集成基点 / 合入任务列表：
代码与测试文件清单、内容指纹：
文档影响清单 / 实际修订文件、内容指纹：
一致性复核：通过 | 需修改（依据与负责人）
验证命令、退出码、报告及未覆盖项：
新不可变快照 SHA：
用户验收状态：
```

## 7. 2026-11-28 首批集成复核

- F02：LoopForge Run `run-1795864510983867875` 状态 `succeeded`。候选 commit `9278f4be3c3755b1631d814e518e683e279d77f6` 的父提交为冻结基线 `0516e2b1fcfac4ebcfb3812cc50acd76bfad9551`；交付 bundle SHA-256 `cd2bc600d0d0090e182b7950e7481b35405c4303ba3b215fef079656e9763243`、patch SHA-256 `54e17309229c19dc7d880ed1ff8d73577e97ea29f03ac3f6f01d9918f6becce0` 均与 Run manifest 一致。差异仅新增 `packages/companion/src/autonomy/contracts.js`、`packages/companion/test/autonomy-contracts.test.mjs`。G06 的定向测试 11 项通过、变更行覆盖率 200/200、同候选全量回归和交付门禁通过。
- F01：报告 `docs/reports/flandre-emotion-source-audit.md` 从隔离调查 worktree 纳入。报告限定结论、排除范围、检索复核及两个未核实历史相对指针均保留；原五维定义仍未找到，F14 仍阻塞。
- 文档：CodeWiki 独立生成 `docs/codewiki/presence_and_proactive_engagement/autonomy_decision_contracts.md`，并更新 `docs/codewiki/metadata.json` 与 `docs/codewiki/module_tree.json`。`npm run docs:check -- --base refs/snapshots/g06-20261128-batch1` 通过。
- 本机检查：F02 定向测试 11/11 通过；`npm run check` 为 230 通过、0 失败、19 条已登记告警。该检查只证明当前本地树的结构与门禁，不替代新的组合批次回归。
- 状态边界：F01/F02 尚未随本次记录生成新的不可变集成快照；F03、F06 依赖仍未解除。F05 旧 Run 失败证据保留，新 Run `run-1795865509043338186` 已启动于原冻结基线。用户验收未提交。

## 8. 2026-11-28 F03 集成与后续派发

- F03 Run `run-1795867087252787710` 为 `succeeded`，固定基线为 `28e91898bda26329bcf7200a079ca8b23af2d035`。delivery candidate SHA-256 `54d0845339056040d444f8ac06c8416181367066748970b679c262a66a85e003`、bundle SHA-256 `2407b6cee39c61ff3b3ccd4873ddf540bda74a4f2aa674adbdd7892a6844cac5`、patch SHA-256 `cb600678e5c8ea9ba562fe2f1ba350b4dfca0da8d3e80ff833138e3b3323f720` 与交付 artifact manifest 一致。唯一差异为 `packages/companion/src/autonomy/interaction-ledger.js` 和 `packages/companion/test/interaction-ledger.test.mjs`；本机两文件 SHA-256 分别为 `65d74d6762cf567993c03778154814b1d81cd26907ad80e3486c2427d9c8d2ac`、`ff3cecc7af5bd05396c72f4ef0397813cff2bbaee041e96591a4a57ffd4e841a`，与 manifest 一致。变更覆盖 225/225；G06 静态、编译、旧 CI、新测试、全量回归、交付均通过。集成侧新增定向运行 13/13 通过，`npm run docs:check -- --base refs/snapshots/g06-20261128-batch2` 通过（139 个实现文件配对）。
- 实际行为已与实现及测试核对：账本区分提案/生成/投递结果；仅 `sent` 可建立 pending，`accepted/unknown` 不推断已读；跨窗口只按调用方显式绑定的 subject 关联；hypothesis 更正需要明确引用；来源失效在快照投影中撤销派生引用。接口契约 §4 已补充精确事件范围及投影语义。CodeWiki 自身生成的自治决策页、`metadata.json`、`module_tree.json` 和 `update_record.json` 与实现一并纳入本次集成快照。
- F03 不含消息正文，G06 使用合成材料。真多进程硬终止、断电耐久、生产文件系统及真实渠道接线未验证；工程验证不等于用户签收。F02 已存在于本次冻结父基线；冻结 F03 新基线后解除 F04/F08/F15/F16 的 F03 依赖，F04 将优先派发。
- F05 修复 Run `run-1795874129063627576` 因调度使用缺少 F05 源文件的 batch1 基线，在产品阶段失败，未改候选。由集成调度负责修正基线后重派；不能归因为产品实现失败。
- F06 原 Run `run-1795867087327464409` 本机测试文件 SHA 与 manifest 不符，故未接收该副本；修复交付 Run `run-1795874129128765976` 仍运行中。F05/F06 的工程状态未计入 26 项完成数。

## 9. 接口变更时如何处理其他任务

兼容扩展由负责人核对消费者后记录；破坏性变更先修改共享契约及受影响任务卡，暂停或引导受影响 Run，保留其已有产物。只阻塞真实受影响的任务，其他独立项继续。

旧基线候选可作为待审增量复用，但必须在新基线上重新核对并运行受影响检查，不能直接沿用旧绿灯。接口冲突不能用集成时临时猜字段、修改历史测试或让多个 Agent 同时抢修同一文件解决。

## 10. 当前事实与历史证据

当前能力说明只维护一套入口；历史报告保留当时日期、候选和范围，链接到新记录而不改写旧结论。旧“7/7 完成”只对应原七项批次。新卡未交付时不能把计划接口写成当前能力，真实模型/QQ/数据证据缺失时继续明示。

自动链接检查、测试和指纹比对能发现部分不一致，无法证明所有自然语言描述符合代码。集成负责人对每次实际变化做语义复核；用户只负责最终产品体验与方向，不承担替各 Agent 对文档的日常工作。

## 11. 2026-11-29 F04/F05/F06 工程验证通过，待冻结

- F04 Run `run-1795876617024794937`、F05 Run `run-1795876004934121964`、F06 Run `run-1795875371637472513` 均为 `succeeded`，固定基线分别为 `a65b932044806f22d775df2bba8480733a6d62b9`、`0516e2b1fcfac4ebcfb3812cc50acd76bfad9551`、`28e91898bda26329bcf7200a079ca8b23af2d035`。候选交付 manifest 的 `candidateSha256`、patch SHA-256 与 Run artifacts 已核对；六个授权文件按 LF 规范化后的 SHA-256 均与 manifest 的逐文件 SHA-256 一致。F04 变更覆盖 301/301，F05 为 186/186，F06 为 379/384（98.69%，未覆盖源码行 157、158、300–302）。
- 当前集成候选包含 F04 的 `context-builder.js` 与测试、F05 的 `runtime-provider.js` 与测试、F06 的 `source-ledger.js` 与测试。`npm run verify` 通过：83 个测试文件、1020 条测试、skipped/todo 均为 0；结构检查 238 通过、0 失败、19 条已登记告警。`npm run docs:check -- --base a65b932044806f22d775df2bba8480733a6d62b9` 通过，6 个实现文件均与生成页配对。此前 Windows 全回归 F06 旧 CI 首次因既有 Memory v2 并发测试失败，G06 重试后旧 CI 通过；F06 测试节点还曾因 UNC 路径夹具不可靠返工，最终 13 项定向测试通过。最终 Run 的成功回执保留这些返工轨迹。
- CodeWiki 输入快照 ref 为 `refs/snapshots/codewiki-input-f04-f06-20261129`，提交 `9c151e84f34e62f1e04482851da9830c5920462a`，只含上述六个源码/测试文件；创建时未移动 HEAD、分支或正式索引。为隔离验证恢复生成，使用独立临时克隆。克隆中的 `scripts/code-docs-wsl.sh` 曾有 CRLF 启动故障，通过仅作用于临时克隆的换行修复绕过；随后发现缺少上一轮依赖图缓存，CodeWiki 自动退化为 `--no-cache` 全量生成。该次部分输出已弃用；后续独立克隆成功执行 rung 3 增量更新并通过页内容审阅，结果已用于本轮文档集成。
- CodeWiki rung 3 增量输入为 `9c151e84f34e62f1e04482851da9830c5920462a`，父基线 `a65b932044806f22d775df2bba8480733a6d62b9`。重建 849 组件依赖图后，仅检测 6 个实现/测试变更并生成增量页；因变化率 0.62 高于默认全量阈值 0.50，本轮仅在隔离克隆将 `--tau-full` 调为 0.95。生成记录为 72 added / 51 edge，921 components、88 calls、约 2.57M tokens；1 次 usage 不可用且价格未知。未声称成本较低或金额已知。
- 本机冻结 ref `refs/snapshots/g06-20261129-batch3` 指向 `2b46b352e1ab6c054d7b18a1d9bb4e513dd5a8af`，包含三项实现、测试和本轮增量生成文档（20 个文件）。记录回写后的派发快照使用 ref `refs/snapshots/g06-20261129-batch3-dispatch`。工程验证不等于用户验收；用户验收仍待用户决定。

## 12. 2026-11-29 F01/F03 状态复核与批次 4 派发

- F01 报告 `docs/reports/flandre-emotion-source-audit.md` 已随 F03 基线提交 `28e91898bda26329bcf7200a079ca8b23af2d035` 纳入。报告符合 F01 限定范围：记录冻结 SHA、实际目录/关键词/排除项、逐 blob 复核、来源分层与最小缺件，并明确不能证明其他历史目录不存在原稿。F01 记为工程验证通过；这不解除 F14 条件阻塞。
- F03 已在集成基线 `a65b932044806f22d775df2bba8480733a6d62b9`，据此纠正任务表过时状态。其工程验证不表示用户验收。
- F04/F05/F06 本轮生成派发基线 `refs/snapshots/g06-20261129-batch3-dispatch` / `39058df14c1f6857afca9aa8e58a658e54b08c67`。G06 workflow `ac-sop-git-increment-flandre-20261129-batch4` published revision 3，产品与测试角色均配置为 `gpt-6.2-sol / medium`。
- 批次 4 最新调度状态（2026-11-29）：F07 `run-1795890099265425051` 产品阶段及 lint、compile、old-ci 通过，测试节点运行中；F09 `run-1795890099311585049`、F10 `run-1795890099350918847` 产品阶段及 lint、compile、old-ci 通过，各自测试节点运行中。上述均未完成交付，不能进入集成或解除依赖。F15 `run-1795890099433315243` 的测试回执指出 `persona-context.js` 投影丢失有效 subject/window 绑定，并对无 status 的快照再次要求 active，导致 2/4 顶层场景失败；G06 已将产品节点返工，原 Run 正在修复，问题归属该产品交付。F11 `run-1795890099393932345` 已过 prepare，产品节点未改文件即请求人工确认：其“仅修改 candidate/”边界与必需工作区根级 `reports/product-agent.*` 回执和终态 gate submission 冲突。Runs control 列出 `runs_approve`/`runs_reject`，但本会话当前可用 LoopForge 工具未暴露审批调用；保持等待，不计产品失败或工程完成。
- F14 仍因原始五维定义缺失而阻塞；F01 报告未把常见情绪理论或人格摘要冒充原定义。F07/F09/F10/F11/F15 的运行或 G06 成功均不代替集成验证及用户验收。

## 13. 2026-11-29 F07/F09/F10/F15 交付复核

- F07 `run-1795890099265425051`、F09 `run-1795890099311585049`、F10 `run-1795890099350918847`、F15 `run-1795890099433315243` 均为 G06 `succeeded`。各 Run 的变更覆盖分别为 98/98、272/272、428/430（99.53%）和 71/71；各自 final-ci 与 deliver 节点成功。F09、F10、F15 的授权源码/测试文件与交付 manifest 哈希一致；F07 的两个文件按 LF 规范化后分别匹配 manifest SHA-256 `802b8cb968d9d6003b979975f8c27e21c91b3ffdefe9c8823b1d9eddaf611e2a` 和 `b67ff94d32f235c69ec723e7524841fb4cb6264f26c50fc6bf1b8280e467404f`。F15 的 `role.js` 规范化后匹配 `720e102d2c0b333b9c62bd621af973854294c8c6e25d5235062e816c5e95114b`。本地 F09/F10/F15 定向测试 23 项通过；`npm run verify` 全仓通过（87 文件、1065 项；结构 247 通过、0 失败、19 条已登记告警）。这些证据确认代码候选已在集成工作树，不能代替文档审阅或用户验收。
- CodeWiki 增量尚未得到可接受结果。直接从 Codex worktree 运行时，WSL Git 将 `.git` worktree 指针解析为 Windows 路径而报告非 Git 仓库；该次记录为 `no_change`、`commit_id` 为空且没有页面写入，不作为新鲜度证据。给 WSL 子进程设置正确 `GIT_DIR`/`GIT_WORK_TREE` 后，原生 `git status` 可读出与 Windows 一致的 36 项工作树变化；但 CodeWiki 的仓库探测使用 GitPython 直接读取 `.git` 指针，仍报告非 Git 仓库。第二次生成因此同样为 `no_change`、空 commit、0 页面、0 调用，不能作为新鲜度证据。带真实 `.git` 的隔离克隆检测到 14 个源码/测试变化，但因旧生成页面树与本次组件树不一致，缺少 13 个预期模块页并标记 `usage_report.incomplete`；未接受该输出，也未把它描述为有效生成。当前 `docs:check -- --base 39058df14c1f6857afca9aa8e58a658e54b08c67` 的 PASS 仅检查配对文件与元数据结构，不能证明 CodeWiki 已记录本批内容。
- 因 CodeWiki 页面未完成语义审阅，F07/F09/F10/F15 继续列为集成待冻结，不增加工程验证计数、不冻结新派发基线；F08 及依赖 F09/F10/F11 的 F12 仍不解锁。用户验收仍未提交。
- F11 原 Run `run-1795890099393932345` 的产品 Agent 未修改候选文件即请求人工审批，将根级回执/gate 控制误判为 candidate-only 冲突。角色定义明文授权上述运行回执和 `submit_gate_result`，因此由调度输入澄清后重派新 Run `run-1795902449005446779`（固定派发 SHA `39058df14c1f6857afca9aa8e58a658e54b08c67`；gpt-6.2-sol / medium）。截至本记录更新时间，新 Run 已启动，未有产品或门禁结果；不得预记工程完成。旧 Run 的等待状态保留作追溯，不影响新 Run 执行。

## 14. 2026-11-29 F11 Run 交付与文档阻塞

- F11 Run `run-1795904053951868471`（G06 revision 5）已 `succeeded`。固定基线为 `39058df14c1f6857afca9aa8e58a658e54b08c67`；候选提交 `200ed1801e0cb326a4634037d5be311c7377b9a5`，候选 SHA-256 `7ddc3f2a55bff0b0508dad19493cecacb5b3def5120217c25287b23837aeae56`，交付 patch SHA-256 `072150f9eb8f09f9122138fdb2312367243e15a3014f5da1e47fb3eb09a4806c`，bundle SHA-256 `43b049f0a9bb94553a6b3cfeab440ffa88ff9014ef6fae6903f0c6ffb8ffe6ba`。授权变更为 `dataset-provider.js`、`snapshot-store.js` 和 `learning-dataset-flow.test.mjs`；三文件 LF 规范化后的 SHA-256 与 manifest 一致。变更覆盖 98/100，门槛 98%，通过；G06 定向测试 6/6，final-ci 与 delivery 成功。
- 以上源码/测试已在本集成工作树。重新运行 `npm run verify` 通过：88 个测试文件、1071 项测试，skipped/todo 均为 0；结构检查 250 通过、0 失败、19 条登记告警。行为复核确认材料经 `SourceLedger.materialize` 与 P03 预览/快照路径；`onPersist` 失败时临时文件清理且旧快照保留；来源失效会撤销派生快照；接口明确标记 `modelTraining: not-run`。无真实材料、训练或用户验收。
- CodeWiki 在 `C:\\cwvalid-f11-20261129` 的隔离克隆里生成了 F11 候选页面 `memory_reflection_and_state_maintenance/learning_dataset_and_snapshots.md`，页面内容已复核；但增量进程超过 20 分钟后仍未写回新的 `metadata.json` 与 `update_record.json`。该页及同进程生成的其他中间页面均未纳入正式工作树。先前完整重建因模块树漏分配源码失败，也不作为有效生成结果。当前 F11 保持“集成待冻结”，不增加 6/26 工程验证计数、不解除 F12/F25 依赖；需先完成受影响模块的 CodeWiki 增量生成、语义审阅、`docs:check -- --base 39058df14c1f6857afca9aa8e58a658e54b08c67`，再冻结新基线。用户验收仍未提交。

## 15. 2026-11-29 CodeWiki 恢复及 F07/F09/F10/F11/F15 集成完成

- 五个 G06 Run 的状态、授权路径、manifest 哈希和门禁结果见第 13、14 节；本轮没有改写这些历史回执。集成工作树源码/测试经 `npm run verify` 全量验证：88 个测试文件、1071 项通过，0 skipped、0 todo；结构检查 250 通过、0 失败、19 条既有告警。`npm run docs:check -- --base 39058df14c1f6857afca9aa8e58a658e54b08c67` 通过，19 个实现文件均配对。
- CodeWiki rung 3 对本轮 20 个实现/契约差异完成增量生成，处理 985 个组件并写出 51 个 Markdown 页面；更新阶段 12 次 `gpt-6.2-sol` 调用，输入 254,609 tokens、输出 3,224 tokens，价格未知。`usage_report.incomplete=false`。对照模块树和源码后，旧组件树下的 10 个过时页面由生成器删除，新的记忆整理、话题规划、学习快照及记忆迁移页面纳入；本次未手改 CodeWiki 生成页。
- 生成器最初从 Windows worktree 执行时无法读取 Git commit 元数据。为给生成记录绑定可复核的源 SHA，使用临时 `GIT_INDEX_FILE`、`git write-tree`、`git commit-tree`、`git update-ref` 创建文档输入快照 `refs/snapshots/codewiki-input-f07-f11-20261129`，提交 `b1159083c5a0d18b8dee35fbb52d73741baf6b09`，父提交为批次 3 派发 SHA `39058df14c1f6857afca9aa8e58a658e54b08c67`，包含相对父提交的 20 个明确差异文件；未动 HEAD、分支或正式索引。清单排除了 CodeWiki 输出、`scripts/check-patterns*`、本机有 assume-unchanged 标记的 `scripts/code-docs-wsl.sh`、真实配置、数据、缓存及二进制。路径检查无忽略文件，凭据形状扫描无命中。
- 在该 SHA 的真实 Git 克隆中使用相同依赖图缓存复跑，耗时 26 秒、0 模型调用、`incomplete=false`，`metadata.json` 与 `update_record.json` 均记录新 SHA `b1159083c5a0d18b8dee35fbb52d73741baf6b09`。该次 `no_change` 是生成后的零调用校验，不是页面生成用量；页面生成用量以上一条 12 调用记录为准。首次克隆因 CRLF 启动失败以及缓存缺失触发的全量尝试已中止，未纳入正式输出。
- F07、F09、F10、F11、F15 现均为**工程验证通过**，F 类计数更新为 **11/26**。集成及工具修复快照 `refs/snapshots/g06-20261129-batch4b` / `56f3553e7c3707b04a9a43f9224850a4698b91d8` 已冻结。F08（依赖 F03/F07）和 F12（依赖 F09/F10/F11）已满足代码、文档和验证依赖，待 dispatch-only 账本 ref 创建后立即派发。F14 仍因原始五维情绪定义缺失而条件阻塞。用户验收仍为 0/26；本地离线证据不代表真实 API、真实数据、QQ 或用户体验验收。

## 16. 2026-11-29 增量入口恢复验证

- 工作树新增的 `scripts/code-docs.mjs`、WSL launcher、`tools/codewiki/runner.py`、`tools/codewiki/incremental.py` 和对应测试在修改前已检查 diff；它们解决 worktree 元数据、CRLF、缓存恢复及禁止静默全量回退的问题，不改 F 类产品行为。`.gitattributes` 为 launcher 固定 LF。CodeWiki 将 runner/launcher/incremental 实现排除在源码输入之外。
- `npm run docs:generate -- --plan` 首次按预期报告缺失旧图。页面来源快照 `b1159083c5a0d18b8dee35fbb52d73741baf6b09` 有完整任务源码和随生成页面一同产出的模块树；离线 `--plan --recover-base` 检查模块树符号均存在于来源图，恢复 988 个组件后给出 `no_change`、各变化计数均为 0。随后正式 `npm run docs:generate` 返回 `CodeWiki outcome=no_change components=0 pages=0`，0 模型调用，没有 full fallback，也未改写页面。
- 新入口验证：`node --test scripts/code-docs.test.mjs` 11/11；WSL 内 `uv run --locked --project . python -m unittest test_runner.py` 5/5。曾从 Windows `uv` 启动测试导致 `.venv` 权限错误，随后切换到项目规定的 WSL 用户缓存环境通过；没有清理 `.venv`。全仓 `npm run verify` 为 88 个测试文件、1071 项通过，结构 250 通过、0 失败、19 条既有告警；`npm run docs:check -- --base 39058df14c1f6857afca9aa8e58a658e54b08c67` 对 21 个实现文件 PASS。
- 先前在隔离克隆中完成页面生成的增量运行仍是本轮页面产物来源：985 个组件、51 页、12 次调用，254,609 输入 / 3,224 输出 tokens，价格未知，`incomplete=false`。之后将其更新记录绑定到来源 SHA `b1159083…`；当前工作树新入口的 no-change 运行不重算或覆盖该调用记录。CodeWiki 暂存缓存始终不进入 Git。
- 本节只记录文档工具链修复和 F07/F09/F10/F11/F15 的文档一致性，不额外增加 F 类完成数；五项工程验证合计仍为 11/26，用户验收为 0/26。
- 最终集成对象 `refs/snapshots/g06-20261129-batch4b` 为 `56f3553e7c3707b04a9a43f9224850a4698b91d8`，父 SHA `39058df14c1f6857afca9aa8e58a658e54b08c67`；纳入 55 个差异路径（任务代码/测试、CodeWiki 页面/元数据、维护契约/账本及增量入口恢复代码与测试）。临时索引清单显式排除 `scripts/check-patterns.mjs`、`scripts/check-patterns.test.mjs`、`docs/codewiki/temp/`、`.env`、真实配置、data、node_modules、venv/cache、二进制和临时产物；凭据形状扫描无命中。`HEAD`、分支、正式索引和远端未修改。创建快照后的本段 ref/SHA 回写只进入 dispatch-only ref，不污染代码基线。

## 17. 2026-11-29 派发状态：F08/F12

- G06 批次 5 workflow `ac-sop-git-increment-flandre-20261129-batch5` 已发布 revision 3，prepare 固定使用 `refs/loopforge/flandre-f-batch4b-20261129` / `5d52648ae864ac6b9ee2271ae449c5fe729ede64`；产品和测试 Agent 配置核实为 `gpt-6.2-sol / medium`。
- F08 Run `run-1795921468604565006` 与 F12 Run `run-1795921468732353610` 已创建并运行。F08 写入范围由 `tasks/F08.md` 授权，F12 写入范围由 `tasks/F12.md` 授权；两者各自使用独立候选。创建时都进入 prepare，尚无产品或门禁结果，故均只记“运行中”，不记工程验证完成。
- Run 派发基线 ref `refs/snapshots/g06-20261129-batch4b-dispatch` 指向 `5d52648ae864ac6b9ee2271ae449c5fe729ede64`；同一对象已导入 G06 执行仓库为 `refs/loopforge/flandre-f-batch4b-20261129`。集成源码基线仍是父提交 `56f3553e7c3707b04a9a43f9224850a4698b91d8`。本段只更新调度状态，未写集成结论或用户验收。
- F08 第一次 product 节点失败（Run 仍为 `run-1795921468604565006`），G06 回执指出待复评项和一次性 claim 仅存在进程内 Map/Set，重启不能恢复、可能重复排程；F08 验收第 3 条未满足。该失败不涉及任务依赖或文件争用，归属产品实现。已对 `product` 节点调用定向 retry，要求通过可注入持久 wait-review 存储实现启动恢复、proposal/version 原子一次性 claim、复评前重新核账本状态并持久终结，且只修改任务授权的 controller 与测试路径。重试尚未交付，不计工程验证通过。
- F12 Run `run-1795921468732353610` 仍在 product 节点，当前无失败回执或门禁结果。两个任务范围不重叠，F12 继续运行。
- 状态更新：F12 product 已 pass，G06 lint、compile、old-ci 均成功，tests 节点正在运行；尚未覆盖新测试、覆盖率和 final-ci，不计工程通过。F08 product retry 已启动，尚未有修复回执。

## 18. 2026-11-29 F11 复核、F12 Run 完成与 F08/F11 续跑

- F11 `run-1795904053951868471` 的既有工程通过经集成复核撤销：`LearningSnapshotStore.invalidate()` 将快照写成 `status: invalidated`，但普通 `read(snapshotId)` 仍直接解析并返回完整快照样本；现有失效重建测试只检查新快照，未断言普通读取失效旧快照时正文被隐藏。该行为违反 F11 验收“旧版本可审计但普通有效读取不暴露已失效正文”。F11 工程状态回退为修复中，工程计数由 11/26 调整为 10/26，用户验收仍为 0/26。
- 已创建新的 F11 修复 Run `run-1795924244288637590`，固定基线 `refs/loopforge/flandre-f-batch4b-20261129` / `5d52648ae864ac6b9ee2271ae449c5fe729ede64`，G06 workflow `ac-sop-git-increment-flandre-20261129-batch5` revision 3，模型 `gpt-6.2-sol / medium`。任务仅授权 `dataset-provider.js`、`snapshot-store.js` 与 `learning-dataset-flow.test.mjs`；prepare、product、lint、compile、old-ci 已通过，tests 节点运行中，coverage 及后续门禁未开始。产品回执显示仅改 `snapshot-store.js`，普通读取隐藏失效正文、失效落盘清除样本，并通过删除、纠正、重启、重复失效及重建不复活旧正文的 Linux 合成冒烟；这些只算产品阶段证据。
- F12 Run `run-1795921468732353610` 已 `succeeded`。基线为 `5d52648ae864ac6b9ee2271ae449c5fe729ede64`，候选 commit `884ebefe10b7d4eeb2b44381946f162213dc8fc3`，patch SHA-256 `221a9b6ad756ce69291a3bd0d37f054e951a9895f9ac8827332a9e85c1a149be`，bundle SHA-256 `7fc5c92600a19b81f888f6a0c67fd45811d8d95e01151a9b62a8beb78253d206`。候选差异限于授权的 `job-handler.js`、新增 `job-input-store.js`、新增 `plan.js` 和 `maintenance-plan-flow.test.mjs`；四个工作树文件 LF 规范化后的 SHA-256 均与 manifest 一致。G06 新测试 7/7、变更源码覆盖 244/244、lint、compile、old-ci、final-ci 和 deliver 均通过。
- F12 实际行为复核确认：维护计划由调用方提供，宿主逐项验证启用能力与输入授权，先按稳定 jobId 持久化输入再返回可排队作业；处理器通过输入/检查点存储连接记忆整理、话题规划、P03 数据集处理；LoRA 未启用时显式 blocked。该实现没有提供自主计划生成器或 AgentLoop 自动接线，不声称自主维护已启用。F12 的 CodeWiki 模块页及索引已包含相关实现；`npm run docs:generate -- --plan` 返回 `no_change`（所有变化计数为 0），`npm run docs:check -- --base refs/snapshots/g06-20261129-batch4b-dispatch` 通过（22 个实现文件配对）。本机 `npm run verify` 通过：89 个测试文件、1078 项测试、结构检查 253 通过 / 0 失败 / 19 条已登记告警。
- 由于 F11 缺陷尚未修复，F12 的 F11 依赖目前不满足；F12 记为 G06 已通过、待依赖修复后的集成复验，不增加 10/26 工程验证计数，不发布集成快照，也不解锁 F13。F12 运行候选已在工作树，最终复验须覆盖 F11 新修复与 F12 一起的组合行为。
- F08 新 Run `run-1795923228490705726` 的产品、lint、compile、old-ci 已通过。coverage 首次发现 25 行未覆盖，tests 节点按门禁补充 7 项断言；当前新增测试 15/15 通过、coverage 279/279（100%）通过，final-ci 正在运行，尚无交付 patch，不计工程完成。更早 Run `run-1795921468604565006` 最终因 lint 节点失败而终止，不作为候选；当前续跑候选不得与旧 Run 混用。
- 本次仅修订任务账本和集成记录；没有生成 CodeWiki 页面、改产品代码、创建快照或修改 Git 元数据。下游恢复顺序：先接收并复核 F11 修复；完成 F12+F11 集成回归、CodeWiki freshness 检查及安全快照；F08 交付后按其独立依赖集成。用户验收保持未提交。

## 19. 2026-11-29 F08 交付接收与增量文档阻断

- F08 Run `run-1795923228490705726` 已 `succeeded`。交付 commit `85cc1890fd59b05ab57c04102d28cd449322ae4d` 的 patch SHA-256 为 `d7f52481e8e664ca805575c9f9398a5ba4b4dba410479157856e9d00ef5d8a53`；patch 仅新增任务授权的 `controller.js` 与 `autonomy-controller.test.mjs`。集成前 `git apply --check` 通过；本地按 LF 规范化后的 SHA-256 分别为 `06da4fa5054e89e13c2edd12ded092ca53fc2ec85ad845596bd6f922a64df8e2`、`0c8a07bf327fff9b7ab09930c0c78a936abf0fa0ac8b5892b89ed47725dc99ea`，与 delivery manifest 一致。定向测试 15/15 通过；本机全量 `npm run verify` 通过（90 个测试文件、1093 项测试；结构检查 255 通过、0 失败、19 条已登记告警）。
- 按要求先运行 `npm run docs:generate -- --plan`，返回 `changes_detected`：18 个新增组件、56 条依赖边，包含 F08 控制器。随后生成进程在组件增量阶段计算出 `r_leaf=0.71`（阈值 0.50），报告将全量回退；由于恢复页索引为空，runner 以 `full_fallback: reference index rebuilt from pages (none saved by previous build)` 非零退出，模型调用 0。没有接受或手工修补生成输出，既有 CodeWiki 页面继续保留。`docs:check -- --base refs/snapshots/g06-20261129-batch4b` 形式配对通过（24 个实现文件），但 F08 模块页未生成/审阅，因此不能视作文档一致性完成。
- F08 两个授权文件已应用于集成工作树，保持工程验证计数 10/26、用户验收 0/26；F08 继续待 CodeWiki 增量成功、相关模块语义审阅和集成回归后才可冻结新基线。
- F11 修复 Run `run-1795924244288637590` 的测试节点追加 5 项定向回归并报告通过，但后续 `test-scope` 拒绝了任务卡明确授权追加的 `learning-dataset-flow.test.mjs` 修改。产品节点已复核原测试内容完整、其他 87 个旧测试哈希未变，并以 `waiting_approval` 请求确认该授权路径应豁免旧文件哈希不变规则；当前 Run 状态为 `waiting`，coverage、final-ci 和 deliver 尚未通过。此为任务授权与门禁配置不一致，不是 F11 产品验收失败；不得绕过正式门禁或计入工程通过。

## 20. 2026-11-29 F08 CodeWiki 增量完成，待隔离集成

- 在已修复的当前工作树运行 `npm run docs:generate -- --plan` 返回 `no_change`，无组件或依赖边差异；现有 `docs/codewiki/update_record.json` 记录上一轮为 `incremental`，变化 74 个组件，写入 12 页、删除 0 页。`metadata.json` 标记 `usage.incomplete=false`，记录的源码快照 SHA-256 为 `c77608b63424133dda2937d573fb1f2cb0cd6426993a621eefe55be9a6932a40`；按生成器的文件枚举、忽略规则和换行规范独立复算一致。旧/新 Git commit 字段相同，是生成器对隔离 checkout 的 HEAD 记录，候选源码由 `project_snapshot.sha256` 标识。
- 已审阅自主决策页对 `buildDecisionContext` 与 `createAutonomyController` 的职责、入口、持久化状态、门禁和错误路径描述，并核对媒体能力页关于同名 `now` 参数的区分与源码一致。`npm run docs:check -- --base refs/snapshots/g06-20261129-batch4b` 通过，26 个实现文件已配对；`npm run verify` 全量通过（90 个测试文件、1093 项；结构检查 255 通过、0 失败、19 条既有告警），`npm run check` 通过（255 项、0 失败、19 条既有告警）。
- 当前 CodeWiki 快照指纹覆盖整个工作树候选输入，其中包含 F11 等待审批且未完成 coverage/final-ci/delivery 的变更和 F12 待 F11 复验的代码。因此这些文档产物不能单独作为 F08 冻结基线；不将其与不完整候选混合冻结。F08 保持“待隔离集成快照及复验”，F 类工程验证仍为 10/26，用户验收仍为 0/26。
- F11 等待 Run `run-1795924244288637590` 的人工审批。LoopForge 控制状态列出 `runs_approve`/`runs_reject`，但本会话可用 MCP 操作没有暴露这两个写操作；未审批、未改写门禁、未将 waiting 计作完成。F12 与其后续任务继续受此依赖阻塞。

## 21. 2026-11-29 G06 追加测试门禁修正与 F11 重派

- 旧 F11 Run 暴露出任务卡允许在 `learning-dataset-flow.test.mjs` 追加回归，但 G06 `test-scope` 将全部基线测试整文件哈希锁死的契约冲突。检查 LoopForge 本机 G06 辅助脚本确认：其余阶段已保证产品实现在旧 CI 后冻结，测试 Agent 只能在旧 CI 之后修改测试；因此门禁改为逐字节确认所有原测试内容仍完整位于候选文件前缀，允许追加但拒绝任何原内容修改/删除。追加或修改过的测试文件现纳入测试语法、覆盖率和最终全量回归输入。
- 修复位于 LoopForge 本机未跟踪的 `local/maintenance-sops/git-increment.mjs` 与对应 `git-increment.test.mjs`；未改动 LoopForge 其他文件、未提交或推送。G06 fixture 在本机 WSL Node v24 下通过 2/2，覆盖 Linux 与 Windows Node 路径、旧测试内容变更拒绝、末尾追加接受及后续门禁/交付。
- 已将 G06 芙兰 F 批次 5 workflow 更新并发布 revision 5：保留基线绑定、Agent 写入范围、旧 CI、98% 覆盖率和 final-ci，只明确追加测试规则。新的 F11 corrective Run `run-1795928896848782757` 已按 revision 5 启动，固定基线 `5d52648ae864ac6b9ee2271ae449c5fe729ede64`、模型/effort `gpt-6.2-sol / medium`。旧 Run `run-1795924244288637590` 保留 `waiting_approval` 作审计，不视为交付；新 Run 完成所有正式门禁前，F11 仍修复中，F12 仍待 F11 组合复验，工程通过计数 10/26、用户验收 0/26。

## 22. 2026-11-29 F08/F11/F12 集成复验，待冻结

- F11 corrective Run `run-1795930287742168669` 使用 G06 workflow revision 5，基线为 `5d52648ae864ac6b9ee2271ae449c5fe729ede64`，候选 SHA-256 `309974f4f85ded7c87cd75bbc61d32e2a0f086526c17209dd94da432ceb51bd0`，patch SHA-256 `e9f2722c870b5687966d2b2b84f0ef1929d0a73fb0836efeed1136d2bb39f175`，coverage 6/6（100%）；lint、compile、old-ci、test-scope、test-syntax、final-ci、deliver 均成功。初次 old-ci 因 QQ 测试 runner 反序列化失败，重试通过；交付回执还报告 Windows Node v24.14.1 全量回归通过。
- 当前集成树的 F11 `snapshot-store.js` 与上述 Run 交付内容/manifest 哈希不同。交付 patch针对 G06 固定基线：把失效状态写回快照并移除样本；集成树已有的实现使用独立失效标记，保留原始快照供审计，并在普通 `read` 中仅返回元数据。这一实现满足 F11 “普通读取不暴露已失效正文”的契约，同时避免用较简单的 Run patch 覆盖现有候选。对既有来源墓碑测试补充普通读取断言；定向 `node --test packages/companion/test/learning-dataset-flow.test.mjs` 通过 14/14，其中覆盖正文隐藏、纠正/删除、重启、并发发布、失效后不复活、失败清理与 legacy 快照。此记录将该行为等效实现列为集成验证，不声称逐字节应用了该 Run 候选。
- F08 `run-1795923228490705726` 与 F12 `run-1795921468732353610` 均为 G06 `succeeded`；历史 patch、候选哈希与授权范围核验记录见第 19、18 节。组合工作树全量 `npm run verify` 通过：90 个测试文件、1101 项，0 skipped、0 todo；结构检查 255 通过、0 失败、19 条已登记告警。`npm run docs:check -- --base refs/snapshots/g06-20261129-batch4b` 通过，26 个实现文件均配有生成页。
- 按 CodeWiki 修复后的入口先执行 `npm run docs:generate -- --plan`：`no_change`，所有变化计数为 0。随后 `npm run docs:generate` 完成，最终 `outcome=no_change components=0 pages=0`，0 次模型调用，未触发 detector failure 或 full fallback；本轮没有生成器页面写入。现有学习数据页、F08 自主决策页和 F12 维护作业页已对照当前源码核阅。工程计数更新为 13/26，用户验收保持 0/26。未 push、未部署，也未使用真实模型、数据或 QQ。

## 23. 2026-11-29 batch5 集成快照冻结

- 在 `refs/snapshots/g06-20261129-batch4b` / `56f3553e7c3707b04a9a43f9224850a4698b91d8` 之上，用临时 `GIT_INDEX_FILE` 和 `git read-tree`、逐路径 `git add`、`git write-tree`、`git commit-tree`、`git update-ref` 创建 `refs/snapshots/g06-20261129-batch5` / `2b681ea7f38bcb317095e485246cd1506c60060d`。相对父提交的 44 个差异路径已先列清单并审阅；均为产品/测试、CodeWiki 生成页、CodeWiki 入口和任务账本。检查到忽略路径 0、超过 2 MiB 的文件 0；`.env`、密钥/凭据、`node_modules`、venv、缓存、data 和临时产物均未纳入。快照父 SHA 与预期一致，HEAD、分支、正式索引及远端未改动。
- batch5 已包含 F08/F11/F12 组合实现、对应生成说明与验证记录；F13（依赖 F08/F12）和 F16（依赖 F03/F08）现在满足派发条件。F14 仍因原始五维情绪定义缺失而阻塞。新任务不得直接绑定集成快照，须在本地创建 dispatch-only 账本快照并导入 G06，记录其 SHA 后再启动 Run。

## 24. 2026-11-29 F13/F16 并行派发

- G06 workflow `ac-sop-git-increment-flandre-20261129-batch6` 已发布 revision 2，prepare 固定使用 `refs/loopforge/flandre-f-batch5-20261129` / `d1e93b10f814f9520abb64d0af473a0f25e57c3b`；该 ref 对应本机 `refs/snapshots/g06-20261129-batch5-dispatch`。产品与测试角色核实为 `gpt-6.2-sol / medium`。
- F13 `run-1795932437116590430`、F16 `run-1795932437159220331` 均绑定上述基线和 workflow revision 2。F16 已完成 G06 全部门禁并交付；F13 已运行三个产品/旧 CI 周期，均因同一既有 F11 用例失败而终止。
- F16 候选 commit `854a3a785d07b331183150b3decd6d674e671e33`，candidate SHA-256 `1bff355e98272e2867f2955a782e10937b8af3ac05af40c8c9cbc6082765b013`，patch SHA-256 `d31ce12f5bb40149ee26f7acbb1c6bc5eaf2b0094abc93b9ff4ac2c1b634abdb`，bundle SHA-256 `a7c6920d0b6ebb818e23f34751d8fdabd56d718f68231b0172712d839535a184`。变更仅新增 `packages/companion/src/autonomy/delivery-coordinator.js` 与 `packages/companion/test/autonomous-delivery.test.mjs`；两文件 LF 规范化 SHA-256 分别为 `c33e51d2710c29118b3312e0dfef95cdd3464121e938d8f30aa148a58aa2daba`、`05af3be557029ccb4935bab5a38f051b656c45c1df8067d572b3a8727409c437`，与 manifest 一致。G06 的 lint、compile、old-ci、测试节点、范围与语法检查、coverage（299/299，100%）、final-ci、deliver 全部通过。原始交付包已按授权两路径应用至集成工作树；定向测试 19/19 通过。
- CodeWiki `npm run docs:generate -- --plan` 对集成后的 F16 源码报告 `changes_detected`，1 个变化组件文件、17 个组件；正式生成标记 `outcome=incremental components=17 pages=3`，未触发 detector failure/full fallback，7 次模型调用、264,923 tokens，模型单价未知、费用未知。自主互动索引与 `autonomy_decision_contracts.md` 已对照源码/测试复核，描述了控制版本复查、窗口固定、Brain/F05 生成、逐段回执、未知结果不重发及仅确认送达正文进入事实提交。`npm run docs:check -- --base 2b681ea7f38bcb317095e485246cd1506c60060d` 通过，22 个实现文件配对。
- 当前组合 `npm run verify` 通过：91 个测试文件、1120 项，0 skipped/todo；结构检查 257 通过、0 失败、19 条已登记告警。F16 已计入工程验证，当前工程计数 14/26；用户验收保持 0/26。
- F13 `run-1795932437116590430` 的三次 Windows old-ci 均为 1101 项中 1 项失败，失败用例 `F11 corrective: concurrent idempotent publication reopens without partial snapshot files`，错误为同一快照目标并发 `rename(temp, target)` 的 `EPERM`。该回归位于 F11 的 `snapshot-store.js` 并发原子发布路径，与 F13 授权文件无关；F13 代码候选不得因此算作产品失败或工程完成，修复完成后仍需重跑完整 G06。
- 已启动 F11 corrective Run `run-1795934717189246482`，使用同一 batch5 派发基线及 G06 revision 2，限定 F11 产品源码与测试路径，专门复现和修复 Windows 同 ID 并发快照发布 `EPERM`。Run 尚未取得产品或门禁结果。F14 仍因原五维定义未核实而阻塞；当前工程验证计数 14/26，用户验收 0/26。

## 25. 2026-11-29 F16 集成基线冻结

- 以 batch5 `2b681ea7f38bcb317095e485246cd1506c60060d` 为父基线，按前述清单用临时索引冻结 `refs/snapshots/g06-20261129-batch6` / `5f378b808d9d110a2d3b0a9ff966a023368f5bc0`。快照 10 个差异路径：6 个 CodeWiki 生成索引/说明文件、任务包 `README.md` 与本记录、F16 协调器及新增测试。候选未包含忽略文件、凭据、`.env`、依赖目录、venv、缓存、data 或超过 2 MiB 文件；排除项 0。HEAD、分支、正式索引和远端未改变。
- F16 的 G06、集成定向测试、全量 `npm run verify`、CodeWiki 增量生成及 `docs:check` 均通过，工程验证计数更新为 14/26；仍未执行真实模型、真实 QQ 或真实用户数据验收，用户验收 0/26。F13 仍待 F11 Windows 并发发布修复后，以新冻结基线重跑完整门禁。

## 26. 2026-11-29 F11 Windows 并发修复集成

- Corrective Run `run-1795935528664094232`（G06 workflow `ac-sop-git-increment-flandre-20261129-batch6` revision 2）已成功。固定基线为 batch5 dispatch `d1e93b10f814f9520abb64d0af473a0f25e57c3b`；交付 commit `8d5fdaceaf34b3d3370fb9a0e0603b4ab144e829`，patch SHA-256 `86630078aef08b1b1988a00c43ecc17ba3dc042b6f79192db4d78d41f206aeec`。G06 lint、compile、old-ci、测试范围/语法、coverage 38/38（100%）、final-ci、deliver 均通过；Run 回执报告 win32 Node v24.14.1 全量回归通过。
- 复核后将同目标路径串行队列改动合入当前 F11 实现，保留既有独立失效标记和普通读取仅返回失效元数据的语义；另在队列提交前检查失效标记，避免已暂存替换复活快照。仅改任务授权的 `snapshot-store.js` 和 `learning-dataset-flow.test.mjs`。新增三项回归覆盖跨 store 并发发布/读取 Windows sharing 语义、已暂存替换与失效竞争、队列操作拒绝后恢复；F11 定向测试 17/17 通过。
- CodeWiki `--plan` 检测 1 个源码文件（1 added、4 body、0 interface、0 edge），正式生成 `outcome=incremental components=5 pages=1`，无 detector failure/full fallback；模型调用 5 次、213,267 tokens，费率未知。已审阅学习快照页：说明同进程按绝对目标排队、Windows 键大小写规范、跨进程互斥不在保证内、失效先提交时跳过替换及调用仍返回 path；`docs:check -- --base refs/snapshots/g06-20261129-batch6` 通过（22 个实现文件配对）。
- 集成候选 `npm run check` 通过，结构检查 257/257、凭据命中 0、新凭据命中 0；完整测试文件清单在 Node 串行模式通过 1123/1123（`node --test --test-concurrency=1`）。默认 `npm run verify` 两次均在 `examples/flandre/test` 组的 Node runner worker IPC 反序列化处失败；QQ 对齐测试文件独跑 12/12、该组重跑 309/309 均通过。此默认入口稳定性限制继续记录，不记成 F11 产品测试失败，也不宣称默认 verify 通过。
- F11 的代码、测试、文档与门禁证据均已复核，待创建并核验新快照后再计入工程完成数；当前工程计数仍为 13/26，用户验收为 0/26。下一步冻结经审阅的本地集成快照及 dispatch-only 账本快照，再以新基线重跑 F13 的完整 G06；F14 继续条件阻塞。

## 27. 2026-11-29 F11 batch7 快照冻结

- 以 batch6 `5f378b808d9d110a2d3b0a9ff966a023368f5bc0` 为父基线，使用临时 `GIT_INDEX_FILE`、`git read-tree`、`git add`、`git write-tree`、`git commit-tree` 与 `git update-ref` 创建本机集成快照 `refs/snapshots/g06-20261129-batch7` / `338c89b371fec0a1e328a6ed60b47ab4be4118ae`。快照相对父提交包含 7 个路径：`docs/codewiki/memory_reflection_and_state_maintenance/learning_dataset_and_snapshots.md`、`docs/codewiki/metadata.json`、`docs/codewiki/update_record.json`、`docs/maintenance/flandre-task-pack/README.md`、`docs/maintenance/flandre-task-pack/integration.md`、`packages/companion/src/learning/snapshot-store.js`、`packages/companion/test/learning-dataset-flow.test.mjs`。未纳入忽略文件、凭据、`.env`、依赖目录、venv、缓存、data、临时产物或超过 2 MiB 文件；排除路径 0。HEAD 保持 detached 且未移动，正式索引校验值不变，未切换分支或 push。
- 冻结前 `npm run docs:generate -- --plan` 为 `no_change`，先前实际增量结果已记录于第 26 节；`docs:check -- --base 5f378b808d9d110a2d3b0a9ff966a023368f5bc0` 通过，22 个实现文件均有配对生成页。`npm run check` 通过：257 项、0 失败、19 条既有告警，凭据命中 0、新增告警 0。完整测试清单串行通过 1123/1123；默认 `npm run verify` 的 QQ 组 worker IPC 反序列化不稳定性仍按第 26 节披露，QQ 测试单文件及该组串行重跑通过。
- F11 更新为工程验证通过，工程计数 14/26；用户验收仍为 0/26。下一步创建仅包含调度账本更新的 dispatch-only ref，绑定 G06 并重派 F13。此本机快照仅供下游克隆，不代表远端 PR、部署或用户验收。

## 28. 2026-11-29 F13 派发和工程集成复核

- G06 工作流 `ac-sop-git-increment-flandre-20261129-batch6` revision 4 绑定 `refs/loopforge/flandre-f-batch7-20261129`。第一次返工 Run `run-1795938191201513350` 在正式 Windows 覆盖率门禁中报错并超时，同候选 Linux 变更行覆盖率为 331/358（92.45%）。后续 corrective Run 使用相同 batch7 派发基线。

- F13 corrective Run `run-1795947825635216781` 绑定 batch7 dispatch SHA `8146917955b3d239bb5b967c1f073fcb24f74852`，状态 `succeeded`，模型 `gpt-6.2-sol / medium`。交付提交 `3d0a83c643c260b390c9081480bcd57cf7aba540` 的父提交与派发基线一致；bundle SHA-256 `db89c85b45b1088d556801657e91bdb13e8c6e299d6e2f86630dc41178264db9`、patch SHA-256 `87bd4a34146f9d37bd46df7cd05fef81072e772760268342ced98a1b150947c2`、候选 SHA-256 `89da015457c42a5110da9bbe34eb148e38be8670398d71e5f4ed568e0ab24256` 与 Run manifest 一致。候选差异仅为 `agent-loop.js`、新增 `autonomy/sleep-controller.js` 和新增 `autonomous-sleep-flow.test.mjs`。
- G06 的 lint、compile、old-ci、测试范围、测试语法、coverage、final-ci 与 deliver 均通过；正式变更源码行覆盖率 181/181（100%，门槛 98%）。集成候选定向测试 12/12 通过。F13 行为复核覆盖 internal-life 休息决策、上下文版本复查、F12 授权计划及 F11 数据集处理、深睡全通道有界暂存和原时间保留、维护完成转浅睡、维护失败/未启用 LoRA/取消状态，以及唤醒后的 speak/wait/silence 提案。没有调用真实产品模型、真实 QQ 或真实数据；旧 Windows UNC `jobs[0]` 现象在此次正式覆盖中未复现，但原失败根因未单独确证。
- CodeWiki 计划识别 F13 的 2 个源码文件变化（9 个新增组件、2 个正文变化）；正式生成结果 `outcome=incremental components=11 pages=5`，无 `detector_failure` 或 `full_fallback`。生成使用 `gpt-6.2-sol`，9 次调用、363,944 tokens；模型费率未配置，金额未知。已审阅睡眠控制器、生命周期/维护页及父级索引，确认描述与实现和新增测试相符；`docs:check -- --base 8146917955b3d239bb5b967c1f073fcb24f74852` 通过。
- 集成候选组合 `npm run verify` 通过：92 个测试文件、1135 项测试均通过；`npm run check` 和 `docs:check -- --base 8146917955b3d239bb5b967c1f073fcb24f74852` 通过，结构检查 259 项通过、0 失败、19 条既有告警。F13 已冻结于本机 batch8 集成快照；用户产品验收仍待定，不据离线证据替用户签收。

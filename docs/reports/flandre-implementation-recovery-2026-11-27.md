# 芙兰实施批次恢复与验收记录（2026-11-27）

本报告记录事实，不替代 [任务账本](../maintenance/flandre-implementation-backlog.md)。本轮未访问真实记忆、未发送 QQ、未调用芙兰运行时模型、未部署，未修改源分支 HEAD 或实际 Git 索引。LoopForge 的工程 Agent 使用已授权的 Codex / gpt-6.2-sol / high。

## 已定位并修复的基线问题

原 G06 Run `run-1795789404288428719` 在 prepare 失败，产品节点未启动。原快照 `ddbb0e8e023e652786132e8fbf32337a6f316b34` 的 Web 测试夹具仅提供测试密钥，却从仓库目录读取共享模型示例。共享示例移除旧供应商默认后，chat 返回 503，config.ready 为 false。

修复 `examples/flandre/test/server-workflow.test.mjs`：夹具自建临时共享模型示例，所有配置读取显式指定临时 rootDir 与空 env。保留产品“不回退到已停用供应商”的规则，不降低断言。临时示例使用 fixture.invalid，模型 HTTP 在测试中被替换。

| 验证 | 退出码 | 实际结果 |
|---|---|---|
| 修复前 `node --test --test-reporter=tap examples/flandre/test/*.test.mjs` | 1 | 两条失败：Web 检索路径 HTTP 503 !== 200；config.ready false !== true |
| 修复后 `node --test examples/flandre/test/server-workflow.test.mjs examples/flandre/test/local-core-integration.test.mjs` | 0 | 12/12，无失败/跳过/取消/todo |
| 新 G06 prepare 内 `scripts/verify.mjs --json` | 0 | 74 文件、904/904；结构 222 通过、0 失败、18 既有告警；维护文档 31 引用 |
| 文档更正后 `node scripts/check.mjs` | 0 | 222 通过、0 失败、18 既有告警；告警基线无增减 |

## 固定基线与执行身份

- 新快照：`d50f56ce721ea59843b5c78048b0f9ec3c67cc0b`，ref `refs/loopforge/flandre-i06-baseline-20261127`。只比原快照多测试夹具修正。
- I06 Run：`run-1795789937134644851`，工作流 `ac-sop-git-increment-flandre-20261127` version 3 / revision 5。
- 新 prepare 日志：LoopForge 工作区内 `run-1795789937134644851/reports/attempts/2026-11-27T14-32-18-460Z-prepare-d667e2a3.log`；基线报告为同 Run 的 `reports/baseline.json`。
- 源 HEAD 和真实 index tree 在快照操作前后分别核对一致；未向共享分支提交或推送。
- 原生 MCP 多次返回 HTTP 200。I06 产品执行器随后收到模型服务过载并自动重连；这不属于 MCP 连接失败。

## 验收纠偏

I05 的已有测试证明睡眠状态、暂存与回调结果持久化，但生产代码未引用 P03 的真实清洗函数。不能把通用 callback 桩说成 P03 已接线。I05 从完成退回补实现，当前离线完成计数为 4/7。

补实现 Run `run-1795790220440869224` 使用同一基线；只允许 `agent-loop.js` 与新增 `maintenance/job-handler.js` 的产品改动，并新增独立测试。I06 独占渠道入口文件；双方保持既有 AgentLoop API。验收需要真实 P03 实现处理合成记录并持久化结果，未知/未启用作业明确阻塞，并验证作业执行互斥。

V07 等 I05、I06 候选完成并审阅合并后执行。本报告的 904 条是基线证据，不能作为尚未完成增量的验收。真实 QQ、人格自然度、运行时付费模型、真实数据恢复、设备与部署均未验收。

## 执行恢复补记

- I06 模型服务过载自动恢复，MCP 正常。product attempt 1 于 14:46 UTC 主动提交 fail：只完成部分 QQ 接线，Web 未实现；未进入下游门禁，也未合并候选。
- 读取 control 后，以原生 `runs_retry(nodeId=product)` 说明完整产品实现责任与下游测试阶段的区别；HTTP 200 / ok=true，原 Run 已进入 product attempt 2。control 的 allowedActions 为空并不等于 SOP retry 接口不可用；以本次原生接口实际响应为证。
- I05 产品实现、静态检查、编译、基线旧 CI 已通过，进入独立测试阶段。产品轻量冒烟不替代正式覆盖率与全量 CI。

## I05 交付与合并

14:58 UTC，Run `run-1795790220440869224` 全部节点 succeeded。变更行覆盖 76/76（门槛 98%），独立新增测试 12/12。交付后 LoopForge 自动清理工作区，持久交付包位于本机 WSL 的 `loopforge/data/git-increment-deliveries/run-1795790220440869224/36185176a7f7353803e233e5fbfc22b67d15e7b2/`，不可再使用被清理的 candidate 路径作证据链接。

- 基线：`d50f56ce721ea59843b5c78048b0f9ec3c67cc0b`。
- G06 封装候选提交：`36185176a7f7353803e233e5fbfc22b67d15e7b2`（不是源分支提交/远端交付）。
- patch SHA-256：`c833ba3bbbd42cdba2926a59ae6ee8a60b7fcd7c839f15d2caa4a57eb157f5f8`，实测与 MCP 不可变产物、manifest 一致。
- 审阅范围：`agent-loop.js`、新增 `maintenance/job-handler.js`、`maintenance-job-handler.test.mjs`、`agent-loop-maintenance-integration.test.mjs`；未修改旧测试。
- `git apply --check <交付包/change.patch>` exit 0，随后 `git apply` exit 0；仅合并四文件增量，不修改真实 index 或 HEAD。
- Windows 独立复验：`node --test packages/companion/test/maintenance-job-handler.test.mjs packages/companion/test/agent-loop-maintenance-integration.test.mjs packages/companion/test/agent-loop-lifecycle-host.test.mjs`，exit 0，18/18、零失败/取消/跳过/todo。

I05 恢复为完成，当前 5/7；I06 和 V07 尚未完成。

## I06 集成预审发现

以 Windows Node 标准输入 ESM 脚本、临时 lifecycle 文件、本地临时 HTTP 端口、stub Brain 和 speak 决策复现：深睡眠 POST 消息返回 202 queued；`sleep([])` 转浅睡眠后，第二条消息唤醒并返回 200；`releaseDeferredInputs()` 返回 1，`whenIdle()` 后暂存数从 1 降为 0，而 Brain 调用只含新消息，原消息没有被处理或记决策。命令执行 exit 0，观测说明数据丢失，不能作为验收通过。

根因是候选 Web onTurn 在找不到已经结束的 HTTP 请求 resolver 时直接返回，被 AgentLoop 当成正常提交。通过原生 MCP pause（确认 waiting）→ resume(context) 把最小复现交回原 I06 Run，要求修复并补新增测试，不改核心/旧测试，不往已结束请求投递。尚未合并此候选。

第一次修正把全部旧消息标为 skipped 后丢弃，仍没有交给决策方，不能称为自主沉默。再次交回后，product attempt 4 改为将原 eventId、receivedAt、正文和渠道放入有界延迟上下文，交给决策方以及 speak 分支的 Brain；消费确认之前拒绝释放。15:17 UTC，产品、静态、编译与旧 CI 通过，进入新增测试。

后续独立复现（Windows Node、临时目录、stub Memory/Brain，无真实运行时 API）：`sleep(runningJob)` → 暂存 old → `sleep([])` → wake（Brain 首次故意抛错）→ next（Brain 成功）。观测调用为 `wake: deferred=[old]`、`next: deferred=[]`；暂存仍为 `[old]`、release 返回 0。因此数据虽保留，后续活动状态下却不可再消费。命令 exit 0 仅表示复现脚本成功，产品行为未通过。通过原生 pause（确认 waiting）→ resume 把证据交回同 Run，要求新增回归并按职责退回产品修复：后续普通消息可携带尚未消费的延迟背景；消费后安全释放；有界投影不能被单条超长消息永久堵塞。计数继续维持 5/7。

共享记忆复核还发现：CLI 使用配置 userId，QQ 使用渠道 userId，Web 使用固定 web-user。测试将三者全部设为 web-user，只证明同名夹具，不能证明不同渠道标识的同一用户。已交回同 Run：提供显式、可配置的同一用户绑定，默认不合并身份；窗口历史仍隔离，权限/投递仍使用原渠道账号。要求用不同渠道标识、真实 Memory/Brain 和合成模型响应验证共同事实可见，未绑定用户/非 owner 不可见。未修改真实配置或迁移历史数据。

## I06 覆盖率与隔离恢复状态

product attempt 5 已修正恢复、自动释放、有界积压及显式身份绑定问题；静态/编译/旧 CI 904 条通过，tests attempt 4 新增测试 17/17 通过。正式覆盖率仍为 **467/547（80 行未覆盖，约 85.38%）**，未达到 98%，不能签收。报告位于该 Run 的 `reports/attempts/2026-11-27T15-44-41-400Z-coverage-79c1021f.json`：CLI 61/73、QQ 120/149、runtime-config 158/171、Web 128/154。

coverage 回退至 tests attempt 5 时，Agent 尚未启动即被隔离器拒绝：`Run contains a protected local configuration name`。已定位该 Run 下 `.agentflow/tmp/codex/flandre-i06-78vvbP/` 的 `config.local.json` 与 `qq.config.local.json`。仅核对必要布尔结果：两者的凭据与 URL 均匹配本次新增测试内的合成常量，目录也包含同一测试的角色卡与生命周期夹具；不是用户真实配置。

清理尝试未执行成功：工具自动审批策略先拒绝删除已核实的临时目录，再拒绝缩小为仅删除这两个合成文件的操作；仅返回 `blocked by policy`，没有更具体原因。已请用户手动删除这两个文件。不得把拒绝记录写成清理完成，也不得绕过隔离规则。当前 Run 为 failed，未交付、未合并；计数仍 **5/7**。

恢复顺序：用户清理这两个文件 → 主会话核对文件不存在并读取 MCP control → 原 Run `runs_retry(nodeId=tests)` → 测试 Agent 保留原 17 项断言，按正式报告补充有效回归与夹具清理，达到 98% → G06 final-ci/deliver → 核对交付 patch 后增量合并 → V07 同一合并候选验收。

V07 命令已核对 runner 参数实现，重复 `--suite` 与 `--scenario` 取并集：`node scripts/acceptance/run.mjs --offline --suite=B --suite=C --suite=E --scenario=D-01 --scenario=D-03 --scenario=D-04 --scenario=D-05 --json=<报告路径>`。预期选择 32 场景；当前仅核对执行范围，尚未运行最终组合验收。D-02 真实 ASR 边界仍未覆盖。全量验证还需执行 `npm run verify -- --json`。

本次续接核对源 HEAD `6a1b71d072a019de98a4ddf65b77fe92e321a17f`、实际 index tree `db93d899f35c34aa959458a8c187fdf1a8fcf768`，均与前次记录一致。

2026-11-27 23:56（Asia/Shanghai）恢复补记：用户确认清理意图后，现场复核发现两个夹具仍存在。主会话再次核对合成常量，仅删除这两个明确路径的文件，命令 exit 0，两个 `Test-Path` 均返回 false。随后读取 control 并通过原生 `runs_retry(nodeId=tests)` 续接原 Run，返回 HTTP 200 / ok=true。要求保留原 17 项回归、仅增加本次新测试的有效覆盖，不修改产品/旧测试/门禁/阈值；此前策略拒绝与本次成功分别保留，不再把清理列为当前阻塞。

2026-11-28（Asia/Shanghai）补测：tests attempt 6 的 19/19 通过后，正式覆盖仍仅 474/547（报告 `reports/attempts/2026-11-27T16-02-25-857Z-coverage-8fd752eb.json`），G06 自动回退补测。tests attempt 7 扩展至 26 项，25 通过、1 失败；单独复跑失败用例也失败。Web 写聊天正文失败后，路由写出兜底 500，遗留 `finish` 监听又将该聊天标为 sent，造成同一事件 failed 后重复记 sent。测试 Agent 已按职责请求上游修复，G06 自动进入 product attempt 6。主会话核对源码与报告吻合；应只结算一次投递，错误页完成不等于聊天送达。尚不能签收或增加完成计数。

product attempt 6 增加一次性结算并移除 finish/close 监听；原失败用例通过，产品定向 26/26，静态/编译/旧 CI 重跑通过。tests attempt 8 新增边界后 27/27 通过。正式覆盖报告 `reports/attempts/2026-11-27T16-20-03-603Z-coverage-2f45b8f4.json` 为 530/559（94.81%）：CLI 73/73、QQ 126/149、runtime-config 167/171、Web 164/166，仍不达 98%。读取 control 后已 retry tests，要求集中覆盖共享身份下记忆修改/回访/拒绝与沉默记录，以及超大元数据保留；不改门禁、旧测试或产品。此次递归只读枚举确认 Run 内受保护合成配置文件残留为零。

## I06 最终交付（2026-11-28，Asia/Shanghai）

tests attempt 9 保留原 27 项，新增五项有效回归，Linux 专项 32/32、零失败/跳过。覆盖 QQ 绑定主体的 remember/forget/replace、回访与窗口隔离、沉默后暂存恢复、睡眠投递拦截，以及超大事件身份保留。测试宿主关闭会重新落临时状态，已调整清理顺序并确认零残留。

正式 coverage attempt 7 exit 0：**551/559（98.57%）**，8 行未覆盖，98% 门槛未变；随后 final-ci 与 deliver 均 exit 0。原生 MCP 日志确认交付成功并释放 sandbox。覆盖报告原路径 `reports/attempts/2026-11-27T16-32-34-344Z-coverage-1f68f600.json`；LCOV SHA-256 为 `d89203839e2eca9aa42c00ed4d27c0d536b183ed11fa3746ace179c12bab9dd6`。工作区清理后，持久交付目录为本机 WSL `loopforge/data/git-increment-deliveries/run-1795789937134644851/8297272bcfeb5fdb45fab1ed3871b4399dfc7926/`。

- G06 候选：`8297272bcfeb5fdb45fab1ed3871b4399dfc7926`，基线仍为 `d50f56ce721ea59843b5c78048b0f9ec3c67cc0b`。
- patch SHA-256：`66e27e4e24a68bc8cca50b48b3dc142291ae9be4f3436d8061477dcc040933fb`。
- bundle SHA-256：`3e16b0d6f503a18237c042f85b1a0862083a35883e29e9eabaaa90e3aeaa1432`。
- 核对 manifest、patch/bundle 哈希以及六文件所有权；`git apply --check`、`git apply` 均 exit 0。六文件为 CLI、QQ、Web、runtime-config、共享示例配置、新增 I06 测试。没有整树复制，也未重复应用 I05。
- Windows 工作树使用 CRLF，直接字节哈希与 Linux 候选不同；六文件按 LF 归一化后逐一匹配 manifest。保留两种哈希，不改写现有行尾。候选提交仅存在于 G06 交付包，不是源分支提交、远端 PR 或部署。

## V07 组合验收与夹具故障修复

在 I05/I06 合入的同一工作树运行。首次全量 verify exit 1：948 条中 947 通过，脚本组测试看板一项 `fetch failed`；渠道 309/309、核心 494/494 均通过。独立复跑曾出现 12/16、随后 16/16，说明有偶发性，未把一次绿当作解决。

诊断探针在第 27 次 test-runner 复现中捕获 `port=10080`、`cause=bad port`：Windows 临时端口被分配为 Fetch 客户端禁止访问的端口，请求尚未到达测试服务。通过标准输入 preload 把单个看板用例的临时端口固定为 10080，稳定复现 exit 1。仅修改 `scripts/flandre-test-dashboard.test.mjs` 的客户端夹具，改用原生 `node:http`，保留所有 HTTP 状态、JSON、正文、权限与并发断言，并加入 3 秒请求超时；未修改看板服务产品代码。相同固定端口用例修复后 exit 0，完整看板 16/16、exit 0。诊断探针未写入仓库。

| 最终验证 | 退出码 | 实际结果 | 持久证据 |
|---|---|---|---|
| `node scripts/verify.mjs --json`（npm verify 的同一入口） | 0 | 77 文件、948/948；零失败/跳过/todo/取消；结构 226/0/18；维护文档 5 份、35 引用 | [完整摘要](flandre-implementation-verify-2026-11-28.json)；[首次失败](flandre-implementation-verify-2026-11-28-initial.json) |
| `node scripts/acceptance/run.mjs --offline --suite=B --suite=C --suite=E --scenario=D-01 --scenario=D-03 --scenario=D-04 --scenario=D-05 --json=docs/reports/flandre-implementation-scenarios-2026-11-28.json` | 0 | B 18、C 6、D 4、E 4，共 32/32；0 failed、0 not-covered；380 场景步骤 | [按场景压缩摘要](flandre-implementation-scenarios-2026-11-28.json)，保存原完整报告哈希 |
| patch/bundle 哈希、六文件范围与合入内容核对 | 0 | 六文件 LF 归一化内容与 G06 候选相同；源 HEAD/index 保持原值 | [交付摘要](flandre-implementation-delivery-2026-11-28.json) |

本批计数更新为 **7/7 离线完成**；旧报告中 4/7、5/7、覆盖不足与阻塞记录按当时事实保留。没有向旧 roadmap 中无明确映射的项目挪用此计数。77 文件包含此前基线已有的测试看板测试，不能把全部测试条数归功于本轮新增。

最终文档回写后，结构检查 exit 0，仍为 226/0/18；维护文档 5 份、36 处引用通过，`git diff --check` exit 0。171 份代码/测试/示例 JSON 的工作树指纹为 `3d3b1b9bceb2fe5753c93dfc1fcc76c4d42c51daaa8ea8b0dbf3845822b479e8`，算法见交付摘要。源 HEAD `6a1b71d072a019de98a4ddf65b77fe92e321a17f`、实际 index tree `db93d899f35c34aa959458a8c187fdf1a8fcf768` 最终核对均未变化。

交付边界：这是总纲当前拆出的七项离线实施任务完成，不能称长期产品全部完成。真实 QQ/SnowLuma、D-02 真实 ASR、模型自然度与真实自主决策、真实维护输入、用户数据恢复、LoRA、本地推理、设备及部署均未验收。实际入口没有注入 decideWake 时首次唤醒默认 wait，缺维护数据 provider 时作业 blocked；不会自行训练或扫描真实数据。下一阶段按总纲另定真实运行范围，不能拿本批数字签真实验收。

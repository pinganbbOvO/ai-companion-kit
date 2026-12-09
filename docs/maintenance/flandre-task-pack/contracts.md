# 共享契约与文件归属

> 这是待实现的边界契约 v1，不声称这些 API 已存在。命名可在同一卡内部调整；改变跨卡字段、持久化语义或输出责任时，集成负责人先更新本文件及消费者任务卡，再派发。JSON 示例中的 ID 都是合成值。

任务卡内 `core/...`、`autonomy/...`、`learning/...`、`voice/...` 等并列缩写，均继承同一条中完整的 `packages/companion/src/` 前缀；示例文件缩写继承 `examples/flandre/`。派单必须展开成完整的仓库相对路径，不能让 Agent 猜目录。

## 1. 复用边界

- `Memory` / `memory/store.js`：长期资料读写、纠正和 tombstone；其他模块通过适配端口调用，不建立另一份权威长期记忆库。
- `AgentLoop` / `inbox.js` / `lifecycle.js`：批次、任务及深浅睡眠。F13 接入既有机制；F17 让一个逻辑芙兰拥有统一生命周期，不能让不同渠道各自决定全局睡眠状态。
- `proactive-decision.js`：保留已有 `validateProactiveDecision`，在其外补生成、持久化、执行。若需扩展校验器，仅 F08 可改，保持既有返回兼容。
- `maintenance/learning-dataset.js`：F11 调用真实清洗函数；数据快照仍是数据产物。
- `media/pipeline.js`：F23 适配已有 ingestAudio/renderVoice，复用错误、置信度和清理语义。
- `tools/registry.js`：内部作业与外部工具分开；本包无需安装 DSH 或大肥鱼作为运行底座。

## 2. 事件与身份

宿主接受的规范事件：

```json
{
  "schemaVersion": 1,
  "eventId": "fixture-event-1",
  "kind": "message",
  "subjectId": "fixture-subject",
  "window": { "channel": "qq", "conversationKey": "fixture-conversation" },
  "occurredAt": "2026-11-28T00:00:00.000Z",
  "receivedAt": "2026-11-28T00:00:01.000Z",
  "payload": { "text": "合成消息" }
}
```

- 规范事件由宿主生成/校验。渠道提交账号标识与窗口，宿主用显式绑定解析 subjectId；客户端不能通过自报 subjectId 合并身份。已有无绑定的独立身份路径保留。
- eventId 的幂等域是宿主实例与来源命名空间；相同 ID 的不同正文是冲突，不能默默覆盖。
- `occurredAt` 可缺省，表示来源没有给出；`receivedAt` 为首次收件时间，重启/重放保持原值。时间校验使用注入时钟。
- 当前事件类型为 `message`、`delivery-result`、`maintenance-completed`、`topic-ready`、`reconsider`、`user-state`。F02 可定义后者的封装，不定义世界模型业务 payload；X01 才按外部契约启用它。
- 深睡眠入口先做轻量校验、幂等和持久暂存，不为普通消息调用模型或执行材料清洗。醒后消费才进入相应业务；入站日志是存储操作。

## 3. 决策上下文与模型提案

`buildDecisionContext(input, ports)` 返回有界、可版本化快照，包含：

```text
contextId、contextVersion、triggerEvent、now
personaVersion、personaReference
emotion: { status: available|unavailable, schemaId?, version?, state? }
relationship: 互动事实、未确认/未回复联系、带来源的推测
windowHistory、sharedMemory（均已过身份/隐私/删除过滤）
topics、lifecycle、capabilities、budget
```

- ports 是只读快照接口：`readInteractionState`、`readWindowHistory`、`readSharedMemory`、`readPersonaContext`、`readEmotion`、`readTopics`。构建器不执行工具、不更新关系、不直接发消息。
- `contextVersion` 是宿主为相关状态生成的不透明版本标识；新入站、撤回/拒绝、删除或情绪版本更新后，旧提案必须重新核验。不能只凭模型给的时间判断是否新鲜。
- 推测（例如“可能在忙”）保存为 hypothesis，附依据，不升级成“用户正在工作”的事实。用户后来解释时可更正。
- 情绪未知用 `unavailable`；不能生成五个假维度或用中性零向量冒充原设计。
- `decideInteraction(context, {signal})` 使用 F05 返回：

```text
proposalId、triggerEventId、basedOnContextVersion
decision: speak|wait|silence
topic?、draft?、generatedAt、expiresAt?、suggestedAt?
reasonCode（工程短码）、evidenceRefs（可选）
```

F07 的实现入口是 `createDecisionProvider({ provider, clock? }).decideInteraction(context, { signal? })`。它把已规范化的 F04 快照交给 F05 `complete`，要求模型原样回显触发事件 ID 与 `contextVersion`，并拒绝旧版本、过期提案、未知证据引用和额外字段；缺 provider、取消、超时或非法输出均以短错误码失败，不生成固定替代提案。上下文上限为 65,536 字符，请求上限为 131,072 字符，输出上限为 8,192 字符/1,024 tokens。F07 只返回提案，不安排复评、不写账本、不发送。F08 验证并决定接受/拒绝/重算；F16 生成最终文本与投递。draft 为可选草稿，不能在校验前发送。技术诊断只记录代码、版本、计数，长思维过程和用户正文不进入普通日志。

`wait` 可携带一次性的 suggestedAt。调度器只负责送达这次复评事件；复评仍由模型决定。相同提案不能自我重复排期形成循环。普通消息未回复不是自动续发许可；有新信息时可以再判断，拒绝联系期间的门禁仍有效。

## 4. 事实、关系、话题和投递

- F03 `InteractionLedger({ directory, clock })` 提供 `append(event)` 与 `readSnapshot({ hostId, subjectId?, window? })`。普通事件包含 `schemaVersion/hostId/eventId/kind/occurredAt/subjectId/window/sourceRefs`；`invalidate-source` 是宿主级来源失效事件。事件类别为 `inbound`、`hypothesis`、`proposal`、`generated`、`delivery-result` 与 `invalidate-source`。快照返回 schema 版本、宿主提交计数、可见事件、hypothesis 投影和联系状态投影；来源失效会在读取时撤销派生引用，不物理删除提交记录。测试使用独立临时目录。
- 联系状态只从 `delivery-result` 投影：`sent` 可为 `pending`，之后同一显式 subject 的较晚入站只标记为 `inbound-observed`；这不证明因果回复或已读。`accepted`/`unknown` 始终是 `unconfirmed`，不能等同用户已读，也不能据此断言用户故意不回。提案、生成、失败或跳过本身不建立未回复状态。
- 未绑定 subject 时只按同一窗口读取或关联；跨窗口关联必须由调用方明确提供同一 subject。`hypothesis` 与入站事实分开保存，只有引用目标 hypothesis 的较晚入站才产生更正投影。账本不保存正文或草稿。
- F16 提供 `executeAcceptedProposal(proposal, context, ports)`：可取消生成→复核版本/允许联系→选择一个获准窗口→通过已注册渠道发送→记录回执。未知回执不自动重发。
- 普通答复回到来源窗口；自主话题优先使用同一用户最近有效且可投递的窗口。不能跨账号猜测关联、群发所有窗口或切渠道绕过拒绝。窗口不可用记 pending/failed/unknown，按既有终态契约处理。
- F09 `readSourceVersion`、`preview`、`execute` 限定在调用方明确授予的主体/scope/record ID；预览仅把合格的正常隐私源记录交给 F05，执行在 `MemoryStore.transaction` 内复核来源版本和删除状态。只自动合并完全相同的已确认事实/话题或整理共同经历；矛盾和推测仅返回建议。派发基线的实现要求合成来源 grant，不能据此宣称真实资料已授权或已接入。持久收据必须同步、耐久并在 Memory 写锁中完成，以支持提交后重放。
- F10 `createTopicPlanner({ provider, store })` 提供只读预览和执行；`TopicStore({ directory, sourceLedger })` 持久化话题与作业收据。状态为 `ready/shelved/used/rejected/retired`，更新用 `expectedVersion`；只把来源仍有效的 `ready` 条目投影给目标窗口。每项最多 3 个来源、每次最多 6 个候选，待办上限 64，读取最多 24 项且总投影约 8 KiB；存储 2 MiB、512 话题、4096 收据满额时明确失败。联系人状态未确认时话题先搁置，规划本身不生成消息或投递。
- F15 的 `createPersonaContextReader` 只接收稳定人格快照，并汇总带来源、subject/window 绑定、版本和有效状态的关系/窗口习惯引用；缺稳定人格快照或版本时拒绝构建。`formatPersonaContext` 有界格式化参考材料，由 `Role.build({ personaContext })` 放入稳定人格之外。F14 缺少原定义时情绪保持 `unavailable`。
- 窗口习惯是带证据、可删除的上下文参考，不是按 QQ/Web 分裂核心人格。人格内核改版与普通资料整理分开。

## 5. 模型端口

F05 提供可实际配置的 `complete(request, {signal})`：

```text
request: purpose、messages、outputSchema?、maxInputChars、maxOutputTokens
result: text、usage?、providerRequestId?
errors: unavailable、invalid-config、timeout、aborted、invalid-output、
        rate-limited、transport-error（返回必要短码）
```

- 注入 fetch/时钟可做离线测试，同时存在使用已配置 API 的实际请求实现；只有回调形状不算交付。
- 对话、决策、整理和规划使用同一运行时配置来源及明确用途预算。凭据只留在配置加载与传输层，禁止写进上下文、账本或诊断。
- 默认不猜供应商、不回退停用的 DeepSeek。保留现有 Brain 的对话兼容和上下文预算；本轮不为统一接口重写整个工具循环。
- 实现 Agent 的 `gpt-6.2-sol` 与芙兰运行时模型分开配置。离线实现可完成；真实 API 调用走 A01。

## 6. 材料和内部作业

- F06 `SourceLedger`：按 subjectId/window/profile/kind 分口径，记录来源引用、事件版本、状态/隐私和原时间。入站、成功出站、生成失败、合成评测材料分别标记；后两者默认不进入普通互动学习集。
- F11 `loadDatasetInput(job)` 返回现有 P03 要求的 `{ records, options }`，外层快照目录保留完整 refs/版本对应，删除时将受影响快照标记失效，重建时从有效旧材料与新增材料重算。
- F09/F10 的业务端口是 `{preview, execute}`；预览返回带来源的变更，执行先复核源版本、作用域和删除状态。整理产物不得修改稳定人格或伪造已发生的交流。
- F12 使用既有 job 字段 `{jobId,kind,status,createdAt,updatedAt,attempts,result/error}`。**现有 lifecycle normalizeJob 会丢弃任意扩展字段**；作业参数以 jobId 为键存入单独 JobInputStore，不能把参数塞进未持久化字段或编码进 jobId。
- F12 注册 `memory-organize`、`topic-plan`、`learning-dataset` 处理器（名称在实现时可用兼容别名）；训练项返回 blocked/not-enabled。持久化先后顺序和重启缺输入的恢复策略必须测试。
- F13 复用 sleep/resumeMaintenance；模型可提出休息及受支持的自身事务，宿主落计划后才进入深睡。完成、失败或条件阻塞均可审计；可执行队列清空进入浅睡，不通过忙轮询保持深睡。
- 自主休息提案由 F13 经 F05 的 `purpose=internal-life` 实际生成，包含基于哪个 contextVersion、rest/continue、受支持作业及其来源版本；F12 校验/落计划后执行。它与 speak/wait/silence 的互动提案分开校验，不能仅预留一个外部回调便宣称芙兰会自行安排维护。
- 深睡不接受普通消息触发聊天模型。显式已承诺提醒保持原任务与投递契约，不得混入自主话题或因新睡眠机制丢失；它们到期的确定性处理不等于开启普通聊天。

## 7. 本地宿主与渠道插件

F17 拥有单一逻辑宿主：全局人格/情绪/生命周期/维护队列/互动状态，以及隔离的窗口近期脉络。可保留每窗口 AgentLoop 处理队列，但全局状态只由宿主协调，避免 QQ 活跃而 CLI 已宣布深睡的分裂。

宿主端口：

```text
submitInbound(channelSession, event) -> {accepted,eventId,status}
readStatus(ownerSession) -> 脱敏状态/作业计数/能力缺失
requestRest(ownerSession, intent) -> 已记录的计划或明确拒绝
runOwnerAction(ownerSession, action) -> 已注册操作结果或明确拒绝
registerChannel(registration) -> channelSession
claimOutbound(channelSession) -> 该会话获准的待投递消息
ackDelivery(channelSession, receipt) -> 幂等接受或冲突
close()
```

- 宿主另有仅进程内装配可用的媒体插件注册端口，接收可取消的 ingest/render 能力。未装插件时能力 unavailable；F18 支持从明确本机配置加载插件 factory，F23 交付该 factory，F24 只提交媒体引用和领取产物，不要求后继任务改宿主。RPC 不接收可执行代码。普通音频的 ASR 和输出 TTS 均由宿主按全局生命周期、版本及取消信号调度，不能由渠道绕过深睡控制。
- F18 以进程内 façade + 本机 loopback JSON 服务作为可逆工程实现。QQ 无须变成 MCP 服务器；它调用稳定接口即可。底层传输将来可换。
- 服务默认只绑定 loopback；渠道注册/读取/投递回执需本机凭据和明确能力范围，默认不开放局域网。服务发现与凭据放在忽略的运行位置；测试使用临时路径及随机可用端口。
- 只允许一个进程持有同一宿主写入所有权；第二实例附着到服务或明确拒绝。进程退出/锁遗留按可核实 PID 与版本处理，不能粗暴删除别人的锁。
- 插件登记 channel、可识别窗口、能力（文本/语音等）、连接状态及注销方法。无 QQ 时宿主仍运行；插件断开不关闭主体。
- claim/ack 支持消息租约与重复回执；未知投递保留 unknown，不凭租约到期自动重发。纯断开未发送与可能已经发送须区分。
- F19/F20/F21 不构造各自独立的权威模型/睡眠系统；测试可注入同一宿主客户端。兼容旧工厂的适配层可以保留，但正式入口必须使用新服务路径。
- owner-action 注册端口在 F17/F18 预留，缺处理器时明确拒绝；F25 通过装配注入资料管理处理器，无须重写宿主。普通渠道会话不能自授 owner 能力。

## 8. 文件责任

任务卡列明新文件和已有共享文件；下面锁住最易冲突的部分：

| 共享文件 | 唯一修改任务及顺序 |
|---|---|
| `agent-loop.js` | F13；其余模块用公开 API |
| `proactive-decision.js` | F08，保持旧调用兼容 |
| `maintenance/job-handler.js` | F12，保留 learning-dataset 兼容 |
| `role.js` | F15；人格文案目标不在其他卡偷偷更改 |
| `lib.js` / 库 `index.js` 的导出 | F17 串行接线；必要的 `scripts/check.mjs` 导出断言由集成负责人另行同步，产品节点禁止改门禁 |
| `runtime-config.js`、共享示例配置 | F18；F19–F21 只消费冻结接口 |
| `cli.js` | F19→F25 |
| `qq.js` / QQ 示例配置 | F20→F24 |
| `server.js` / `index.html` | F21→F25 |
| `core/local-service.js` / `examples/flandre/host.js` | F18→F25；F17 先提供可注入 owner-action 端口 |
| `media/pipeline.js` | F23 如有必要的兼容扩展 |
| `examples/flandre/test/flandre-autonomy-acceptance.test.mjs` | F22；F14/F24/F25 后继合入后由集成负责人复验，必要改测试时串行交回 F22 职责 |
| 本包索引、coverage、总纲、旧账本、能力矩阵 | 只有集成负责人回写；候选只交本卡回执 |

F14 以新增 emotion 模块交付；F15/F17 按既定端口接它，避免两边同时编辑 Role 或渠道。其他卡想改以上文件时先交出范围冲突证据，由负责人调整卡或安排后继增量。

全部任务同时遵守[代码与文档一致性规则](integration.md)：实现候选附文档影响清单，只有集成负责人可以在一致性复核后发布新基线；代码已复制、文档未对齐的状态不解除下游依赖。

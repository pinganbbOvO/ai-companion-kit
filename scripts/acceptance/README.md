# 统一验收 / 故障回放框架（T4 / S5）

离线、可复现地验证阶段 B 的 15 类场景 + 故障矩阵，阶段 C 的 QQ presence 边界，E 套件（E-01 T9 提醒查询/取消 + E-02 需确认工具 + E-03 工具超时 + E-04 未知工具拒绝），以及 D0/T7 的离线媒体成功/失败/低置信度桩与附件元数据契约（D-01/D-03/D-04/D-05）；并为后续 QQ owner（S1/T5）和真实 QQ 人工验收（T9）提供**同一套证据格式**。

- 只使用临时目录和合成输入；不读 `examples/flandre/data/`，不访问外网，不调用真实模型，不发真实 QQ 消息，不启动产品服务。
- 真实组件：`Brain`、`Role`、`Memory`、`AgentLoop`、`Inbox`、`ConversationWindow`、`Humanizer`、`examples/flandre/qq.js` 的公开 `handleBatch` / scope guard / task outcome / delivery 解析，以及 C 套件复用的 `createQQPresenceHost` 与 T3 的 `presence/*` 模块；D-01/D-03 复用 `packages/companion/src/media/pipeline.js` 与 `media/store.js`，D-04 复用 `media/pipeline.js`，D-05 复用 `media/pipeline.js` 的 `readAttachmentMetadata`，E-02 复用 `packages/companion/src/tools/registry.js` / `tools/confirmation.js`；只分别注入 `createOfflineAsrStub` / `createOfflineTtsStub` 与本地 fake tool。
- 只替换外部边界：模型 HTTP（`fetch`）、QQ 传输（`bot.send` / `setTyping`）、journal 落盘（内存 sink）；D-01/D-04 注入离线 ASR 桩，D-03 注入离线 TTS 桩作为适配器边界；D-05 是纯元数据契约，不注入 provider；E-02 只注册本地 fake tool，不接 phone/qzone/真实外部工具。不复制产品实现来制造“必过”测试。

## 运行

```text
node scripts/acceptance/run.mjs --offline                      # 只跑 B（默认）
node scripts/acceptance/run.mjs --offline --suite=C            # 只跑 C（显式）
node scripts/acceptance/run.mjs --offline --scenario=B-06
node scripts/acceptance/run.mjs --offline --scenario=C-04 --scenario=D-02 --json=.tmp/acc.json
node scripts/acceptance/run.mjs --offline --scenario=E-01      # T9 提醒查询/取消（R-07/R-08）
node scripts/acceptance/run.mjs --offline --suite=E            # 显式套件 E（E-01…E-04）
node scripts/acceptance/run.mjs --offline --list
```

**默认纳入规则（单一事实源 `registry.mjs` 的 `DEFAULT_SUITES`）：**

| 选择方式 | 运行内容 |
|---|---|
| `--offline`（不带动词） | 只跑 **B** 套件（18 项） |
| `--suite=C` | 只跑 C 套件（6 项）；B 不受影响 |
| `--suite=D` | 只跑 D 套件（5 项）；D-01/D-03/D-04/D-05 为离线桩/契约，D-02 仍 `not-covered`；套件整体仍退出 1 |
| `--suite=E` | 只跑 E 套件（4 项：E-01 T9 查询/取消 + E-02 需确认工具 + E-03 工具超时 + E-04 未知工具拒绝）；B/C/D 不受影响 |
| `--scenario=ID` | 只跑指定场景，与其套件无关（含 `E-01`…`E-04`） |
| `--suite` + `--scenario` | 取并集 |

E 套件是 T9 文字版与离线工具契约的补充场景，`--list` 标为 `explicit`，JSON 报告在 `bySuite.E` 单独计数。

- `--offline` 必填；缺少时 runner 拒绝运行（退出 2）。
- `--json` 写结构化报告；拒绝写入 `examples/flandre/data/` 和根 `data/`。
- `--list` 按套件列出场景，并标注 `default` / `explicit`。

退出码：

| 码 | 含义 |
|---|---|
| 0 | 所选场景全部通过（且无 not-covered） |
| 1 | 有场景失败，或有场景被标为 not-covered |
| 2 | 参数/框架错误（未知参数、未知套件/场景、harness 创建失败、JSON 写入失败） |

> 离线全绿**不等于** B 或 C 门槛通过。B 门槛还需要 `real-qq-checklist.md` 的真实 QQ 人工验收；离线桩不能当平台验收。

## 场景矩阵

### B 套件（默认运行）

| ID | 场景 | 关键验证 |
|---|---|---|
| B-01 | 普通问候 | 固定短答/模型路径符合现状；不误触工具；只发一次 |
| B-02 | 连续三条 | 同批保留、按序、只回一次 |
| B-03 | 对方去忙 | 不索取、不排程、短答或沉默 |
| B-04 | 用户纠正 | 修复轮带修复指令与真实历史 |
| B-05 | 记忆引用 | 只注入已保存事实，不跨人 |
| B-06 | 明确提醒创建→到期→发送 | `taskId` 贯穿创建/投递/台账，不口头成功 |
| B-07 | 模糊提醒 | 先澄清/拒绝，不猜时间与事项 |
| B-08 | 新消息 + 提醒同到 | 用户消息不被覆盖，提醒不丢 |
| B-09 | 重启恢复 + 落盘失败 | 不重复、不丢、保留 `dueAt/lateByMs`；写盘失败 fail-closed |
| B-10 | 工具失败 | 结构化错误，不伪造任务完成 |
| B-11 | 模型超时 | 可观察、提示冷却、不伪造回复 |
| B-12 | 断线/重连 | 状态可观察；同一 eventId 不重复消费 |
| B-13 | 部分发送/unknown | 已确认不重试；unknown 不自动重发 |
| B-14 | 群聊/非 owner 拒绝 | Brain/记忆/任务/发送 0 次；入口 + 批次双层守卫 |
| B-15 | 记忆删除/纠正 | 不复活、不跨人、journal 只记结果 |
| B-16 | 预算丢弃顺序 | L1 不丢；`recent→memory→situation`；诊断无正文 |
| B-17 | journal/投递分离 | 生成≠发送；失败/未知不写成 `sent` |
| B-18 | 配置/作用域守卫 | 缺 owner / 非法配置 fail-closed（**保持默认矩阵**） |

### C 套件（默认不纳入，显式选择）

| ID | 场景 | 关键验证 |
|---|---|---|
| C-03 | QQ presence 默认关闭 | `presenceQQ` 缺省即关；不建宿主/不写状态文件/不发消息/不写 presence journal；非法配置与多 owner 绑定 fail-closed |
| C-04 | 开启后投递 | intent 经真实 `Humanizer` → `bot.send`；`sent` 需可核对回执，`accepted` 只计额度不算送达；journal 区分 intent/delivery |
| C-06 | 重启后额度 | 同一 `data/presence-qq-state.json` 跨重启恢复日上限、冷却与已结算台账；新 intent 被 `daily-cap` 拦住 |
| C-07 | quietHours | 安静时段保留 intent 不发；走出安静时段后过期积压不补发 |
| C-08 | 过时 intent | 用户一开口即作废队列，更早的 intent 被 `stale-after-user-message` 拒绝 |
| C-09 | 失败/未知投递 | 只结算一次、不自动重试、不写成功台账 |

### D 套件（默认不纳入，显式选择；D-02 仍 `not-covered`）

| ID | 场景 | 说明 |
|---|---|---|
| D-01 | 离线 ASR 成功（离线 ASR 桩） | D0/T7 成功路径：`createOfflineAsrStub` + `ingestAudio` 暴露 `transcript`/`confidence`/`metadata`；无 `memory` port 时明确不写长期记忆（`memory-port-missing`），临时音频清理可审计。**只证明离线桩契约，不证明真实 ASR 能力** |
| D-02 | 语音转写失败（真实 ASR 边界） | D0/T7 媒体范围；真实 ASR 供应商未接入（U1），显式选择时返回 `not-covered`（退出 1），绝不伪装通过 |
| D-03 | 语音合成失败（离线 TTS 桩） | D0/T7 失败回退契约：`createOfflineTtsStub` 失败/超时 → 结构化错误、保留 `fallbackText`、`audioRef=null`、不落音频；**只证明离线桩契约，不证明真实 TTS 能力**。单独运行退出 0，`--suite=D` 仍因 D-02 退出 1 |
| D-04 | 低置信度 ASR（离线 ASR 桩） | D0/T7 记忆边界：低置信度 transcript 即使有 `memory` port 也不写长期记忆（`low-confidence-needs-confirmation`）；只有显式 `confirmed:true` 才写入。**只证明离线桩契约，不证明真实 ASR 能力** |
| D-05 | 附件元数据安全边界（离线契约） | D0/T7 附件边界：`readAttachmentMetadata` 对图片/文件返回 `supported:false`/`provider-required`（`image-input`/`file-input`，`requiresUserDecision:U2`），`capabilities.vision/contentParsing=false`，不回显内容；音频返回 `use-audio-pipeline`。**只证明元数据契约，不证明真实 vision/file 能力** |

> D-01/D-03/D-04 的管线分支在 `packages/companion/test/media-pipeline.test.mjs` 已有单元覆盖，D-05 的附件契约在 `packages/companion/test/media-contracts.test.mjs` 已有单元覆盖；本矩阵补的是**统一 runner 层的可观察证据**（D-01 的 transcript/metadata/不写记忆，D-03 的 `fallbackText`/无伪造 `audioRef`/临时媒体目录为空，D-04 的低置信度不写/确认后才写，D-05 的 provider-required/不解析内容），不是重复单测。

### E 套件（默认不纳入，显式选择；T9 查询/取消 + 工具确认/超时/未知工具）

| ID | 场景 | 关键验证 |
|---|---|---|
| E-01 | T9 提醒查询与取消（R-07/R-08）| 复用真实 `schedule_list`/`schedule_cancel` 策略（经 `qq.js` handleBatch 的 `executeTool` 分派）与真实 `AgentLoop`：R-07 先查再答，只本会话本人、按真实状态（`pending`/`active`）、不外泄他人 taskId；R-08 跨作用域 `not-found` + 精确 `taskId` 命中并落盘（`persisted=true`），他任务保持 `queued`；**取消后重启不复活且不投递**（把取消前的活动文件原样写回并把 dueAt 改成已过期，墓碑仍胜出、不触发、不发送） |
| E-02 | 需确认工具（离线 fake tool） | 公开 `ToolRegistry` + `createConfirmationBroker`：待确认调用 `confirmation-required` 且无副作用；明确拒绝后 `confirmation-denied` 且不自动重试；确认通过后至多执行一次，二次调用 `confirmation-consumed`；审计只留工具名/参数数量+sha256/结果码，不含正文/密钥。**只证明离线 fake tool 契约，不接 phone/qzone/U3。** |
| E-03 | 工具超时（离线 fake tool） | 公开 `ToolRegistry` + 可控短超时 + fake tool 的 abort 钩子：无副作用工具 `timeout`/`not-completed`/可重试；有副作用工具 `unknown`/`possibly-executed`/不可重试；不自动重试；审计只留参数数量+sha256/结果码。**只证明 registry 报告，不宣称超时后的真实撤销或副作用回滚。** |
| E-04 | 未知工具拒绝（离线 fake tool） | 未注册工具返回 `unknown-tool`，`not-started`、`retryable=false`、`risk=null`、`sideEffect=false`、参数摘要 `count=0/digest=unavailable`；已注册工具未被误执行；审计只留结果码。**runner E-04 映射执行计划 §9.3 E-01 未知工具（因 runner E-01 已被 T9 占用）；计划 §9.3 E-04 高风险工具仍未实现（需 U3）。** |

E-01 只替换模型 HTTP 与 QQ 传输/发送；任务创建、查询、取消、重启恢复全部走真实实现，目录是 harness 隔离临时目录。
E-02/E-03/E-04 只注册本地 fake tool，不接 phone/qzone/真实外部工具；它们验证确认门、超时报告与未知工具拒绝，不代表 E1–E3 真实工具能力（需 U3）。

> 编号映射：runner E-01=T9 提醒查询/取消（计划 §9.3 的 E-01 是未知工具，runner 不复用该 ID）；runner E-02=计划 §9.3 E-02 需确认工具；runner E-03=计划 §9.3 E-03 工具超时；runner E-04=计划 §9.3 E-01 未知工具（下一空闲 runner ID）。计划 §9.3 E-04 高风险工具仍需 U3 决策；计划 §9.3 E-05 审计脱敏由 E-02/E-03/E-04 的 `audit-*` 断言映射覆盖，不另造 E-05。该编号差异是既有约定，本轮未改执行计划文档。

#### T9 覆盖交叉索引（R-07 查询 / R-08 取消）

| 验证点 | 离线矩阵（本文件） | 单元/集成用例（真实策略） | 真实 QQ（人工，未执行） |
|---|---|---|---|
| 查询列表按真实状态、区分 active/history、不外泄他人 | E-01（`list-*` 步骤） | `task-admin-tools.test.mjs`、`qq-task-admin.test.mjs`（列表/状态诚实性） | T9 段B R-07（`runbooks/flandre-t9-acceptance.md`） |
| 取消精确 `taskId`、跨作用域中性 `not-found`、幂等 | E-01（`cross-scope-not-found`/`cancel-*`） | `task-admin-tools.test.mjs`（取消/作用域/幂等）、`qq-task-admin.test.mjs` | T9 段B R-08 |
| 取消落盘 `persisted` 证据、不存在凭内存谎称成功 | E-01（`cancel-persisted`） | `task-admin-tools.test.mjs`（落盘失败/跨适配器） | T9 留证 |
| 取消后重启不复活、不投递 | E-01（`restart-not-revived`/`restart-no-delivery`） | `agent-loop-lifecycle.test.mjs`、`qq-task-admin.test.mjs` | T9 段C 受控重启 |

**接线边界与所缺依赖（未真实验）：**
- 生产 `qq.js` 的 `loopFor` 已改为经 `createSessionAgentLoop` 把**可信会话 key** 传给 `AgentLoop`（`record.key` 由它派生，提醒管理 `isScopedReminder` 严格比对 `record.key`）。E-01 通过 harness `useSessionKey` 走同一工厂入口建主 loop，重启 `replaceLoop` 沿用同一 key、同一 `scheduled-<hash>.json` 路径——即**真实复用生产接线，不再手填 `loop.key`**。B/C 套件仍用默认 loop（key 为空），默认行为不变。
- 跨会话“每会话一个 loop / 一个 `scheduled-<hash>.json`”的**物理隔离**不在离线 runner 的单 loop 里；由生产 per-session 文件 + `task-admin-tools.test.mjs` 的 `isScopedReminder` 单元用例交叉覆盖，`qq-task-admin.test.mjs` 锁定入口接线。
- 历史空 key 台账：不读取、不迁移、不放宽隔离（旧活动记录仍会触发，但当前会话查不到、取消不到）；是否做一次性回填迁移留待决策。
- 真实 OneBot 连接、真实模型语义（模型是否真的“先查再答、不猜不批量”）只在 T9 真实 QQ 验收里证明；离线 E-01 证明的是**工具返回与台账是真实且正确的**，不是模型行为质量。

故障矩阵对应：**断线 B-12、超时 B-11、落盘失败 B-09、部分发送 B-13、重启 B-09/C-06**；B-10/B-17 覆盖工具与 journal/投递分离；C-09 覆盖 presence 侧失败结算；E-01 覆盖提醒查询/取消与取消后重启不复活（R-07/R-08），E-02 覆盖需确认工具的 pending/denied/approved 门与审计脱敏（仅离线 fake tool），E-03 覆盖工具超时的 not-completed/possibly-executed 报告（仅 registry 报告），E-04 覆盖未知工具拒绝/未执行/审计（仅离线 fake tool）；D-01 覆盖 ASR 成功路径的转写/元数据/不写记忆（仅离线桩），D-03 覆盖 TTS 失败/超时的文字回退（仅离线桩），D-04 覆盖低置信度不写记忆/确认后才写（仅离线桩），D-05 覆盖图片/文件 provider-required/不解析内容与音频交接（仅离线契约），D-02 仍是真实 ASR 的 `not-covered` 边界。

### 覆盖核对（15 类 + D/E）

| 目标能力 | 场景 ID | 覆盖结果 |
|---|---|---|
| 普通问候 / 连续三条 / 去忙 / 纠正 / 记忆引用 | B-01…B-05 | covered（默认） |
| 明确提醒 / 模糊提醒 / 新消息+提醒 / 重启恢复 / 工具失败 | B-06…B-10 | covered（默认） |
| 模型超时 / 断线重连 / 部分发送 / 群聊拒绝 / 记忆删除纠正 | B-11…B-15 | covered（默认） |
| 预算丢弃 / journal 投递分离 / 配置守卫 | B-16…B-18 | covered（默认；B-16 模块缺失时 not-covered） |
| 语音转写成功 | D-01 | covered（仅离线 ASR 桩） |
| 语音转写失败 | D-02 | not-covered（真实 ASR 需 U1） |
| 语音合成失败回退 | D-03 | covered（仅离线 TTS 桩） |
| 低置信度不写记忆 | D-04 | covered（仅离线 ASR 桩） |
| 图片/文件元数据安全边界 | D-05 | covered（仅离线契约；真实 vision/file 需 U2） |
| T9 提醒查询/取消 | E-01 | covered（显式） |
| 需确认工具 | E-02 | covered（仅离线 fake tool；phone/qzone 需 U3） |
| 工具超时 | E-03 | covered（仅 registry 报告；不宣称真实撤销） |
| 未知工具拒绝 | E-04 | covered（仅离线 fake tool；映射计划 §9.3 E-01） |
| 审计脱敏（计划 §9.3 E-05） | E-02/E-03/E-04 的 `audit-*` 断言 | covered（证据映射，不另造 E-05） |

B-01…B-15 与 `docs/flandre-execution-plan.md` §9.1 的 15 类场景逐项对应；B-16…B-18 是补充的预算/投递/守卫场景。D-01/D-03/D-04/D-05 只补离线 ASR/TTS/附件契约；D-02 保留 `not-covered` 是为了不把离线桩写成真实 ASR 能力，真实 ASR 仍需 U1。E-02/E-03/E-04 只补离线 fake tool 契约，不接 phone/qzone（U3）；计划 §9.3 E-04 高风险工具仍需 U3 决策，E-05 审计脱敏已由 E-02/E-03/E-04 的 `audit-*` 断言映射覆盖。`docs/runbooks/flandre-t9-acceptance.md` §2.1/§2.2 已对齐 runner 编号（含 §9.3 的 E-01 映射）与 `--json`/dry-run 口径，这项文档同步不再是待办；剩余门槛只在真实渠道：D-02 真实 ASR 需 U1、图片/文件需 U2、phone/qzone/高风险工具需 U3、T9 真实发送需 U5。

## 报告 schema（`--json`）

```json
{
  "schemaVersion": 2,
  "acceptanceVersion": 1,
  "mode": "offline",
  "selection": { "rule": "default:B", "suites": ["B"], "explicitSuites": false, "scenarios": [] },
  "totals": { "selected": 18, "passed": 18, "failed": 0, "notCovered": 0, "steps": 150, "failedSteps": 0 },
  "bySuite": {
    "B": { "selected": 18, "passed": 18, "failed": 0, "notCovered": 0, "steps": 150, "failedSteps": 0 },
    "C": { "selected": 0, "passed": 0, "failed": 0, "notCovered": 0, "steps": 0, "failedSteps": 0 },
    "D": { "selected": 0, "passed": 0, "failed": 0, "notCovered": 0, "steps": 0, "failedSteps": 0 },
    "E": { "selected": 0, "passed": 0, "failed": 0, "notCovered": 0, "steps": 0, "failedSteps": 0 }
  },
  "exitCode": 0,
  "scenarios": [
    {
      "id": "C-04", "suite": "C", "title": "…", "status": "passed", "ok": true,
      "durationMs": 10,
      "steps": [{ "name": "delivery-sent", "ok": true, "expected": "sent", "actual": "sent" }],
      "diagnostics": [],
      "artifacts": [
        { "kind": "journal", "value": { "counts": {}, "events": [] } },
        { "kind": "tasks", "value": [] },
        { "kind": "delivery", "value": { "attempts": 1, "confirmed": 1, "statusCounts": {}, "keys": [] } }
      ],
      "facts": { "modelRequests": 0, "brainCalls": 0, "sendAttempts": 1, "memoryTurns": 0, "tasks": 0 }
    }
  ],
  "notCovered": [],
  "realQqManualChecklist": { "path": "scripts/acceptance/real-qq-checklist.md", "items": 10, "executed": false }
}
```

**分套件计数**：`totals` 是选中场景的合计，`bySuite` 按 B、C、D、E 分别计数；未运行的套件 `selected=0`。
控制台也会逐套件打印一行。

报告只含计数、状态、`taskId`、`dueAt`、`lateByMs`、块名/原因等标量事实；**不含回复正文、聊天原文、记忆正文、工具原始结果或错误 message**。`safe.mjs` 还会截断长字符串、替换密钥/长数字/URL，并丢弃 `text/reply/content/message/prompt/body/raw/...` 键。

## Harness 接口（供 S1/T5 复用故障证据）

`scripts/acceptance/harness.mjs` 导出 §4.4 契约：

```js
export const ACCEPTANCE_VERSION = 1;
export function createHarness({
  now, seed, tempDir, brainReplies, sendBehavior, fetchImpl,
  brainTimeoutMs, ownerId, roleCard, maxInputChars, keepTemp,
}) // -> { loop, brain, bot, human, memory, journal, clock, cleanup, ... }

export async function runScenario(id, { harness, scenarioOptions })
// -> { id, suite, title, status, ok, steps, diagnostics, artifacts, facts }
```

`createHarness` 额外提供：

- `deliver(message)` / `deliverBatch(messages)`：走真实 `ConversationWindow` + `AgentLoop.followup` + QQ scope guard；`message` 形状为 `{ key, userId, name, isGroup, text, eventId? }`。
- `handleBatchDirect(entries)`：绕过窗口，直接测 `handleBatch` 第二层范围守卫/分段重排。
- `replaceLoop({ scheduledFile })` / `createLoop({ scheduledFile })`：关闭当前 loop 或另建 loop，用于 B-09。
- `waitFor(predicate, { timeoutMs, label })`：轮询任务/投递状态。
- `facts()` / `taskSummary()` / `deliverySummary()` / `journalSummary()`：只含标量的证据摘要。
- `qq`：按需 import 的 `examples/flandre/qq.js` 命名空间（C 套件用它构造真实 presence 宿主）。
- `model.reset(replies)` / `bot.reset(sendBehavior)` / `configure({ brainReplies, sendBehavior })`。

`brainReplies` 支持：

```js
'happy reply'                                  // 普通文本
{ text: '...', delayMs: 1200 }                 // 延迟响应
{ toolCalls: [{ name: 'schedule_create', args: { after_seconds: 1, title, prompt } }] }
{ hang: true, times: 2 }                       // 超时（保留 TimeoutError 语义）
{ network: true, times: 2 }                    // 断网（ECONNRESET，Brain 重试一次）
{ httpStatus: 500, body: 'offline error', times: 2 }
```

`sendBehavior` 支持 `{ mode: 'ok'|'accepted'|'fail'|'unknown'|'throw' }`、按调用顺序的数组（`[{ result }, { result }]`），或函数 `(ctx) => spec`。

### C 套件的搭法（不复制实现）

```js
import { createHarness, runScenario } from './scripts/acceptance/harness.mjs';

const harness = createHarness({ tempDir });
const qq = await harness.qq;
const { PresenceRuntime } = await import('./packages/companion/src/presence-runtime.js');
const { PresenceInteractionPolicy } = await import('./packages/companion/src/presence-interaction.js');

const host = qq.createQQPresenceHost({
  presenceQQ: { enabled: true, minGapMs: 0, quietHours: null, maxPerDay: 2 },
  ownerIds: ['owner-1'],
  dataDir: harness.dataDir,
  journal: { record: (event) => harness.journal.record(event) },
  now: clock.now,
  runtime: new PresenceRuntime({ clock: clock.now }),
  policy: new PresenceInteractionPolicy({ now: clock.now }),
  sendText: (text, meta) => harness.human.say(text, {
    setTyping: (on) => harness.bot.setTyping(meta.key, on),
    send: (part) => harness.bot.send(meta.key, part),
  }),
});
```

`createQQPresenceHost` 内部会自己构造 `PresenceStateStore` / `PresenceSession` / `createPresenceQQAdapter`；测试只注入时钟、runtime、policy、journal sink 与 `sendText`。`PresenceStateStore` 只在模拟「写坏状态文件」时才需要直接 import。

### 复用方式（S1 / T5）

```js
const harness = createHarness({ tempDir });      // 必须使用临时目录
try {
  const result = await runScenario('B-06', { harness });
  // result.facts / result.artifacts 可直接挂到 T5 的交接证据
} finally {
  await harness.cleanup();
}
```

新增场景：在 `scripts/acceptance/scenarios.mjs`（B）或 `c-scenarios.mjs`（C）用 `defineScenario({ id, suite, title, run })` 注册；`run` 只通过 harness 的公开组件和 `c.check/c.require/c.artifact` 记录标量事实。不要在产品入口里加测试专用分支。

## 真实 QQ 人工验收（单列）

- 清单：`real-qq-checklist.md`（R-01…R-12，报告里按 10 项计）。
- 步骤生成：`node scripts/acceptance/real-qq-checklist.mjs --dry-run`；要留证再加 `--json=<临时路径>`（拒绝写 `examples/flandre/data/` 与根 `data/`）。
- 已修：`--json` 缺少输出路径时退出 `2`，避免"以为留证了其实没生成"。
- 截至目前**只跑过 dry-run**，没有任何真实发送；真实发送仍需 U5 最小授权（对象/内容/条数/时间窗/停手）。

生成器**只打印**步骤，绝不执行：不读取本地 owner 配置（`qq.config.local.json` / `config.local.json` / `data/`），不连接 OneBot，不发消息，不调用模型，不访问网络。退出码 `0`=生成成功、`2`=参数错误（含缺 `--json` 路径）。真实收发授权由人（Codex/用户）最后单独处理。

**记录口径**：统一使用合成输入（`S-xx`）与脱敏摘要（长度/状态/计数/时间/差异描述），**不保存真实原话或私密正文**。需要复现时用同一 `S-xx` 重放。

## 测试

```text
node --test scripts/acceptance/matrix.test.mjs       # 18 项：默认规则、B/C/D 分别计数、dry-run 生成器
node --test scripts/acceptance/acceptance.test.mjs   # 7 项：CLI 契约、退出码、报告脱敏
node --test scripts/acceptance/t9-reminder.test.mjs  # 8 项：E-01…E-04 + 默认 18 项不漂移
node scripts/acceptance/run.mjs --offline            # B 默认矩阵
node scripts/acceptance/run.mjs --offline --suite=C  # C 显式矩阵
node scripts/acceptance/run.mjs --offline --scenario=D-01  # D0/T7 离线 ASR 成功桩
node scripts/acceptance/run.mjs --offline --scenario=D-03  # D0/T7 离线 TTS 失败回退桩
node scripts/acceptance/run.mjs --offline --scenario=D-04  # D0/T7 低置信度不写记忆
node scripts/acceptance/run.mjs --offline --scenario=D-05  # D0/T7 附件元数据安全边界
node scripts/acceptance/run.mjs --offline --scenario=E-01  # E-01 T9 查询/取消
node scripts/acceptance/run.mjs --offline --scenario=E-02  # E-02 需确认工具（fake tool）
node scripts/acceptance/run.mjs --offline --scenario=E-03  # E-03 工具超时（fake tool）
node scripts/acceptance/run.mjs --offline --scenario=E-04  # E-04 未知工具拒绝（fake tool）
```

## 已知缺口

- `D-01` 只证明离线 ASR 桩的成功路径（转写/置信度/元数据/无 memory port 不写记忆）；真实 ASR 供应商、真实音频收发仍未接入（U1）。
- `D-02` 语音转写失败：真实 ASR 供应商未接入（U1），显式 `not-covered`；不把离线桩称真实语音能力。
- `D-03` 只证明离线 TTS 桩的失败/超时文字回退契约；真实 TTS 供应商、真实音频收发仍未接入（U1）。
- `D-04` 只证明离线 ASR 桩的低置信度记忆边界（未确认不写、`confirmed:true` 才写）；真实 ASR 供应商仍未接入（U1）。
- `D-05` 只证明附件元数据安全边界（图片/文件 `provider-required`、不解析内容；音频交接音频管线）；真实 vision/file provider 仍需 U2。
- B-16 依赖 T1 的 `packages/companion/src/context-budget.js`；模块缺失时该场景返回 `not-covered`（退出 1），不会伪装通过。
- C 套件只覆盖 presence 的逻辑边界（默认关闭、投递/回执、额度、安静时段、过时 intent、失败结算）；不覆盖真实 OneBot 连接、真实模型主动性质量、own-life。
- E 套件覆盖 E-01 T9 查询/取消、E-02 需确认工具、E-03 工具超时、E-04 未知工具拒绝（均离线 fake tool）的契约事实；E-03 只报 registry 结果，不宣称超时后的真实撤销；不覆盖真实模型语义质量、phone/qzone/真实外部工具（需 U3）。计划 §9.3 E-05 审计脱敏由 E-02/E-03/E-04 的 `audit-*` 断言映射，不另造 E-05。
- 计划 §9.3 E-04 高风险工具默认拒绝尚未进入 runner；需 U3 决策后再做，不伪造高风险能力。
- 不评价人格/文案质量；不覆盖真实 ASR/TTS/vision（D-01/D-03/D-04/D-05 只是离线桩/契约）、图片/文件理解、phone/qzone。
- 真实模型、真实 QQ、网络均被拒绝（非 `http://offline.invalid/` 的 fetch 会抛 `OFFLINE_FETCH_BLOCKED`）。
- 共享工作区中其他 owner 正在编辑产品源码时，场景可能因源码瞬时半成品而失败；这属于真实失败证据，不用改产品源码来“修绿”。

## 敏感数据

- 场景输入全部合成；角色卡写入临时目录；Memory 使用临时 `data/`；presence 状态文件写入临时目录。
- 产品入口的 console 输出（可能含正文片段）在场景执行期间被静默，只记录 `productLogs` 条数。
- 报告只保留标量与状态；不写真实消息、记忆正文、账号、密钥、URL。

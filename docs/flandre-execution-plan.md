# 芙兰执行计划：A/B/C 收敛与并行实施

> **现行性说明（2026-11-27）**：本计划按旧阶段 A–E 和 B 门拆分，是历史执行底稿，不构成当前完整产品路线图。总目标与当前优先级见[芙兰项目总纲](flandre-product-charter.md)。真实平台、凭据、费用、设备和部署门槛仍有效；旧的 C09 own-life/B 门顺序不得阻止总纲下已获授权的内部自主生活离线任务。派发前核对实际队列和当前工作树，不沿用本文的旧计数作为今天证据。

> 状态：**已实施并完成最终统一 QA（2026-11-17）**。本文件最初是规划；S1–S8 已实施，S6 仅完成隔离浏览器基本验收；最终证据见 `docs/reports/flandre-final-qa-2026-11-17.md`。**初始审计基线保留为历史值，不再当作当前状态。**
> S1–S7 已完成各自范围的产品代码、测试或验收框架；S8/T8a 负责文档与扫描脚本。本轮文档收尾未修改产品代码；未启动生产服务、未发送 QQ 消息、未调用真实模型、未读取私密记忆/日志正文、未暂存/提交 Git。
> 目标：记录可派发的 WBS、文件所有权、接口契约、验收条件、依赖图和 checkpoint 规则；当前状态以最终 QA 与实现验收记录为准。
> 适用约束：可见 host 后端；禁止 headless/API 回退；不开启 team；群聊永久关闭；owner 私聊、现有人格与记忆隐私边界不变；不更换提供商/模型/凭据。
> `AGENTS.md`：根目录已存在；无用户明确要求不 `git add/commit/push`，不动 `data/` 与真实配置。

---

## 0. 结论先行

- **已执行 8 个独立 DSH 实施会话**；先并行推进独立模块，再分波集成；真实 QQ 验收待指定对象与测试内容授权。
- 共享文件 `examples/flandre/qq.js`、`examples/flandre/server.js`、`packages/companion/src/brain.js` 各自**只有一个最终所有者**；其他任务只交付新模块/测试，不直接改这些文件。
- 先做**深模块**（context/memory budget、presence persistence、acceptance/fault harness、D/E 契约），再由各自 owner 集成到入口。
- 新能力默认关闭；**B 可靠性门槛未过之前，C 的 QQ presence 不启用，D/E 只做 reviewable 桩，不称上线能力。**
- 阶段 A 的开放决策已收敛到 `docs/flandre-decisions.md`；真正需要用户输入的只有 U1–U5（供应商/硬件/费用/外部授权/真实 QQ 验收），不阻塞 T1–T8。
- 本计划不提供工期估算；只给依赖顺序和并行波次。没有 WBS 工时样本，任何“人日”都会是编造。

### 0.1 调度状态（2026-11-17）

| 波次 | 会话/任务 | 状态 |
|---|---|---|
| W1 | S3/T1 Context/Memory Budget | **32/32**；S3 续派 M0/M6/M7 **完成**（memory 120/120、core 443/443、flandre 266/266；最终 QA check 195/0/18warn） |
| W1 | S4/T3 Presence 持久化 | **44/44**；presence 101；停机时长不算 active |
| W1 | S7/T7 D/E 契约 | **71/71**；仅离线接口/桩 |
| W1 | S5/T4 验收/故障框架 | **B 18/150 steps + C 6/87 steps = 24/237 steps**；默认只跑 B，D 显式 `not-covered` |
| W1 | S8/T8 文档治理 | **完成**（含 T8a 扫描修复） |
| W2 | S2/T2 Brain/Context | **最终 19 项（相关 74）**；稳定人格 JSON 转义计量 + 所有工具轮 fetch 硬上限已闭环 |
| W2 | S6/T6 Web/Presence | **基本浏览器验收完成**：`127.0.0.1:8791` 假模型 + 临时合成数据，中文页面/合成消息预览/关闭持久/重开传感器连接；**未做真实 QQ/模型/浏览器重启/长时** |
| W3 | S1/T5 核心 QQ | **新增 36 通过，flandre 266**；QQ presence 默认关闭且只 owner；无真实平台验收 |
| W4 | T9 真实 QQ 验收 | 未开展；需指定接收对象/测试内容授权；0 平台验收不等于可用率 0 |
| QA | S5 最终统一 QA | **6 组 749/749；runner 24/237；check 195/0/18warn**；详见 `docs/reports/flandre-final-qa-2026-11-17.md` |
| 条件 | T10/C09 own-life | 未派发；条件暂缓（需 B/C 门槛 + U7） |

**注意**：8 个会话是分波总计，不是 8 个同时并发。上表“完成”只表示对应模块/测试通过；**S6 只完成隔离浏览器基本验收，不等于真实 QQ/真实模型/长时上线验收**；D/E 只有契约桩，C09 条件暂缓。

---

## 1. 基线与问题映射

### 1.1 初始审计基线（实施前的历史值）

- 阶段 B：实现 28/29、自动化 27.5/29、本次真实验收覆盖 0/31（未开展）。
- B–E 已定义能力清单：实现 33.5/44、自动化 33/44、本次真实验收覆盖 0/49（未开展）；不是全路线 A–E 完成率。
- 初始审计基线（历史）：`node --test` 489/489、`node scripts/check.mjs` 139 通过/0 失败；仅作历史值，不代表当前。
- 最终统一 QA（当前）：6 组互不重叠测试 **749/749**；B/C runner **B 18/150 steps + C 6/87 steps = 24/237 steps**；`check.mjs` **195/0/18warn**；`git diff --check` 0。详见 `docs/reports/flandre-final-qa-2026-11-17.md`。
- 关键共享文件：`examples/flandre/qq.js`（约 2731 行）、`examples/flandre/server.js`（约 765 行）、`packages/companion/src/brain.js`（约 553 行）、`packages/companion/src/memory.js`（约 1290 行）、`packages/companion/src/agent-loop.js`（约 1090 行）。

### 1.2 审计问题 → 责任区

| 审计问题 | 责任区 | 任务 |
|---|---|---|
| B19 记忆 prompt 预算/丢弃顺序/M-5 | 记忆 budget 深模块 | T1 + T2 |
| B29 统一场景评测矩阵 | 验收框架 | T4 |
| B30/B31 真实 QQ 验收/故障注入 | 验收 + 核心入口 | T4 + T5 + T9 |
| C05 presence 未接 QQ | presence 深模块 + 核心入口 | T3 + T5 |
| C06 presence 不持久化 | presence 深模块 + Web 入口 | T3 + T6 |
| C08 回访状态跨重启 | presence/回访持久化 | T3 + T5 |
| C09 own-life 未接 | 决策暂缓（U7） | T10（条件任务，不进入首轮） |
| A1–A8 决策未闭环 | 决策记录 + 文档治理 | 本文件 + `flandre-decisions.md` + T8 |
| B32 产品决策混入验收分母 | 决策记录 | `flandre-decisions.md`；验收分母已移除 |
| 文档冲突/过时 | 文档治理 | T8 |
| D/E 未启动、图片/文件未量化 | D/E 契约与桩 | T7 |
| 共享文件并行冲突 | 文件所有权 | §3、§4 |

---

## 2. 设计原则

1. **单文件单 owner**：同一共享文件只允许一个最终所有者；其他任务通过新模块接口交付，不直接编辑。
2. **深模块优先**：预算、持久化、验收、权限、媒体契约都先做成可单测的纯模块，再接入口。
3. **默认关闭/可回退**：C/D/E 能力默认关闭；所有新行为有 feature flag 或显式注入；失败回退到现有路径。
4. **事实与模型分离**：工具结果、投递回执、记忆变化是宿主事实；模型文本不构成事实。
5. **B 可靠性门槛**：未通过 B 的验收/故障门槛，不启用 C 的 QQ 主动消息，不把 D/E 桩接入生产。
6. **无外部副作用**：T1–T8 的测试全部离线；不访问真实 QQ/模型/外部服务；不读写 `data/`。
7. **不扩大产品面**：不新增群聊、不换模型/提供商/凭据、不新增付费服务；需要用户输入的事项见 decisions 文档 U1–U5（U6/U7 为可选产品选择，不阻塞）。
8. **可审查交付**：每个任务输出“改了什么、接口是什么、怎么验、怎么回退、已知缺口”，而不是只给代码。

---

## 3. 责任区与文件所有权

### 3.1 会话与所有权矩阵

| 会话 | 任务 | 最终拥有（可写） | 只读参考 | 明确禁止编辑 |
|---|---|---|---|---|
| **S1** | T5 核心 QQ 集成 | `examples/flandre/qq.js`、`examples/flandre/qq.config.example.json`、现有 `examples/flandre/test/qq-*.test.mjs`；新增 `qq-presence-wiring.test.mjs`、`qq-context-budget-wiring.test.mjs`、`followup-restart.test.mjs`；如需 C08 最小快照，新增 `packages/companion/src/followup-state.js`（归 S1） | `brain.js`、`server.js`、`agent-loop.js`、新模块 | `brain.js`、`server.js`、`memory.js`、`role.js`、`agent-loop.js`、lead 文档 |
| **S2** | T2 Brain/Context 集成 | `packages/companion/src/brain.js`、`packages/companion/src/role.js`（仅必要）、`packages/companion/test/brain-tools.test.mjs`、`persona-core-integration.test.mjs`；新增 `brain-context-budget.test.mjs` | T1 模块、memory.js、qq.js | `qq.js`、`server.js`、`memory.js`、`agent-loop.js`、lead 文档 |
| **S3** | T1 + 续派 M0/M6/M7 | 新增 `packages/companion/src/context-budget.js`、`packages/companion/src/memory/prompt-budget.js`、`context-budget.test.mjs`、`memory-prompt-budget.test.mjs`；**续派独占** `packages/companion/src/memory.js`、`packages/companion/src/memory/**` 及 M0/M6/M7 新测试 | `brain.js`、`role.js`、现有测试 | 除上述 memory 范围外的共享入口；`qq.js`/`server.js`/`brain.js`/`role.js` |
| **S4** | T3 Presence 持久化模块 | 新增 `packages/companion/src/presence/persistence.js`、`session.js`、`qq-adapter.js`、`presence-persistence.test.mjs`、`presence-session.test.mjs`、`presence-qq-adapter.test.mjs` | `presence*.js`、`server.js`、`qq.js` | `server.js`、`qq.js`、现有 `presence*.js`；只新增文件和测试 |
| **S5** | T4 验收/故障框架 | 新增 `scripts/acceptance/**`、新增测试 | 所有源码、现有测试 | 产品源码；现有测试文件（只新增） |
| **S6** | T6 Web/Presence 集成 | `examples/flandre/server.js`、`examples/flandre/index.html`、`examples/flandre/config.example.json`、现有 presence/server 测试 | T3 模块、qq.js | `qq.js`、`brain.js`、`memory.js`、lead 文档 |
| **S7** | T7 D/E 契约与桩 | 新增 `packages/companion/src/media/**`、`packages/companion/src/tools/**`、`media-contracts.test.mjs`、`media-pipeline.test.mjs`、`tool-registry.test.mjs`、`tool-confirmation.test.mjs` | qq.js/server.js、目标文档 | 所有现有产品文件；只新增文件和测试 |
| **S8** | T8 文档治理 | `docs/flandre-target-design.md`、`docs/flandre-project-plan.md`、`docs/flandre-presence.md`、`docs/flandre-task-admin.md`、`docs/flandre-memory-contract.md`、`README.md`、`docs/reports/flandre-implementation-acceptance-2026-11-17.md` | 审计报告、decisions、execution plan | 代码、`docs/flandre-execution-plan.md`、`docs/flandre-decisions.md`、审计报告（lead 独占） |
| **Lead/T8a** | 扫描修复 + persona 状态段 | `scripts/check.mjs`、新增 `scripts/check-patterns.mjs`、`scripts/check-patterns.test.mjs`；`docs/flandre-persona-core.md` 仅“记忆纠正现状”状态段 | 现有文档/代码 | 其他产品源码；人格内容不改；不改扫描排除项来掩盖问题 |
| **Lead** | 规划/决策/审计勘误 | `docs/flandre-execution-plan.md`、`docs/flandre-decisions.md`、审计报告勘误 | 全部 | 产品代码（本阶段） |

### 3.2 共享文件规则

- `qq.js`：只有 S1 能写；S4 提供 `presence/qq-adapter.js`，S5 提供验收框架，S1 负责接线。
- `server.js`：只有 S6 能写；S4 提供 `presence/session.js`，S6 负责接线。
- `brain.js`：只有 S2 能写；S3 提供 `context-budget.js`/`prompt-budget.js`，S2 负责接线。
- `memory.js` / `src/memory/**`：只有 **S3（续派 M0/M6/M7）** 能写；T1 只读 API，T2 不改 memory.js。其他会话不得并行改；若需超出该范围，先回到 lead 重新分配。
- `scripts/check.mjs` / `scripts/check-patterns.mjs` / `scripts/check-patterns.test.mjs`：只有 **Lead/T8a** 能写；不增加扫描排除项来掩盖真实命中。
- `role.js`：只有 S2 能写，且只在“必须提供结构化块/预算接缝”时改；优先不改，用 `Role.build` 作为 `measure` 回调。
- `agent-loop.js`：本阶段**不分配写入者**；T4 只读/测试，T5 不改；若故障注入发现缺陷，由 lead 另开单 owner 修复任务。
- 现有测试文件：只有其对应 owner 能改；其他任务**新增**测试文件，避免并行冲突。

### 3.3 测试文件归属（防碰撞）

| 会话 | 新增测试文件（唯一 owner） |
|---|---|
| S3/T1 | `packages/companion/test/context-budget.test.mjs`、`packages/companion/test/memory-prompt-budget.test.mjs` |
| S3/M0-M7 | M0/M6/M7 新测试由 S3 自定（不得与上表重名；独占 `memory.js`/`src/memory/**`） |
| S4/T3 | `packages/companion/test/presence-persistence.test.mjs`、`presence-session.test.mjs`、`presence-qq-adapter.test.mjs` |
| S5/T4 | `scripts/acceptance/**`（含 `acceptance.test.mjs`、`real-qq-checklist.mjs`） |
| S7/T7 | `packages/companion/test/media-contracts.test.mjs`、`media-pipeline.test.mjs`、`tool-registry.test.mjs`、`tool-confirmation.test.mjs` |
| S2/T2 | `packages/companion/test/brain-context-budget.test.mjs` |
| S6/T6 | Web presence 集成新测试（文件名由 S6 自定，不得与上表重名） |
| S1/T5 | `examples/flandre/test/qq-presence-wiring.test.mjs`、`qq-context-budget-wiring.test.mjs`、`followup-restart.test.mjs` |
| Lead/T8a | `scripts/check-patterns.test.mjs`（合成文本，不含真实密钥/账号） |

**规则**：上表之外的新测试可以新增，但必须避开同名文件；现有测试只由对应 owner 改。

---

## 4. 共享接口契约（先定接口，再并行）

> 以下签名是实施契约；实现者可加字段，但不能删除/改名。所有模块不得 import `qq.js`/`server.js`，不得发网络请求，不得读 `data/`。

### 4.1 Context Budget（T1）

文件：`packages/companion/src/context-budget.js`

```js
export const CONTEXT_BUDGET_VERSION = 1;
export const DEFAULT_DROP_ORDER = Object.freeze(['recent', 'memory', 'situation']);

/**
 * 纯预算规划：不拼接标签、不读 Role、不发网络。
 * measure 由调用方提供（通常是 role.build(ctx).length），必须确定性、无副作用。
 * trim 可选；没有 trim 的 part 超预算时整块丢弃。
 *
 * @param {{
 *   measure: (parts: {situation:string, memory:string, recent:string}) => number,
 *   parts: {situation:string, memory:string, recent:string},
 *   maxChars: number,
 *   dropOrder?: string[],
 *   trim?: Partial<Record<'situation'|'memory'|'recent', (text:string, maxChars:number)=>string>>,
 *   minChars?: Partial<Record<'situation'|'memory'|'recent', number>>
 * }} input
 * @returns {{
 *   parts: {situation:string, memory:string, recent:string},
 *   charsUsed: number,
 *   dropped: Array<{part:string, reason:'over-budget'|'trimmed', before:number, after:number}>,
 *   diagnostics: Array<{code:string, part?:string, detail?:string}>
 * }}
 */
export function planContextBudget(input) {}
```

硬约束：

- 不修改入参；同输入同输出；`charsUsed` 必须等于最后一次 `measure` 的结果。
- 不得把 `recent`/`memory` 放到 stable/persona 之前；只做“减量”，不改变块顺序。
- 丢弃顺序默认 `recent → memory → situation`；`situation` 最后才动。
- 超预算时返回 `dropped`，不得静默截断。

### 4.2 Memory Block Budget（T1）

文件：`packages/companion/src/memory/prompt-budget.js`

```js
export const MEMORY_BUDGET_VERSION = 1;

/**
 * 只做“记录 → 文本”的预算；隐私/状态过滤由调用方先做。
 * @param {Array<{id?:string, kind?:string, text:string, confidence?:number}>} records
 * @param {{
 *   maxChars?: number,       // 默认 5000，沿用 memory slot
 *   maxRecords?: number,     // 默认 36（沿用 12+12+8+4 的渲染上限）
 *   kindOrder?: string[],    // 默认 trait/fact/topic/pending
 *   minConfidence?: number,  // 默认 0；只过滤，不改写
 *   render?: (record:any) => string
 * }} options
 * @returns {{
 *   text: string,
 *   included: string[],
 *   omitted: Array<{id?:string, kind?:string, reason:'budget'|'confidence'|'kind'}>,
 *   charsUsed: number,
 *   diagnostics: Array<{code:string, detail?:string}>
 * }}
 */
export function budgetMemoryBlock(records, options = {}) {}
```

硬约束：

- 不读写文件、不调用 Memory 的写方法；只接收记录数组。
- `omitted` 不含正文；`diagnostics` 不含用户原文/ID 以外敏感信息。
- 不改变现有 `Memory.renderPerson` 的默认行为；T2 只在超预算/显式启用时使用。

### 4.3 Presence Persistence / Session / QQ Adapter（T3）

文件：`packages/companion/src/presence/persistence.js`

```js
export const PRESENCE_STATE_VERSION = 1;
export class PresenceStateStore {
  constructor({ file, now = () => Date.now(), maxAgeMs = 7 * 24 * 60 * 60 * 1000 })
  load(): { ok: boolean, state: object|null, diagnostics: Array<{code:string, detail?:string}> }
  save(state: object): { ok: boolean, persisted: boolean, error?: string }
  clear(): { ok: boolean }
}
```

文件：`packages/companion/src/presence/session.js`

```js
export function createPresenceSession({ runtime, policy, store, now = () => Date.now() })
  // -> {
  //   observe(signal), settle({at}={}), snapshot(), restore(), close(),
  //   state, stats
  // }
```

文件：`packages/companion/src/presence/qq-adapter.js`

```js
export function createPresenceQQAdapter({
  session, sendText, journal, now = () => Date.now(),
  minGapMs = 15 * 60 * 1000, quietHours = null, maxPerDay = 2,
}) // -> { tick(at), onIntent(intent), flush(), enabled }
```

硬约束：

- 状态只允许：`version/state/updatedAt/sessionStartedAt/activeMs/cooldowns/deliveredIds`；**不存 text、窗口标题、应用名、URL、账号、转写**。
- **按入口分文件**：Web 用 `data/presence-web-state.json`，QQ 用 `data/presence-qq-state.json`；不得共享同一文件。
- 原子写：临时文件 + rename；损坏/超限 fail-closed，不猜测。
- 不装定时器、不发网络、不 import `qq.js`；`sendText` 由 S1 注入，必须走 Humanizer/OneBot。
- 默认 `enabled=false`；S1 在 B 门槛通过后才可打开 `presenceQQ.enabled`。

### 4.4 Acceptance / Fault Harness（T4）

文件：`scripts/acceptance/harness.mjs`

```js
export const ACCEPTANCE_VERSION = 1;
export function createHarness({
  now, seed, tempDir, brainReplies, sendBehavior, fetchImpl
}) // -> { loop, brain, bot, human, memory, journal, clock, cleanup }

export async function runScenario(id, { harness, scenarioOptions })
  // -> { id, ok, steps, diagnostics, artifacts }
```

文件：`scripts/acceptance/run.mjs`

```text
node scripts/acceptance/run.mjs --offline [--scenario=<id>] [--json=<file>] [--list]
```

硬约束：

- 不访问外网；`fetchImpl` 默认拒绝外部 URL；不调用真实模型；不发真实 QQ 消息。
- 只使用临时目录；不读 `examples/flandre/data/`。
- 每个 step 必须记录：输入、可见回复、工具调用、任务状态、记忆变化、实际投递、期望/实际差异。
- 退出码：0=全部通过；1=场景失败；2=框架/参数错误。真实 QQ 验收不在这个 runner 里。

### 4.5 Media Contracts（T7，D0）

文件：`packages/companion/src/media/contracts.js`

```js
export const MEDIA_CONTRACT_VERSION = 1;
export const AUDIO_INPUT_SCHEMA = Object.freeze({ /* kind, mime, size, durationMs, ref */ });
export const TRANSCRIPT_SCHEMA = Object.freeze({ /* text, confidence, language, provider */ });
export const TTS_REQUEST_SCHEMA = Object.freeze({ /* text, voice, format */ });
export const MEDIA_ARTIFACT_SCHEMA = Object.freeze({ /* ref, kind, mime, bytes, sha256 */ });
```

文件：`packages/companion/src/media/offline-stub.js`

```js
export function createOfflineAsrStub({ transcripts = [] }) // -> { transcribe(input) }
export function createOfflineTtsStub({ audioRef = 'stub://audio' }) // -> { synthesize(req) }
```

文件：`packages/companion/src/media/pipeline.js`

```js
export function ingestAudio({ asr, store, input })
  // -> { ok, transcript, metadata, error?: {code, message} }
export function renderVoice({ tts, humanizer, text })
  // -> { ok, fallbackText, audioRef, error?: {code, message} }
export function readAttachmentMetadata(input)
  // -> { kind, mime, size, supported:false, reason:'provider-required' }
```

硬约束：

- 不 import 真实供应商 SDK；不发网络；不写真实音频到仓库。
- 图片/文件默认 `supported:false`，返回 `provider-required`；不得假装理解内容。
- TTS 失败必须保留 `fallbackText`；低置信度转写不得直接写长期记忆。

### 4.6 Tool Registry / Confirmation / Audit（T7，E0）

文件：`packages/companion/src/tools/registry.js`

```js
export const TOOL_RISK = Object.freeze({
  READ_ONLY: 'read-only',
  REVERSIBLE: 'reversible',
  CONFIRM: 'confirm',
  HIGH_RISK: 'high-risk',
});

export class ToolRegistry {
  register(tool)
  list()
  async execute(name, args, ctx)
  // -> { ok, result?, error?: {code,message}, audit }
}
```

Tool descriptor：

```js
{
  name, schema, risk,
  requiresConfirmation: boolean,
  timeoutMs: number,
  sideEffect: boolean,
  allowedInScheduled: boolean,
  execute: async (args, ctx) => result
}
```

文件：`packages/companion/src/tools/confirmation.js`

```js
export function createConfirmationBroker({ now, ttlMs = 5 * 60 * 1000 })
  // -> { request(intent), resolve(id, decision), pending() }
```

硬约束：

- 未知工具拒绝；高风险默认拒绝；拒绝后不得重试同一动作。
- 超时/异常结构化返回；审计只记工具名、参数摘要、结果码，不记密钥/正文。
- E0 只注册只读/可逆桩；不接 phone/qzone，不做真实外部副作用。

### 4.7 入口集成钩子（S1/S2/S6）

- S1（QQ）：
  - 新配置 `presenceQQ`（默认 `{enabled:false, minGapMs:900000, quietHours:[23,7]}`），不改变现有 `presence` 键。
  - 使用 `createPresenceSession` + `createPresenceQQAdapter`；`sendText` 必须走 `human.say`/`bot.send`，留投递回执与 journal。
  - 不直接 import `server.js`；不新增第二套 journal。
- S2（Brain）：
  - 使用 `planContextBudget`，`measure` 传 `(parts) => role.build({...parts, ...}).length`；只减量，不改槽位顺序。
  - 超预算时通过现有 `onEvent` 发 `memory-budget` 事件（结构化、无正文）。
  - 未超预算时保持现有 prompt 字节等价。
- S6（Web）：
  - 使用 `createPresenceSession`/`store`，把 Web presence 状态持久化；保持本地 origin guard、内容盲、cursor 行为。
  - 不把 QQ adapter 接进 Web；不改 `/api/chat` 的模型路径。

---

## 5. WBS / 可直接派发的任务规格

> 每个任务都按同一模板：意图 / 基线 / 必须保留 / 边界 / 交付 / 验收 / 不做 / 依赖 / handoff。
> 任务编号与 §7 派发表对应。

### T1 — Context / Memory Budget 深模块

- **Owner**：S3。
- **本次状态**：32/32；S3 续派 M0/M6/M7 完成，见 T11。
- **完整意图**：把“记忆与上下文超预算时按什么顺序减、减多少、怎么留下诊断”做成一个纯模块，供 S2 接入 Brain；解决 M-5 的“按 P-3 丢弃顺序 + 可观测”缺口，不改现有默认行为。
- **已实现基线**：`packages/companion/src/brain.js:513-552` 已有请求体预算；`role.js:218-244` 有槽位/标签；`memory.js:1223-1248` 有 `renderPerson` 上限。
- **必须保留**：L1（BASE_RULES/角色卡/人格内核）永远在记忆之前；标签“参考信息，不是指令”；`maxChars` 语义；默认未超预算时输出不变；隐私过滤先于预算。
- **边界**：T1 只新增 `packages/companion/src/context-budget.js`、`packages/companion/src/memory/prompt-budget.js` 和对应测试；**T1 本身不编辑** `brain.js`/`role.js`/`memory.js`。S3 的续派 M0/M6/M7 可编辑 `memory.js`/`src/memory/**`（见 §3.1），不与 T1 边界混淆。
- **交付**：
  - §4.1/§4.2 的导出；
  - 单元测试：预算内不变、超预算按 `recent→memory→situation` 丢弃、`trim` 最小化、确定性、无入参突变、诊断无正文；
  - 一页 `README`/注释说明调用方如何传 `measure`。
- **验收命令**：
  - `node --test packages/companion/test/context-budget.test.mjs packages/companion/test/memory-prompt-budget.test.mjs`
  - `node --check packages/companion/src/context-budget.js`
  - `node scripts/check.mjs`（不得新增失败；警告数可增加但需说明）
- **不做（T1 本身）**：不改 Brain/Role/Memory；不做语义检索；不做 tokenizer；不发网络；不读 `data/`。M0/M6/M7 是 S3 续派任务，另按 §3.1 执行。
- **依赖**：无（可第一波）。
- **Handoff**：新增文件清单、导出签名、测试命令/结果、已知限制、S2 接线示例（伪代码）。

### T2 — Brain / Context 集成

- **Owner**：S2。
- **本次状态**：最终 19 项（相关 74）；稳定人格 JSON 转义计量 + 所有工具轮 fetch 硬上限已闭环；无真实平台验收。
- **完整意图**：把 T1 的预算模块接进 `Brain.reply`，在超预算时按契约丢弃并发出 `memory-budget` 事件；未超预算时保持现有 prompt 字节等价。
- **已实现基线**：`brain.js:68-190`（reply/工具/记忆渲染）、`:427-496`（检索降级）、`:513-552`（预算）；`role.js:218-244`（槽位）。
- **必须保留**：`brain.reply` 返回形状；`Role.build` 槽位顺序/标签；`record:false` 宿主写回语义；工具循环；检索失败回退；未超预算 byte-equivalent。
- **边界**：`packages/companion/src/brain.js`；`role.js` 仅在必须暴露结构化块时改；现有 `brain-tools.test.mjs`、`persona-core-integration.test.mjs`；**不编辑** `qq.js`/`server.js`/`memory.js`/`agent-loop.js`。
- **交付**：
  - 接入 `planContextBudget`（`measure` 用 `role.build`）；
  - `onEvent({type:'memory-budget', dropped, charsUsed, ...})`；
  - 新增测试：超预算丢弃顺序、L1 不被丢、未超预算字节等价、检索降级仍可观测；
  - 现有 companion 252 项不回归。
- **验收命令**：
  - `node --test packages/companion/test/brain-tools.test.mjs packages/companion/test/persona-core-integration.test.mjs packages/companion/test/brain-context-budget.test.mjs`
  - `node --test packages/companion/test/*.test.mjs`
  - `node scripts/check.mjs`
- **不做**：不改模型/提供商；不改记忆存储；不改 QQ 入口；不新增网络调用；不把预算诊断写进用户可见回复。
- **依赖**：T1（接口/模块完成）。
- **Handoff**：diff、prompt 字节等价证据、事件示例、测试结果、回退方式（关闭 `contextBudget` 或恢复旧路径）。

### T3 — Presence 持久化 / Session / QQ Adapter 深模块

- **Owner**：S4。
- **本次状态**：44/44；presence 101；停机时长不算 active。
- **完整意图**：把 presence 的“状态/冷却/会话锚点”做成可持久化、内容盲、可重启恢复的模块，并提供 QQ 发送适配器接口；解决 C06/C08 的持久化缺口，不接 QQ 入口。
- **已实现基线**：`presence.js:296-734`、`presence-runtime.js:140-433`、`presence-interaction.js:185-497`；文档明确当前不持久化。
- **必须保留**：内容盲（无 text/标题/应用/URL/账号）；不装定时器；不发网络；现有 presence 测试不变；重启不补欢迎/提醒的保守语义（除非显式 restore）。
- **边界**：只新增 `packages/companion/src/presence/persistence.js`、`session.js`、`qq-adapter.js` 和测试；**不编辑** `server.js`/`qq.js`/现有 `presence*.js`。
- **交付**：
  - §4.3 的导出；
  - 测试：原子写、损坏 fail-closed、TTL、重启恢复冷却/会话、禁用清空、内容盲、无定时器/网络；
  - `qq-adapter` 用注入的 `sendText`，不 import qq.js。
- **验收命令**：
  - `node --test packages/companion/test/presence-persistence.test.mjs packages/companion/test/presence-session.test.mjs packages/companion/test/presence-qq-adapter.test.mjs`
  - `node --test packages/companion/test/presence*.test.mjs`
  - `node scripts/check.mjs`
- **不做**：不接 QQ/Web；不改传感器；不持久化任何文本；不启动服务。
- **依赖**：无（可第一波）。
- **Handoff**：状态 schema、文件路径、失败语义、S1/S6 接线示例、测试结果。

### T4 — 统一验收 / 故障框架

- **Owner**：S5。
- **本次状态**：B 18/150 steps + C 6/87 steps = 24/237 steps；默认只跑 B，D 显式 `not-covered`；无真实平台验收。
- **完整意图**：建立离线、可复现的场景验收器，覆盖 B 的 15 类场景 + 故障矩阵；为 S1/S6 和用户主导真实验收提供同一套记录格式。
- **已实现基线**：`examples/flandre/test/qq-workflow.test.mjs` 有 fake harness；`agent-loop-lifecycle`/`task-outcome-wiring` 有故障用例；没有统一 runner。
- **必须保留**：不访问外网/真实模型/真实 QQ；不读 `data/`；不修改产品源码；场景记录必须区分模型生成/工具结果/实际投递/记忆变化。
- **边界**：新增 `scripts/acceptance/**` 与测试；**不编辑**现有产品/测试文件。
- **交付**：
  - §4.4 的 runner/harness；
  - 场景：普通问候、连续三条、去忙、纠正、记忆引用、明确提醒、模糊提醒、新消息+提醒、重启恢复、工具失败、模型超时、断线、部分发送/unknown、群聊/非 owner 拒绝、记忆删除/纠正；另加预算丢弃顺序、journal/投递分离、配置/作用域守卫 3 个补充场景；
  - 故障矩阵：断线、超时、落盘失败、部分发送、重启；
  - `--list`、`--scenario`、`--json`；示例报告（可放 `docs/reports/acceptance-sample-2026-11-17.md`）；
  - `scripts/acceptance/real-qq-checklist.mjs`：**只做 dry-run 清单**，打印待人工执行的步骤、输入占位符、记录字段；不连接 QQ、不发消息；真实发送必须由 T9 人工授权执行。具体契约：
    - 仅支持 `--dry-run`（默认）和 `--json`；拒绝 `--send`，不存在自动发送路径；
    - 输出 `{scenario, steps[], expected[], stopConditions[], authorizationNeeded[], redactionRules[]}`；
    - 不读 `data/`、不读配置值、不建立网络连接；输入用 `<RECIPIENT>`/`<MESSAGE>` 占位，不写真实对象/内容；
    - 退出码 0=清单生成成功；2=参数错误。真实发送由 T9 人工执行并单独记录。
- **验收命令**：
  - `node scripts/acceptance/run.mjs --offline`
  - `node scripts/acceptance/run.mjs --offline --scenario=restart-recovery`
  - `node --test scripts/acceptance/acceptance.test.mjs`
  - `node scripts/check.mjs`
- **不做**：不做真实 QQ 验收；不评价模型人格质量；不修产品代码；不把桩结果称为上线能力。
- **依赖**：无（可第一波）；S1/S6 在集成时消费。
- **Handoff**：场景清单、JSON schema、运行命令、已知失败/缺口、S1/S6 接入方式。

### T5 — 核心 QQ 入口集成与故障可靠性

- **Owner**：S1。
- **本次状态**：新增 36 通过，flandre 266；QQ presence 默认关闭且只 owner；无真实平台验收。
- **完整意图**：在 `qq.js` 中接入 T3 的 presence 适配器和 T4 的验收接缝；保持 owner 私聊/群聊永久关闭/人格/记忆/投递事实边界；修复集成暴露的入口级缺陷；不改变现有可靠性语义。
- **已实现基线**：`qq.js` 的 scope/task/journal/delivery/memory actions；`presenceQQ` 尚不存在。
- **必须保留**：owner 白名单、群聊拒绝、`[[silent]]`、投递回执、journal 分层、任务工具作用域、现有测试；不发送真实消息；不换模型/提供商。
- **边界**：`examples/flandre/qq.js`、`examples/flandre/qq.config.example.json`、现有 `qq-*.test.mjs`；如需 C08 最小快照，可新增 `packages/companion/src/followup-state.js`（归 S1）；**不编辑** `brain.js`/`server.js`/`memory.js`/`agent-loop.js`/lead 文档。
- **交付**：
  - `presenceQQ` 配置读取（默认 `{enabled:false, minGapMs:900000, quietHours:[23,7], maxPerDay:2}`）；非法配置 fail-closed，不启动 presence；
  - `createPresenceSession`/`createPresenceQQAdapter` 接线；状态文件 `data/presence-qq-state.json`（与 Web 分开）；`sendText` 走 `human.say`/`bot.send`；journal 记录 `presence-intent`/`presence-delivery`；
  - 集成 T4 的场景入口（如果 T4 提供 harness hook）；
  - C08 回访状态：验证 `buildFollowupState` 从 `turns.jsonl`/任务台账重建后，日上限/冷却跨重启仍生效；若测试证明不持久，新增最小 `followup-state.js`（归 S1），不改 `agent-loop.js`；
  - A4 恢复验证：现有 `restorePersistedTasks` 逐条恢复、保留 dueAt/lateByMs、24h 过期；不新增合并逻辑；
  - 新增/更新测试：presence 默认关闭、开启后经 Humanizer、失败不重试、群聊/非 owner 不触发、回访重启限流、现有 qq 测试全绿。
- **验收命令**：
  - `node --test examples/flandre/test/qq-workflow.test.mjs examples/flandre/test/qq-scope-guard.test.mjs examples/flandre/test/qq-task-admin.test.mjs examples/flandre/test/qq-presence-wiring.test.mjs examples/flandre/test/qq-context-budget-wiring.test.mjs examples/flandre/test/followup-restart.test.mjs`
  - `node --test examples/flandre/test/*.test.mjs`
  - `node scripts/acceptance/run.mjs --offline`
  - `node scripts/check.mjs`
- **不做**：不启用 QQ presence 默认；不接 D/E 工具；不改群聊；不发送真实消息；不启动服务。
- **依赖**：T3（模块）、T4（验收框架）；T2 可并行但非阻塞（Brain 预算由 S2 负责）。
- **Handoff**：配置键、接线点、journal 事件、默认关闭证据、测试结果、回退（删除配置即关闭）。

### T6 — Web / Presence 集成

- **Owner**：S6。
- **本次状态**：基本浏览器验收完成（`127.0.0.1:8791` 假模型 + 临时合成数据：中文页面正常、合成消息正确预览、关闭本地交互刷新保留关闭、重开传感器连接）；**未做真实 QQ/真实模型/浏览器重启/长时验收**，不视为完整上线。
- **完整意图**：把 T3 的持久化/session 接入 Web presence，使 `/api/presence`、状态、本地气泡在重启后保持冷却/会话，同时保持内容盲和本地 origin guard；不接 QQ。
- **已实现基线**：`server.js:510-737` 的 presence 端点/队列；`index.html:108-120`、`:375-460` 的本地状态/气泡；现有 presence 测试。
- **必须保留**：本地 origin guard、字段白名单、cursor 不重放、关闭清空、内容盲、不把聊天内容发给状态接口；现有 Web 测试。
- **边界**：`server.js`、`index.html`、`config.example.json`、现有 presence/server 测试；**不编辑** `qq.js`/`brain.js`/`memory.js`。
- **交付**：
  - 注入 `PresenceStateStore`/`createPresenceSession`；状态文件 `data/presence-web-state.json`（与 QQ 分开）；启动 restore，关闭/禁用清空；
  - status 增加最小持久化字段（只读、无文本）；
  - 新增测试：重启恢复冷却、损坏 fail-closed、禁用清空、cursor 不重放、origin guard。
- **验收命令**：
  - `node --test examples/flandre/test/presence-web-wiring.test.mjs examples/flandre/test/companion-status-presence-api.test.mjs examples/flandre/test/presence-ui.test.mjs examples/flandre/test/server-workflow.test.mjs`
  - `node --test examples/flandre/test/*.test.mjs`
  - `node scripts/check.mjs`
- **不做**：不接 QQ presence；不改 `/api/chat` 模型路径；不启动服务；不改传感器。
- **依赖**：T3。
- **Handoff**：状态文件路径/schema、重启测试证据、回退（不注入 store 即回旧行为）。

### T7 — D/E 供应商中立契约与离线桩

- **Owner**：S7。
- **本次状态**：71/71；仅离线接口/桩，实际供应商/硬件未接，不视为原 D/E 完整完成。
- **完整意图**：把 D（语音/图片文件）与 E（外部工具/本地模型）的**接口、权限、失败、审计**先做成可审查的契约和离线桩，不接真实供应商/硬件/外部服务。
- **已实现基线**：`transport-onebot.js:24` 只把图片转 `[图片]`；`:539-543` 只有 `sendImage`；QQ 只注册提醒工具；`phone-mcp`/`qzone` 独立。
- **必须保留**：不新增依赖；不发网络；不接真实音频/图片；不接 phone/qzone；不改变 QQ 入口；不把桩称上线能力。
- **边界**：新增 `packages/companion/src/media/**`、`packages/companion/src/tools/**`、测试；**不编辑**现有产品文件。
- **交付**：
  - §4.5/§4.6 的契约、离线 ASR/TTS 桩、媒体存储/删除接口、`readAttachmentMetadata`（`supported:false`）；
  - ToolRegistry/Confirmation/Audit + 只读/可逆桩；
  - 测试：`media-contracts.test.mjs`、`media-pipeline.test.mjs`、`tool-registry.test.mjs`、`tool-confirmation.test.mjs`；覆盖未知工具拒绝、确认/拒绝不重试、超时、审计无密钥/正文、TTS 失败回退文字、低置信度不写记忆、图片/文件 `provider-required`。
- **验收命令**：
  - `node --test packages/companion/test/media-contracts.test.mjs packages/companion/test/media-pipeline.test.mjs packages/companion/test/tool-registry.test.mjs packages/companion/test/tool-confirmation.test.mjs`
  - `node --check packages/companion/src/media/contracts.js`
  - `node scripts/check.mjs`
- **不做**：不选供应商；不接真实 ASR/TTS/vision；不接 phone/qzone；不评测本地模型；不新增付费服务。
- **依赖**：无（可第一波）；真实 D1/E1 等 U1–U4 确认后另开任务。
- **Handoff**：契约清单、桩行为、用户输入项（U1–U4）、未来适配器接入点、测试结果。

### T8 — 文档治理

- **Owner**：S8。
- **本次状态**：完成（仅文档；不代表 T1–T7 完成）。
- **完整意图**：把目标/规划/presence/task-admin/memory contract/README 与 `flandre-decisions.md`、`flandre-execution-plan.md` 对齐，消除冲突/过时计数/“未接运行时”等旧说法；不改代码。
- **已实现基线**：审计报告 §2.3 的冲突表；decisions/execution plan 是本阶段源。
- **必须保留**：目标意图、群聊永久关闭、人格/记忆隐私、历史报告事实；不把工程默认写成用户决定；不删历史证据。
- **边界**：`docs/flandre-target-design.md`、`docs/flandre-project-plan.md`、`docs/flandre-presence.md`、`docs/flandre-task-admin.md`、`docs/flandre-memory-contract.md`、`README.md`、`docs/reports/flandre-implementation-acceptance-2026-11-17.md`、`docs/reports/flandre-final-qa-2026-11-17.md`；**不编辑** lead 文档；审计报告仅 lead 可改；不改代码。
- **交付**：
  - 每份文档加“与 decisions/execution plan 的关系”/状态标注；
  - 修正冲突：群聊、schedule 命名、presence 接线、测试计数、B32/验收分母；
  - 文档一致性矩阵（doc × claim × source × status）；
  - 不新增未经证实的完成度。
- **验收**：
  - 人工对照 decisions/execution plan 的 A1–A8/B32/C/D/E；
  - `node scripts/check.mjs` 不新增失败（文档警告可解释）；
  - `git diff --check` 干净；
  - 不出现密钥/账号/真实消息/记忆正文。
- **不做**：不改代码；不改 lead 文档；不把历史报告改成“已验收”；不编造数字。
- **依赖**：decisions 文档（本阶段已完成）；可第一波并行。
- **Handoff**：文档 diff、一致性矩阵、仍存冲突/需用户确认项。

### T8a — 扫描 PATTERNS 修复（Lead/T8a）

- **Owner**：Lead/T8a（本会话）。
- **本次状态**：完成（聚焦扫描回归通过；未跑完整 `check.mjs`；S3 模块报告 check 185/0/18warn，最终统一 QA check 195/0/18warn，T8a 未重跑完整 check）。
- **问题**：`scripts/check.mjs` 第三项 `(/regex/, 'label')` 外层括号导致逗号运算符，整个元素变字符串；`for (const [re,label] of PATTERNS)` 把字符串解构为 `re='疑'`、`label='似'`，导致 Windows 路径规则失效并误报中文“疑”。
- **修复**：
  - 新增 `scripts/check-patterns.mjs` 作为单一模式源，导出 `CHECK_PATTERNS`/`scanText`；
  - `check.mjs` 改为 `for (const { regex, label } of CHECK_PATTERNS)`；
  - Windows 路径正则只认已知根目录（`Users`/`platform-tools`/`qq-bridge`/`Comfy`/`ai`），支持一或两个反斜杠，避免 `D:\air`、`ComfyUI` 误报；
  - 不增加扫描排除项掩盖真实命中；测试只用合成文本，不输出匹配值。
- **文件**：`scripts/check.mjs`、`scripts/check-patterns.mjs`、`scripts/check-patterns.test.mjs`。
- **验收**：`node --test scripts/check-patterns.test.mjs` 4/4 通过；`node --check scripts/check.mjs`、`node --check scripts/check-patterns.mjs` 退出 0；扫描新脚本自身 0 命中。
- **不做**：不改其他扫描规则；不把真实密钥/账号写入测试；不跑完整 `check.mjs`（等集成稳定后统一跑）；`docs/flandre-persona-core.md` 只修“记忆纠正现状”状态段，不改人格内容。

### T9 — 用户主导的真实 QQ 验收（不是 DSH 编码会话）

- **Owner**：用户 + 现场操作者；lead 提供 runbook。
- **完整意图**：在 B 门槛候选版本上，真实 QQ 私聊走普通/连续/沉默/记忆/提醒创建→到期→发送→查询/取消/部分失败/重启/断线；确认哪些是真实通过。
- **当前限制**：用户尚未指定发送对象/内容/时间；**先准备可审查的 dry-run 清单**（T4 的 `real-qq-checklist.mjs`），不发送。最终由 Codex 决定最小授权（谁、发什么、发几次、何时停）。
- **前置**：U5 明确授权发送测试消息；OneBot/QQ 可用；T5/T6 完成；T4 离线验收全绿；checkpoint 已打。
- **必须保留**：只 owner 私聊；群聊永久关闭；不读私密记忆/日志正文；不泄露账号/密钥；失败记录原话与时间；不把离线桩当真实通过。
- **交付**：`docs/reports/real-acceptance-<date>.md`（T5/S1 或用户指定记录人；lead 审阅）；每个场景：输入、可见回复、工具调用、任务状态、记忆变化、实际投递、期望/实际。
- **验收**：B 门槛逐条勾选；未通过项回到 T5/T4 修复，不进入 C。
- **不做**：不在未授权时发消息；不群聊；不调用真实模型做质量评测（除非用户另行授权）；不改代码。
- **依赖**：T4、T5、T6、U5。

### T10 — C09 own-life 接入（条件任务，不进入首轮）

- **Owner**：未来会话（C gate 后另开；当前不派发）。
- **前置**：B 门槛 + C 门槛通过；U7 明确要启用 own-life；用户同意主动行为范围。
- **意图**：把 `packages/own-life` 的低频活动接入 QQ 主动消息通道，与用户聊天记忆分开、可取消、有上限。
- **边界**：新增 `packages/companion/src/own-life-bridge.js`；`qq.js` 的接线由当时 qq.js owner 执行；不改 `own-life.js` 的核心逻辑。
- **验收**：不刷屏、可取消、与明确提醒/回访分开、重启后限流仍生效；真实 QQ 人工验收。
- **不做**：不在 B/C 门槛前接；不把 own-life 当“用户提醒”；不新增固定频率刷屏。
- **状态**：**暂缓**，不进入首轮 8 会话。

### T11 — S3 续派 M0/M6/M7（memory.js / src/memory/**）

- **Owner**：S3（原会话续派）。
- **本次状态**：M0/M6/M7 完成（契约严格写/兼容读、隐私启发式、迁移含 secret 拒绝且不新备份、源不变）；memory 120/120、core 443/443、flandre 266/266；模块 check 185/0/18warn，最终统一 QA check 195/0/18warn；合成 temp 本次证据。**M7 不能声称所有秘密零落盘，只命中列出模式；真实生产数据未读/未迁移；strict 读取兼容风险见 memory contract。**
- **完整意图**：按 `docs/flandre-memory-contract.md` 的 M-0（契约校验）、M-6（回归快照）、M-7（隐私/脱敏）补齐 memory 深模块；独占 `packages/companion/src/memory.js`、`packages/companion/src/memory/**` 及新测试。
- **必须保留**：v2 存储/迁移/纠正删除语义；读取不返回 deleted/quarantined/superseded；不读真实 `data/`；不把正文写进 journal/诊断。
- **边界**：`memory.js`、`src/memory/**`、M0/M6/M7 新测试；**不编辑** `qq.js`/`server.js`/`brain.js`/`role.js`/`agent-loop.js`。
- **验收**：M-0/M-6/M-7 新测试通过；现有 memory 测试不回归；离线临时目录；不读真实数据。
- **不做**：不改检索语义/模型；不读真实记忆；不宣称 M-1–M-4 真实数据复核完成。
- **依赖**：无（S3 续派）；与 T1 共享 owner 但文件不同。
- **Handoff**：memory.js/src/memory 变更、测试命令/结果、隐私边界、未完成项。

---

## 6. 依赖图与并行波次

```mermaid
flowchart LR
  T1[T1 Context/Memory Budget<br/>S3] --> T2[T2 Brain/Context<br/>S2]
  T3[T3 Presence Persistence<br/>S4] --> T6[T6 Web/Presence<br/>S6]
  T3 --> T5[T5 Core QQ<br/>S1]
  T4[T4 Acceptance/Fault<br/>S5] --> T5
  T5 --> T9[T9 Real QQ Acceptance<br/>User-led]
  T6 --> T9
  T7[T7 D/E Contracts<br/>S7] -.-> T9
  T8[T8 Docs Governance<br/>S8] -.-> T9
```

**波次**：

| 波次 | 可并行会话 | 说明 |
|---|---|---|
| W1 | S3(T1)、S4(T3)、S5(T4)、S7(T7)、S8(T8) | S3/S4/S5/S7 完成（owner 报告）；S8 完成（仅文档） |
| W2 | S2(T2)、S6(T6) | T2 依赖 T1；T6 依赖 T3 |
| W3 | S1(T5) | 依赖 T3/T4；集成 qq.js |
| W4 | 用户(T9) | 依赖 T4/T5/T6 + U5 授权；不并行改代码 |

**关键路径**：T1→T2（Brain）与 T3→T5/T6（presence）是两条独立路径；T5 是 B 门槛的汇聚点；T9 是唯一真实交付证据。

---

## 7. 推荐会话与派发顺序

### 7.1 推荐数量

**8 个 DSH 实施会话 + 1 个用户主导验收**：

1. S1 — T5 核心 QQ 集成（`qq.js`）。
2. S2 — T2 Brain/Context 集成（`brain.js`/`role.js`）。
3. S3 — T1 Context/Memory Budget 模块（新文件）。
4. S4 — T3 Presence 持久化模块（新文件）。
5. S5 — T4 验收/故障框架（`scripts/acceptance/**`）。
6. S6 — T6 Web/Presence 集成（`server.js`/`index.html`）。
7. S7 — T7 D/E 契约与桩（新文件）。
8. S8 — T8 文档治理（docs）。
9. 用户 — T9 真实 QQ 验收（非编码会话）。

> T10（C09 own-life）是条件任务，只有 B/C 门槛通过且 U7 确认后才另开，不计入首轮 8 会话。T11（M0/M6/M7）是 S3 原会话续派，不新增会话。

### 7.2 派发顺序

1. **W1 已完成（S3/S4/S5/S7，owner 报告）**；S8 文档治理完成，不再派发。W1 会话不写共享入口，失败也不会互相回退。
2. **W2 已完成（owner 报告）**：S2 最终 19 项（相关 74）；S6 8791 隔离浏览器基本验收完成（未真实 QQ/模型/重启/长时）。
3. **W3 已完成（owner 报告）**：S1 新增 36、flandre 266；QQ presence 默认关闭且只 owner；**无真实平台验收**。
4. **W4（待授权）**：S6 隔离浏览器基本验收已完成；真实 QQ 仍需指定接收对象/测试内容授权，由 Codex 决定 T9 最小授权；未授权 U5 时只做 dry-run，不发消息。
5. **T9 通过后**：才允许讨论 C 的 QQ presence 默认开启；D/E 仍只做离线桩，直到 U1–U4；不把 0 平台验收当可用率 0。

### 7.3 会话隔离规则

- 每个会话只改自己“最终拥有”的文件；新增文件可以自由创建，但不得改别人的现有文件。
- 发现必须改共享文件时：**停止并向 lead 报告**，由 lead 重新分配或插入串行任务；不要“顺手改一下”。
- 发现测试文件冲突时：新增 `*.test.mjs`，不要改现有测试；现有测试由对应 owner 改。
- 不允许 `git add -A`/`git add .`/`git commit`；checkpoint 由 lead/指定 owner 按 §9 执行。

---

## 8. 阶段 A 决策映射

完整决策见 `docs/flandre-decisions.md`。摘要：

| 决策 | 工程默认/用户输入 | 影响 |
|---|---|---|
| A1 私聊/群聊/沉默 | 锁定 | T5/T4 |
| A2 提醒>回访>own-life | 工程默认 | T5/T6 |
| A3 记忆保存/删除；不新增斜杠命令 | 工程默认（U6 可选） | T1/T2/T5/T4 |
| A4 离线补发沿用现有逐条恢复 | 工程默认（可回退） | T5/T4/T8 |
| A5 unknown 不自动重发/沿用现有窗口 | 工程默认 | T4/T5/T8 |
| A6 语音不进近期；只做契约+桩 | 工程默认（U1） | T7 |
| A7 15 场景+故障矩阵 | 工程默认 | T4 |
| A8 负责人/暂缓理由 | 工程默认 | 全部 |
| B32 产品决策 | 并入 A4/A5，单列不计分 | T5/T4/T8 |
| C QQ presence 默认关闭 | 工程默认（U5 后开） | T3/T5/T6 |
| C own-life 默认关闭 | 工程默认（U7） | 暂缓 |
| D/E 只做桩 | 工程默认（U1–U4） | T7 |

**用户输入 U1–U5 不阻塞 T1–T8；U6/U7 是可选产品选择，不阻塞。**

---

## 9. 验收矩阵

### 9.1 B 门槛（离线，T4/T5）

| ID | 场景 | 类型 | Owner | 期望 | 证据 |
|---|---|---|---|---|---|
| B-01 | 普通问候 | 离线 | T4/T5 | 固定短答/模型路径符合现状；不误触工具 | acceptance JSON |
| B-02 | 连续三条 | 离线 | T4/T5 | 同批保留、按序、只回一次 | acceptance JSON |
| B-03 | 对方去忙 | 离线 | T4/T5 | 不索取、可沉默/短答 | acceptance JSON |
| B-04 | 用户纠正 | 离线 | T4/T5 | 修复轮不接旧消息、不编造 | acceptance JSON |
| B-05 | 记忆引用 | 离线 | T4/T5 | 只引用已保存事实；不伪称记得 | acceptance JSON |
| B-06 | 明确提醒创建→到期→发送 | 离线 | T4/T5 | taskId 贯穿、投递回执、不口头成功 | acceptance JSON |
| B-07 | 模糊提醒 | 离线 | T4/T5 | 先澄清或拒绝，不猜 | acceptance JSON |
| B-08 | 新消息+提醒同到 | 离线 | T4/T5 | 不覆盖用户消息；提醒不丢 | acceptance JSON |
| B-09 | 重启恢复 | 离线 | T4/T5 | 不重复、不丢、保留 dueAt/lateByMs | acceptance JSON |
| B-10 | 工具失败 | 离线 | T4/T5 | 结构化错误；不伪造完成 | acceptance JSON |
| B-11 | 模型超时 | 离线 | T4/T5 | 可观察；提示冷却；不伪造回复 | acceptance JSON |
| B-12 | 断线/重连 | 离线 | T4/T5 | onStatus/journal；不重复消费 | acceptance JSON |
| B-13 | 部分发送/unknown | 离线 | T4/T5 | 已确认不重试；unknown 不自动重发 | acceptance JSON |
| B-14 | 群聊/非 owner | 离线 | T4/T5 | Brain/记忆/任务/发送 0 次 | acceptance JSON |
| B-15 | 记忆删除/纠正 | 离线 | T4/T5 | 不复活、不跨人、journal 只记结果 | acceptance JSON |
| B-16 | 预算丢弃顺序 | 离线 | T1/T2/T4 | L1 不丢；recent→memory→situation；诊断可见 | unit + acceptance |
| B-17 | journal/投递分离 | 离线 | T4/T5 | 生成≠发送；失败/未知不写成 sent | acceptance JSON |
| B-18 | 配置/作用域守卫 | 离线 | T4/T5 | 缺 owner/非法配置 fail-closed | acceptance JSON |

**B 门槛通过条件**：B-01–B-18 离线全绿 + T9 真实 QQ 清单通过 + 无 P0 缺陷。仅离线全绿不等于 B 通过。

**S5 runner 默认行为（本次证据）**：默认只跑 B（18 场景 / 150 steps）；C 需显式 `--suite=C`（6 场景 / 87 steps）；D 显式标记 `not-covered`。合计 24 场景 / 237 steps；不代表 D/E 完整验收。

### 9.2 C 门槛（B 通过后）

| ID | 场景 | 类型 | Owner | 期望 |
|---|---|---|---|---|
| C-01 | Web presence 欢迎/休息 | 离线/本地 | T6 | 内容盲、冷却、禁用清空 |
| C-02 | presence 重启恢复 | 离线 | T3/T6 | 冷却/会话不丢；不补发旧欢迎 |
| C-03 | QQ presence 默认关闭 | 离线 | T5 | 默认无主动消息；配置关闭 |
| C-04 | QQ presence 开启后投递 | 离线桩 + 真实 | T5/T9 | 经 Humanizer/OneBot；有回执；失败不重试 |
| C-05 | 主动回访重启限流 | 离线 | T3/T5 | 日上限/冷却跨重启生效 |

### 9.3 D/E（只做 reviewable，不称上线）

**注意**：S5 的 24/237 steps 是 B 18 + C 6，**D 不在默认 runner 覆盖内（显式 `not-covered`）**；D/E 目前只有 S7 的 71 项离线契约/桩测试，不等于真实供应商/硬件验收。

| ID | 场景 | 类型 | Owner | 期望 |
|---|---|---|---|---|
| D-01 | 离线 ASR 成功 | 离线 | T7 | 转写+置信度+元数据；不写长期记忆 |
| D-02 | ASR 失败 | 离线 | T7 | 请求重说/文字回退 |
| D-03 | TTS 失败 | 离线 | T7 | 保留文字回退，不丢回复 |
| D-04 | 低置信度 | 离线 | T7 | 未经确认不写长期记忆 |
| D-05 | 图片/文件元数据 | 离线 | T7 | `supported:false`/`provider-required`，不解析内容 |
| E-01 | 未知工具 | 离线 | T7 | 拒绝 |
| E-02 | 需确认工具 | 离线 | T7 | 请求确认；拒绝后不重试 |
| E-03 | 超时 | 离线 | T7 | 结构化失败；审计 |
| E-04 | 高风险工具 | 离线 | T7 | 默认拒绝；需 U3 才可上线 |
| E-05 | 审计脱敏 | 离线 | T7 | 无密钥/正文/账号 |

### 9.4 真实 QQ 验收（T9，用户主导）

必须覆盖：普通问候、连续三条、沉默、记忆引用、明确提醒创建→到期→发送、提醒查询/取消、部分失败/unknown、重启恢复、断线/超时。每项记录：输入、可见回复、工具调用、任务状态、记忆变化、实际投递、期望/实际。**没有这项，B 门槛不能宣布通过。**

---

## 10. Checkpoint 与敏感文件

### 10.1 敏感/忽略文件（不得整体 add）

已检查：

- `examples/flandre/.gitignore` 忽略 `config.local.json`、`qq.config.local.json`、`data/`。
- 根 `.gitignore` 忽略 `config.json`、`role.md`、`data/`、`*.log`、`shots/`、`*.png.tmp`、`assets/video/`、`*.mp4`、`*.wav`、`*.mov`、`*.mkv`、`node_modules/`、lockfiles、`packages/her-voice/out/`、`packages/her-voice/state/`。
- `docs/reports/`、`work/`、`tools/_runtime/` 等未自动忽略，需人工判断。

**禁止提交/暂存**：

- `examples/flandre/config.local.json`
- `examples/flandre/qq.config.local.json`
- `examples/flandre/data/**`（people/turns/journal/scheduled/memory）
- 根 `config.json`、`role.md`
- 任何 `*.log`、`shots/`、真实音频/视频
- `node_modules/`、lockfiles
- 任何包含密钥、账号、ownerId、真实消息、记忆正文的文件

### 10.2 Checkpoint 规则

- 本阶段（规划/收尾）**不做 Git commit/stage**；按根 `AGENTS.md` 无用户明确要求保持未提交，只提供可审查清单，不再等待 checkpoint 许可。
- **checkpoint 前只做路径/合成扫描**：不读 `config.local.json`/`qq.config.local.json` 的值、不读 `data/` 正文；只用路径清单、`git check-ignore`、合成文本测试确认范围。
- 未来 checkpoint 由 lead 或指定 owner 执行，必须先：
  1. `git status --short` 人工 review；
  2. `git check-ignore -v <每个拟提交路径>`；
  3. `git diff --check`；
  4. 只 `git add -- <明确路径>`；**绝不 `git add -A`/`git add .`**；
  5. 提交前确认无 `data/`、`*.log`、`config.local.json`、密钥/账号。
  6. 扫描回归只跑 `node --test scripts/check-patterns.test.mjs`（合成文本）；完整 `check.mjs` 等集成稳定后统一跑。
- 建议 checkpoint：
  - CP0：本计划/decisions 文档（不提交，先 review）。
  - CP1：W1 模块（T1/T3/T4/T7）+ 新测试。
  - CP2：T2/T6 集成 + 现有测试。
  - CP3：T5 集成 + 离线验收全绿（B 候选）。
  - CP4：T9 真实 QQ 验收通过（B 门槛）。
  - CP5：C 的 QQ presence 默认开启（B 后，用户授权）。
  - CP6：D/E 桩可审查（不称上线）。

### 10.3 Checkpoint 安全白名单建议（按任务）

> 只作建议；实际 `git add` 必须逐路径确认。**不得 `git add -A`/`git add .`。**

| 任务 | 可考虑纳入的路径 | 必须排除 |
|---|---|---|
| T1/S3 | `packages/companion/src/context-budget.js`、`packages/companion/src/memory/prompt-budget.js`、`packages/companion/test/context-budget.test.mjs`、`packages/companion/test/memory-prompt-budget.test.mjs` | 其他共享源码、`data/` |
| M0/M6/M7/S3 | `packages/companion/src/memory.js`、`packages/companion/src/memory/**`、S3 自定的 M0/M6/M7 新测试 | 其他共享入口、`data/`、真实记忆正文 |
| T3/S4 | `packages/companion/src/presence/persistence.js`、`session.js`、`qq-adapter.js`、`packages/companion/test/presence-persistence.test.mjs`、`presence-session.test.mjs`、`presence-qq-adapter.test.mjs` | 现有 `presence*.js`、`server.js`、`qq.js` |
| T4/S5 | `scripts/acceptance/**`（新增）、对应测试/示例报告 | 现有产品源码/测试 |
| T7/S7 | `packages/companion/src/media/**`、`packages/companion/src/tools/**`、`media-contracts.test.mjs`、`media-pipeline.test.mjs`、`tool-registry.test.mjs`、`tool-confirmation.test.mjs` | 现有产品源码、`qq.js`/`server.js` |
| T2/S2 | `packages/companion/src/brain.js`、`role.js`（仅必要）、对应测试 | `qq.js`/`server.js`/`memory.js` |
| T6/S6 | `examples/flandre/server.js`、`index.html`、`config.example.json`、对应测试 | `qq.js`/`brain.js`/`memory.js` |
| T5/S1 | `examples/flandre/qq.js`、`qq.config.example.json`、`qq-presence-wiring.test.mjs`、`qq-context-budget-wiring.test.mjs`、`followup-restart.test.mjs`、可选 `followup-state.js` | `brain.js`/`server.js`/`memory.js`/`agent-loop.js` |
| T8/S8 | 目标/规划/presence/task-admin/memory contract/README、`docs/reports/flandre-implementation-acceptance-2026-11-17.md`、`docs/reports/flandre-final-qa-2026-11-17.md` | lead 文档、审计报告、代码 |
| T8a/Lead | `scripts/check.mjs`、`scripts/check-patterns.mjs`、`scripts/check-patterns.test.mjs`、`docs/flandre-persona-core.md`（仅状态段） | 其他产品源码、人格内容、真实密钥/账号、扫描排除项 |
| 本阶段 lead | `docs/flandre-execution-plan.md`、`docs/flandre-decisions.md`、审计报告勘误 | 产品代码/配置/数据 |

**永久排除**：`examples/flandre/config.local.json`、`qq.config.local.json`、`examples/flandre/data/**`、根 `config.json`/`role.md`、`*.log`、`shots/`、真实音视频、`node_modules/`、lockfiles、`work/` 未审目录、`tools/_runtime/`、任何密钥/账号/真实消息/记忆正文。

### 10.4 本阶段不做

- 不启动 `node examples/flandre/qq.js`、`node examples/flandre/server.js`、OneBot、传感器。
- 不调用真实模型/真实 QQ。
- 不读 `data/` 正文。
- 不换 provider/model/credential。
- 不新增依赖（T1/T3/T4/T7 只用 Node 标准库和现有依赖）。

---

## 11. 风险与回滚

| 风险 | 影响 | 缓解 | 回滚 |
|---|---|---|---|
| 共享文件并行冲突 | 代码回退/覆盖他人 | 单 owner + 新模块接口 | 停止会话，lead 重分配 |
| 预算模块改变 prompt | 人格/记忆顺序回退 | T2 byte-equivalence 测试 | 关闭 `contextBudget`，回旧路径 |
| presence 持久化写坏 | 启动失败/状态丢失 | 原子写、损坏 fail-closed、临时目录测试 | 删除状态文件，回内存模式 |
| 验收框架“自证” | 通过但无真实证据 | T4 只做离线；T9 真实 QQ 另验 | 不把 T4 当 B 通过 |
| D/E 桩被误称上线 | 对外承诺不实 | 默认关闭、文档标注、U1–U4 门槛 | 关闭 feature flag，撤回表述 |
| 误提交敏感数据 | 泄露 | §10 检查、显式 add | 立即停止，用户处理；不自行 reset/clean |
| 现有未提交改动被覆盖 | 丢失工作 | 不碰非自有文件；checkpoint 前 diff review | 从工作区备份/用户恢复 |

---

## 12. 完成定义（DoD）

- `docs/flandre-execution-plan.md`、`docs/flandre-decisions.md` 存在且互相一致。
- A1–A8、B32、C/D/E 边界逐项有“工程默认/待用户确认”标注。
- 8 个任务有 owner、文件边界、接口、验收、不做、依赖、handoff。
- 文件所有权矩阵无共享文件双写。
- 验收矩阵覆盖 B 门槛 + C/D/E 最小阶段。
- checkpoint 规则包含敏感文件检查，明确禁止 `git add -A`。
- 规划阶段（历史）：未修改产品代码；未启动服务；未发真实消息；未调用真实模型；未读取私密数据。
- 实施收尾（当前）：S8 只改文档与扫描脚本；最终统一 QA 6 组 749/749、runner 24/237、check 195/0/18warn；未真实 QQ/真实模型；S6 仅隔离浏览器基本验收。

---

## 附录 A：接口/文件速查

| 接口 | 文件 | Owner | 消费方 |
|---|---|---|---|
| `planContextBudget` | `packages/companion/src/context-budget.js` | S3 | S2 |
| `budgetMemoryBlock` | `packages/companion/src/memory/prompt-budget.js` | S3 | S2 |
| `PresenceStateStore` | `packages/companion/src/presence/persistence.js` | S4 | S1/S6 |
| `createPresenceSession` | `packages/companion/src/presence/session.js` | S4 | S1/S6 |
| `createPresenceQQAdapter` | `packages/companion/src/presence/qq-adapter.js` | S4 | S1 |
| `createHarness`/`runScenario` | `scripts/acceptance/harness.mjs` | S5 | S1/S6/T9 |
| media contracts/stubs | `packages/companion/src/media/**` | S7 | 未来 D 适配器 |
| ToolRegistry | `packages/companion/src/tools/registry.js` | S7 | 未来 E 适配器 |
| QQ entry | `examples/flandre/qq.js` | S1 | 生产入口 |
| Followup state（可选） | `packages/companion/src/followup-state.js` | S1 | QQ 回访重启限流 |
| Web entry | `examples/flandre/server.js` | S6 | 生产入口 |
| Brain | `packages/companion/src/brain.js` | S2 | QQ/Web |

## 附录 B：任务 Handoff 模板

```text
Task: T? — <name>
Owner session: S?
Changed files: <exact paths>
New interfaces: <exports/signatures>
Behavior changes: <none / list>
Feature flags/defaults: <key=default>
Tests run: <command> -> <pass/fail/skip/exit>
Acceptance evidence: <paths/JSON>
Known gaps: <list>
Rollback: <how to disable/revert>
Next consumer: <S? / T?>
Sensitive data check: <no data/config/log touched>
```

---

**最后提醒**：本计划已实施并完成最终离线 QA；模块离线完成不等于真实门槛通过。B 仍需真实 QQ 人工验收（需指定接收对象/测试内容授权）；C 的 QQ 主动消息质量、D/E 真实供应商/硬件、C09 own-life 仍未完成/条件暂缓；不把接口桩称为上线能力，不编整体完成百分比。

# 模型请求规划与上下文预算

`Brain.reply` 将当前回合、角色提示和参考上下文组装成模型请求，并把模型输出解析为文本、静默状态和动作。默认预算模式只压缩参考块，不在消息装配阶段截断构建好的系统提示；如果提示无法满足预算，则在调用模型前失败。该模块不负责接收事件、发送回复或授权工具。

## 结构与依赖

```mermaid
flowchart LR
  A["会话宿主：提供当前回合与历史"] --> B["Brain.reply：编排请求"]
  B --> C["Memory 或注入的检索适配器"]
  B --> D["Role.build：构建系统提示"]
  B --> E["applyLayerQuotas：可选的分层预裁剪"]
  E --> F["planContextBudget：按顺序收敛"]
  B --> F
  F -->|用完整候选提示度量| D
  B --> G["消息装配与逐轮请求体检查"]
  G --> H["模型接口"]
  H -->|请求工具| I["宿主 executeTool"]
  I -->|工具结果进入下一轮| G
  H -->|最终输出| J["parseActions、记忆写回与返回"]
```

- `packages/companion/src/brain.js` 持有模型配置，选择参考上下文、度量提示、装配消息并执行模型交互。输出如何发送见[回复规划与投递](../reply_planning_and_delivery.md)。
- `packages/companion/src/context-budget.js` 是纯规划模块，不读取角色卡、记忆或网络；`packages/companion/src/layer-quota.js` 提供可选的分层预处理，不替代全局规划。
- 角色规则、任务引用规范化与动作语法见[角色与动作](model_persona_and_prompt_budget_role_and_actions.md)；检索适配器及整条记忆的选择见[记忆检索与提示组装](../../memory_reflection_and_state_maintenance/memory_storage_retrieval_and_privacy/memory_retrieval_and_prompt_assembly.md)。工具执行的授权和确认见[工具注册与确认](../../external_tools_and_action_controls/tool_registry_and_confirmation.md)。

## 入口与配置

`packages/companion/package.json` 将 `Brain` 所在文件暴露为 ESM 子路径 `ai-companion/brain`，声明 Node.js `>=18`；两个规划文件不在包的子路径导出表中。`Brain` 使用运行时的 `fetch` 和 `AbortSignal`，未注入角色或记忆实例时分别使用 `role.md` 和 `./data`。

| 配置 | 默认值与影响 |
| --- | --- |
| `baseUrl`、`model` | `https://api.deepseek.com/v1`、`deepseek-chat`。去掉地址尾部斜杠后向 `/chat/completions` 发起带 Bearer 认证的非流式请求。 |
| `timeoutMs`、`temperature`、`maxTokens` | 单次尝试超时 `120000` 毫秒；温度 `1.1`；`maxTokens` 为真值时才写入 `max_tokens`。 |
| `maxInputChars` | 默认 `24000`。限制序列化请求体的 JavaScript 字符串长度（UTF-16 码元），不是字节数或模型词元数。 |
| `contextBudget` | 默认开启；构造或单轮设置 `false` / `null` 可关闭，单轮对象覆盖已有配置。关闭仅回退到旧的系统提示前缀截取路径，不关闭逐轮请求体检查。 |
| `contextBudget.maxChars`、`dropOrder`、`minChars` | 系统提示预算默认是 `floor(maxInputChars * 0.55)`；`dropOrder` 可变更常规参考块顺序；`recent`、`memory` 的搜索下限默认均为 `240`。 |
| `contextBudget.layerQuotas`、`memory` | 分层预裁剪和主动记忆记录预算默认关闭。`memory` 支持 `enabled`、`maxChars`、`maxRecords`、`minConfidence`；记录级裁剪需要检索记录，不能把旧路径的纯文本恢复成记录。 |

`reply(input)` 接收 `key`、`userId`、`text`、可选的 `history`、`situation`、宿主已验证的 `taskReferences`，以及可选的 `signal`、工具定义和 `executeTool`。`platform` 和 `selfNote` 进入 `Role.build`，但不进入可裁剪块。返回值包括 `text`、`silent`、`actions`、`toolResults`、`reasoning`、`durationMs`、`raw` 和 `contextBudget`。默认写回回合并在条件满足时调用 `memory.touch`；`record: false` 跳过两者。静默时跳过 `transformReply`，并将回复文本置空；它不等于禁止记录回合。`Brain.remember` 直接委托给 `memory.remember`。

## 参考上下文如何进入预算

1. **原有记忆路径。** 先调用 `memory.renderPerson`。`recentOptions(key, userId)` 仅在有非空用户标识且会话键以 `private:` 开头时返回 `{ excludeWhere: key, userId, wherePrefix: 'private:' }`；其他会话不通过这条路径补入跨会话对话。调用方传入的 `history` 是独立输入。预算开启且 `renderRecentWindow` 返回有效窗口时，`recentSuffixTrim` 先为 `Role.build` 的 `9000` 字符槽位找到能放下的最长完整回合后缀，再将完整回合渲染能力交给预算步骤。否则回退到 `renderRecent` 文本路径。
2. **注入检索路径。** 单轮 `memoryRetriever` 优先于单轮 `retrievalAdapter`，再回退到构造默认值；显式 `null` 禁用适配器。`buildRetrievalRequest` 发送版本、主体、会话范围、当前文本、时间与检索预算（`20` 条、`5000` 字符）。`retrieveMemoryContext` 在有效结果的 `privacy.denied === true` 时使用空上下文，不回退；无效适配器、异常、无效结果或一般降级回退到原有路径。`index-missing` 允许使用非空的原始结果列表，即使过滤后为空；原始列表为空则回退。成功时不再填充独立的 `recent` 块。适配器负责执行检索策略；`Brain` 另外检查文本、修正状态、隐私标记及记录上显式标注的主体，不把该检查当作完整的范围校验。
3. **整条记录适配。** `toBudgetRecord(record, index)` 折叠文本空白，按类别添加标签，并为 `turn` 附加回复。它保留 `layer`、`observedAt` 和可转为有限数字的 `confidence`，缺失或空 ID 使用 `row:<index>`。为 `kind` 添加 `#<index>` 后缀，配合 `kindOrderOf` 保持选中记录的适配器顺序。`resolveMemoryBlock` 在检索文本超过 `5000` 字符槽位或显式开启记忆预算时先做记录级预算；后续压缩只复用已通过检查的记录，不重新读取存储。没有记录或整轮渲染能力时，`recent` 与 `memory` 使用 `clipPreservingEnds`，上限过小时仅保留前缀。

## 系统提示预算与消息放置

```mermaid
flowchart TD
  A["准备参考块、角色构建闭包与请求包络"] --> B{"启用上下文预算？"}
  B -->|否| C["兼容路径：按前缀截取系统提示"]
  B -->|是| D["按需执行分层预裁剪，再执行全局规划"]
  D --> E{"系统提示满足预算？"}
  E -->|否| F["报告预算失败，不调用模型"]
  E -->|是| G["完整放入规划后的系统提示"]
  G --> H["先放当前消息，再按从新到旧尝试放历史"]
  C --> H
  H --> I["每次发送前检查序列化请求体"]
```

`emptyBodyChars(request)` 度量包含空 `system` 和空 `user` 的最小消息骨架，以及 `model`、`tools` 等请求字段。全局规划上限是 `min(budget.maxChars, max(0, maxInputChars - envelopeChars))`。`measure(parts)` 使用 `escapedChars(Role.build(...))`，即 JSON 字符串序列化长度减去外层引号，因此引号、反斜杠和换行的转义开销都会计入。规划和最终渲染复用同一个构建闭包；人格规则、角色卡和额外槽位虽然不可裁剪，仍计入度量。

### 全局规划：`planContextBudget`

`assertBudgetable(name, where)` 是 `dropOrder`、`trim` 和 `minChars` 的白名单守卫，只接受 `situation`、`memory`、`recent`、`taskReferences`。未知的 `parts` 键则不是错误：它们被忽略并报告 `ignored-extra-parts`。因此不能通过给 `parts` 添加新键来保留固定槽位。常规块缺失或为 `null` 时变为空字符串，非字符串报错；顺序去重，空数组报错。

规划器不修改输入。默认按 `recent → memory → situation → taskReferences` 回收空间；任务引用非空时总在配置的其他块之后处理。对每个非空块，若有裁剪器，则在 `minChars` 到原长度的范围内二分搜索能使**整个提示**达标的候选。`minChars` 是传给裁剪器的搜索下限，不保证整轮或整条记录的返回文本达到该长度。若裁剪无效、无法达标或没有裁剪器，则整块删除并继续。调用方应保证度量确定且无副作用，裁剪器返回不比原文本长的字符串，搜索范围内的可放置性随长度上限单调。结果包含 `version`、最终 `parts`、最后一次度量的 `charsUsed`、上限、`withinBudget`、删减和诊断；不可回收的开销仍超限时报告 `over-budget-residual`，也可能是自定义顺序未覆盖的参考块造成的。

### 分层预裁剪：`applyLayerQuotas`

`layerQuotas: true` 时，先分别对 `recent`、`memory`、`situation` 应用 `30%`、`20%`、`10%` 的上限，向下取整。每块以单独加入该块时相对 `measure({})` 的增量度量，包含该块带来的提示格式开销。预裁剪只对支持整轮的 `recent` 或已有记录的 `memory` 使用裁剪器；超额却没有裁剪器就整块清空，不使用全局规划的 `minChars`。任务引用不单独分配配额。之后仍执行全局规划，且使用默认顺序，而不是自定义 `dropOrder`。稳定层 `40%–60%`、平台协议 `5%` 是 `Brain` 摘要中的诊断目标，不是额外裁剪规则。

### 最终消息装配

`buildBudgetedMessages` 在预算开启时完整放置规划后的系统提示，无法容纳则抛错；关闭时按原始字符数最多尝试请求上限的 `55%` 作为系统前缀，仍检查实际序列化长度。剩余空间先给当前消息，必要时保留首尾；再尝试放入最多最近 `20` 条历史，优先尝试新的消息，每条可截取前缀，无法保留文本则移除。最终顺序为系统提示、按时间顺序排列的保留历史、当前用户消息。

## 模型交互、取消与可观测性

`applyRequestBudget` 在每个模型轮次发送前检查 `JSON.stringify(request).length`。工具结果使请求溢出时，先尝试压缩较大的工具消息内容，保留合法 JSON 和工具调用配对，不重排消息，也不修改返回给宿主的原始 `toolResults`。仍超限则抛出 `code: 'context-budget-overflow'`、`kind: 'budget'`，并在错误的 `toolResults` 中保留已执行的工具事实；这不是工具执行回滚。初始系统提示超限也使用该错误码，但细节是系统提示、包络及上限的长度。`Brain` 最多执行八轮工具调用；工具参数不是合法 JSON、缺少执行器或超轮次上限会报错，执行器抛错则转换为失败工具结果。

`fetchTextWithRetry` 对单轮最多尝试两次：首次超时、可重试网络错误或 HTTP `5xx` 可在等待 `200` 毫秒后重试。`combineSignals` 将宿主信号和当次超时信号传给请求，宿主取消不作为网络重试条件。`waitBeforeRetry` 内部的 `onAbort` 是局部监听器：取消时清除定时器、移除监听器并以取消原因拒绝等待；正常到期也移除监听器。该信号还传给 `executeTool`，但检索调用没有接收该信号。不要把单次请求超时当作整轮回复的时限。

`onEvent` 回调异常不会中断回合。`memory-retrieval` 记录适配器元数据、降级和回退；`memory-budget` 记录删减、配额、槽位或失败的结构化数据，不包含提示和工具结果正文。记忆摘要只在记录预算结果与最终文本匹配时附上，最多列 `20` 个省略 ID。预算成功摘要中的 `bodyChars` 等字段描述初始消息装配；后续工具轮的压缩另发 `stage: 'tool-round'` 事件。禁用上下文预算时，返回值的 `contextBudget` 为 `null`。模型层另发 `model-request`、`model-response` 和请求失败时的 `model-error`；后续 JSON 解析或工具校验错误并不都经过 `model-error` 分支。`model-error.message` 和返回的 `raw` 不属于预算摘要的无正文约束。

## 独立模型适配器：`createRuntimeProvider`

`packages/companion/src/model/runtime-provider.js` 的 `createRuntimeProvider(config, { fetch, clock } = {})` 返回 `{ complete }`。它与上文的 `Brain.reply` 是不同入口：不组装角色或记忆上下文，不执行工具，不解析会话动作，也不记录回合。调用方负责准备消息和预算。

- **配置与传输。** 显式提供 `baseUrl`、`model`、`apiKey`；三项均缺失或为空字符串，或 `fetch` 不可用时，抛出 `unavailable`。其余非法配置抛出 `invalid-config`。地址须为 HTTP(S)，且不能含用户信息、查询参数或片段；去掉路径尾部斜杠后追加 `/chat/completions`。使用 Bearer 认证发送非流式 POST，拒绝重定向。默认使用 `globalThis.fetch` 和系统时钟，可注入替身。注入的 `clock` 必须提供 `setTimeout`、`clearTimeout` 和 `now` 三个函数，否则配置校验会抛出 `invalid-config`。`now()` 应返回与 `Date.now()` 同单位的 Unix 时间戳（毫秒），用于计算剩余时限和日期形式的 `Retry-After` 等待时间。
- **请求契约。** `complete({ purpose, messages, outputSchema, maxInputChars, maxOutputTokens }, { signal } = {})` 要求非空白的 `purpose`、非空消息数组和两个正安全整数上限。消息只接受 `system`、`user`、`assistant`，且 `content` 必须是字符串。线上请求体只含 `model`、`messages`、`max_tokens` 和 `stream`，不含 `purpose` 或工具声明。可选 `outputSchema` 只支持由 `type`、`properties`、`required`、`additionalProperties`、`items`、`enum` 构成的有限子集；序列化后作为首条系统消息的指令，不使用服务端结构化输出参数。整个请求体的 UTF-16 码元数（含指令及 JSON 转义）超过 `maxInputChars` 时，发送前以 `invalid-config` 拒绝，不裁剪。
- **响应契约。** 只读取 `choices[0]`，返回 `{ text, usage? }`。空白正文、既非 `null` 或 `undefined`、也非 `stop` 的结束原因、工具或函数调用、无效 JSON 响应，以及正文不符合指定 schema，均报 `invalid-output`，不重试。`usage` 仅保留服务端提供的非负安全整数，映射为 `inputTokens`、`outputTokens`、`totalTokens`，不推算缺失值；有效的 `outputTokens` 超出上限时拒绝。检测到凭据或任一完整非空白用户正文的回显也拒绝；检查包含原文、JSON 转义及结构化输出重新序列化后的形式，不是通用脱敏。
- **截止时间与重试。** `timeoutMs` 默认 `30000`，一次 `complete` 的首次传输、退避、重试和响应读取共享同一时限。`maxRetries` 只接受 `0` 或 `1`（默认 `1`）。仅传输拒绝、HTTP `429` 或 `5xx` 可重试；等待取 `retryDelayMs`（默认 `200`）与可解析的 `Retry-After`（秒数或日期）所示等待时间的较大值。等待达到或超过剩余时限时不重试；最终 `429` 报 `rate-limited`，其他传输失败报 `transport-error`。
- **取消与清理。** 预取消不发送请求；适配器自己的 `onAbort` 通过 `stop('aborted')` 拒绝本次调用并中止内部信号，不传播宿主的取消原因。截止时间通过同一机制报 `timeout`。两者均不重试；退出时移除宿主监听器并清理截止和退避定时器。适配器生成的错误以固定代码作为 `message` 和 `code`，不附加失败 HTTP 正文或底层传输异常。

## 修改与验证

- 修改独立适配器时，从仓库根目录可运行 `node --test packages/companion/test/runtime-provider.test.mjs`。该测试用注入的 `fetch` 和时钟覆盖序列化上限、结构化响应校验、取消和超时清理、`Retry-After` 以及错误与回显处理。

- 修改 `Role.build` 的固定槽位、文本包装或截取上限时，同步检查 `brain.js` 的 `ROLE_RECENT_SLOT_MAX_CHARS`、`MEMORY_SLOT_MAX_CHARS`、度量闭包及实际请求体长度。添加可裁剪块时同时检查白名单、优先级与诊断；不要把稳定人格放进 `parts`。
- 修改检索或裁剪时，回归隐私拒绝不回退、记录顺序、完整回合后缀和转义字符开销。修改工具轮时，检查拒绝发送前的体积门槛与已执行结果是否仍可见。
- 定位用例：`packages/companion/test/context-budget.test.mjs`（纯规划）、`packages/companion/test/brain-context-budget.test.mjs`（请求预算）、`packages/companion/test/brain-recent-budget.test.mjs`（近期对话）、`packages/companion/test/brain-tools.test.mjs`（工具轮）、`packages/companion/test/memory-retrieval-wiring.test.mjs`（检索接线）。例如，从仓库根目录执行 `node --test packages/companion/test/context-budget.test.mjs packages/companion/test/brain-context-budget.test.mjs`。
- 全量入口由根 `package.json` 定义为 `npm run verify`（`npm test` 指向同一脚本）。`scripts/verify.mjs` 扫描 `*.test.mjs`；`.github/workflows/ci.yml` 在 Windows、Node.js 24 上运行离线验证，不验证真实模型或消息链路。参见[仓库构建、持续集成与文档](../../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

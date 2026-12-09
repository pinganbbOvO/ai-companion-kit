# 工具注册表与离线工具桩

`ToolRegistry` 是 Companion 的 E0 进程内工具执行入口。它校验并注册描述符，将调用参数转换为不可变快照，按调度、风险和显式确认规则决定是否执行，并记录执行状态。`createOfflineToolStubs()` 提供一个回显工具和两个共享内存计数器的工具，可用于独立验证这条调用链。源码位于 `packages/companion/src/tools/registry.js` 和 `packages/companion/src/tools/stubs.js`。参见[工具注册与确认总览](../tool_registry_and_confirmation.md)。

## 组件与依赖

```mermaid
flowchart LR
    A["调用方"] -->|"注册描述符或提交调用"| R["工具注册表"]
    S["离线工具桩工厂"] -->|"提供描述符与处理函数"| A
    R -->|"规范化并生成摘要"| J["严格 JSON 编码与 SHA-256"]
    A -->|"申请确认并提交决定"| B["确认代理"]
    R -->|"按工具名和参数摘要消费确认"| B
    R -->|"传入参数快照与取消信号"| T["已注册的处理函数"]
    R -->|"写入调用元数据"| L["内存审计与可选审计接收器"]
```

`registry.js` 使用 Node.js 的 `node:crypto` 计算摘要，通过 `ctx.confirmations` 接收确认代理。`stubs.js` 从注册表模块导入 `TOOL_RISK`，由调用方显式注册工厂返回的工具。这里的处理函数在同一进程运行，权限由注册描述符和调用上下文决定。离线桩仅操作内存。外部渠道的接口见[手机与音乐集成](../phone_mcp_and_music_integration.md)和[空间接口](../qzone_mcp.md)。

## 注册与查询接口

| 接口 | 行为 |
| --- | --- |
| `new ToolRegistry({ now, maxAudit } = {})` | `now` 默认为 `Date.now`，用于审计时间。`maxAudit` 默认为 `200`。时钟须为函数，容量须为正整数，否则抛出 `TypeError`。 |
| `register(tool)` | 校验描述符并按名称注册，返回冻结的摘要。描述符不合法时抛出代码为 `invalid-tool` 的错误，名称重复时抛出 `duplicate-tool`。 |
| `list()` | 按注册顺序返回新的摘要数组。每项含 `name`、`risk`、`requiresConfirmation`、`timeoutMs`、`sideEffect`、`allowedInScheduled`。 |
| `execute(name, args, ctx = {})` | 按注册名精确查找并异步返回 `{ ok, result?, error?, audit }`。处理函数正常返回 `undefined` 时省略 `result`。 |
| `audits()` | 返回当前缓冲区中的审计副本，每项及其 `args` 摘要均冻结。 |

`normalizeTool()` 要求描述符和 `schema` 都是普通对象，`execute` 是函数，`risk` 属于 `TOOL_RISK`。注册时会修剪名称首尾空白，修剪后至多 64 个字符，且匹配 `/^[a-z][a-z0-9]*(?:[._-][a-z0-9]+)*$/`。`timeoutMs` 接受 `1` 至 `60000` 的整数，默认 `5000`。`sideEffect` 和 `allowedInScheduled` 只识别布尔值 `true`。`schema` 仅在注册时检查对象类型，参数的业务约束由处理函数或上层适配器负责。源码见 `packages/companion/src/tools/registry.js` 的 `normalizeTool()`、`summarizeTool()` 和 `ToolRegistry`。

| `TOOL_RISK` 值 | 执行规则 |
| --- | --- |
| `read-only`、`reversible` | 当 `requiresConfirmation === true` 时要求确认。 |
| `confirm` | 始终要求确认。 |
| `high-risk` | 描述符标记为需要确认，执行路径以 `high-risk-denied` 拒绝。 |

风险级别与副作用标记独立。注册者通过 `sideEffect` 声明中断后是否需要将执行状态标记为可能已执行。调度调用须由调用方传入 `ctx.scheduled === true`，且工具须显式设置 `allowedInScheduled: true`。

## 参数快照与摘要

`canonicalizeArgs()` 接受 `null`、布尔值、字符串、有限数字、数组和普通对象。`execute()` 额外要求根值是普通对象，其原型可以是 `Object.prototype` 或 `null`。编码按字典序排列对象的可枚举自有字符串键，保留数组元素顺序。它拒绝负零、非有限数字、`undefined`、函数、符号、`bigint`、二进制值、循环引用及 `Date`、`Map`、`Set` 等非普通对象。数组必须稠密，参与编码的属性须为数据属性，编码器还会检查数组额外可枚举属性、自有符号键和对象中的 `__proto__` 键。

成功时返回冻结的 `{ ok: true, canonical, digest }`，摘要是对 `e0-json-v1\n` 加规范文本计算的 SHA-256 小写十六进制值。失败时返回冻结的 `{ ok: false, code: 'invalid-args', path, reason }`，其中对象路径段经掩码处理。`digestArgs()` 只返回摘要，失败时返回 `'unavailable'`。`execute()` 将规范文本解析并递归冻结，确认绑定使用同一次规范化的摘要，处理函数使用对应快照。调整编码规则会改变确认匹配和审计摘要，应同时检查注册表与确认代理测试。源码见 `packages/companion/src/tools/registry.js` 的 `encodeJsonValue()`、`canonicalizeArgs()`、`digestArgs()` 和 `deepFreeze()`。

## 执行顺序与确认

```mermaid
flowchart TD
    A["查找注册名并校验参数"] --> B["生成摘要与冻结快照"]
    B --> C["检查调度权限、高风险和预取消"]
    C --> D{"需要确认？"}
    D -->|"是"| E["检查确认 ID 并消费精确绑定"]
    D -->|"否"| F["执行并与超时、取消竞争"]
    E -->|"通过"| F
    A -->|"查找或校验失败"| G["记录审计并返回"]
    C -->|"拒绝或预取消"| G
    E -->|"缺少确认或消费失败"| G
    F --> G
```

需要确认时，调用方先用 `{ tool, risk, argsDigest }` 向代理申请确认，由上层提交决定，再把 `confirmations` 和 `confirmationId` 交给 `execute()`。确认 ID 匹配 `/^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/`。注册表同步调用 `consume(id, { tool, argsDigest })`，成功消费发生在工具启动之前。消耗后的确认在工具失败或超时后仍保持已消费状态。代理的生命周期和审批接口见[确认代理](tool_registry_and_confirmation_confirmation.md)。

| 启动前分支，按检查顺序 | 返回代码与处理 |
| --- | --- |
| 名称未注册或参数无效 | `unknown-tool` 或 `invalid-args`。 |
| 调度未授权或风险为 `high-risk` | `not-allowed-in-scheduled` 或 `high-risk-denied`。 |
| 外部信号已取消 | `cancelled`，审计标为 `not-started`，`retryable: true`。此时尚未消费确认。 |
| 缺少确认 ID 或代理缺少 `consume()` | `confirmation-required`，审计 `outcome` 为 `confirmation-required`。 |
| 确认 ID 格式错误或 `consume()` 抛错 | `confirmation-unknown`，审计 `outcome` 为 `denied`。 |
| 代理返回失败 | `confirmation-not-resolved` 映射为 `confirmation-required`，`confirmation-already-resolved` 映射为 `confirmation-consumed`。保留已知的 `confirmation-*` 代码，其余映射为 `confirmation-denied`。审计 `outcome` 为 `denied`。 |

启动前分支统一标记 `not-started`，除预取消外均标记 `retryable: false`。源码见 `packages/companion/src/tools/registry.js` 的 `ToolRegistry.execute()` 和 `normalizeGateCode()`。

## 超时、取消与错误

进入执行阶段时，注册表创建内部 `AbortController`，将冻结参数和浅拷贝的上下文传给处理函数。上下文移除 `confirmations`、`confirmationId` 和原始 `signal`，并注入内部 `signal`。`Promise.race()` 等待处理函数、超时或外部取消。超时和外部取消会触发内部信号，结束后清理计时器及外部监听器。中断采用协作式取消，处理函数需响应信号才会停止。

| 事件 | `audit.outcome` | `audit.execution` | `audit.retryable` |
| --- | --- | --- | --- |
| 正常返回 | `ok` | `completed` | `false` |
| 无副作用工具超时 | `timeout` | `not-completed` | `true` |
| 有副作用工具超时 | `unknown` | `possibly-executed` | `false` |
| 启动后取消 | `cancelled` | 按 `sideEffect` 选择 `possibly-executed` 或 `not-completed` | 仅无副作用时为 `true` |
| 处理函数抛错或拒绝 | `error` | 按 `sideEffect` 选择 `possibly-executed` 或 `not-completed` | `false` |

超时和取消的返回代码分别为 `timeout`、`cancelled`。处理函数异常统一映射为 `tool-error`，例如离线桩内部抛出的 `invalid-args` 经注册表执行后会变成 `tool-error`。重试由调用方决定。确认工具再次执行仍须提供可消费的有效确认。源码见 `packages/companion/src/tools/registry.js` 的 `ToolRegistry.execute()`。

## 审计数据

`ToolRegistry.#finish()` 为每次调用结果写入 `tool`、`risk`、`sideEffect`、`args: { count, digest }`、`outcome`、`code`、`execution`、`retryable`、`durationMs`、`at`，并在进入确认检查且提供非空 ID 时附带 `confirmationId`。`count` 是顶层可枚举自有键数，未知工具或参数无效时使用 `{ count: 0, digest: 'unavailable' }`。格式不合规的名称或确认 ID 在审计中使用 `invalid`。审计只包含这些元数据，工具返回值通过 `result` 单独交付，处理函数的原始异常也由固定错误消息替代。

默认缓冲区保留最近写入的 200 条，超出容量时移除最旧条目。`ctx.auditSink` 可为函数或提供 `record(entry)` 的对象，接收冻结的审计副本。接收器同步抛出的异常会被吞掉，返回值也不会被等待。源码见 `packages/companion/src/tools/registry.js` 的 `#finish()`、`copyAudit()` 和 `audits()`。

## 离线工具桩

`createOfflineToolStubs()` 每次创建独立的计数器，初始值为 `0`。返回值包括冻结的 `tools` 数组、恢复初值的 `reset()` 和返回新对象 `{ counter }` 的 `snapshot()`。三项工具的超时均为 `1000` 毫秒，均无需确认。

| 名称 | 参数和返回值 | 调度与副作用 |
| --- | --- | --- |
| `offline.echo` | `text` 必须是去掉首尾空白后非空且原长度最多 200 的字符串。返回 `{ text, offline: true }`，保留原字符串。 | `read-only`，允许调度，无副作用。 |
| `offline.counter.increment` | 省略 `by` 时取 `1`，有效值为绝对值不超过 `100` 的非零整数。返回 `{ before, after, undo }`，其中 `undo` 指向 `offline.counter.set` 并携带先前值。 | `reversible`，禁止调度，有副作用。 |
| `offline.counter.set` | `value` 须为 `0` 至 `1000` 的整数。返回 `{ before, after }`。 | `reversible`，禁止调度，有副作用。 |

`increment` 仅限制单次步长，累计值可以超出 `set` 的范围。`undo` 是供调用方使用的描述符。先前值超出 `0` 至 `1000` 时，`set` 会拒绝该参数。工具的 `schema` 声明 `additionalProperties: false`，但当前注册表和桩函数都只执行各自的实现校验，额外的严格 JSON 键可随参数传入。源码见 `packages/companion/src/tools/stubs.js` 的 `createOfflineToolStubs()` 与 `requireText()`。

## 本地验证与变更检查

`packages/companion/package.json` 声明 ESM 和 Node.js `>=18`，工具文件通过源码路径引用，`exports` 没有工具子路径。根 `package.json` 将 `npm test` 和 `npm run verify` 指向 `scripts/verify.mjs`。构建与验证入口见[仓库构建与文档检查](../../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

从仓库根目录运行定向测试。

```sh
node --test packages/companion/test/tool-registry.test.mjs packages/companion/test/tool-confirmation.test.mjs
```

- 修改描述符或参数编码时，检查注册、重复注册、非法描述符、快照及摘要相关断言。测试见 `packages/companion/test/tool-registry.test.mjs`。
- 修改执行门或确认字段时，联合检查拒绝分支、精确绑定和一次性消费。测试见 `packages/companion/test/tool-registry.test.mjs` 与 `packages/companion/test/tool-confirmation.test.mjs`。
- 修改取消、超时、审计或离线桩时，检查副作用状态、重试标记、审计字段和工具返回值。测试见 `packages/companion/test/tool-registry.test.mjs`。

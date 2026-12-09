# 工具确认代理

`createConfirmationBroker` 为需要显式确认的工具调用维护进程内状态。每条确认绑定一个工具名和一个参数摘要，批准后只能成功消费一次。工具注册表在启动工具前检查并消费确认。源码位于 `packages/companion/src/tools/confirmation.js` 和 `packages/companion/src/tools/registry.js`。参见[工具注册与确认](../tool_registry_and_confirmation.md)和[工具注册表](tool_registry_and_confirmation_registry.md)。

## 组件交互

```mermaid
sequenceDiagram
    participant C as 上层调用方
    participant B as 确认代理
    participant R as 工具注册表
    C->>C: 使用 digestArgs 计算参数摘要
    C->>B: request(intent) 登记确认
    B-->>C: 返回待确认快照
    C->>B: resolve(id, decision) 提交决定
    C->>R: execute(name, args, ctx) 提交工具调用
    R->>R: 校验参数和执行策略
    opt 通过前置检查且工具要求确认
        R->>B: consume(id, binding) 核对工具名与摘要
        B-->>R: 返回消费结果
        alt 消费成功
            R->>R: 启动工具
        else 消费失败
            R-->>C: 返回拒绝结果与执行审计
        end
    end
```

上层负责取得用户决定、调用 `resolve` 并维持同一代理实例。代理以 `id` 查找记录，以 `tool` 和 `argsDigest` 核对动作绑定，`risk` 只作为记录元数据。构造 `intent` 时使用注册表的 `digestArgs(args)`，以便与执行时基于规范化参数计算的摘要一致。`digestArgs` 对无法规范化的输入返回 `unavailable`，该值会被 `request` 拒绝。依据 `confirmation.js` 的 `normalizeIntent`、`consume` 和 `registry.js` 的 `digestArgs`、`ToolRegistry.execute`。

`ToolRegistry.execute` 在检查参数、计划任务限制、E0 高风险禁用规则和启动前取消信号后，才处理确认。需要确认时通过 `ctx.confirmations` 和 `ctx.confirmationId` 接入代理。缺少 ID 或可调用的 `consume` 会返回 `confirmation-required`。无效 ID 或消费异常按 `confirmation-unknown` 处理。消费失败的执行审计标记为未启动且不可重试。确认一旦消费，后续工具失败、超时或取消也会保留消费状态。依据 `packages/companion/src/tools/registry.js` 的 `ToolRegistry.execute`。参见[工具注册表](tool_registry_and_confirmation_registry.md)。

## 工厂与接口

`createConfirmationBroker(options)` 返回冻结的同步方法对象。默认 `now = Date.now`，`idFactory` 调用 `node:crypto` 的 `randomUUID()`，`ttlMs = DEFAULT_CONFIRMATION_TTL_MS`（300000 毫秒），`maxHistory = 100`。`now` 和 `idFactory` 必须是函数，`ttlMs` 和 `maxHistory` 必须是正整数，违反时抛出 `TypeError`。测试可注入时钟和 ID 工厂以复现到期边界和重复 ID。依据 `packages/companion/src/tools/confirmation.js` 的 `createConfirmationBroker`。

| 方法 | 输入与返回 |
| --- | --- |
| `request(intent)` | 接收普通对象，包括原型为 `null` 的对象。登记 `pending` 记录并返回冻结快照。意图或生成的 ID 格式错误时抛出 `TypeError`，ID 已存在时抛出 `Error`。 |
| `resolve(id, decision)` | 处理待确认记录。`true` 或具有 `approved === true` 的普通对象表示批准，其余决定记为拒绝。批准和拒绝都返回 `{ ok: true, status, id, tool }`，调用方通过 `status` 区分决定。 |
| `consume(id, binding = {})` | 验证已批准记录的 `binding.tool` 和 `binding.argsDigest`。匹配后设置 `consumedAt` 并返回 `{ ok: true, status, id, tool }`。 |
| `pending()` | 遍历记录以处理到期，返回仍待确认的冻结快照数组，顺序与登记顺序一致。 |
| `audit()` | 返回按追加顺序排列的近期审计数组副本。条目被冻结，读取审计不会触发过期检查。 |

`request` 对 `tool` 去除首尾空白，再按 `^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$` 校验。生成的 `id` 使用同一规则直接校验。`argsDigest` 去除首尾空白并转为小写，结果须为 64 位十六进制字符串。`risk` 接受 `read-only`、`reversible`、`confirm`、`high-risk` 和 `unknown`，其他值归为 `unknown`。`consume` 在匹配时同样去除工具名和摘要的首尾空白，并将摘要转为小写。依据 `packages/companion/src/tools/confirmation.js` 的 `normalizeIntent`、`request` 和 `consume`。

## 状态与错误

```mermaid
flowchart LR
    A["登记请求"] --> B["待确认"]
    B -->|批准| C["已批准"]
    B -->|拒绝| D["已拒绝"]
    B -->|检查时已达截止时间| E["已过期"]
    C -->|绑定匹配| F["已消费"]
    C -->|绑定不匹配| C
```

`createdAt` 取登记时间，`expiresAt = createdAt + ttlMs`。`resolve`、`consume` 和 `pending` 惰性检查到期。只有 `pending` 在 `now() >= expiresAt` 时变为 `expired`，并将实际检查时间记为 `resolvedAt`。正常批准或拒绝也会设置 `resolvedAt`。当前实现允许已经批准的记录在原截止时间之后消费。

`resolve` 和 `consume` 的状态拒绝返回 `{ ok: false, status, code }`。下表对应 `packages/companion/src/tools/confirmation.js` 的 `CONFIRMATION_STATUS`、`CONFIRMATION_ERROR` 及两个方法的分支。

| 条件 | `status` | `resolve` 的 `code` | `consume` 的 `code` |
| --- | --- | --- | --- |
| ID 不存在 | `unknown` | `confirmation-unknown` | `confirmation-unknown` |
| 已过期 | `expired` | `confirmation-expired` | `confirmation-expired` |
| 仍待确认 | `pending` | 接受决定 | `confirmation-not-resolved` |
| 已拒绝 | `denied` | `confirmation-already-resolved` | `confirmation-denied` |
| 已批准但绑定不匹配 | `approved` | `confirmation-already-resolved` | `confirmation-mismatch` |
| 已批准且绑定匹配 | `approved` | `confirmation-already-resolved` | 消费成功，返回 `consumed` |
| 已消费 | `consumed` | `confirmation-already-resolved` | `confirmation-consumed` |

文件头对不匹配使用了“不能重试”的表述。实际 `consume` 在绑定不匹配时保留 `approved`，之后匹配原始工具名和摘要的调用仍能消费同一条确认。该行为由 `packages/companion/test/tool-confirmation.test.mjs` 中先提交错误摘要和工具名、再提交正确绑定的用例明确断言。

## 数据保留与审计

- 记录快照包含 `id`、`tool`、`risk`、`argsDigest`、`status`、`createdAt`、`expiresAt`、`resolvedAt` 和 `consumedAt`。后两项初始为 `null`。快照保留读取当时的字段值。依据 `packages/companion/src/tools/confirmation.js` 的 `request` 和 `snapshot`。
- 审计条目包含 `at`、`action`、`id`、`tool`、`risk` 和 `argsDigest`。登记、批准、拒绝、过期和消费分别追加 `request`、`approved`、`denied`、`expired` 和 `consume`。失败调用若触发待确认记录过期，会留下 `expired` 条目。请求正文、凭据和额外的决定字段均不进入记录或审计。依据同文件的 `normalizeIntent`、`remember`、`expire`、`resolve` 和 `consume`。
- `maxHistory` 限制审计条目数，达到上限后按追加顺序淘汰最早的条目。记录 `Map` 随代理实例存在且没有清理逻辑，已结束记录仍参与 ID 去重。`pending()` 的扫描范围因此包含该实例的全部记录。依据同文件的 `createConfirmationBroker`、`remember` 和 `pending`。

## 测试与变更影响

- `packages/companion/test/tool-confirmation.test.mjs` 覆盖待确认快照与隐私字段、非法输入、一次性消费、拒绝、过早消费、绑定不匹配、到期边界、未知和重复 ID、审计动作顺序以及默认配置。修改状态转换或快照字段时应同步检查对应断言。
- 修改摘要规范化、ID 格式或错误码时，应同时核对 `packages/companion/src/tools/registry.js` 的 `digestArgs`、`ToolRegistry.execute` 和 `normalizeGateCode`，以及注册表测试 `packages/companion/test/tool-registry.test.mjs`。
- 从仓库根目录运行 `node --test packages/companion/test/tool-confirmation.test.mjs packages/companion/test/tool-registry.test.mjs` 可定位确认与注册表的回归。根目录 `package.json` 声明 Node.js `>=18`，其中 `npm test` 与 `npm run verify` 都调用 `scripts/verify.mjs`。参见[构建与验证](../../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

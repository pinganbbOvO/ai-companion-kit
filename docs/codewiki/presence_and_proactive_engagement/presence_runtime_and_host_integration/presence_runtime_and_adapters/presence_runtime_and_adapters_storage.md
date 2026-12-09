# 在场状态持久化

`packages/companion/src/presence/persistence.js` 的 `createPresenceStateStore(options)` 为单个入口创建同步文件存储。它只保存恢复所需的在场状态、会话锚点、累计时长、冷却时间和投递台账。它不采集信号、不推导状态、不调度任务，也不发送消息。读回时若快照无效，整个快照都不用于恢复，不从残缺字段猜测状态。

## 组件边界

```mermaid
flowchart LR
    H["宿主"] -->|指定文件路径| P["状态存储"]
    H -->|显式启动恢复| S["在场会话"]
    S -->|读取或保存会话快照| P
    S -->|观测与状态恢复| R["运行时桥"]
    Q["QQ 适配器"] -->|登记尝试与结算、查询限额| S
    P -->|同步读取与替换| F["单入口 JSON 文件"]
```

- [在场会话](../presence_monitoring_and_interaction/presence_monitoring_and_interaction_session.md)（`packages/companion/src/presence/session.js`）：`createPresenceSession` 接收带 `load()` 和 `save()` 的可选存储；`persist` 保存 `buildSnapshot` 生成的快照。`restore()` 不重放事件、不生成意图；成功加载后恢复会话字段，并在下一拍跳过停机间隔的时长累计。读不到状态时，`restore()` 保留当前运行时状态，因此启动时应在新会话上调用，而不是把它当作清空操作。
- [运行时桥](presence_runtime_and_adapters_bridge.md)（`packages/companion/src/presence-runtime.js`）：运行时快照不是磁盘文件格式。会话从存档重建用于运行时恢复的快照，且不采用存档配置或重放旧事件。
- [QQ 适配器](presence_runtime_and_adapters_qq.md)（`packages/companion/src/presence/qq-adapter.js`）：通过会话记录投递结果，不直接读写文件。路径由宿主选择；源文件约定的示例分别为 `data/presence-web-state.json` 和 `data/presence-qq-state.json`，不是内置默认值。不同入口不能共用一份文件。

## 公共接口与配置

`createPresenceStateStore(options)` 等价于 `new PresenceStateStore(options)`；类可用具名或默认导入。`file` 和 `maxAgeMs` 是只读访问器。

| 选项 | 默认值 | 行为 |
| --- | --- | --- |
| `file` | 无，必填 | 必须是非空白字符串，否则构造时抛 `TypeError`。相对路径在构造时用 `path.resolve` 解析。 |
| `now` | `() => Date.now()` | 注入同步时钟，返回有限毫秒数字或有效 `Date`；非函数选项回退到默认时钟。时钟抛错或返回无效值时按时钟不可用处理。 |
| `maxAgeMs` | 7 天 | 快照最大年龄；只在读取时判断。 |
| `maxBytes` | 64 KiB | 读取时检查文件大小；写入时检查序列化结果的 UTF-8 字节数。 |
| `maxLedgerEntries` | 128 | 归一化后保留的台账尾部条数。 |

三个数值选项先经 `Number(...)` 转换，有限且大于零才截断为整数，否则回退默认值。调用方应传正整数：`0 < n < 1` 会被截断为 `0`，尤其台账截尾使用 `slice(-maxEntries)`，此时保留全部条目，并非关闭台账。

| 方法 | 返回契约 |
| --- | --- |
| `load()` | `{ ok, state, diagnostics }`。只有 `ok === true` 且 `state !== null` 才有可恢复快照。 |
| `save(state)` | 成功为 `{ ok: true, persisted: true }`；失败为 `{ ok: false, persisted: false, error }`。 |
| `clear()` | 删除目标文件；文件已不存在也返回 `{ ok: true }`。失败返回 `{ ok: false, error }`。不清空会话内存，也不扫描临时文件。 |

## 磁盘格式与隐私边界

磁盘文件是 UTF-8 JSON 对象。下表除 `kind` 外的键由 `PRESENCE_STATE_KEYS` 定义；`load()` 返回的 `state` 不含 `kind`。

| 字段 | 保存值与归一化规则 |
| --- | --- |
| `kind` | 写为 `presence-state`（`PRESENCE_STATE_KIND`）；读取允许省略，存在但值不同则拒绝。 |
| `version` | 写为 `1`（`PRESENCE_STATE_VERSION`）；读取允许省略。若传入版本，当前实现检查 `Number` 转换后是否有限且截断为 `1`，不是严格的数字类型比较。 |
| `state` | 必填枚举：`unknown`、`present`、`idle`、`away`。 |
| `updatedAt` | 非负毫秒时间戳。保存时由存储时钟重写；读取时必填，时钟可用时最多容忍比当前时间快 5 分钟。 |
| `sessionStartedAt` | 会话起点，非负毫秒时间戳；缺省或 `null` 归一化为 `null`。 |
| `activeMs` | 累计时长，非负整数；缺省或 `null` 归一化为 `0`。 |
| `cooldowns` | 仅含 `welcome`、`break`、`proactive`（`PRESENCE_COOLDOWN_KEYS`）。各值是非负毫秒时间戳或 `null`；缺省以 `null` 补齐。 |
| `deliveredIds` | 合法台账字符串数组，缺省或 `null` 归一化为 `[]`。任一条无效即拒绝整个快照。 |

时间值接受有限数字，保存侧也接受有效 `Date`；归一化先截断再检查非负，不解析数字字符串或 ISO 日期字符串。只有 `updatedAt` 做未来时间检查；存储不检查会话起点与其他时间字段的先后关系。

`save()` 通过 `normalizeStateValue` 重建对象，丢弃未知顶层字段与未知冷却键；`load()` 则拒绝这些未知键。没有可扩展的正文槽位，消息、窗口标题、应用名、URL、账号和转写等额外属性不会被保存。台账 `id` 只做格式检查，不做内容脱敏；调用方必须使用不携带正文或身份信息的内部标识。文件仍含活动时间与行为元数据，并非匿名或加密记录。

### 投递台账

- `presenceLocalDayKey(value)` 用进程的本地时区生成 `YYYY-MM-DD`，不使用 UTC 日界；普通无效输入（如字符串或无效 `Date`）返回空字符串。
- `formatPresenceLedgerEntry({ dayKey, status, id })` 生成 `YYYY-MM-DD|status|id`，非法字段返回 `null`。日期只校验格式，不校验日历有效性；标识先去除首尾空白，再要求长度为 1–120 且不能含空白或 `|`。`parsePresenceLedgerEntry(entry)` 返回 `{ dayKey, status, id }` 或 `null`。
- `PRESENCE_LEDGER_STATUSES` 允许 `attempting`（发送前登记）、`sent`（有可核对回执）、`accepted`（平台受理但未确认送达）、`partial`（部分发送）、`failed`（失败）、`unknown`（结果不明）、`skipped`（未尝试）。`isPresenceDeliveredEntry` 按 `PRESENCE_DELIVERED_LEDGER_STATUSES` 匹配 `sent` 和 `accepted`，用于每日额度，**不等同于确认送达**。
- 存储只对完整字符串去重，保留第一次出现的顺序，再截取尾部，不按日期排序或清理，也不合并不同状态的同一标识。按标识更新由会话的 `recordDelivery` 完成。台账受快照有效期和条数限制，不是永久投递历史。

## 读回流程与诊断

```mermaid
flowchart TD
    A["检查文件存在性、类型与大小"] -->|检查通过| B["读取 UTF-8 并解析 JSON"]
    B --> C["检查文件类型标记并严格归一化"]
    C --> D{"时钟可用？"}
    D -->|否| E["返回快照与时钟诊断，不做年龄判断"]
    D -->|是| F{"快照年龄超过上限？"}
    F -->|是| G["返回无状态与过期诊断"]
    F -->|否| I["返回有效快照"]
    A -->|不存在| J["正常返回无状态"]
    A -->|其他检查失败| K["拒绝恢复并返回诊断"]
    B -->|读取或解析失败| K
    C -->|校验失败| K
```

| `diagnostics[0].code` | `ok` | `state` | 含义 |
| --- | --- | --- | --- |
| 无诊断 | `true` | 快照 | 读取和校验成功。 |
| `absent` | `true` | `null` | 文件状态查询返回 `ENOENT`。 |
| `expired` | `true` | `null` | `now - updatedAt > maxAgeMs`；刚好等于上限仍可恢复。`detail` 是年龄毫秒数字符串。 |
| `clock-unavailable` | `true` | 快照 | 跳过未来时间与过期判断；仍需通过其余校验。 |
| `unreadable` | `false` | `null` | 状态查询或读取失败，`detail` 为系统错误码或 `io-error`。 |
| `not-a-file` / `oversized` | `false` | `null` | 目标不是常规文件或超过字节上限；超限时 `detail` 为文件大小字符串。 |
| `incompatible-version` | `false` | `null` | 版本校验失败，不自动迁移。 |
| `corrupt` | `false` | `null` | `detail` 区分 `invalid-json`、`not-an-object`、`wrong-kind`、`unexpected-fields`、`unexpected-cooldown-keys` 或其他字段错误。 |

诊断以 `load()` 实现和 `packages/companion/test/presence-persistence.test.mjs` 的断言为准：未知顶层键对外是 `code: 'corrupt', detail: 'unexpected-fields'`，不是文件头注释中单列的 `unexpected-fields` 诊断码。读取不自动删除、修复或重写过期和损坏文件。

## 保存、替换与发送前登记

`save()` 先获取时钟、盖时间戳并归一化，再序列化并比较字节数；这一阶段失败不会触碰目标文件。时钟无效返回 `clock-unavailable`，非法状态返回归一化错误，序列化失败返回 `unserializable-state`，超限返回 `state-too-large`。通过校验后递归创建父目录，将完整 JSON 写到同目录的 `<file>.tmp-<pid>-<seq>`，再通过 `renameSync` 替换目标。文件操作失败时尽力删除本次临时文件并返回系统错误码或 `io-error`。这是单文件原子替换，不包含 `fsync`、多进程锁或快照合并；不能把 `persisted: true` 理解为断电恢复保证。部署时应为每份文件指定一个写入方，避免覆盖其他进程刚提交的状态。

```mermaid
sequenceDiagram
    participant Q as QQ 适配器
    participant S as 在场会话
    participant P as 状态存储
    participant T as 发送接口
    Q->>S: 记录 attempting
    S->>P: 保存更新后的完整快照
    P-->>S: 返回保存结果
    S-->>Q: 返回记录与持久化结果
    alt 配置了存储但未保存
        Note over Q: 返回记账失败，不调用发送接口
    else 保存成功或使用纯内存模式
        Q->>T: 发起发送
        T-->>Q: 返回结果或抛错
        Q->>S: 按结果更新同一标识的台账条目
        S->>P: 如配置存储且启用变更持久化，则保存快照
    end
```

配置存储时，`createPresenceQQAdapter` 在发送前依据 `persisted` 决定是否继续。若发送已经尝试但结算写入失败，旧的 `attempting` 仍可在成功恢复且条目仍保留时让 `hasSettled(id)` 判重，不应把它当作送达凭证。这不是消息重试队列，也不提供跨入口的去重保证。修改会话的 `persistOnChange` 或保存返回契约时，必须检查这条发送前路径。

## 使用示例与验证

```js
import { createPresenceStateStore } from './packages/companion/src/presence/persistence.js';

const store = createPresenceStateStore({ file: 'data/presence-web-state.json' });
const loaded = store.load();
const restored = loaded.ok ? loaded.state : null;
// 宿主应在真实状态变化后保存新快照；这里只展示最小合法输入。
const result = store.save({ state: restored?.state ?? 'unknown', activeMs: 0 });
if (!result.ok) throw new Error(result.error);
```

上例只演示存储接口；实际接入应将 `store` 传给 `createPresenceSession`，由会话显式恢复和保存，不要把运行时快照直接写入此格式。

在仓库根目录运行：

```sh
node --test packages/companion/test/presence-persistence.test.mjs
npm run verify
```

- `packages/companion/test/presence-persistence.test.mjs` 使用固定时钟与临时目录，覆盖字段白名单、正文隔离、写入和替换、损坏拒绝、版本与时间检查、过期、大小上限、幂等清空、台账编解码，并检查模块不联网、不安装定时器。
- 根 `package.json` 将 `verify` 和 `test` 都映射到 `node scripts/verify.mjs`；`scripts/verify.mjs` 自动发现并按目录运行 `*.test.mjs`。修改格式或恢复语义时，再核对 `packages/companion/test/presence-session.test.mjs` 和 `packages/companion/test/presence-qq-adapter.test.mjs`，分别检查会话恢复与发送记账对存储契约的依赖。
- 修改白名单或版本时，应成对更新写入与读取，并用旧格式、额外字段、无效字段与完整往返测试明确兼容性。修改台账状态或容量时，应同时核对会话按标识去重、按本地日计额以及 QQ 发送前登记；不要以扩大字段集合为由把消息内容写进快照。

上级模块：[在场运行时与适配器](../presence_runtime_and_adapters.md)。

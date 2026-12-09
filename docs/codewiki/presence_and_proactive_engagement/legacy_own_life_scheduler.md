# 旧版静默生活调度器

`@companion/own-life` 按本地时间和上次成功投递时间，决定何时向宿主交付一条角色提示。调度器只调用注入的 `deliver(text)`，不访问 QQ、不调用模型或工具，也不判断用户是否在线。提示是否仅进入模型上下文而不出现在聊天中，由宿主的投递实现决定。

## 组件与集成边界

`packages/own-life/package.json` 将包声明为私有 ES 模块，入口为 `src/own-life.js`，不声明第三方依赖。`packages/own-life/src/own-life.js` 提供同名命名导出和默认导出 `createOwnLife`，另导出 `DEFAULT_TEXT_DAY`、`DEFAULT_TEXT_MIDNIGHT`。模块直接依赖 `node:fs`、`node:path` 和 Node.js 定时器；不直接依赖陪伴运行时。

```mermaid
flowchart LR
    A["宿主：创建实例并注入回调"] --> B["createOwnLife：载入状态并提供实例方法"]
    C["定时器或宿主显式调用"] --> D["tick：判断是否投递"]
    B --> D
    D --> E["fire：选择文案、投递并记账"]
    E -->|仅传提示文本| F["deliver：宿主控制投递去向"]
    G["本地 JSON 状态文件"] -->|创建时读取| B
    E -->|成功后尝试写入| G
```

源码顶部的 `bridge.js` 示例展示了一种接法：宿主在回调闭包中绑定会话键，再调用 `deliverPrompt(key, text, { silent: true, wakeReason: 'own-life' })`。这是接入示例，不代表调度器会自动注册到运行时；`key` 只在创建时检查是否为真值，不传给 `deliver`，也不用于隔离状态文件。在线事件、会话适配和宿主启动见[在线感知运行时与宿主集成](presence_runtime_and_host_integration.md)；面向用户的主动联系判定见[唤醒与主动联系策略](wake_and_proactive_contact_policy.md)。不要把本模块的安静时段和日上限当作这些路径的通用策略。

## 构造选项与实例接口

以下选项由 `packages/own-life/src/own-life.js` 的 `createOwnLife(opts)` 读取。除要求 `key` 为真值、`deliver` 为函数外，构造器不校验选项格式。

| 选项 | 默认值 | 用途 |
| --- | --- | --- |
| `key` | 无，必填 | 宿主提供的会话标识；缺少时抛出 `own-life: 缺 key`。 |
| `deliver` | 无，必填 | 接收一条文本；可同步返回或返回 Promise。不是函数时抛出 `own-life: 缺 deliver`。 |
| `statePath` | 无 | 本地 JSON 路径；省略时状态只在实例内存中保留。 |
| `intervalMs` | `2.5 * HOUR` | 普通提示相对于上次成功触发的最短间隔，单位为毫秒。 |
| `quiet` | `[3, 8]` | 本地小时范围，含起点、不含终点；起点大于终点时跨日，相等时不屏蔽任何小时。 |
| `midnightAt` | `'23:30'` | 当日本地深夜提示阈值。 |
| `maxPerDay` | `6` | `tick()` 的当日成功投递上限，普通与深夜提示共用。 |
| `enabled` | `true` | 创建时确定的 `tick()` 开关，无运行时设置方法。 |
| `textDay`、`textMidnight` | `DEFAULT_TEXT_DAY`、`DEFAULT_TEXT_MIDNIGHT` | 普通文案建议发说说、写日记、画画、玩手机或休息；深夜文案提示不要联系指定对象。这些是文本，不是工具调用或权限控制。 |
| `log` | 带 `[own-life]` 前缀的 `console.log` | 记录启停、投递结果和写入错误；自定义日志函数应避免抛异常。 |

| 方法 | 行为 |
| --- | --- |
| `start()` | 每 60 秒执行一次 `tick()`，另注册一次约 90 秒后的检查。不立即投递；60 秒轮询通常早于 90 秒检查。轮询存在时重复调用无效。 |
| `stop()` | 清除轮询并记录停止；不清除未到期的 90 秒检查，不中止在途投递，也不禁止后续显式调用。 |
| `tick(nowTs = Date.now())` | 执行一次策略判断，可传毫秒时间戳用于验证；无需先调用 `start()`。 |
| `fireNow()`、`fireMidnightNow()` | 直接调用 `fire`，分别投递普通或深夜文案。绕过 `enabled`、安静时段、跨日重置、日上限、深夜去重和普通间隔；仍受实例内 `busy` 限制，成功后仍记账。 |
| `snapshot()` | 浅拷贝状态并附加 `enabled`、`intervalMs`、`quiet`、`midnightAt`；不包含 `maxPerDay` 或 `busy`。`quiet` 仍是共享数组引用，不应通过快照修改它。 |

在 Node.js 中，`start()` 对两个定时器调用 `unref()`，它们不会单独保持进程运行。定时器回调会吞掉 `tick()` 拒绝；`enabled: false` 并不阻止 `start()` 创建定时器，只让 `tick()` 返回 `disabled`。因此不要将 `stop()` 或 `enabled: false` 当作所有投递入口的硬停机开关；例如快速停止再启动，可留下来自两次启动的一次性检查。

## 策略顺序与投递结果

`tick` 用进程本地时区判定日期和时段，普通间隔则比较毫秒时间戳。深夜分支优先于普通间隔，但不优先于安静时段或日上限；如果已成功发过深夜提示，仍可在普通间隔满足时进入普通分支。`pastMidnightSlot` 使用 `mh || 23` 和 `mm || 30`，所以 `'22:00'` 实际按 22:30 比较，`'00:15'` 实际按 23:15 比较。不要将此解析逻辑当成严格的 `HH:mm` 校验。

```mermaid
flowchart TD
    A["tick：取本地时间"] --> B{"已启用？"}
    B -->|否| C["跳过：disabled"]
    B -->|是| D{"处于安静时段？"}
    D -->|是| E["跳过：quiet"]
    D -->|否| F["本地日期有变则重置日计数"]
    F --> G{"达到日上限？"}
    G -->|是| H["跳过：daily-cap"]
    G -->|否| I{"达到深夜阈值且当日未发深夜提示？"}
    I -->|是| J["fire：midnight"]
    I -->|否| K{"普通间隔已满？"}
    K -->|是| L["fire：day"]
    K -->|否| M["跳过：not-yet"]
    J --> N{"已有投递在途？"}
    L --> N
    N -->|是| O["跳过：busy"]
    N -->|否| P["等待 deliver 完成"]
    P -->|正常返回或兑现| Q["更新状态并尝试写入文件"]
    P -->|抛异常或拒绝| R["记录错误，不计入成功次数"]
    Q --> S["释放 busy"]
    R --> S
```

`tick` 和手动方法正常情况下返回 Promise，结果为 `{ ok: true, kind, at }`、`{ ok: false, skipped }` 或 `{ ok: false, error }`。`kind` 为 `'day'` 或 `'midnight'`；`at` 记录触发时间而非回调完成时间。`fire` 和 `tick` 均使用 `packages/companion/src/autonomy/controller.js` 导出的 `now` 读取时钟；`fire` 的触发时间和 `tick` 的策略判断因此通过该依赖取得时间。`fire` 不检查 `deliver` 的返回值，只有抛异常或拒绝才会判为投递失败；宿主若以 `false` 表示失败，需要在适配层转为异常。模块没有超时、排队或专门的重试机制：回调一直未完成会持续占用 `busy`，失败后则由下次检查重新判断资格。

## 状态与重启

`createOwnLife` 初始状态为 `{ lastFiredAt: 0, lastDay: '', firedToday: 0, lastMidnightDay: '' }`。有 `statePath` 时同步读取 UTF-8 JSON，去掉开头的 BOM 后将对象浅合并到默认状态。不校验字段值；读取或解析异常被静默忽略。

| 字段 | 更新规则 |
| --- | --- |
| `lastFiredAt` | 任一文案成功交付后，保存本次触发时间戳；深夜提示也会推迟下一次普通提示。 |
| `lastDay`、`firedToday` | `tick()` 通过开关和安静时段检查后，发现本地日期变化即重置计数；成功的 `fire()` 写入触发日期并将计数加一。手动入口不先重置，跨日手动触发可能把旧日计数带入新一天。 |
| `lastMidnightDay` | 深夜文案成功交付后写入本地日期 `YYYY-MM-DD`，供后续 `tick()` 去重。 |

`save()` 在成功投递后同步创建父目录并直接覆写 JSON。仅发生跨日重置而没有成功投递时，不会单独保存。写失败通常只记日志，不回滚内存状态，投递仍报告成功。重启只用最后一份可读快照判断当前是否到点，不遍历停机期间错过的时段。文件不是原子写入，也没有跨实例锁；成功投递与写盘之间存在失去进度的窗口。不要让多个实例共用同一个状态文件，也不要将该文件作为严格去重或准确投递一次的凭据。

## 离线验证与修改指引

从仓库根目录执行：

```sh
npm test --workspace @companion/own-life
node packages/own-life/test/own-life.test.mjs
npm run verify
```

`packages/own-life/package.json` 的 `test` 直接执行 `node test/own-life.test.mjs`。根 `package.json` 用 `packages/*` 声明工作区，要求 Node.js `>=18`，并将根 `test` 和 `verify` 指向 `scripts/verify.mjs`。后者按目录发现并用 `node --test` 执行 `*.test.mjs`，包括本包测试。`.github/workflows/ci.yml` 在 Windows、Node.js 24 环境运行 `npm run verify`，不安装依赖。全仓校验入口见[仓库构建、持续集成与文档](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

`packages/own-life/test/own-life.test.mjs` 使用固定本地时间、回调替身和临时 JSON 文件，覆盖参数守卫、首次投递和写盘、默认间隔、安静时段、日上限与次日重置、深夜文案和同日去重、重建实例后避免立即重发、失败不写入成功次数、关闭时 `tick()` 不投递，以及默认文案的关键提示。测试直接调用 `tick()`，没有验证定时器启停、手动入口、并发投递、异常状态文件或真实渠道；测试中的关闭场景不能证明 `stop()` 取消所有检查。

改动时间策略时，优先用显式时间戳补测边界，包括跨日安静时段、零时或零分阈值、刚发过普通提示时的深夜优先级。改动启停或并发时，分别验证轮询、一次性检查、在途回调和手动入口。改动 `deliver` 或状态格式时，同时检查宿主的静默路由和旧 JSON 的读取兼容性，并明确文件写入失败时预期返回什么。

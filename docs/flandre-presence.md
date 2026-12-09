# 芙兰本地在场（P2）· 互动策略与 Windows 传感器

> **范围说明（2026-11-27）**：本文描述的是当前 `presence` 模块的内容盲在场提示和 Windows 输入活动传感器，不是用户正在搭建的物理世界模型，也不是芙兰主动联系策略的总设计。用户已说明未来由独立世界模型向芙兰提供物理状态事件；其采集和更新节奏不属于本模块。主动互动目标见[芙兰项目总纲](flandre-product-charter.md)，本文的固定阈值只约束这个现有 presence 功能，不得推广成芙兰人格决策规则。

> 状态（2026-11-23 离线复验）：
> - **Web 基本浏览器验收完成**：`examples/flandre/server.js` 已提供 `/api/presence`、`/api/companion/status`、`/api/presence/messages` 和本地气泡；Codex 在隔离 `127.0.0.1:8791` 用假模型/临时合成数据完成中文页面、合成消息预览、关闭持久、重开传感器连接；**未做真实 QQ/真实模型/浏览器重启/长时**。
> - **QQ 已接线但默认关闭**：`presenceQQ` 开启时也只绑定白名单内唯一指定或可推断的私聊 owner。离线合成发送回执已验证；真实平台未验收。
> - **Web、QQ 宿主均已接入持久化**：状态文件分开，不保存消息内容。离线测试验证 Web 重启保留冷却且不重放旧气泡，QQ 重启保留冷却、每日额度和投递台账。复验命令及结果见[维护队列](maintenance/roadmap-sop-queue.md)。
> - **真实平台验收**：未做；10/30 的 loopback/隐藏启动记录只作历史证据。
>
> 集成方启动传感器、把 intent 接到自己的主动消息通道之后，才算真正部署。
> 本文只描述本模块的边界；现有模块本身不修改 `presence.js`、`presence-runtime.js`、Web / QQ 入口。

## 1. 范围

这一层只回答两个问题：

1. 一个人**真的离开过又回来**时，要不要说一句欢迎；
2. 一段**持续在场**的会话里，要不要提醒一次休息。

输入只有 `state`、`events`、`at` 三样。事件来自现有的 `PresenceRuntime`；策略只读取 `type / at / state / previousState / id / sequence`，其余字段（包括宿主可能多塞的内容）在归一化时丢弃。**没有消息内容、窗口标题、应用名、URL、文件名、剪贴板、账号或转写文本**。策略不联网、不读写文件、不装定时器、不调用模型，也不持久化任何状态。

明确不做：截图、枚举进程、读窗口标题、读键盘内容、读剪贴板、采集账号、网络遥测、记录对话或转写日志、开机自启动、计划任务、安装程序。

## 2. 模块接口

文件：`packages/companion/src/presence-interaction.js`

```js
import { PresenceInteractionPolicy } from './presence-interaction.js';

const policy = new PresenceInteractionPolicy({
  now: () => Date.now(),   // 可选；没有传 at 时才用
  returnAfterMs: 5 * 60_000,
  workAfterMs: 50 * 60_000,
  cooldownMs: 90 * 60_000,
  enabled: true,
});

const intents = policy.evaluate({
  state: presence.state,          // 'unknown' | 'present' | 'idle' | 'away'
  events: deliveredEvents,        // PresenceRuntime 的事件数组
  at: Date.now(),                 // 可选；缺省用 now()
});
```

### 2.1 构造参数

| 参数 | 默认值 | 含义 |
|---|---|---|
| `now` | `() => Date.now()` | `evaluate` 没有传 `at` 时的时钟；可注入假时钟 |
| `returnAfterMs` | `5 * 60 * 1000` | 离开至少这么久，回来才可能欢迎 |
| `workAfterMs` | `50 * 60 * 1000` | 持续在场累计这么久，最多提醒一次休息 |
| `cooldownMs` | `90 * 60 * 1000` | 欢迎、提醒**各自**的冷却 |
| `enabled` | `true` | 只有显式 `false` 才关闭 |
| `maxSeen` | `256` | 去重键上限，丢最旧 |

阈值允许 `0`（测试或关闭用）；负数、`NaN`、非数字回落默认值。

### 2.2 返回值

`evaluate()` 返回数组，长度只会是 `0` 或 `1`：

```js
{
  id: 'presence-interaction:welcome-back:1', // 本地序号，不持久化
  kind: 'welcome-back',                      // 或 'break-reminder'
  text: '你回来啦，我在呢。',
  at: '2026-10-30T02:00:00.000Z',            // ISO 字符串，和 PresenceRuntime 事件一致
}
```

字段固定为 `id / kind / text / at`，可直接 `JSON.stringify`。`id` 只在当前策略实例内唯一；`reset()` 后从 1 重新编号，宿主不要把它当跨重启幂等键。

### 2.3 其他公开成员

- `enabled`：当前开关。
- `options`：生效配置的只读副本。
- `stats`：`state / activeMs / awayMs / emitted / duplicates / rejected / futureEvents / historicalEvents / clockSkewCount / trackedEvents`，全是数字或布尔量，不含内容。
- `reset()` / `clear()`：清空会话、两张冷却表、去重表、序号和计数器；保留配置和 `enabled`。
- `setEnabled(false)`：先 `reset()` 再停止输出；重新启用从干净状态开始。
- `createPresenceInteractionPolicy(options)`：工厂函数，等价于 `new`。

## 3. 行为规则

### 3.1 欢迎

只有同时满足以下条件才产生 `welcome-back`：

1. 收到 `presence.returned`，且 `previousState === 'away'`；
2. 策略见过这次离开的锚点（`presence.away` 事件，或上一次 `evaluate` 时状态已经是 `away`）；
3. `returned.at - awayStartedAt >= returnAfterMs`；
4. 距上一次欢迎 `>= cooldownMs`；
5. 这条事件没有因为 id / 签名重复被去重。

因此：

- **第一次启动**：`presence.entered` 只开始一段会话，不欢迎。
- **重连**：只有 `state=present`、没有 `returned` 事件，不欢迎。
- **心跳**：`presence.js` 不产生心跳事件；即使宿主塞进来，未知类型也会被忽略，不欢迎。
- **重复事件**：同 id 或同 `type + at + previousState + state` 的事件只处理一次。
- **短离开**：`idle -> present` 不欢迎；`away` 但离开时长不足 `returnAfterMs` 也不欢迎。
- **没有离开锚点**：如果策略是在离开之后才启动的，只看到一条 `returned`，它无法证明离开了多久，**不会**补欢迎。这是有意的保守行为，避免重启后凭空说「你回来了」。

### 3.2 休息提醒

- 只在 `state === 'present'` 时累计「在场时间」；`idle` 期间暂停累计，`away` 清零并开启新会话。
- 累计达到 `workAfterMs`，且本会话还没提醒过、距上次提醒 `>= cooldownMs`，产生一条 `break-reminder`。
- 一段会话最多提醒一次；`away` 后重新开始，才会有下一次。
- `idle` 期间不提醒；如果回来时累计已经够久，会在回到 `present` 后的第一次 `evaluate` 提醒。
- 欢迎和提醒的冷却完全独立：欢迎不会压掉接下来的休息提醒，提醒也不会压掉真实离开后的欢迎。

### 3.3 时间与去重

- `at` 是权威时间；显式传入非法 `at`（乱码、`NaN`、对象）直接返回 `[]`，不猜时间，也不改变状态。
- `at` 相对上一次 `evaluate` 倒流时钳到上一次的时间，并计入 `clockSkewCount`。
- 事件时间比 `at` 晚超过 5 秒：视为未来事件，本次忽略，且**不记为已见**，等时间追上后仍可处理。
- 事件时间比 `at` 晚但不超过 5 秒：按 `at` 处理，容忍小偏差。
- 早于上一次 `evaluate` 的「晚到事件」仍会处理状态转换（例如轮询宿主晚一拍才送来 `away + returned`），但不会把已经过去的区间重复计成在场时间。
- 去重表有界（默认 256 个键），只保留最近的事件；极长会话中最早的事件可能被挤出，这是有意的内存上限。

### 3.4 禁用与重置

- `enabled=false` 时 `evaluate()` 是**硬性空操作**：不读事件、不改状态、不记去重、不产生 intent。
- `setEnabled(false)` 会先清空状态，避免重新启用后立刻补发旧会话的提醒。
- `reset()` / `clear()` 后，同一批事件可以再次触发，因为去重表也清了；宿主不应在重置后重放旧事件。

## 4. 与 PresenceRuntime 集成

推荐**按批**评估，而不是在 `onEvent` 里逐条评估。逐条评估时 `presence.state` 已经是这批事件之后的状态，`away -> returned` 的中间态会丢失。

```js
import { PresenceRuntime } from './presence-runtime.js';
import { PresenceInteractionPolicy } from './presence-interaction.js';

const policy = new PresenceInteractionPolicy();
const presence = new PresenceRuntime({
  idleMs: 5 * 60_000,
  awayMs: 30 * 60_000,
});

function settlePresence() {
  // consumeEvents() 取走即移除；如果宿主还挂了 onEvent，再把同一批 dispatch 出去。
  const events = presence.consumeEvents();
  const intents = policy.evaluate({
    state: presence.state,
    events,
    at: Date.now(),
  });
  if (presence.onEvent) presence.dispatch(events);
  for (const intent of intents) {
    // 这里接宿主自己的主动消息通道；不要绕过 Humanizer / 投递回执。
    host.say(intent.text, { source: 'presence', kind: intent.kind, id: intent.id });
  }
}

// 浏览器 / 传感器每次 POST /api/presence 之后调用 settlePresence()；
// 宿主自己的分钟级 tick 也调用一次，用来结算 workAfterMs。
```

接入注意：

- Web 的 `/api/presence` 响应形状是 `{ ok, state, events, status }`，`state` 与 `events` 可以直接传给 `evaluate`；`events` 已经按稳定字段投影过。
- 如果宿主用 `drain()`，注意它只有在设置了 `onEvent` 时才会把事件放进返回的 `delivered`；没有 sink 时事件会被丢弃。策略侧推荐直接用 `consumeEvents()`，需要投递时再 `dispatch()`。
- 如果宿主用 `consumeEvents()` 取走事件再 `dispatch()`，请在 `dispatch()` 之前评估，或把同一批事件同时传给 `evaluate`，避免中间态丢失。
- 如果 `PresenceRuntime` 开了 `autoDrain`，事件会在每次观测后自动投递；这时用 `onEvent` 把事件推进缓冲区，再在批次结束后调用 `evaluate`，不要同时用 `consumeEvents()` 抢事件。
- 本模块**不装定时器**。要触发 50 分钟的休息提醒，宿主必须自己定期调用 `evaluate`（例如每分钟一次，或在每次 presence 请求后调用）。没有调用就没有提醒。
- 策略本身不读写存档。直接使用策略而不挂载状态适配器时，重启后从空状态开始。芙兰 Web 和 QQ 宿主通过 `PresenceSession` 和 `PresenceStateStore` 保存最小状态，保留必要冷却，且不重放旧欢迎；不要把 `text` 或消息内容写入存档。
- `text` 是确定性兜底；宿主可以不用它，只按 `kind` 生成更人格化的文案。无论用哪种，都不能声称看见屏幕、窗口、应用或内容，不能计算离开了多久，不能制造愧疚、监控感或医疗建议。

## 5. Windows 传感器

文件：`scripts/flandre-presence-host.ps1`

```powershell
# 单轮自检：对临时 loopback stub 发合成信号，不要打 live 产品
powershell.exe -NoProfile -File .\scripts\flandre-presence-host.ps1 -Once -Endpoint http://127.0.0.1:<stub-port>/api/presence

# 长驻：先按精确脚本路径检查，已有 1 个就不再启动；隐藏窗口，不改执行策略
$hostPath = (Resolve-Path '.\scripts\flandre-presence-host.ps1').Path
$pattern = '-File\s+"?' + [regex]::Escape($hostPath) + '"?'
$sensors = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $pattern })
if ($sensors.Count -eq 0) {
    $ps = Join-Path $env:SystemRoot 'System32\WindowsPowerShell\v1.0\powershell.exe'
    Start-Process -FilePath $ps -ArgumentList @('-NoLogo','-NoProfile','-NonInteractive','-WindowStyle','Hidden','-File',$hostPath,'-PollSeconds','15') -WindowStyle Hidden
} elseif ($sensors.Count -eq 1) {
    'sensor_running'
} else {
    "sensor_count=$($sensors.Count)"
}

# 状态：只匹配 -File 精确脚本路径，避免误伤其他 PowerShell
Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $pattern } | Select-Object ProcessId,Name,CommandLine

# 停止：确认只有一个精确匹配后，按该 PID 停止
$sensors = @(Get-CimInstance Win32_Process | Where-Object { $_.CommandLine -match $pattern })
if ($sensors.Count -eq 1) { Stop-Process -Id $sensors[0].ProcessId } else { "sensor_count=$($sensors.Count)" }
```

### 5.1 参数

| 参数 | 默认值 | 说明 |
|---|---|---|
| `-Endpoint` | `http://127.0.0.1:8788/api/presence` | 只允许 HTTP + 127.0.0.1/[::1] + `/api/presence` |
| `-Once` | 关 | 发一次 heartbeat + 一次 activity 后退出 |
| `-PollSeconds` | `15` | 长驻轮询间隔 |
| `-ActiveWithinSeconds` | `60` | 最近输入在这个窗口内算「有人在」 |
| `-ActivityGapSeconds` | `30` | 两次 activity 上报的最小间隔 |
| `-MaxRetries` | `2` | 网络错误 / 5xx 的重试次数（总尝试 3 次） |
| `-TimeoutSeconds` | `5` | 单次 HTTP 超时 |

> 端口说明：脚本默认按本阶段约定用 `8788`。集成时请把 `-Endpoint` 指到 Web 实际监听的端口；不要假设其他端口天然一致。

### 5.2 输入与网络边界

- 只用 `user32!GetLastInputInfo` + `kernel32!GetTickCount` 读「距离上一次键盘/鼠标输入多少毫秒」。这是整个用户会话的聚合值，**不区分应用、窗口、按键或输入内容**。
- 不截图、不读窗口标题、不枚举进程、不读键盘内容、不碰剪贴板、不收集账号、不发遥测、不写转写日志。
- 只向 `http://127.0.0.1` 或 `http://[::1]` 的 `/api/presence` 发 POST；拒绝 `https`、外部主机、`localhost`（避免 hosts/DNS 歧义）、用户信息、query、fragment 和其他路径；`-MaximumRedirection 0`，不跟随重定向。
- 请求体只有两种白名单形状：`{"kind":"heartbeat","alive":true}` 和 `{"kind":"activity","active":true|false}`。没有 `at`、没有文本、没有标题、没有用户标识。
- 重试只针对网络错误、超时、5xx、408、429；4xx（其余）不重试。退避 250ms、500ms……最多 2 秒；长驻模式在连续失败时另做 2 倍退避，封顶 60 秒。
- 输出只有 `ready=... offline=... active=...` 这类布尔量，或 `error=invalid-endpoint-host` / `error=unreachable` / `error=http-500` / `error=native-probe-unavailable` 这类短错误；**不打印请求体、响应体或任何内容字段**。

### 5.3 输出与退出码

`-Once` 成功：

```text
ready=true offline=false active=true
```

或 `active=false`（最近没有输入）。退出码：

| 退出码 | 含义 |
|---|---|
| `0` | 请求成功（长驻模式正常退出也走 0） |
| `1` | 端点不可达、超时、5xx、原生输入探测不可用 |
| `2` | 参数或端点非法（例如非 loopback、非 http、路径不对） |

长驻模式启动时输出 `ready=true offline=false`；端点失败时输出一次 `ready=false offline=true`，恢复后输出 `ready=true offline=false`；Ctrl+C 清理时输出 `ready=false offline=true`。长驻模式不会在每轮重复打印状态，避免日志噪音。

### 5.4 Ctrl+C 与启动边界

- 注册 `[Console]::CancelKeyPress`，收到 Ctrl+C 时只置标志并取消默认终止；`Wait-PresenceDelay` 每 250ms 检查一次，`finally` 里移除处理器、输出最后一行状态并退出。
- 没有控制台的宿主（例如某些服务环境）注册可能失败；此时依赖 `finally` 清理，最坏情况是请求超时结束后退出。
- 本脚本**不**创建计划任务、不写注册表、不注册开机启动、不安装服务。隐藏窗口、守护、重启策略都由运行时集成方决定。
- 只连接本机 loopback；没有连接任何外部服务。启动后可用第 5 节命令检查精确进程与 `/api/companion/status` 的 `sensorConnected`。

## 6. 验收命令

```powershell
node --test packages/companion/test/presence-interaction.test.mjs
node --check packages/companion/src/presence-interaction.js
node scripts/check.mjs
git diff --check -- packages/companion/src/presence-interaction.js packages/companion/test/presence-interaction.test.mjs scripts/flandre-presence-host.ps1 docs/flandre-presence.md
```

PowerShell 语法解析：

```powershell
$tokens = $null; $errors = $null
[System.Management.Automation.Language.Parser]::ParseFile(
  (Resolve-Path 'scripts/flandre-presence-host.ps1'),
  [ref]$tokens, [ref]$errors
) | Out-Null
if ($errors.Count) { $errors; exit 1 } else { 'parse-ok' }
```

`presence-interaction.test.mjs` 里包含 Windows 传感器用例：临时 loopback stub 记录请求，校验字段白名单、500 重试、不可达退出码 1、非 loopback 退出码 2。测试只在 Windows + Windows PowerShell 存在时运行；不会启动长驻传感器。

## 7. 已知限制

- **部署边界**：现有 `presence.js`/`presence-interaction.js` 本身不改 Web/QQ 入口；Web 入口已在 `server.js` 接线，S6 8791 隔离浏览器基本验收完成；QQ 入口已由 S1 接线但 `presenceQQ` 默认关闭且只 owner，无真实平台验收。传感器由统一发布者按第 5 节启动；状态接口未上线时页面显示待连接；不要用本脚本再起第二份。
- **持久化（宿主）**：Web 使用 `presence-web-state.json`（可配置），QQ 使用独立的 `presence-qq-state.json`；停机时长不计入 active。Web 关闭功能会清除存档；QQ 损坏状态会阻止主动发送。真实账号启用和长时观察仍待验收。
- **离开锚点**：如果策略在 `away` 之后才启动，只看到 `returned`，不会欢迎。这是为了避免「重连即欢迎」的假阳性。
- **累计依赖调用**：休息提醒按 `evaluate` 观察到的 `present` 时间累计；宿主不调用就不会提醒，不是墙钟计时器。
- **idle 语义**：`idle` 暂停累计，`away` 清零；如果宿主把 `idle` 用得很短，实际工作累计会比墙钟慢。
- **文案固定**：`text` 是两条固定短句，不调用模型；宿主可以按 `kind` 自己生成，但必须守住同样的真实边界。
- **传感器平台**：只用 Windows `GetLastInputInfo`；macOS / Linux 没有对应实现。它也不知道用户实际在做什么，只能知道「最近有没有输入」。
- **会话级聚合**：输入空闲时间是整个登录会话的聚合值；远程桌面、锁屏、多个用户会话下的行为取决于 Windows 自身，本脚本不做额外推断。
- **验证边界**：已做本地 loopback 合成请求、实机隐藏启动、单实例与状态接口验证（历史）；真实浏览器视觉、长时间稳定性和目标宿主 Ctrl+C 行为仍需集成方验收；2026-11-17 未复跑。

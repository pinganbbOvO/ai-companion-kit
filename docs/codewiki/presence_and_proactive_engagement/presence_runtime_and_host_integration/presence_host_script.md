# 在场宿主脚本

## 简介

`scripts/flandre-presence-host.ps1` 是 Windows 侧的本地输入空闲探针与 presence HTTP 客户端。它通过 `GetLastInputInfo` 得到距最近键盘/鼠标输入的毫秒数，将其阈值化为 `active` 布尔值，并向受限的 loopback `/api/presence` 端点发送心跳和活动信号。脚本不读取输入内容，也不负责安装、自启动或创建计划任务。本文只描述该脚本可观察到的实现行为。

## 架构与边界

```mermaid
flowchart LR
    OS["Windows user32/kernel32"] -->|"空闲毫秒数"| Probe["Get-PresenceIdleMilliseconds"]
    Probe --> Threshold["Get-PresenceActive"]
    Threshold --> Loop["单次或长驻控制流"]
    Loop --> Build["New-PresenceBody"]
    Build --> Send["Send-PresenceSignal"]
    Send -->|"HTTP POST JSON"| API["本机 /api/presence"]
    Loop -->|"状态行与错误行"| Host["启动该脚本的集成方"]
```

脚本是宿主集成边界，不实现 presence 状态的持久化、会话归并或交互策略。相关运行时桥接见[在场运行时与宿主集成](../presence_runtime_and_host_integration.md)（如该索引页面存在），监测/交互模型见[在场监测与交互](presence_monitoring_and_interaction.md)，运行时适配器见[在场运行时与适配器](presence_runtime_and_adapters.md)。这些模块的职责不在此重复。

## 参数和约束

| 参数 | 默认值 | 有效范围/行为 |
|---|---:|---|
| `Endpoint` | `http://127.0.0.1:8788/api/presence` | 仅接受 `http`、主机字面量 `127.0.0.1` 或 `::1`、路径 `/api/presence`；拒绝用户信息、查询与片段。 |
| `Once` | 关闭 | 执行一次心跳及一次活动上报后退出。 |
| `PollSeconds` | 15 | `1..3600` 秒，长驻轮询间隔。 |
| `ActiveWithinSeconds` | 60 | `1..600` 秒；空闲毫秒数严格小于阈值乘 1000 时为活动。 |
| `ActivityGapSeconds` | 30 | `0..600` 秒；长驻模式仅活动时发送活动事件，并限制成功发送间隔。 |
| `MaxRetries` | 2 | `0..10` 次重试；总尝试数为重试次数加一。 |
| `TimeoutSeconds` | 5 | `1..60` 秒单次 HTTP 超时。 |

参数范围由 PowerShell `ValidateRange` 在入口处约束。`Resolve-PresenceEndpoint` 进一步校验 URI；非法端点输出 `ready=false offline=true active=false`，向标准错误写 `error=...` 并以退出码 `2` 结束。

## 信号协议与数据流

`New-PresenceBody` 只允许两种组合：heartbeat/alive 与 activity/active。请求体为压缩 JSON：`{"kind":"heartbeat","alive":true}` 或 `{"kind":"activity","active":<bool>}`。脚本不输出请求体。

```mermaid
sequenceDiagram
    participant H as "宿主脚本"
    participant N as "Windows 输入探针"
    participant P as "presence HTTP 端点"
    H->>N: 读取最近输入空闲毫秒数
    N-->>H: 毫秒数或不可用标记
    H->>H: 阈值化为 active
    H->>P: POST heartbeat/alive=true
    P-->>H: HTTP 结果
    H->>P: POST activity/active（按运行模式）
    P-->>H: HTTP 结果
    H-->>H: 输出状态或错误
```

`Initialize-PresenceNative` 通过 `Add-Type` 声明 `user32.dll` 的 `GetLastInputInfo` 和 `kernel32.dll` 的 `GetTickCount`。`GetIdleMilliseconds` 使用无符号差值计算空闲时间。探针初始化或调用异常会被 `Get-PresenceIdleMilliseconds` 转为 `-1`；`Get-PresenceActive` 对负值返回 `false`。不过入口在启动时会先检查负值并退出，错误为 `native-probe-unavailable`、退出码 `1`。

## 控制流程

### 单次模式

`-Once` 下先发送 heartbeat/alive=true，成功后发送 activity/active（值来自输入空闲阈值）。任一请求失败即输出 `ready=false offline=true active=false`、标准错误 `error=<reason>`，退出码 `1`。两次成功后输出完整状态行，退出码 `0`。

### 长驻模式

```mermaid
flowchart TD
    Start["校验端点并初始化探针"] --> Ready["输出 ready=true offline=false"]
    Ready --> Probe["采样空闲时间并计算 active"]
    Probe --> Heartbeat["发送 heartbeat"]
    Heartbeat -->|"失败"| Offline["首次失败输出离线状态"]
    Offline --> Backoff["指数退避等待，可被取消"]
    Backoff --> Probe
    Heartbeat -->|"成功"| Recover["清零失败计数，必要时输出恢复状态"]
    Recover --> IsActive{"当前是否 active?"}
    IsActive -->|"否"| PollWait["等待 PollSeconds"]
    IsActive -->|"是"| Gap{"距上次成功活动上报已达间隔?"}
    Gap -->|"否"| PollWait
    Gap -->|"是"| Activity["发送 activity"]
    Activity -->|"成功"| PollWait
    Activity -->|"失败"| Offline
    PollWait --> Probe
```

长驻模式每轮都尝试 heartbeat；只有 `active=true` 且达到 `ActivityGapSeconds` 才发送 activity。`lastActivitySent` 仅在 activity 成功后更新，因此失败不会被当作成功上报。heartbeat 成功会清零连续失败计数，并在此前离线时输出恢复状态。请求失败时，脚本输出离线状态仅在状态由在线转离线时发生；退避指数最多为 5，等待值以 `PollSeconds` 的毫秒数和 1000 毫秒下限为基准，最终上限 60000 毫秒。

`Send-PresenceSignal` 对成功的 2xx 返回成功；不可重试的 3xx/4xx（排除 408、429）立即返回失败。网络异常、5xx、408、429 等继续重试至配置上限，间隔为指数增长且最高 2000 毫秒。响应状态无法提取时错误原因是 `unreachable`，否则为 `http-<状态码>`。

## 状态、取消与退出行为

长驻启动时输出 `ready=true offline=false`。在线/离线转换时输出相应状态行；`finally` 总会尝试注销 Ctrl+C 处理器，输出 `ready=false offline=true`，并删除全局取消变量。Ctrl+C 处理器只设置取消标志，等待函数以最多 250 毫秒切片检查标志。正常离开循环后脚本退出码为 `0`。若宿主没有可用控制台，注册处理器失败会被忽略，代码仍执行 finally 清理。

输出字段是宿主状态文本，不代表本地输入探针成功之外的更广泛系统状态。代码注释所述内容边界与实现一致：只获取输入空闲时长，不读取按键内容、窗口、进程或剪贴板；请求目标限制为 loopback。

## 组件关系与变更影响

```mermaid
flowchart LR
    Params["参数与 Endpoint 校验"] --> Probe["Native 输入探针"]
    Probe --> Policy["活动阈值与活动节流"]
    Policy --> Protocol["JSON 信号构造"]
    Protocol --> Retry["HTTP 重试与错误分类"]
    Retry --> Runtime["/api/presence 运行时接口"]
    Runtime -->|"状态响应"| Retry
```

修改信号种类或字段名时，应同步核对 `New-PresenceBody` 与 `packages/companion/src/presence-runtime.js` 的消费契约及 presence 适配层。修改端点路径、主机校验或 HTTP 行为会影响运行时部署配置；修改阈值、节流和退避会改变宿主上报时序。脚本内没有声明自动部署或启动机制，调用方负责进程生命周期。

## 验证与维护

本模块树列出的核心实现只有 `scripts/flandre-presence-host.ps1::flandre-presence-host.ps1`；提供的构建/CI 清单没有指出专门针对该 PowerShell 脚本的测试命令。因此不要仅凭仓库级测试通过推断 Windows API、PowerShell 版本或实际端点行为已验证。修改时应重点检查：端点拒绝边界、无效本机探针退出、两种 JSON 载荷、HTTP 状态分类与重试、单次模式顺序、长驻离线恢复与 Ctrl+C 清理。脚本头部要求 PowerShell 5.1 或更高版本。

## 相关文档

- [上级：在场运行时与宿主集成](../presence_runtime_and_host_integration.md)
- [在场监测与交互](presence_monitoring_and_interaction.md)
- [在场运行时与适配器](presence_runtime_and_adapters.md)

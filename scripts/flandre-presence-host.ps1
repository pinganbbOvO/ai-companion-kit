#requires -Version 5.1
<#
.SYNOPSIS
    芙兰本地在场传感器（内容盲）。只读 Windows 的最近输入时间，向本机
    /api/presence 发心跳和「刚才有没有人在」的布尔量。

.DESCRIPTION
    这个脚本是「计算机是她的身体」里最小的一层：它只调用 GetLastInputInfo，
    得到「距离上一次键盘/鼠标输入过了多少毫秒」，再换算成一个布尔量。
    它不截图、不读窗口标题、不枚举进程、不读键盘内容、不碰剪贴板、
    不收集账号、不发遥测、不写转写日志；网络目标只允许 HTTP loopback。

    输出只有 ready/offline/active 布尔量或一行 error=...；请求体本身
    不会打印。长驻模式由运行时集成方负责启动（可隐藏窗口），本脚本
    不注册开机启动、不创建计划任务、不安装任何东西。

.PARAMETER Endpoint
    本机 presence 端点。默认 http://127.0.0.1:8788/api/presence。
    只接受 http + 127.0.0.1/[::1] + /api/presence；localhost 会被拒绝，
    避免 hosts/DNS 歧义。

.PARAMETER Once
    只跑一轮：发一次 heartbeat 和一次 activity，然后退出。
    成功退出码 0，端点失败 1，参数/端点非法 2。

.PARAMETER PollSeconds
    长驻模式的轮询间隔，默认 15 秒。

.PARAMETER ActiveWithinSeconds
    最近输入在这个窗口内就算「有人在」，默认 60 秒。

.PARAMETER ActivityGapSeconds
    两次 activity 上报之间的最小间隔，默认 30 秒；心跳仍按 PollSeconds 发。

.PARAMETER MaxRetries
    单个信号遇到网络错误/5xx 时的重试次数，默认 2（总尝试 3 次）。

.PARAMETER TimeoutSeconds
    单次 HTTP 请求超时，默认 5 秒。

.EXAMPLE
    powershell.exe -NoProfile -File .\scripts\flandre-presence-host.ps1 -Once

.EXAMPLE
    powershell.exe -NoProfile -WindowStyle Hidden -File .\scripts\flandre-presence-host.ps1 -PollSeconds 15
#>
[CmdletBinding()]
param(
    [string]$Endpoint = 'http://127.0.0.1:8788/api/presence',
    [switch]$Once,
    [ValidateRange(1, 3600)][int]$PollSeconds = 15,
    [ValidateRange(1, 600)][int]$ActiveWithinSeconds = 60,
    [ValidateRange(0, 600)][int]$ActivityGapSeconds = 30,
    [ValidateRange(0, 10)][int]$MaxRetries = 2,
    [ValidateRange(1, 60)][int]$TimeoutSeconds = 5
)

Set-StrictMode -Version Latest
$ErrorActionPreference = 'Stop'

# Ctrl+C 只置一个标志，让 while/finally 有机会清理并输出最后一行状态。
$global:FlandrePresenceHostCancel = $false

function Resolve-PresenceEndpoint {
    param([string]$Value)

    $uri = $null
    if (-not [Uri]::TryCreate($Value, [UriKind]::Absolute, [ref]$uri)) {
        throw 'invalid-endpoint'
    }
    if ($uri.Scheme -ne 'http') { throw 'invalid-endpoint-scheme' }
    if ($uri.UserInfo -ne '') { throw 'invalid-endpoint-userinfo' }
    if ($uri.Query -ne '' -or $uri.Fragment -ne '') { throw 'invalid-endpoint-query' }

    $hostName = $uri.Host.ToLowerInvariant()
    # 只认 IP 字面量，避免 localhost 被 hosts/DNS 改到非 loopback 地址。
    if ($hostName -ne '127.0.0.1' -and $hostName -ne '::1') {
        throw 'invalid-endpoint-host'
    }
    if ($uri.Port -lt 1 -or $uri.Port -gt 65535) { throw 'invalid-endpoint-port' }
    if ($uri.AbsolutePath -ne '/api/presence') { throw 'invalid-endpoint-path' }
    return $uri
}

function Initialize-PresenceNative {
    if (([System.Management.Automation.PSTypeName]'FlandrePresenceNative').Type) { return }

    Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;

public static class FlandrePresenceNative
{
    [StructLayout(LayoutKind.Sequential)]
    private struct LASTINPUTINFO
    {
        public uint cbSize;
        public uint dwTime;
    }

    [DllImport("user32.dll", SetLastError = true)]
    private static extern bool GetLastInputInfo(ref LASTINPUTINFO plii);

    [DllImport("kernel32.dll")]
    private static extern uint GetTickCount();

    // 只返回「距离上一次输入多久」，不返回输入内容、来源窗口或按键。
    public static long GetIdleMilliseconds()
    {
        LASTINPUTINFO info = new LASTINPUTINFO();
        info.cbSize = (uint)Marshal.SizeOf(typeof(LASTINPUTINFO));
        if (!GetLastInputInfo(ref info)) return -1;
        uint now = GetTickCount();
        return (long)unchecked(now - info.dwTime);
    }
}
'@
}

function Get-PresenceIdleMilliseconds {
    try {
        Initialize-PresenceNative
        return [FlandrePresenceNative]::GetIdleMilliseconds()
    } catch {
        return -1
    }
}

function New-PresenceBody {
    param(
        [string]$Kind,
        [string]$FlagName,
        [bool]$FlagValue
    )

    if ($Kind -eq 'heartbeat' -and $FlagName -eq 'alive') {
        $payload = [ordered]@{ kind = 'heartbeat' }
    } elseif ($Kind -eq 'activity' -and $FlagName -eq 'active') {
        $payload = [ordered]@{ kind = 'activity' }
    } else {
        throw 'invalid-signal'
    }
    $payload[$FlagName] = $FlagValue
    return ($payload | ConvertTo-Json -Compress)
}

function Get-PresenceHttpStatus {
    param($Exception)

    try {
        $responseProperty = $Exception.PSObject.Properties['Response']
        if ($null -eq $responseProperty) { return 0 }
        $response = $responseProperty.Value
        if ($null -eq $response) { return 0 }
        $statusProperty = $response.PSObject.Properties['StatusCode']
        if ($null -eq $statusProperty) { return 0 }
        return [int]$statusProperty.Value
    } catch {
        return 0
    }
}

function Send-PresenceSignal {
    param(
        [Uri]$EndpointUri,
        [string]$Kind,
        [string]$FlagName,
        [bool]$FlagValue,
        [int]$Retries,
        [int]$Timeout
    )

    $body = New-PresenceBody -Kind $Kind -FlagName $FlagName -FlagValue $FlagValue
    $attempt = 0
    $reason = 'unreachable'

    while ($attempt -le $Retries) {
        try {
            $response = Invoke-WebRequest `
                -Uri $EndpointUri.AbsoluteUri `
                -Method Post `
                -ContentType 'application/json' `
                -Body $body `
                -TimeoutSec $Timeout `
                -UseBasicParsing `
                -MaximumRedirection 0 `
                -ErrorAction Stop

            $status = [int]$response.StatusCode
            if ($status -ge 200 -and $status -lt 300) {
                return [pscustomobject]@{ Ok = $true; Reason = '' }
            }
            $reason = 'http-' + $status
            if ($status -ge 300 -and $status -lt 500 -and $status -ne 408 -and $status -ne 429) {
                return [pscustomobject]@{ Ok = $false; Reason = $reason }
            }
        } catch {
            $status = Get-PresenceHttpStatus -Exception $_.Exception
            if ($status -ge 300 -and $status -lt 500 -and $status -ne 408 -and $status -ne 429) {
                return [pscustomobject]@{ Ok = $false; Reason = ('http-' + $status) }
            }
            if ($status -gt 0) {
                $reason = 'http-' + $status
            } else {
                $reason = 'unreachable'
            }
        }

        $attempt += 1
        if ($attempt -gt $Retries) { break }
        $delay = [int][Math]::Min(2000, 250 * [Math]::Pow(2, $attempt - 1))
        Start-Sleep -Milliseconds $delay
    }

    return [pscustomobject]@{ Ok = $false; Reason = $reason }
}

function Wait-PresenceDelay {
    param([int]$Milliseconds)

    $remaining = [Math]::Max(0, $Milliseconds)
    while ($remaining -gt 0 -and -not $global:FlandrePresenceHostCancel) {
        $slice = [Math]::Min(250, $remaining)
        Start-Sleep -Milliseconds $slice
        $remaining -= $slice
    }
}

function Get-PresenceActive {
    param([long]$IdleMilliseconds, [int]$WindowSeconds)

    if ($IdleMilliseconds -lt 0) { return $false }
    return ($IdleMilliseconds -lt ([int64]$WindowSeconds * 1000))
}

# ── 入口 ──────────────────────────────────────────────────────

try {
    $endpointUri = Resolve-PresenceEndpoint -Value $Endpoint
} catch {
    Write-Output 'ready=false offline=true active=false'
    [Console]::Error.WriteLine('error=' + $_.Exception.Message)
    exit 2
}

$idleMs = Get-PresenceIdleMilliseconds
if ($idleMs -lt 0) {
    Write-Output 'ready=false offline=true active=false'
    [Console]::Error.WriteLine('error=native-probe-unavailable')
    exit 1
}
$active = Get-PresenceActive -IdleMilliseconds $idleMs -WindowSeconds $ActiveWithinSeconds

if ($Once) {
    $heartbeat = Send-PresenceSignal `
        -EndpointUri $endpointUri `
        -Kind 'heartbeat' `
        -FlagName 'alive' `
        -FlagValue $true `
        -Retries $MaxRetries `
        -Timeout $TimeoutSeconds
    if (-not $heartbeat.Ok) {
        Write-Output 'ready=false offline=true active=false'
        [Console]::Error.WriteLine('error=' + $heartbeat.Reason)
        exit 1
    }

    $activity = Send-PresenceSignal `
        -EndpointUri $endpointUri `
        -Kind 'activity' `
        -FlagName 'active' `
        -FlagValue $active `
        -Retries $MaxRetries `
        -Timeout $TimeoutSeconds
    if (-not $activity.Ok) {
        Write-Output 'ready=false offline=true active=false'
        [Console]::Error.WriteLine('error=' + $activity.Reason)
        exit 1
    }

    if ($active) {
        Write-Output 'ready=true offline=false active=true'
    } else {
        Write-Output 'ready=true offline=false active=false'
    }
    exit 0
}

# ── 长驻模式（集成方负责启动；本脚本不注册任何自启动）──────────

$cancelHandler = [ConsoleCancelEventHandler]{
    param($sender, $eventArgs)
    $eventArgs.Cancel = $true
    $global:FlandrePresenceHostCancel = $true
}
$handlerRegistered = $false
try {
    [Console]::add_CancelKeyPress($cancelHandler)
    $handlerRegistered = $true
} catch {
    # 没有控制台（例如某些服务宿主）时退化为普通 finally 清理。
}

$offline = $false
$failures = 0
$lastActivitySent = [DateTime]::MinValue

try {
    Write-Output 'ready=true offline=false'

    while (-not $global:FlandrePresenceHostCancel) {
        $idleMs = Get-PresenceIdleMilliseconds
        $active = Get-PresenceActive -IdleMilliseconds $idleMs -WindowSeconds $ActiveWithinSeconds

        $heartbeat = Send-PresenceSignal `
            -EndpointUri $endpointUri `
            -Kind 'heartbeat' `
            -FlagName 'alive' `
            -FlagValue $true `
            -Retries $MaxRetries `
            -Timeout $TimeoutSeconds

        if (-not $heartbeat.Ok) {
            if (-not $offline) {
                Write-Output 'ready=false offline=true'
                $offline = $true
            }
            $failures += 1
            $exponent = [Math]::Min($failures, 5)
            $backoff = [int][Math]::Min(60000, [Math]::Max($PollSeconds * 1000, 1000) * [Math]::Pow(2, $exponent))
            Wait-PresenceDelay -Milliseconds $backoff
            continue
        }

        $failures = 0
        if ($offline) {
            Write-Output 'ready=true offline=false'
            $offline = $false
        }

        if ($active) {
            $elapsed = ([DateTime]::UtcNow - $lastActivitySent).TotalSeconds
            if ($lastActivitySent -eq [DateTime]::MinValue -or $elapsed -ge $ActivityGapSeconds) {
                $activity = Send-PresenceSignal `
                    -EndpointUri $endpointUri `
                    -Kind 'activity' `
                    -FlagName 'active' `
                    -FlagValue $true `
                    -Retries $MaxRetries `
                    -Timeout $TimeoutSeconds

                if ($activity.Ok) {
                    $lastActivitySent = [DateTime]::UtcNow
                } else {
                    if (-not $offline) {
                        Write-Output 'ready=false offline=true'
                        $offline = $true
                    }
                    $failures += 1
                    $exponent = [Math]::Min($failures, 5)
                    $backoff = [int][Math]::Min(60000, [Math]::Max($PollSeconds * 1000, 1000) * [Math]::Pow(2, $exponent))
                    Wait-PresenceDelay -Milliseconds $backoff
                    continue
                }
            }
        }

        Wait-PresenceDelay -Milliseconds ($PollSeconds * 1000)
    }
} finally {
    if ($handlerRegistered) {
        try { [Console]::remove_CancelKeyPress($cancelHandler) } catch { }
    }
    Write-Output 'ready=false offline=true'
    Remove-Variable -Name FlandrePresenceHostCancel -Scope Global -ErrorAction SilentlyContinue
}

exit 0

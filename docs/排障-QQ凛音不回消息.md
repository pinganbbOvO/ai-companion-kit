# 排障：QQ 凛音不回消息（网关在线但服务卡死）

> 症状：QQ 号在线、能收到消息的提示也有，但凛音完全不回。
> 典型现场：`runtime/status.json` 里 `state` 停在 `waiting-for-gateway`，而 NapCat 网关其实是好的。

## 一分钟判断

```bash
# 1. 服务状态（看 state / failures / lastError）
cat "$HOME/Library/Application Support/Rinne/runtime/status.json"

# 2. 网关到底通不通（这一步是关键：通了就不是 QQ 掉线）
TOKEN=$(python3 -c "import json;print(json.load(open('$HOME/Codex/rinne/ai-companion-kit/config.json'))['onebot']['accessToken'])")
curl -s -X POST -H "Authorization: Bearer $TOKEN" -H 'Content-Type: application/json' \
  -d '{}' http://127.0.0.1:3000/get_status
```

判读：

| status.state | 网关 curl | 结论 |
| --- | --- | --- |
| `waiting-for-gateway` | `"online": true` | **本文这种故障**：服务自身的连接状态坏了，重启服务即可 |
| `waiting-for-gateway` | 连不上 | NapCat / 容器真的挂了，先修网关（见 `新机QQ-NapCat排障.md`） |
| `waiting-for-qq-login` | 通 | 机器人号掉登录，需要在 QQ 里重新登录 |
| `paused` | 通 | 被手动暂停了，删掉 `runtime/paused` 或执行 `--action resume` |
| `healthy` | 通 | 服务正常，问题在别处（模型/密钥/唤醒规则） |

## 维修（本文对应的情况）

服务是 launchd 的 `local.steve.ai-companion`，`KeepAlive` 已开，杀掉会自动用干净状态重来：

```bash
launchctl kickstart -k gui/$(id -u)/local.steve.ai-companion
# 或
kill "$(python3 -c "import json;print(json.load(open('$HOME/Library/Application Support/Rinne/runtime/status.json'))['pid'])")"
```

30 秒内应该变回 `healthy`，`companion.log` 里出现 `[onebot] 已连接 ws://127.0.0.1:3001`。

> `launchctl bootstrap/kickstart` 在 Hermes 会话里会被守卫拦下，需要在系统「终端」里手动执行；直接 `kill` 守护进程同样有效，launchd 会立刻拉起。

## 根因

两个缺陷叠加，缺一不可：

1. **网关恢复后服务不会自己回来。**
   `macos-service.py` 探不到网关时只做一件事：停掉聊天进程，然后继续等。
   它原本的自动恢复分支条件是「本服务启动的 QQ 进程还在（`owned` 非空）」，
   但当前配置是 `onebotExternal: true`——QQ 跑在 Docker 的 NapCat 里，
   宿主机上根本看不到这个进程，`owned` 恒为空，
   于是恢复分支永远进不去，只能无限 `waiting-for-gateway`。
2. **异常被静默吞掉。**
   `except Exception:` 不记录任何异常信息，日志里只有状态名，
   所以事后无法判断当时是连接被拒、超时，还是 NapCat 返回了错误码。

结果：网关只要中断一次（容器重启、NapCat 重登、网络抖动），服务就停在这个状态里等人来救。

## 防复发（已改进）

`packages/companion/scripts/macos-service.py`：

- 失败时记录异常原文：`status.json` 增加 `failures` 与 `lastError`，
  `service.log` 打印第 1 次和每 30 次失败的异常内容。
- 连续 `GATEWAY_FAILURE_LIMIT`（30 次 ≈ 5 分钟）探不到网关就 `SystemExit(1)` 退出，
  交给 launchd 用干净状态重启——**这一步才是真正的自愈**，
  因为坏掉的是进程内的连接状态，进程自己清理不掉。
- `owned` 分支保持原样：网关由本服务启动时，仍然只重启那个 QQ 进程，不动别的。

改动后的自愈行为有单元测试覆盖（构造一个连不上的网关，跑满阈值，断言在第 30 次退出且 `status.json` 带上了 `lastError`）。

## 排查时容易误判的点

- 宿主机 `runtime/gateway.log` 是**旧**容器留下的文件，容器重建后不再更新；
  新的 NapCat 日志要用 `docker logs rinne-qq-gateway --since <时间>` 看。
- `service.err.log` 里那些 `can't open file .../macos-service.py` 是早期历史遗留，不代表当前故障。
- 服务进程 `PPID` 是 1 属于正常（launchd 是 PID 1），不能据此判断它是手动启动的孤儿进程。

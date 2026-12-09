# 芙兰发布验收报告（2026-10-30）

验收对象：`D:\2024_code\Apython_code\ai-companion-kit`。本报告只记录技术验收证据，不把既有 A/B 小样本结果当作主观人格质量证明；现有 A/B 结论仍是 B 略好 2 组、A 略好 2 组、持平 2 组。

| 步骤 | implemented | live | validated | limits |
|---|---|---|---|---|
| 1 人格核心重建 | `role.js` 支持 `identity/invariants/relationship/rhythm`；Web 与 QQ 均接入四段核心，extra 可独立关闭 | 8788 `/api/companion/status` 报 `persona.enabled=true`、四段齐全 | `persona-core-integration`、`persona-web-wiring` 等测试通过 | 接线通过不等于用户主观上“更像芙兰”；A/B 仍为小样本 |
| 2 记忆清理和分层 | Memory v2、来源/纠正/隐私状态、删除 tombstone、重启持久化与迁移 | 8788 报 `layoutVersion=2,state=ready,ok=true` | v2 测试覆盖迁移、重启、纠正、删除、并发、损坏降级 | 当前检索仍是本地词面/关键词路线，不是向量语义检索 |
| 3 真正的记忆检索接口 | Web/QQ 创建 lexical adapter，并把同一 Memory 实例交给 Brain 与 adapter；active、主体、scope、privacy 过滤 | 8788 `/api/config` 报 `ready=true,memoryRetrieval=lexical` | lexical adapter、retrieval wiring、隐私拒绝与降级测试通过 | 未覆盖真实用户记忆与模型回复质量 |
| 4 人格与记忆分层接入提示词 | 稳定人格区先于完整角色卡，长期记忆以参考信息注入；删除/隔离记录不进 prompt | 8788 status 同时报告四段 persona 与 v2 lexical memory | prompt 顺序、预算、拒绝/回退测试通过 | 运行态 GET 只证明状态契约，不证明每条模型输出都符合风格 |
| 5 最小本地身体/presence | presence 状态机、游标队列、多客户端读取、Windows 内容盲 sensor 脚本 | 8788 `/`、`/api/config`、`/api/companion/status`、`/api/presence/messages` 均 HTTP 200；页面实际为 8788；QQ 进程已运行 | 游标初始不回放、>8 条、重启/过期 cursor、关闭重置、内容盲与 PowerShell parser/loopback 测试通过 | **唯一残余：sensor host 启动被 Windows 执行策略拒绝，最终 `sensorConnected=false`；未修改策略、未绕过策略** |

## 离线检查

执行命令及结果：

- `node --test packages/companion/test/*.test.mjs`：退出码 `0`，230/230 通过，0 失败，0 跳过。
- `node --test examples/flandre/test/*.test.mjs`：退出码 `0`，143/143 通过，0 失败，0 跳过。
- `node scripts/check.mjs`：退出码 `0`，通过 131，失败 0，警告 10。警告为仓库既有的疑似 QQ 号启发式命中，未发现本切片新增失败。
- `node --check examples/flandre/server.js`：退出码 `0`。
- `node --check examples/flandre/qq.js`：退出码 `0`。
- `git diff --check -- examples/flandre/server.js examples/flandre/qq.js examples/flandre/index.html examples/flandre/config.example.json examples/flandre/qq.config.example.json packages/companion/src/memory.js packages/companion/src/role.js packages/companion/src/brain.js packages/companion/src/memory scripts/flandre-presence-host.ps1`：退出码 `0`；仅有 Windows LF/CRLF 提示，无已跟踪文件空白错误。未跟踪文件不由此命令覆盖。

测试源码快照：UTC `05:31:43` 与发布后的 `05:59:20` 均对 56 个公开源码、测试、示例配置文件逐文件 SHA-256 后按路径排序聚合，结果一致：`181744dd51e956f0f0dd9bec08cf2e50e2693b2c5890393b2dbd08b16225a68b`。代码未变，无需重复测试。此快照不包含本地配置、用户数据或密钥。

关键代码审查定位：`server.js:743–749`、`qq.js:1732/1739/1760` 为入口同实例接线；`role.js:220–234` 为稳定人格与记忆分区；`brain.js:464–467` 为隐私拒绝不回退；`server.js:522–568` 为有界队列与实例 cursor；`flandre-presence-host.ps1:135–143` 为仅 kind 与布尔量的 payload。测试包含 Memory v2 来源、状态、privacy 过滤，删除/纠正重启不复活，以及双进程并发。

## 运行态证据

最终 UTC `2026-10-30T05:59:20.346–352Z`，只读 GET：

- `http://127.0.0.1:8788/`：HTTP `200`，返回芙兰页面。
- `/api/config`：HTTP `200`，`ready=true`、`memoryRetrieval=lexical`。
- `/api/companion/status`：HTTP `200`，`memory={layoutVersion:2,retrieval:lexical,state:ready,ok:true}`；`persona.enabled=true` 且四段齐全；`presence.enabled=true`、`sensorConnected=false`。
- `/api/presence/messages`：HTTP `200`，返回 cursor，当前消息数 `0`（无历史回放）。

UTC `05:59:20.243Z` 布尔核验：`webRunning=true`、`qqRunning=true`、`qqRecent=true`、`qqLoopbackEstablished=true`、`sensorRunning=false`。QQ 有已建立的 loopback TCP 连接；此证据证明传输连接，不独立证明 OneBot 应用层登录或真实消息收发成功。报告不记录 PID、命令行、密钥或本地配置。未发送真实聊天、未调用模型、未读取私密消息、未启停产品进程。

用户检查方式：打开 `http://127.0.0.1:8788/` 看状态条；`http://127.0.0.1:8790/` 是独立 QA 看板，不能替代产品 8788。本验收没有访问 8790。QQ 可在现有会话中人工检查；本次未重放真实消息。

## 未解决事项

Windows sensor host 由于执行策略拒绝启动（发布执行者交接原因；本验收独立确认进程不存在、心跳为 false），不能宣称 presence 的外部传感器链路 live。未发现本次范围内其他阻断实现缺陷；模型质量、真实记忆内容、QQ 应用层收发、欢迎/休息提醒的实际触发未纳入只读验收。浏览器加载页面会自动 POST presence，因本次禁止传感器 POST，未做浏览器截图或交互；HTML GET 的通过不等于视觉验收。未覆盖 Live2D、屏幕截图或前台应用内容监测。

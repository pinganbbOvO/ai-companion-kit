# 芙兰提醒管理增量验收记录（2026-10-30）

验收对象：`D:\2024_code\Apython_code\ai-companion-kit` 的**提醒创建/查询/取消/状态**增量。

一句话结论：本增量**源码已交付、自动化用例已通过、运行态已按新代码完成刷新并稳定连接**；**真实 QQ 人工功能验收仍待办**，故障注入未做。这不代表阶段 B 通过，也不代表路线图后续阶段解锁。

## 1. 实现 / 运行 / 验证 / 限制

| 环节 | 已交付 | 运行态证据 | 自动化证据 | 限制 |
|---|---|---|---|---|
| 创建返回结构化任务引用 | `schedule_create` 成功返回 `ok`、`taskId`、`dueAt`（纪元毫秒）、`status`，并保留 `intent`、`due_in_ms` 兼容字段 | 新代码已在运行态生效（见 §3）；本轮验收**未发送真实提醒** | 适配器用例 29 条、入口集成 21 条均覆盖 | 真实 QQ 下模型是否调用该工具仍取决于模型 |
| 只读列表 | `schedule_list` 限当前私聊会话 + 当前用户、只提醒、默认 10 / 上限 20，信封含 `count/total/limit/truncated/status` | 同上（连接已建立，待人工触发） | 同上 | 不解析磁盘、不校验台账完整性 |
| 取消 | `schedule_cancel` 只接受精确 `taskId`；未给 / 非法分别返回 `task-id-required` / `invalid-task-id`；已触发或终态原样拒绝 | 同上 | 同上 | 无人工走查 |
| 耐久性语义 | 落盘未确认时返回 `store-failed` + `persisted:false`；跨轮 `durabilityStore` 保证重复取消不谎称成功 | 同上（未做真落盘失败注入） | 同上 | 耐久性证据是进程内瞬态，重启即忘 |
| 轮次边界 | 定时轮、群聊轮、无身份轮次拒绝管理；被更新消息取代的轮次：`list` 只读可用、`create`/`cancel` 拒绝 | 同上 | 同上（含 group/scheduled 守卫与 scope 用例） | 守卫已由自动化覆盖；仅真实群聊/非 owner 流量的在线验证未做，见 §4 |
| 公开字段口径 | `outcome`（`pending`/`in-progress`/`unconfirmed`/`acknowledged`/`partially-acknowledged`/`failed`/`canceled`/`expired`）、`acknowledged`（仅 `status=sent` 为 true）、`stage`（`active`/`history`）、可选安全 `reason`；`title` 只取任务标题，不回退原文 | 同上 | 同上 | `acknowledged` 只表示平台回执收下，**不代表对方已读**，也不保证 `message_id` |

## 2. 自动化证据（来自 QA，本记录未重跑）

| 项 | 结果 | 出处 |
|---|---|---|
| Flandre 套件 | 205/205 通过，0 失败 0 跳过，退出码 0 | 独立验收 worker 最终轮 |
| core 套件 | 252/252 通过，0 失败 0 跳过，退出码 0（与 23:10:52 的 core 一致，未改动） | 同一轮 QA |
| 合计 | 457 条唯一用例（252+205）；聚焦 50 条是本轮改动用例，**已含在 205 内，不重复计数** | 同上 |
| 入口守卫覆盖 | 计时轮、群聊与越权作用域的自动化守卫用例已通过（含 group/scheduled 守卫与 scope 用例），非“待补” | 同上 |
| 语法检查 | `node --check` 对入口与适配器均退出 0 | 实现 worker + QA |
| 仓库自检 | `node scripts/check.mjs` 退出 0：138 通过、0 失败、11 条启发式警告（不是运行失败） | QA |
| 空白/编码 | 范围内 `git diff --check` 干净；未跟踪文件另有空白、UTF-8、末尾换行检查，均干净 | QA |
| Windows 传感器用例 | 实际执行，未跳过 | QA |

用例可能使用 loopback HTTP 桩（假模型/假 OneBot），不访问外网、不调用真实模型、不发真实 QQ 消息。

## 3. 运行态刷新（状态：已完成）

发布 worker 按既有单实例流程替换并隐藏启动 QQ 后，最终轮次报告成功。要点：

- **跑的是新代码**：canonical QQ 进程恰好 1 个，进程启动时间晚于本次改动的源码修改时间；旧实例已退出。
- **连接已建立**：OneBot 3001 的 WebSocket 连接建立，启动日志报 `connected`。
- **稳定性**：23:32:50、23:33:03、23:33:16、23:33:52 四次检查均为「进程存活 + 3001 连接在」。
- **启动洁净**：stderr 0 行，启动日志无 fatal/error 匹配。
- **不干扰既有服务**：原有 OneBot 3000/3001、Web 8788、QA 8790 的监听与归属保持原样。
- **传感器未被打扰**：canonical 传感器进程恰好 1 个且启动时间未变（22:23:13），本次刷新没有重启它。
- **状态沿用**：人格四段齐全、记忆 `layoutVersion=2` / 检索 `lexical` / `ok=true`、presence 已启用；范围仍是 owner 私聊白名单。
- **数据未被动过**：任务产物（`scheduled-*` 与台账文件）修改时间未变；journal 仅新增一条正常运行时启动记录。
- 发布过程**未发送真实 QQ 消息、未发起模型调用、未改源码与配置**；正常运行时写入（journal、任务台账、presence/记忆状态）属预期行为，不算“改了数据”。为避免泄露，本记录不写 PID、账号、令牌、日志原文或配置内容。

## 4. 明确未做 / 待办

1. **真实 QQ 人工功能验收（PENDING）**：按 §5 的脚本在真实聊天里走一遍。离线用例证明不了模型一定会选对工具，所以这一步是功能是否真的可用的判据。
2. **真实故障注入**：真断线、真超时、真落盘失败下的 `unknown` 与 `store-failed` 表现。自动化只用桩模拟，没有做过真实故障。
3. **真实群聊/非 owner 的在线故障注入**：入口守卫（计时轮、群聊、越权作用域）已由自动化用例覆盖并通过；**未做**的只是真实 QQ 群与非 owner 流量的在线验证。
4. 小问题（仅记录，作为 backlog）：presence 启动脚本的 `#requires` 位于注释帮助之前时，`Get-Help` 可能不显示注释帮助；语法解析与运行不受影响。

## 5. 你可以怎么自己试（人工验收脚本）

都是普通私聊，用日常说法就行，不需要命令语法：

1. **看列表**：问「我有哪些提醒」。期望她真的去查，再按真实状态说——还在等的、已经发过的、状态没确认的，分别说清楚。平台确认只代表“平台收下了”，不等于你已读；她不该声称你已读。
2. **建一条长一点的提醒**：说「10 分钟后提醒我喝水」。留出足够时间给你在同一条上试「查询 → 取消」，不会一到点就发出去。
3. **取消**：说「把喝水那条提醒取消」。期望她先用列表或本轮创建结果确认是哪一条，再取消；如果那条已发出或已过期，她会说明现状，**不会谎称已取消**。
4. **单独验一次真实投递**：另建一条短的，例如「30 秒后提醒我喝水」，等到点看她是否自然提醒你。这条只用来验“真的会发出来”，不要拿它做取消演示。
5. **查结果**：问「刚才那条提醒到底发了没」。期望只有平台确认才说发到了；拿不到确认就说没确认，而不是替平台保证。
6. **失败即缺陷**：如果她该查却没查、只用印象回答，或说“我没法查看提醒”，这**是端到端功能失败**，要记录原话与时间并回来修，不能记成“模型行为、不用管”。先问「我有哪些提醒」确认现状，**不要**直接重复创建，避免出现两条一样的提醒。

## 6. 与路线图的关系（不越界声明）

- 本增量对应 `docs/flandre-target-design.md` §6 阶段 B 交付物中的「提醒的创建、查询、取消、状态回放」一项，**不是阶段 B 的整体退出**。
- 阶段 B 的质量门槛与退出条件、阶段 A 的待决产品项（过期时限、补发策略、手动重放、是否下次私聊提示）**均未改变**。
- 阶段 C/D/E 不因本增量启动。

## 7. 契约与实现对应

- 契约：`docs/flandre-task-admin.md`（字段、错误码、轮次边界、耐久性口径）。
- 实现：`examples/flandre/task-admin-tools.js`（`createReminderAdmin`、`projectReminder`、`readListTaskIdArg`、`readTaskIdArg`、`durabilityStore`）、`examples/flandre/qq.js`（`executeTool` 分流、`taskAdminUnavailableReason`、`turnSuperseded`）。
- 用例：`examples/flandre/test/task-admin-tools.test.mjs`、`examples/flandre/test/qq-task-admin.test.mjs`。

## 8. 复现命令（只读，不联网、不发消息）

```powershell
git -C D:\2024_code\Apython_code\ai-companion-kit rev-parse --show-toplevel
node --check examples/flandre/task-admin-tools.js
node --check examples/flandre/qq.js
node --test examples/flandre/test/task-admin-tools.test.mjs
node --test examples/flandre/test/qq-task-admin.test.mjs
node --test (Get-ChildItem packages/companion/test -Filter *.test.mjs).FullName
node --test (Get-ChildItem examples/flandre/test -Filter *.test.mjs).FullName
node scripts/check.mjs
git diff --check -- docs/flandre-target-design.md docs/flandre-task-admin.md docs/reports/flandre-reminder-admin-acceptance-2026-10-30.md
```

两条全量套件必须用上面 `Get-ChildItem ... .FullName` 的参数展开（PowerShell 不会替你把带引号的通配符展开成文件列表）。用例会新建临时目录，可能用 loopback HTTP 桩充当假模型/假 OneBot，但不访问外网、不调用真实模型、不发真实 QQ 消息；`scripts/check.mjs` 的 11 条警告是仓库既有的启发式命中，不是运行失败。

# QQ 私聊模型故障与提示风暴 · 事故报告（2026-10-30 事故 / 2026-10-31 恢复）

> 文件名沿用事故当日（10-30）。本文同时记录 10-31 的恢复与两次评审后修正。

## 1. 现象（已脱敏）

- 本地时间 2026-10-30 23:56:53 / 23:56:56 / 23:56:59，同一私聊连续三条普通消息。
- Bot 在 23:56:59 / 23:57:00 / 23:57:01 回了三条**完全相同**的故障提示：三条消息 → 三条提示。
- QQ 入口与 OneBot 连接正常（`[onebot] 已连接`，无断开/重连）。

## 2. 根因（外部 + 本项目两个缺陷）

**外部原因**：当时配置的模型网关对 9 次请求全部返回 HTTP 403（额度/预扣不足）。

证据（脱敏）：运行时 stderr 的 9 条 `[轮次出错]` 状态码全为 403、同一类；
错误对象形如 `kind=http, status=403`；调用栈落在
`brain.js:fetchTextWithRetry → Brain.reply → qq.js:handleTurn`。

**证据边界（重要）**：403 只能证明"网关在额度/预扣环节拒绝了请求"，
**不能**证明请求体、工具 schema 或模型名被逐项接受——网关也可能在额度检查之后才校验这些。
因此"请求格式/工具 schema 没问题"的结论只能由**新服务上的真实成功调用**支撑（见 §6），
不能由旧 403 反推。

**本项目缺陷**（本次修复对象）：

1. 每个失败轮次各发一条固定提示，无冷却、无上限 → 提示风暴；
2. 被更新消息顶掉的（superseded）轮次仍补发过期提示；
3. 被取消/中断（aborted）的轮次——序号没变、只是这一轮被 abort——也会发"模型失败"提示，
   而它根本不是模型故障；
4. 文案不区分"不会自愈"的配额/凭证故障与瞬时抖动，对前者仍建议"稍后再试"。

## 3. 修复（`examples/flandre/qq.js`）

- `classifyModelOutage(error)`：按 `kind`/`status` + 窄匹配措辞分为
  `quota-exhausted` / `auth-rejected` / `transient`，各给不同用户可见文案；
  文案不含服务端原文、余额数字、请求 id、token。
- `createFailureNoticeGate({cooldownMs, outageCooldownMs, now})`：
  - 同一会话冷却期内最多一条提示：**通用 5 分钟、配额/凭证 30 分钟**（状态仅存进程内存，重启清零）；
  - `aborted` 优先于一切：中断的轮次不发提示（`notice suppressed: aborted-turn`）；
  - `superseded` 轮次不发过期提示（`suppressed: superseded-turn`）。
- 中止判定 `turnAborted(error)`：`signal?.aborted` 或错误 `kind==='aborted'` / `name==='AbortError'`
  （与 `brain.js` 既有中断契约一致）。**只抑制提示，不抑制诊断**。
- 恢复重置：仅当 `source === 'model'`（真的调用了模型并成功返回）**且**未被顶掉**且**未被取消时，
  才 `gate.reset(key)` 结束本次故障回合；固定短答（`source==='direct'`）、
  superseded、aborted 的成功都不清除冷却。重置只证明 provider 成功返回过，
  不代表对方已读，也不改变 sent/unknown 的投递语义。
- journal 诚实性：`error`（含 `kind`/`status`/`outage`）、`decision`、`delivery skipped`
  全部无条件写入；被合并的提示另记 `notice status=suppressed reason=...`；失败仍向上抛出。
- 对齐与提醒语义未改：失败/中断轮次不生成内容、不进对齐自检、不动提醒作用域。

## 4. 服务切换（10-31 恢复路径，用户授权）

- 生效配置文件（均被 `.gitignore` 忽略、未入库）：`examples/flandre/qq.config.local.json`（QQ）、
  `examples/flandre/config.local.json`（Web）。**只改** `baseUrl` / `apiKey` / `model` 三个字段；
  OneBot token、persona 四段、记忆 v2/lexical、presence 等一律保持原样。
- 新端点：`https://catbee.online/v1`（沿用项目"baseUrl 以 /v1 结尾、客户端拼 /chat/completions"，无双 /v1）。
- 模型：原 `deepseek-v4.1-flash-1017` 在新服务不存在；`GET /v1/models` 返回 12 个模型，
  仅有同族别名 `deepseek-v4.1-flash`，据此改用。**保留同族，未选其它/更贵模型**；
  两侧的具体后端版本与计费等价性没有独立证据（见 §9）。

## 5. 回归测试

新增 `examples/flandre/test/qq-model-failure.test.mjs`，**17 项**（先红后绿）：

连续三次失败只一条提示；superseded 不发过期提示；**aborted 不发提示**（含"序号没变但信号已取消"）；
冷却按会话隔离；冷却到期可再提示；配额故障更长冷却且不催重试；凭证故障与配额文案不同；
失败→模型成功→新故障两回合各一条（连续失败仍被压住）；模型主动沉默算恢复；
**被取消却返回成功不重置冷却**；固定短答不重置；提示合并时 error 记录照旧；
无闸门时的单轮兼容行为；提示发送失败不替换原始错误；失败轮次不伪造回复/不进对齐；
真实 `AgentLoop` 集成下同样只一条。

## 6. 真实调用验证（合成输入，无用户数据、无真实 QQ 消息）

| 项 | 结果 |
| --- | --- |
| `GET /v1/models`（新端点） | HTTP 200，12 个模型 |
| 最小 chat/completions | HTTP 200，约 2.6 s，非空 |
| 生产 Brain 路径（纯文本） | ok=true，HTTP 200，约 3.8 s，非空 |
| 生产 Brain 路径（同 3 个工具 schema） | ok=true，HTTP 200，约 3.2 s，非空 |
| 强制工具回合（schedule_list，假 loop） | ok=true，HTTP 200，约 9.4 s，`tool_calls=1`，最终文本非空 |
| 独立复测（生产 Brain + 3 工具，新配置） | 成功，约 5.1 s，非空，未发送任何 QQ 消息 |

工具 schema 直接复用生产导出 `AGENT_TOOLS`（`schedule_create` / `schedule_list` / `schedule_cancel`）；
smoke 使用真实 `Role`（仓库人格素材）+ 合成记忆桩，不读写任何用户历史或记忆。
**兼容性结论由这些成功调用支撑**，不是由旧 403 反推。

## 7. 测试与验收计数（区分来源）

| 来源 | 结果 |
| --- | --- |
| 独立 QA 基线（本次修正前的存档） | Flandre 221/221、核心 252/252，exit 0；473 项合计 |
| 本轮最终（本次修正后实跑） | 聚焦 `qq-model-failure` **17/17**；Flandre **222/222**；核心 252 未变更源码，沿用基线 |
| 静态检查 | `node --check qq.js`、`node --check qq-model-failure.test.mjs` 均 0；`git diff --check`（owned 路径）0；新测试无行尾空白/制表符/BOM |

## 8. 运行时状态

- QQ：最终源码部署于 **2026-10-31 00:37:47**（graceful singleton stop → hidden start，returncode 0），
  进程启动晚于 `qq.js` 与配置文件 mtime；单实例（1 个）。
- 就绪与稳定性：OneBot 3001 在启动后 10/20/30/40 秒四次采样全部 `alive=true`、`ws_connected=true`、
  断开计数 0；stderr 0 字节。
- 启动横幅：记忆布局 v2、检索 lexical、人格内核 4 段、只接 1 个 owner 私聊。
- Web：8788 正常（`/api/config` ready=true 无 configError；`/api/companion/status`：persona 4 段、
  memory v2+lexical+ready、presence 已连接传感器）；本轮未再重载 Web（其连接配置已加载）。
- 未改动：OneBot 3000/3001、QA 8790、presence host（单实例）。
- 说明：本次部署**确实**改动了配置中已授权的三个字段（baseUrl/apiKey/model），不是"未改动任何内容"。

## 9. 已知限制

- 模型名 `deepseek-v4.1-flash` 是新服务侧的同族别名，与旧 `-1017` 构建后缀不同；
  同族关系由服务方模型列表支撑，**后端版本/计费等价性无独立证明**，属未解决限制。
- 提示冷却状态仅存进程内存，重启清零（只影响提示频率，不影响事实记录）。
- 未做真实 QQ 消息往返（按约束只做合成调用）；线上真实对话体验以观察为准。

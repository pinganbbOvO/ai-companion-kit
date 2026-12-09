# 芙兰项目只读审计与量化进度报告

- 审计日期：2026-11-17（Asia/Shanghai）
- 审计时刻：约 11:35–12:30 +08:00
- 工作目录：`D:\2024_code\Apython_code\ai-companion-kit`
- Git 分支：`codex/flandre-mvp-checkpoint`
- Git 基线：`77cc499 feat(flandre): preserve QQ batches and delivery outcomes`
- 审计性质：只读代码/文档/测试审计；未提交、未修复代码、未改配置、未启停服务、未发送真实 QQ 消息、未调用真实模型、未读取用户记忆或私密日志正文、未回显密钥/账号/命令行凭据。
- 本次仅新增本报告与同名 JSON 明细（可选）。

---

## 0. 一句话结论

**文字 Agent 的代码实现和离线自动化已经相当完整，但本次未开展真实 QQ 功能验收；阶段 B 不能宣布通过。**

- 阶段 B（文字稳定化）已定义能力项实现覆盖：**28 / 29 = 96.6%**
- 阶段 B 自动化验证覆盖：**27.5 / 29 = 94.8%**
- 阶段 B 本次真实验收覆盖：**0 / 31（未开展）**
- B–E 已定义能力清单等权实现覆盖：**33.5 / 44 = 76.1%**（B 29 项、C 9 项、D 3 项、E 3 项；条目大小不同，不含阶段 A，不代表总工时或最终产品完成度）
- B–E 已定义能力清单自动化验证覆盖：**33 / 44 = 75.0%**
- B–E 本次真实验收覆盖：**0 / 49（未开展）**
- 本次离线测试：`node --test` **489/489 通过，0 失败，0 跳过，退出码 0**；`node scripts/check.mjs` **139 通过，0 失败，11 条启发式警告（新增本报告后 12 条，多出的一条命中本报告自身，未发现敏感值；退出码仍 0）**。
- **0 的含义**：0 只表示本次审计没有开展/覆盖真实 QQ 功能验收，是审计范围限制（主动不发消息、不调用真实模型），**不表示真实交付为 0，也不表示项目可用度为 0**。历史合成模型调用、页面/API 状态等仍是有效历史证据；缺的是完整真实 QQ 功能验收记录。
- **测试通过率 100% 不等于项目完成率。** 按目标文档的阶段退出条件，阶段 B 仍未通过；阶段 C 只完成 Web 侧 presence 子模块、未接入 QQ；D/E 未启动。

---

## 1. 审计范围、方法与限制

### 1.1 范围

本报告只回答“目标设计中的芙兰 QQ 文字入口运行时，以及仓库独立工具包，现在做到哪一步、离目标差多少”。

**纳入主线评分**：

1. 文字会话与事件边界：私聊白名单、批次冻结、串行、失败重放、沉默、投递回执、journal。
2. 人格：稳定人格内核、人格补充、角色卡与 prompt 槽位、自然度评测资产。
3. 记忆：四类账本、隔离、纠正/删除、v1→v2 迁移、检索适配器、prompt 预算。
4. 提醒与任务可靠性：任务状态机、离线恢复、unknown、幂等重试、取消墓碑、提醒管理工具、连接/模型失败观测。
5. presence 与主动行为：本地在场状态机、互动策略、Windows 传感器、Web 接入、QQ 主动消息接入、持久化、回访策略、自主生活。
6. 语音多模态：ASR、TTS、音频生命周期；目标还明确提到图片理解/文件解析，但当前尚未细化量化，见 §5.4。
7. 外部工具与本地模型：工具权限/确认/审计、仓库工具包接入、本地模型评测。

**永久排除、不作为缺口**：

- 群聊社交策略、群内主动发言、群聊多用户接话。目标设计已把群聊定为**永久排除项**；代码入口也按群聊直接拒绝处理。仓库里存在 `phone-mcp`、`qzone`、`own-life` 等工具包，不等于群聊入口已开放。
- DSH 桌面端、终端、代码编辑、subagent、工作流能力。它们不属于芙兰 QQ 文字入口运行时。

**独立工具包，不计入主线百分比分母**：

- `packages/own-life`：她自己的低频生活/定时静默唤醒。
- `packages/phone-mcp`：安卓手机 MCP。
- `packages/qzone`、`packages/qzone-mcp`：QQ 空间。
- `scripts/check-own-life.mjs`、`scripts/flandre-test-dashboard.mjs`：辅助工具。

这些包只作为“仓库其他独立工具”单列；它们的文件存在、自检脚本存在，都不算芙兰主线交付。

### 1.2 只读与隐私边界

本次实际执行：

- 读取代码、测试、目标文档、历史验收报告。
- 运行现有离线测试与 `scripts/check.mjs`；测试使用临时目录、假 fetch、假 OneBot、loopback stub。
- 只读检查本机监听端口。
- 只读确认本地配置中的**非敏感字段**：QQ/Web 的 `memoryLayoutVersion` 均为 2、`memoryRetrieval` 均为启用且 adapter 为 `lexical`、`personaCoreSections` 均为 4 段。该观察只证明配置意图，不证明运行态功能。
- 只列 `data/memory/` 的文件名与修改时间，不读取 `records.jsonl`、`tombstones.jsonl`、`people.json`、`turns.jsonl`、`turn-journal.jsonl` 正文。
- 不读取 `config.local.json` / `qq.config.local.json` 中的密钥、baseUrl、ownerIds、OneBot token 等值。
- 不读取进程命令行（可能含凭据），因此不能凭进程列表判断哪个 Node 进程是产品进程。

明确未做：

- 未启动/停止 Web 8787/8788、QQ、OneBot、传感器。
- 未发送真实 QQ 消息。
- 未调用真实模型 API。
- 未做真实断线、真实超时、真实落盘失败注入。
- 未读取用户记忆内容或私密日志内容。
- 未修改任何代码、配置、数据。

### 1.3 证据分级

本报告把三类证据严格分开：

| 等级 | 含义 | 是否计入本次真实验收覆盖 |
|---|---|---|
| 本次证据 | 2026-11-17 本次审计实际运行的测试/只读检查 | 只有本次真实 QQ/平台功能验收证据才计入；本次未开展，故为 0 项 |
| 历史证据 | 2026-10-30/31 的验收报告、运行态报告、A/B 报告 | **不计入本次覆盖**；历史证据本身仍有效，但不能替代本次 |
| 无证据 | 没有可复核证据，或只有文件存在 | 不计入 |

“历史通过”不等于“本次通过”；“文件存在”不等于“功能交付”；“设计文档写了”不等于“实现完成”。**0 项本次覆盖是审计范围限制，不是对真实交付或产品可用度的否定。**

### 1.4 审计限制

1. 当前没有产品服务在监听：`127.0.0.1:8787`、`:8788`、`:8799` 均无监听；只有审计工具自身的 GUI `:11066` 在监听。因此本次**无法**读取 `/api/companion/status`，也无法验证 Web/QQ 当前是否在线。
2. `data/.qq-instance.lock` 存在，但未读取内容；锁文件存在不能证明进程存活。
3. 本次没有真实 QQ/OneBot 会话，无法验证真实平台的消息收发、工具选择、断线重连、投递回执。
4. 测试全部是离线/桩测试；通过只能证明代码路径和契约，不证明真实平台行为。
5. `examples/flandre/qq.js` 约 2731 行、`server.js` 约 765 行，本次是目标导向审计，不是逐行全量代码审查；未覆盖的分支已在“未解决疑点”列出。
6. 目标文档中的行号会随未提交改动漂移；本报告引用的是 2026-11-17 当前工作区行号。
7. `scripts/check.mjs` 的脱敏扫描是启发式规则，存在已知误报/自身缺陷；11 条警告（新增本报告后 12 条，其中 1 条命中本报告自身）不是运行失败。
8. 工作区有大量未提交修改，没有干净的 Git 基线；无法用 `git diff` 区分“本次审计前”与“更早未提交改动”的作者/时间。

---

## 2. 目标基线、验收清单与文档冲突

### 2.1 目标来源与优先级

本报告按以下优先级取目标：

1. `docs/flandre-target-design.md`（2026-10-30，最新目标设计；阶段 A–E、S1/S2、明确不做事项）。
2. `docs/flandre-task-admin.md`（阶段 B 提醒管理契约）。
3. `docs/flandre-memory-contract.md`（记忆分层、检索、迁移、纠正/删除、隐私）。
4. `docs/flandre-persona-core.md`、`flandre-persona-scenarios.md`、`flandre-persona-anti-patterns.md`（人格稳定层与场景/反模式）。
5. `docs/flandre-presence.md`（P2 本地在场模块边界）。
6. `docs/flandre-project-plan.md`（2026-10-26 讨论稿；只作为背景，冲突时让位于 target design）。
7. 各 README（工具包定位、使用方式、边界声明）。

### 2.2 阶段 A–E 目标验收清单（摘要）

| 阶段 | 目标 | 退出条件（摘要） | 当前判定 |
|---|---|---|---|
| A 架构确认 | 把产品选择变成可执行边界和验收条款 | 私聊白名单/沉默语义、三类主动行为优先级、记忆保存/删除原则、离线补发、unknown 窗口、过期时限、语音范围、场景评测清单、事实来源表；每个未决问题有负责人和暂缓理由 | **未通过（单列，不计分）**：多项仍未记录，负责人/暂缓理由缺失 |
| B 文字稳定化 | 稳定 API 模型 + QQ 私聊入口；提醒创建/查询/取消/恢复/回放；连续消息、模型失败、部分失败、重启、断线评测；修复上下文污染/自然度/错误自述 | 每个场景区分模型生成、工具结果、实际投递；已确认分段不重试；unknown 不自动重发；未确认不写成成功；失败批次可恢复 | **未通过**：离线实现和测试强，真实人工验收/故障注入未开展，阶段 A 决策未闭环 |
| C 主动行为 | 有依据的低频主动，而非定时器刷屏 | 无依据可沉默；用户再发言取消过时回访；限流/安静时段重启后仍生效；评测证明不刷屏 | **未通过/未启动**：presence 模块和 Web 气泡已有，QQ 主动消息未接入，状态不持久化 |
| D 语音 | ASR 输入 + TTS 输出 + 文字回退 + 音频生命周期 | ASR 失败可重说/回退；TTS 失败仍发文字；低置信度不写长期记忆；音频删除可审计 | **未启动**：无 ASR/TTS/音频元数据实现；图片/文件尚未细化量化 |
| E 外部工具与本地模型 | 统一 AgentLoop/评测协议下扩展外部能力，评估本地模型 | 每个动作能回答“谁授权、做了什么、结果是什么、能否撤销”；不可回滚动作事前确认+限额+审计；本地模型满足质量/隐私门槛 | **未启动**：QQ 入口只注册提醒工具；工具包是独立实验实现，未接入 |

### 2.3 目标文档冲突/过时处

| # | 冲突或过时 | 位置 | 影响 | 本报告处理 |
|---|---|---|---|---|
| C1 | 群聊是否接入：项目规划写“私聊和群聊使用不同窗口”“群聊 @/名字/概率唤醒”，并保留“群聊默认谨慎”的默认答案；目标设计写“群聊永久排除” | `docs/flandre-project-plan.md:133-137`、`:655`、`:710`；`docs/flandre-target-design.md:16`、`:52` | 若按旧规划，会把群聊能力当缺口；按新目标，群聊是永久排除项 | 以 target design 为准；群聊不计缺口 |
| C2 | 提醒工具命名/阶段：规划把 `schedule_update`/`schedule_delete` 列为未来；目标/契约实现的是 `schedule_list`/`schedule_cancel` | `docs/flandre-project-plan.md:345-352`；`docs/flandre-task-admin.md:26-27`；`examples/flandre/qq.js:53` | 旧规划会让人误以为查询/取消未做 | 以 task-admin 契约为准；不把 `schedule_update/delete` 当阶段 B 缺口 |
| C3 | 人格文档说“provenance/置信度/降信任/墓碑/迁移/统一检索仍是未来工作”；target design 与 memory contract 已把 v2 存储、provenance、confidence、tombstone、迁移、检索适配器列为已实现 | `docs/flandre-persona-core.md:105`；`docs/flandre-memory-contract.md:528-617`；`docs/flandre-target-design.md:59` | 人格文档的记忆现状段已过时 | 以 memory contract/target design 为准；但“降信任”和用户可见命令仍未完成 |
| C4 | memory contract 附录 B 的测试数字是旧的：`58 tests`、`22 tests`、`check 101 通过`；当前是 252/222/139 | `docs/flandre-memory-contract.md:486-496` | 会把历史数字当当前证据 | 只作为历史记录；本报告用本次实测数字 |
| C5 | presence 文档开头写“尚未接入任何运行时入口”；当前 `server.js` 已把 presence 接到 Web 的 `/api/presence`、状态接口和本地气泡 | `docs/flandre-presence.md:3`；`examples/flandre/server.js:510-737` | 文档低估了 Web 接入，但高估了 QQ 接入 | 区分“Web 已接”与“QQ 未接” |
| C6 | target design 内部：§5.4 说提醒查询/取消“已接成模型工具”，§6B 又说“实现与测试仍在进行” | `docs/flandre-target-design.md:122`、`:142` | 同一文档对同一增量状态不一致 | 以代码和本次测试为准：已实现、离线通过、真实未验收 |
| C7 | 项目规划仍有 30 个待确认问题，且没有决策记录/负责人/暂缓理由 | `docs/flandre-project-plan.md:646-699` | 阶段 A 退出条件未满足 | 列为阶段 A 阻断，不把“讨论稿写了”当决策完成 |
| C8 | presence 脚本默认端点 8788，Web server 默认端口 8787 | `docs/flandre-presence.md:49`、`:206`；`examples/flandre/server.js:748` | 集成时可能连错端口；文档已提示“以实际监听为准” | 作为运维风险，不作为功能缺口 |
| C9 | task-admin 契约引用 QA 的 205/205、138 通过；当前 flandre 222、check 139 | `docs/flandre-task-admin.md:128` | 历史计数漂移 | 只作历史证据，不计本次 |
| C10 | 项目规划仍把“群聊多用户混合消息”列为评测场景 | `docs/flandre-project-plan.md:594` | 与“群聊永久排除”冲突 | 该场景改为“群聊入口拒绝”验收，不测群内接话 |

### 2.4 群聊永久排除：不是缺口

- 目标：群聊事件在入口被忽略，不进入 Brain、不写人物记忆、不创建任务、不调用发送接口，并留下 `ignored-out-of-scope` 结构化记录。
- 代码：`examples/flandre/qq.js:1039` `resolveMessageScope` 对 `isGroup` 直接判越界；`:1100` `createScopeGuard`；`:1990-1994` 入口闸门；`:2054-2060` 批次二次过滤；`:945-951` 忽略事件类型。
- 测试：`examples/flandre/test/qq-scope-guard.test.mjs` 17 项，本次通过。
- 结论：**群聊是已完成边界，不是未完成功能。** `packages/phone-mcp`、`packages/qzone`、`packages/own-life` 的存在不改变这一点。

### 2.5 阶段 A 决策单列（未闭环，不计分）

阶段 A 是“决策是否写入文档并有人负责”的门，不是功能实现项；本报告**不为阶段 A 编造百分比**，也不把它混入 B–E 能力清单或真实验收分母。

| ID | 决策项 | 现状 | 证据/缺口 |
|---|---|---|---|
| A1 | 私聊白名单与沉默语义 | 已记录 | `flandre-target-design.md:48-53`；代码/测试已实现，但真实入口未验 |
| A2 | 提醒、主动回访、自主生活三类优先级 | 部分记录 | `flandre-project-plan.md:295-324`；target design §6C 只给方向，未形成决策记录 |
| A3 | 记忆保存/删除原则、用户可见命令 | 部分记录 | `flandre-memory-contract.md:88-115`、`:452-460`；`/忘记`、`/清空` 未定 |
| A4 | 离线补发默认策略 | 未决 | `flandre-target-design.md:100-102` 仍标“待决策” |
| A5 | unknown 查询窗口、提醒过期时限、手动重放 | 未决 | `flandre-target-design.md:114`、`:124` 仍标“待决策” |
| A6 | 语音是否进入近期范围 | 未决/仅默认倾向 | `flandre-project-plan.md:711` 只是建议默认值，不是决策记录 |
| A7 | 场景评测清单与事实来源表 | 部分 | `flandre-project-plan.md:578-604` 有场景清单；无统一评测器/事实来源表 |
| A8 | 每个未决问题的负责人/暂缓理由 | 未做 | `flandre-project-plan.md:646-699` 的 30 个问题没有责任人/截止时间 |

**阶段 A 判定：未通过；不计分，不进入任何百分比分母。**

---

## 3. 机械可复算评分规则

### 3.1 状态定义

每个评分项权重固定为 **1**（等权），不使用代码行数、测试条数或工期加权。

**实现状态 I**：

| I | 含义 |
|---|---|
| 0 | 未做：生产路径没有该能力，或只有独立包/设计文档/占位 |
| 0.5 | 部分：有接口/骨架/单入口/部分契约，但生产路径不完整或关键分支缺失 |
| 1 | 完成：生产路径有完整实现，且有明确边界/失败处理 |

**自动化状态 V**：

| V | 含义 |
|---|---|
| 0 | 未覆盖：没有直接测试，或测试只测到无关表面 |
| 0.5 | 部分/历史：有间接或部分断言，或只有历史运行记录、本次无法复现 |
| 1 | 本次通过：2026-11-17 本次运行有直接断言且全部通过 |

**本次真实验收覆盖 R**：

| R | 含义 |
|---|---|
| 0 | 本次未开展/未覆盖真实 QQ 或真实平台功能验收；**不等于真实交付为 0，也不等于产品可用度为 0** |
| 1 | 本次在真实 QQ/真实平台完成完整走查，且有可复核记录 |

**验收项（acceptance-only）**：I/V 记为“—”，不进入实现/自动化分母；R 仍进入“本次真实验收覆盖”分母。产品决策项不进入这个分母，单列在 §2.5 / §4.3.7。

### 3.2 两套分母

| 评分集 | 能力项分母（I/V） | 本次真实验收覆盖分母（R） | 说明 |
|---|---:|---:|---|
| 阶段 B | 29 | 31 | 29 个 B 能力项 + B30/B31 两个验收场景；B32 决策项不计入 |
| B–E 已定义能力清单 | 44 | 49 | 29 个 B 能力项 + 9 个 C + 3 个 D + 3 个 E；再加 B30/B31 与 C10/D04/E04 共 5 个验收场景；阶段 A 与 B32 不计入 |

**不混用**：阶段 B 的分母只算 B；B–E 分母包含 B+C+D+E，但**不是“全路线 A–E 完成率”**，因为阶段 A 单列未闭环、没有百分比。两套百分比不能相加、不能互相替代。

**条目大小不同**：B 有 29 项，C 9 项，D 3 项，E 3 项；等权比例只表示“已定义条目中完成了多少”，不表示总工时、工作量或最终产品完成度。44 项是初版能力清单，不是穷尽目标；图片/文件尚未细化（见 §5.4）。

### 3.3 计算公式

- 实现覆盖率 = ΣI / 能力项分母
- 自动化验证率 = ΣV / 能力项分母
- 本次真实验收覆盖率 = ΣR / 本次真实验收覆盖分母

**不计算 I/V/R 的混合平均。** 实现、自动化、真实验收是三类不同性质的证据，等权混合没有依据，容易把“没做验收”误读成“项目完成了一半”。

### 3.4 百分比性质

- 所有百分比都是**验收项等权比例**，不是工作量/工期估算，也不是代码行数比例。
- 一个能力项即使有 100 条测试，也只记 1 分；测试条数不改变权重。
- 设计文档存在但代码未实现，I 仍为 0。
- 文件存在但未接入生产路径，I 仍为 0。
- 历史测试通过但本次未复跑，V 最多 0.5。
- 没有本次真实 QQ 人工走查，R 一律为 0；这只表示“本次未覆盖”，历史运行态仍标“仅历史”，不因过期自动抹掉。
- **B–E 的 76.1% 不是总工时或最终产品完成度**；它只是 44 个已定义条目的等权实现比例，且不含阶段 A。

### 3.5 计算示例

- B01 实现=1、自动化=1、验收覆盖=0 → 计入 1/1/0。
- B19 实现=0.5、自动化=0.5、验收覆盖=0 → 计入 0.5/0.5/0。
- B30 是验收项，I/V=—，R=0 → 只进入本次真实验收覆盖分母。
- 阶段 B 实现 = (27×1 + 2×0.5) / 29 = 28/29 = 96.55%。
- 阶段 B 自动化 = (26×1 + 3×0.5) / 29 = 27.5/29 = 94.83%。
- 阶段 B 本次真实验收覆盖 = 0/31 = 0%。

---

## 4. 阶段 B 量化结果

### 4.1 总表

| 指标 | 分子 | 分母 | 百分比 | 性质 |
|---|---:|---:|---:|---|
| 实现覆盖率 | 28.0 | 29 | **96.6%** | 已定义能力项等权比例 |
| 自动化验证率 | 27.5 | 29 | **94.8%** | 本次测试覆盖比例 |
| 本次真实验收覆盖 | 0 | 31 | **0.0%** | 未开展；0 不代表真实交付/可用度为 0 |

### 4.2 分维度

| 维度 | 能力项 | I 分子/分母 | V 分子/分母 | R 分子/分母 | 实现% | 自动化% |
|---|---:|---:|---:|---:|---:|---:|
| 文字会话与事件边界 | 9 | 9/9 | 9/9 | 0/9 | 100.0% | 100.0% |
| 人格 | 4 | 4/4 | 3.5/4 | 0/4 | 100.0% | 87.5% |
| 记忆 | 6 | 5.5/6 | 5.5/6 | 0/6 | 91.7% | 91.7% |
| 提醒与任务可靠性 | 8 | 8/8 | 8/8 | 0/8 | 100.0% | 100.0% |
| 可观测与评测 | 2 | 1.5/2 | 1.5/2 | 0/2 | 75.0% | 75.0% |
| 阶段 B 验收场景 | 2 | — | — | 0/2 | — | — |
| **合计** | **29 + 2** | **28/29** | **27.5/29** | **0/31** | **96.6%** | **94.8%** |

### 4.3 逐项清单（B01–B31；B32 单列）

> 说明：I=实现，V=自动化，R=本次真实验收覆盖；“证据”列给出文件:行/函数/测试文件；“真实状态”列按“有证据/无证据/仅历史”标注。R=0 表示本次未开展/未覆盖，不是真实交付或产品可用度为 0；历史证据仍标“仅历史”，不因过期自动抹掉。I/V 数值按 §3.1 映射为“完成/部分/未做”“本次通过/历史通过/未覆盖”；同名 JSON 的 `implStatus`/`autoStatus` 直接给出这些标签。

#### 4.3.1 文字会话与事件边界（B01–B09）

| ID | 目标 | 实现证据（文件:行/函数） | I | 自动化证据（本次） | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| B01 | 只接 owner 私聊；群聊/非白名单私聊在入口拒绝并留结构化记录 | `examples/flandre/qq.js:945-951`（`SCOPE_IGNORE_EVENT_TYPE`）、`:964-1015`（`readOwnerIds`）、`:1039-1070`（`resolveMessageScope`）、`:1100-1145`（`createScopeGuard`）、`:1990-1994`、`:2054-2060` | 1 | `examples/flandre/test/qq-scope-guard.test.mjs` 17 项；本次通过 | 1 | 无证据（无真实非 owner/群事件） | 0 |
| B02 | 连续消息批次冻结；保留每条原文/发送者/顺序；晚到消息进下一批 | `packages/companion/src/conversation-window.js:65`（`push`）、`:101`（`flush`）、`:144-169`（`#identify`）；`packages/companion/src/inbox.js:150-177`（`freezeBatch`） | 1 | `inbox-window.test.mjs` 9 项、`agent-loop-coalesce.test.mjs` 7 项、`qq-workflow.test.mjs:391-497`；本次通过 | 1 | 无证据 | 0 |
| B03 | 同一会话串行；不并发改写历史；排队消息可收拢 | `packages/companion/src/inbox.js:107-149`（`enqueue`）、`:150-177`；`packages/companion/src/agent-loop.js:294-306`（`followup`/`inject`） | 1 | `agent-loop-inbox.test.mjs` 14 项、`inbox.test.mjs` 7 项、`agent-loop-coalesce.test.mjs`；本次通过 | 1 | 无证据 | 0 |
| B04 | 重复投递同一事件不重复消费；eventId/序号稳定 | `inbox.js:268-279`（`has`/`hasLane`）、`:311-319`（`#remember`）；`conversation-window.js:161-169`（`#seen`） | 1 | `agent-loop-inbox.test.mjs`、`inbox-window.test.mjs`；本次通过 | 1 | 无证据 | 0 |
| B05 | 失败批次保留；只有显式 `replayFailed()` 才重放 | `inbox.js:198-237`（`failBatch`/`replayFailed`）；`agent-loop.js:615-620` | 1 | `agent-loop-inbox.test.mjs`、`qq-workflow.test.mjs:780-865`；本次通过 | 1 | 无证据 | 0 |
| B06 | 沉默是合法结果：不补台词、不写成“芙兰说过” | `examples/flandre/qq.js:2527-2604`（`silentByModel`/`silentReason`/`decision`） | 1 | `qq-workflow.test.mjs:570-591`、`agent-loop-inbox.test.mjs`；本次通过 | 1 | 无证据 | 0 |
| B07 | 分段发送回执：sent/accepted/failed/unknown/skipped；部分失败停止后续分段 | `packages/companion/src/humanize.js:70-139`（`normalizeDeliveryReceipt`/`summarizeDelivery`）、`:238-274`（`say`）；`qq.js:2606-2660` | 1 | `transport-onebot.test.mjs` 29 项、`qq-workflow.test.mjs:592-934`；本次通过 | 1 | 无证据 | 0 |
| B08 | journal 分开记录 input/generated/decision/tool/delivery/error，并轮转 | `qq.js:705-739`（`createTurnJournal`）；`qq.js:2144-2156`、`:2552-2580`、`:2635-2652` | 1 | `qq-workflow.test.mjs:935-1004`；本次通过 | 1 | 无证据 | 0 |
| B09 | 模型超时/网络/配额/凭证失败可观察；提示冷却；不伪造成功 | `qq.js:82-185`（`classifyModelOutage`/`createFailureNoticeGate`）、`:2339-2390`；`packages/companion/src/brain.js:230-260`（`fetchTextWithRetry`） | 1 | `qq-model-failure.test.mjs` 17 项；本次通过 | 1 | 无证据 | 0 |

#### 4.3.2 人格（B10–B13）

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| B10 | 四段人格内核只进稳定层；不注入设计文档/来源表/反模式清单；有字符上限 | `packages/companion/src/role.js:55-63`（`PERSONA_CORE_SECTIONS`）、`:123-145`（`resolvePersonaCore`）、`:179-184`（`personaCoreBlock`）、`:218-244`（`build`）；`qq.js:1919-1921`；`server.js:744-746` | 1 | `persona-core-integration.test.mjs` 6 项、`persona-web-wiring.test.mjs` 5 项、`qq-workflow.test.mjs:1005-1187`；本次通过 | 1 | 仅历史（10/30 运行态报告称四段齐全；本次无服务） | 0 |
| B11 | 人格补充提示 opt-in、fail-closed、与内核独立 | `qq.js:271-292`（`readPersonaExtra`）、`:1919-1921`；`server.js:159-178`（`readWebPersonaExtra`） | 1 | `persona-web-wiring.test.mjs`、`qq-workflow.test.mjs:1135-1187`；本次通过 | 1 | 仅历史（10/30 报告） | 0 |
| B12 | 角色卡 lint；prompt 槽位顺序；角色卡/记忆/历史/协议各自上限 | `role.js:218-257`（`build`/`lint`）；`brain.js:513-552`（预算） | 1 | `role-dialogue.test.mjs` 1 项、`persona-core-integration.test.mjs`、`check.mjs` 角色卡检查；本次通过 | 1 | 无证据 | 0 |
| B13 | 自然度/反模式 A/B 评测资产（小样本） | `scripts/eval-flandre-persona.mjs`、`scripts/eval-flandre-persona-ab.mjs`；`docs/reports/flandre-persona-ab-2026-10-30.md` | 1 | 本次未运行（需真实模型，审计禁止）；历史 10/30 有 A/B 小样本 | 0.5 | 仅历史（小样本，报告明确“不把 A/B 当主观质量证明”） | 0 |

#### 4.3.3 记忆（B14–B19）

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| B14 | trait/fact/topic/pending 四类账本；上限、去重、只写已发生 | `packages/companion/src/memory.js:573-676`（`remember`）；`packages/companion/src/actions.js:17-19`（类别/长度）；`qq.js:2420-2438`（动作执行）、`:2664-2691`（只写已投递文本） | 1 | `memory-actions.test.mjs` 12 项、`memory-v2.test.mjs` 11 项；本次通过 | 1 | 无证据 | 0 |
| B15 | 按人/会话隔离；跨私聊 recent 不串人；群聊/多发送者不写个人记忆 | `memory.js:1106-1222`（`recentTurns`/`recentHistory`）、`:1223-1248`（`renderPerson`）；`brain.js:75-100`；`qq.js:2169`（`multiSenderGroup`） | 1 | `memory-adapter.test.mjs` 14 项、`memory-v2.test.mjs`、`brain-tools.test.mjs`；本次通过 | 1 | 无证据 | 0 |
| B16 | 纠正/忘记/替换；旧记录 superseded/deleted；tombstone；读取不返回；重启不复活 | `memory.js:678-1008`（`forget`/`replace`/`correct`/`delete`）；`packages/companion/src/memory/store.js:243-273`（tombstone 优先）、`:343-405`（事务/锁/原子写） | 1 | `memory-actions.test.mjs`、`memory-v2.test.mjs`（重启/纠正/删除/并发）；本次通过 | 1 | 仅历史（10/30 报告称 v2 ready；本次未读数据） | 0 |
| B17 | v1→v2 迁移：只读盘点、备份、搬运、污染隔离、幂等、目标冲突拒绝 | `packages/companion/src/memory/migrate.js:1466`（`migrateMemory`）、`:1729`（`inventoryMemory`）；`memory/store.js` | 1 | `memory-migrate.test.mjs` 11 项；本次通过 | 1 | 仅历史（`data/memory/` 有 backup/index/manifest/records/tombstones 文件，最后写入 10/30；本次未读正文） | 0 |
| B18 | 检索适配器 tail-window/lexical；预算、隐私拒绝、降级回退；默认关闭 | `packages/companion/src/memory/tail-window-adapter.js:334`；`lexical-adapter.js:584`；`brain.js:427-496`（检索接线/降级） | 1 | `memory-adapter.test.mjs`、`memory-lexical-adapter.test.mjs` 21 项、`memory-retrieval-wiring.test.mjs` 11 项；本次通过 | 1 | 仅历史（10/30 报告称 lexical；当前本地配置非敏感字段为 v2/lexical） | 0 |
| B19 | 记忆 prompt 槽位/标签/L1 优先/预算；超预算按契约丢弃并可见 | `role.js:218-244`（槽位与标签）；`brain.js:513-552`（请求体预算） | 0.5 | 槽位/标签/上限有测试；**未覆盖** M-5 的“按 P-3 丢弃顺序 + `memory-budget` journal 事件”；本次部分通过 | 0.5 | 无证据 | 0 |

#### 4.3.4 提醒与任务可靠性（B20–B27）

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| B20 | 任务状态机；稳定 taskId；history；幂等键；结构化创建返回 | `packages/companion/src/agent-loop.js:30-45`（`TASK_STATUSES`/终态）、`:106-190`（`transition`/`createTaskRecord`）、`:321-370`（`scheduleTask`）；`qq.js:2308-2335` | 1 | `agent-loop-lifecycle.test.mjs` 12 项；本次通过 | 1 | 仅历史（10/30 提醒验收报告称运行态已刷新；无真实功能走查） | 0 |
| B21 | 触发前先写 processing 落盘；未确认前留活动区；轮次无结果记 delivery_pending | `agent-loop.js:810-818`、`:835-856`、`:879-890` | 1 | `agent-loop-lifecycle.test.mjs`；本次通过 | 1 | 仅历史 | 0 |
| B22 | 离线到期恢复分类：queued/due/expired/canceled/pending；保留原定时间/lateByMs | `agent-loop.js:472-576`（`restorePersistedTasks`）、`:733-747`（`#classifyRestored`） | 1 | `agent-loop-lifecycle.test.mjs`、`qq-workflow.test.mjs:299-390`；本次通过 | 1 | 仅历史 | 0 |
| B23 | 重启不重复；超 maxScheduled 显式 pending；释放槽位后重挂；坏记录有诊断 | `agent-loop.js:556-567`（超限 pending）、`:858-876`（`#releaseOverCapacity`）、`:464-470`（`scheduledDiagnostics`） | 1 | `agent-loop-lifecycle.test.mjs`；本次通过 | 1 | 仅历史 | 0 |
| B24 | unknown 不自动重发；只有显式对账才查询/重试；无 messageId 不猜 | `qq.js:1478-1870`（`reconcileUnknownDelivery`/`reconcileTaskDelivery`）；`humanize.js:70-96`（transport-* → unknown） | 1 | `qq-workflow.test.mjs:738-779`、`task-outcome-wiring.test.mjs:610-1021`；本次通过 | 1 | 仅历史 | 0 |
| B25 | 明确失败/查询确认未发送的分段有限重试；4xx/unknown 不盲目重试；重试上限有界 | `qq.js:1623-1870`；`task-outcome-wiring.test.mjs:649-794` | 1 | `task-outcome-wiring.test.mjs`；本次通过 | 1 | 仅历史 | 0 |
| B26 | 取消写 canceled 墓碑；终态幂等；重启不复活；批次级 failed 不判死任务 | `agent-loop.js:373-402`（`cancelTask`/`cancelScheduled`）、`:835-856`；`qq.js:1058-1087` | 1 | `agent-loop-lifecycle.test.mjs`、`qq-task-admin.test.mjs`；本次通过 | 1 | 仅历史 | 0 |
| B27 | 模型可见提醒创建/查询/取消；作用域/字段白名单/错误语义/耐久性 | `examples/flandre/task-admin-tools.js:26-455`（`TASK_ADMIN_TOOL_NAMES`/`createReminderAdmin`/`projectReminder`）；`qq.js:2224-2253`（入口分流） | 1 | `task-admin-tools.test.mjs` 29 项、`qq-task-admin.test.mjs` 21 项；本次通过 | 1 | 仅历史（10/30 验收报告明确“真实 QQ 人工走查/故障注入未做”） | 0 |

#### 4.3.5 可观测与评测（B28–B29）

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| B28 | OneBot 连接中断/重连有界 `onStatus`；journal 投影不含 URL/token/正文 | `packages/companion/src/transport-onebot.js:288-335`；`qq.js:747-863`（`projectOneBotStatus`/`createOneBotStatusHandler`） | 1 | `qq-workflow.test.mjs:1357-1549`；本次通过 | 1 | 仅历史（10/31 事故报告称连接稳定；本次无服务） | 0 |
| B29 | 统一场景评测矩阵（普通问候、连续三条、去忙、纠正、记忆、提醒、模糊提醒、新消息+提醒、重启、工具失败、模型超时、断线、语音失败、敏感边界、群聊拒绝） | `docs/flandre-project-plan.md:578-604` 有场景清单；测试分散覆盖其中多数，但没有单一场景评测器/统一记录格式 | 0.5 | 分散测试覆盖；无统一矩阵；本次部分通过 | 0.5 | 无证据 | 0 |

#### 4.3.6 阶段 B 验收场景（B30–B31，只计本次真实验收覆盖）

| ID | 目标 | 现状 | I | V | 真实状态 | R |
|---|---|---|---|---:|---:|---|---:|
| B30 | 真实 QQ 文字闭环人工验收：普通问候、连续三条、沉默、记忆引用、明确提醒、提醒查询/取消、部分失败 | 本次未开展；历史 10/30 报告明确“真实 QQ 人工功能验收仍待办” | — | — | 无证据（本次未开展） | 0 |
| B31 | 真实故障注入：真断线、真超时、真落盘失败、部分发送、重启恢复 | 本次未开展；历史报告明确“故障注入未做” | — | — | 无证据（本次未开展） | 0 |

#### 4.3.7 阶段 B 产品决策（B32，不计入真实验收分母）

| ID | 目标 | 现状 | 处理 |
|---|---|---|---|
| B32 | 阶段 B 产品决策：离线补发策略、提醒过期时限、unknown 查询窗口、是否允许手动重放、是否下次私聊提示 | 未记录；target design §5.2/§5.4 仍标“待决策” | 单列，不计分、不计入真实验收分母；与阶段 A 决策一起构成退出阻断 |

---

## 5. B–E 已定义能力清单量化结果（不含 A；不是“全路线 A–E 完成率”）

### 5.1 总表

| 指标 | 分子 | 分母 | 百分比 | 性质 |
|---|---:|---:|---:|---|
| 实现覆盖率 | 33.5 | 44 | **76.1%** | B–E 已定义能力清单等权比例；B 29、C 9、D 3、E 3，条目大小不同 |
| 自动化验证率 | 33.0 | 44 | **75.0%** | 本次测试覆盖比例 |
| 本次真实验收覆盖 | 0 | 49 | **0.0%** | 未开展；0 不代表真实交付/可用度为 0 |

**这不是总工时或最终产品完成度**：44 项是初版能力清单，条目大小不同，且不含阶段 A；阶段 A 单列未闭环、没有百分比。图片/文件尚未细化（见 §5.4）。

### 5.2 分维度

| 维度 | 条目（能力+验收） | I 分子/分母 | V 分子/分母 | R 分子/分母 | 实现% | 自动化% |
|---|---:|---:|---:|---:|---:|---:|
| B 文字会话与事件边界 | 9 | 9/9 | 9/9 | 0/9 | 100.0% | 100.0% |
| B 人格 | 4 | 4/4 | 3.5/4 | 0/4 | 100.0% | 87.5% |
| B 记忆 | 6 | 5.5/6 | 5.5/6 | 0/6 | 91.7% | 91.7% |
| B 提醒与任务可靠性 | 8 | 8/8 | 8/8 | 0/8 | 100.0% | 100.0% |
| B 可观测与评测 | 2 | 1.5/2 | 1.5/2 | 0/2 | 75.0% | 75.0% |
| B 验收场景 | 2 | — | — | 0/2 | — | — |
| C presence/主动行为（含 1 个验收场景） | 10 | 5.5/9 | 5.5/9 | 0/10 | 61.1% | 61.1% |
| D 语音多模态（含 1 个验收场景） | 4 | 0/3 | 0/3 | 0/4 | 0.0% | 0.0% |
| E 外部工具/本地模型（含 1 个验收场景） | 4 | 0/3 | 0/3 | 0/4 | 0.0% | 0.0% |
| **合计** | **44 + 5** | **33.5/44** | **33/44** | **0/49** | **76.1%** | **75.0%** |

### 5.3 C 阶段逐项（C01–C10）

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| C01 | 本地在场状态机：unknown/present/idle/away/returned；内容盲；快照/恢复 | `packages/companion/src/presence.js:296-734`（`PresenceMonitor`）；`presence-runtime.js:140-433`（`PresenceRuntime`） | 1 | `presence.test.mjs` 20 项、`presence-runtime.test.mjs` 12 项；本次通过 | 1 | 仅历史（10/30 发布验收称端点 200；sensorConnected=false） | 0 |
| C02 | 欢迎回来/休息提醒策略：离开锚点、阈值、独立冷却、去重、禁用/重置 | `packages/companion/src/presence-interaction.js:185-497`（`PresenceInteractionPolicy`） | 1 | `presence-interaction.test.mjs` 25 项；本次通过 | 1 | 仅历史（合成事件/loopback，无真实长时间） | 0 |
| C03 | Windows 传感器：只读 GetLastInputInfo；只发 loopback `/api/presence`；字段白名单；重试；单实例 | `scripts/flandre-presence-host.ps1:48-54`（参数）、`:64-81`（端点校验）、`:85-118`（原生探测）、`:163-217`（发送/重试）、`:254-280`（Once） | 1 | `presence-interaction.test.mjs` 的 Windows sensor 用例（parser、Once、500 重试、不可达退出码 1、非 loopback 退出码 2）；本次通过 | 1 | 仅历史（10/30 报告称隐藏启动/单实例；sensor 最终 false） | 0 |
| C04 | Web `/api/presence`、`/api/companion/status`、`/api/presence/messages`、本地气泡 UI | `examples/flandre/server.js:510-737`；`index.html:108-120`、`:375-460` | 1 | `presence-web-wiring.test.mjs` 12 项、`companion-status-presence-api.test.mjs` 8 项、`presence-ui.test.mjs` 15 项；本次通过 | 1 | 仅历史（10/30 端点 200；本次无服务） | 0 |
| C05 | presence intent 接入 QQ/主动消息通道（经 Humanizer/OneBot，留投递回执） | **未实现**：`server.js:688-689` 只把 intent 放进 Web 队列；`qq.js` 没有 import presence | 0 | 无 | 0 | 无证据 | 0 |
| C06 | presence 冷却/会话状态跨重启持久化 | **未实现**：`presence-interaction.js` 不持久化；文档明确“重启后冷却/去重/累计归零” | 0 | 无 | 0 | 无证据 | 0 |
| C07 | 主动回访策略：依据、冷却、日上限、安静时段、用户再发言取消过时回访、明确提醒豁免 | `packages/companion/src/followup-policy.js:76-200`（`isQuietHours`/`decideFollowup`）；`qq.js:2186-2200`、`:2403-2417`、`:2445-2480` | 1 | `followup-policy.test.mjs` 9 项、`qq-workflow.test.mjs` 相关用例；本次通过 | 1 | 无证据 | 0 |
| C08 | 主动回访状态跨重启重建/持久化：日上限、冷却、pending 回访 | `qq.js:664-687`（`buildFollowupState` 从 `memory.recentTurns` 与 `loop.scheduledTasks` 重建）；**没有直接的跨重启回访状态测试** | 0.5 | 间接覆盖；本次部分通过 | 0.5 | 无证据 | 0 |
| C09 | 自主生活 `own-life` 接入 QQ 入口，与用户聊天记忆分开 | **未接入**：`packages/own-life/src/own-life.js:56` 有 `createOwnLife`，但 `qq.js`/`server.js` 未 import；`scripts/check-own-life.mjs` 面向外部 bridge，未运行 | 0 | 独立包 `own-life.test.mjs` 1 个 Node test（20 条内部断言）本次通过，但不属于 QQ 入口 | 0 | 无证据 | 0 |
| C10 | 主动行为真实运行验收：不刷屏、有依据、重启后限流仍生效、QQ 真实投递 | 本次未开展 | — | — | 无证据（本次未开展） | 0 |

### 5.4 D 阶段逐项（D01–D04；仅语音，图片/文件未细化）

> **范围缺口说明**：目标设计明确提到图片理解、文件解析（`flandre-target-design.md:66`），项目规划也有图片/文件章节（`flandre-project-plan.md:458-460`）。当前 D 只列语音 3 项，**图片/文件尚未细化量化**；因此 44 项是初版能力清单，不是穷尽目标。本报告不擅自给图片/文件补分数。

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| D01 | ASR 输入、转写置信度、音频元数据 | 未实现；`transport-onebot.js:24` 只把图片转 `[图片]`，无语音转写 | 0 | 无 | 0 | 无证据 | 0 |
| D02 | TTS 输出、语音发送节奏、文字回退 | 未实现；`transport-onebot.js:539-543` 只有 `sendImage`，无 TTS/语音发送 | 0 | 无 | 0 | 无证据 | 0 |
| D03 | 音频保存/删除/访问权限/失败审计 | 未实现 | 0 | 无 | 0 | 无证据 | 0 |
| D04 | 语音端到端验收（ASR 失败重说、TTS 失败回退、低置信度不写记忆、删除可审计） | 本次未开展 | — | — | 无证据（本次未开展） | 0 |

### 5.5 E 阶段逐项（E01–E04）

| ID | 目标 | 实现证据 | I | 自动化证据 | V | 真实状态 | R |
|---|---|---|---:|---|---:|---|---:|
| E01 | 统一外部工具权限：schema、只读/可逆/需确认/高风险分级、超时、审计、确认记录 | **未实现**：`qq.js:53` 只注册 `schedule_create`/`schedule_list`/`schedule_cancel`；没有通用权限/确认/回滚注册表 | 0 | 无 | 0 | 无证据 | 0 |
| E02 | `phone-mcp`/`qzone`/`own-life` 等工具包接入 QQ 入口，带授权/确认/回滚 | **未接入**：包是独立 MCP/脚本；`qq.js` 无相关 import | 0 | 独立包有自检/测试，但不属于 QQ 入口；`phone-mcp`/`qzone-mcp` 的 selftest 需外部设备/服务，本次未运行 | 0 | 无证据 | 0 |
| E03 | 本地模型对比评测、路由、隐私门槛 | **未实现**：`brain.js` 单 baseUrl/model；无本地模型评测/路由 | 0 | 无 | 0 | 无证据 | 0 |
| E04 | 外部工具端到端验收：谁授权、做了什么、结果、能否撤销；不可回滚动作事前确认+限额+审计 | 本次未开展 | — | — | 无证据（本次未开展） | 0 |

---

## 6. 本次自动化证据

### 6.1 精确命令与结果

本次实际运行（2026-11-17，Windows，Node `v24.14.1`，npm `11.11.0`）：

| # | 命令 | 结果 | 退出码 |
|---|---|---|---:|
| 1 | `node scripts/check.mjs` | 通过 139，失败 0，警告 11（新增本报告后 12；多出的一条命中本报告自身，未发现敏感值） | 0 |
| 2 | `node --test` + 36 个显式测试文件（见 6.2） | tests 489，pass 489，fail 0，cancelled 0，skipped 0，todo 0 | 0 |
| 3 | `node --test` 仅 `packages/companion/test/*.test.mjs`（21 文件） | tests 252，pass 252，fail 0，skipped 0 | 0 |
| 4 | `node --test` 仅 `examples/flandre/test/*.test.mjs`（14 文件） | tests 222，pass 222，fail 0，skipped 0 | 0 |
| 5 | `node --test packages/own-life/test/own-life.test.mjs` | tests 1（内部 20 条断言），pass 1，fail 0 | 0 |
| 6 | `node --test scripts/flandre-test-dashboard.test.mjs` | tests 14，pass 14，fail 0 | 0 |
| 7 | `node --check examples/flandre/qq.js` | 语法通过 | 0 |
| 8 | `node --check examples/flandre/server.js` | 语法通过 | 0 |
| 9 | `node --check examples/flandre/task-admin-tools.js` | 语法通过 | 0 |
| 10 | `git diff --check` | 无空白错误；仅有 LF/CRLF 提示 | 0 |

**一次无效调用（如实记录）**：最初使用 `node --test packages/companion/test examples/flandre/test ...` 把目录当参数，Node 24 报 `MODULE_NOT_FOUND`，退出码 1。这是调用方式错误，不是产品测试失败；随后改为显式文件列表，得到上表 489/489。`docs/flandre-memory-contract.md:490` 也记录过 Node 24 不能用目录参数。

### 6.2 测试文件范围（36 个）

- `packages/companion/test/`：21 个测试文件，252 项。
- `examples/flandre/test/`：14 个测试文件，222 项。
- `packages/own-life/test/`：1 个测试文件，1 个 Node test（20 条内部断言）。
- `scripts/flandre-test-dashboard.test.mjs`：1 个测试文件，14 项。

合计 36 个文件、489 项；0 跳过、0 todo。Windows 传感器用例在本次实际执行，未跳过。

### 6.3 覆盖映射（摘要）

| 目标区域 | 本次通过的代表性测试 |
|---|---|
| 范围闸门/群聊拒绝 | `qq-scope-guard.test.mjs` |
| 批次/串行/重放/幂等 | `inbox.test.mjs`、`inbox-window.test.mjs`、`agent-loop-inbox.test.mjs`、`agent-loop-coalesce.test.mjs` |
| 任务生命周期/重启/取消/unknown | `agent-loop-lifecycle.test.mjs`、`task-outcome-wiring.test.mjs`、`qq-task-admin.test.mjs` |
| 投递回执/部分失败 | `transport-onebot.test.mjs`、`qq-workflow.test.mjs` |
| 模型失败/提示冷却 | `qq-model-failure.test.mjs` |
| 人格内核/补充/槽位 | `persona-core-integration.test.mjs`、`persona-web-wiring.test.mjs`、`role-dialogue.test.mjs` |
| 记忆账本/纠正/迁移/检索 | `memory-actions.test.mjs`、`memory-v2.test.mjs`、`memory-migrate.test.mjs`、`memory-adapter.test.mjs`、`memory-lexical-adapter.test.mjs`、`memory-retrieval-wiring.test.mjs` |
| presence/传感器/Web UI | `presence.test.mjs`、`presence-runtime.test.mjs`、`presence-interaction.test.mjs`、`presence-web-wiring.test.mjs`、`companion-status-presence-api.test.mjs`、`presence-ui.test.mjs` |
| 服务端工作流 | `server-workflow.test.mjs` |
| 独立工具 | `own-life.test.mjs`、`flandre-test-dashboard.test.mjs` |

### 6.4 测试通过率 ≠ 项目完成率

- 489/489 = 100% 测试通过，但阶段 B 本次真实验收覆盖 0/31（未开展）。
- 测试证明的是“离线契约/代码路径”；目标文档的阶段 B 退出条件要求“真实 QQ 人工验收 + 故障注入 + 场景可区分模型/工具/投递”。
- 因此：
  - 不能把 100% 测试通过写成“阶段 B 完成”。
  - 不能把 96.6% 实现覆盖写成“真实交付 96.6%”。
  - 不能把历史 10/30 的 205/252/138 当成今天的 222/252/139。

---

## 7. 阶段质量门槛、阻断与前三优先项

### 7.1 质量门槛

| 门槛 | 要求 | 本次判定 | 证据 |
|---|---|---|---|
| A 决策门 | 私聊白名单/沉默、三类主动行为优先级、记忆保存/删除、离线补发、unknown 窗口、过期时限、语音范围、场景评测清单、事实来源表、负责人/暂缓理由 | **未通过（单列，不计分）** | `flandre-target-design.md:134-136`；`flandre-project-plan.md:646-699`；多项仍“待决策” |
| B-S1 回归门 | 批次冻结、失败重放、沉默、投递回执、journal 先通过回归 | **离线通过，真实未验** | 本次 489/489；`qq-workflow`、`inbox`、`agent-loop` 系列 |
| B-S2 设计门 | 任务状态、离线恢复、unknown、幂等重试、过期策略“先设计、再实现” | **设计文档存在，产品决策未闭环** | `flandre-target-design.md:82-126`；`flandre-task-admin.md`；`flandre-memory-contract.md` |
| B 投递/任务可靠性门 | unknown 不自动重发；已确认分段不重试；taskId 贯穿；取消墓碑；重启不丢提醒 | **离线通过，真实故障注入未做** | `agent-loop-lifecycle`、`task-outcome-wiring`、`qq-task-admin` |
| B 退出条件 | 每个场景区分模型/工具/投递；未确认不写成成功；失败批次可恢复；真实人工验收 | **未通过** | 本次真实验收覆盖 0/31（未开展）；历史报告明确人工待办 |
| C 退出条件 | 无依据可沉默；用户再发言取消过时回访；限流/安静时段重启后仍生效；不刷屏 | **未通过/未启动** | C05/C06/C08/C09/C10 缺口 |
| D 退出条件 | ASR 失败重说/回退；TTS 失败仍发文字；低置信度不写记忆；音频删除可审计 | **未启动** | D01–D04 全 0 |
| E 退出条件 | 每个外部动作可回答授权/动作/结果/撤销；不可回滚动作事前确认+限额+审计；本地模型质量/隐私门槛 | **未启动** | E01–E04 全 0 |

### 7.2 真正阻断

1. **阶段 A 与 B32 产品决策未记录**：离线补发策略、提醒过期时限、unknown 查询窗口、是否允许手动重放、是否下次私聊提示、用户可见记忆命令、语音近期范围。它们直接阻断 B 退出和 C 启动。
2. **真实 QQ 人工验收与故障注入未开展（本次覆盖 0 项）**：所有能力项 R=0，只表示本次没有覆盖，不是产品不可用；历史报告也明确“真实 QQ 人工功能验收仍待办、故障注入未做”。这是阶段 B 不能宣布通过的直接原因。
3. **presence 未接入 QQ 且不持久化**：C05/C06/C08 缺口；当前只在 Web 页面产生本地气泡，不经过 QQ 发送/Humanizer/投递回执。
4. **治理阻断（非功能）**：16 个已跟踪文件 + 审计开始时 52 个未跟踪文件（审计新增 2 个报告文件）、约 2 万行未提交；没有干净 checkpoint，真实验收结果难以复现/回滚。

### 7.3 前三优先项

| 优先级 | 事项 | 为什么现在做 | 完成判据 |
|---|---|---|---|
| P1 | 写阶段 A 决策记录（并关闭 B32 产品决策）：补发/过期/重放/unknown 窗口/记忆命令/语音范围，并指定负责人和暂缓理由 | 不决策就无法定义 B 的“通过”与 C 的“可以开始” | 决策记录入 `docs/`，每个未决项有结论或负责人+暂缓理由 |
| P2 | 真实 QQ 人工验收 + 故障注入：普通/连续/沉默/记忆/提醒创建→到期→发送→查询→取消/部分失败/重启/断线/超时/落盘失败 | 这是 B 退出的唯一硬证据；离线测试不能替代 | 每个场景有输入、可见回复、工具调用、任务状态、记忆变化、实际投递；失败有记录 |
| P3 | 整理可复核 checkpoint，并把 presence 接入 QQ（或明确延期 C） | 当前 2 万行未归档；presence 只有 Web 气泡，不能算 C | 干净提交/标签；C 的 QQ 投递+重启限流证据，或正式记录“C 延期” |

---

## 8. 历史证据（2026-10-30/31）与本次证据的区别

### 8.1 历史证据清单

| 历史产物 | 它声称什么 | 不能证明什么 |
|---|---|---|
| `docs/reports/flandre-release-acceptance-2026-10-30.md` | 8788 页面/API 200；status 报 v2/lexical/persona 四段；QQ loopback 连接；presence 端点 200；测试 230/143、check 131 | 不是本次运行；sensorConnected=false；没有真实消息；GET 状态不等于功能 |
| `docs/reports/flandre-reminder-admin-acceptance-2026-10-30.md` | 提醒管理源码已交付、自动化通过、运行态按新代码刷新、OneBot 连接稳定 | 明确写“真实 QQ 人工功能验收仍待办、故障注入未做” |
| `docs/reports/flandre-persona-ab-2026-10-30.md` | 小样本 A/B（B 略好 2 组、A 略好 2 组、持平 2 组） | 报告自己说“不把 A/B 小样本当主观人格质量证明” |
| `docs/reports/flandre-qq-model-incident-2026-10-30.md` | 10/31 模型网关故障恢复；合成输入真实模型 smoke；QQ 连接稳定 | 合成输入、未发真实 QQ 消息；不是当前模型/当前服务；含历史端点信息，本报告不引用 |
| `docs/flandre-presence.md` | 合成 loopback、隐藏启动、单实例、状态接口验证 | 明确“真实浏览器视觉、长时间稳定性、目标宿主 Ctrl+C 仍需集成方验收”；文档开头“未接运行时”已过时 |
| `docs/flandre-memory-contract.md` | 10/30 数据形态脱敏统计、v2 存储/迁移/检索契约 | 数据统计是历史；本次未读用户记忆正文 |

**历史证据不是“过期即无效”**：10/31 的合成输入真实模型调用、10/30 的页面/API 状态、提醒运行态刷新、presence 端点 200 等，仍是**有效历史证据**。本次缺的是“完整真实 QQ 功能验收记录”，不是否定这些历史事实；同样，历史证据也不能替代本次验收。报告中的“仅历史”只表示“不能计入本次覆盖”，不是“历史结论作废”。

### 8.2 计数漂移

历史报告的数字与本次不同，原因是测试/检查增加，不是失败：

- 10/30 发布验收：companion 230、flandre 143、check 131。
- 10/30 提醒验收：flandre 205、core 252、check 138。
- 10/31 事故恢复：flandre 222、core 252、聚焦 17。
- 本次 11/17：companion 252、flandre 222、own-life 1（20 条内部断言）、dashboard 14，合计 489；check 139。

### 8.3 本次证据边界

- 本次没有产品服务监听；无法复现 10/30 的 8788 HTTP 200 或 QQ loopback 连接。这不否定历史记录，只说明本次不能独立复核。
- 本次没有真实 QQ/OneBot；所有“真实状态”为无证据或仅历史。
- 本次没有真实模型调用；B13 的 A/B 只能标“历史通过”，不能标“本次通过”。
- 本次没有读取用户记忆/日志正文；B16/B17/B18 的“仅历史”只基于报告和文件名/非敏感配置，不基于数据内容。

---

## 9. Git 未归档风险（不计入百分比分母）

### 9.1 统计

基线 `77cc499`，审计开始时工作区：

| 类别 | 数量 | 行数/说明 |
|---|---:|---|
| 已跟踪修改 | 16 个文件 | `+6,622 / -273` 行（`git diff --numstat`） |
| 审计开始时未跟踪文件 | 52 个 | 20,305 行（按文件行数求和；审计后为 54 个，含本报告/JSON） |
| 未跟踪分类 | docs 11、examples 14、packages 23、scripts 4 | 含 7 份设计/契约文档、4 份历史报告、13 个 flandre 测试、15 个 companion 测试、8 个新增源码模块、4 个脚本 |
| 本次新增 | +2 个文件 | 本报告 + 同名 JSON；不修改其他文件 |

### 9.2 风险

- 没有干净 checkpoint：无法用 Git 区分“本次审计前”与更早改动，也无法保证真实验收时跑的是哪一版。
- 20,305 行未跟踪文件包含目标文档、契约、测试和新增模块；这些证据本身也未归档。
- 16 个已跟踪修改中 `qq.js` +1,754 行、`server.js` +786 行、`agent-loop.js` +928 行、`memory.js` +1,105 行；这是高风险的大 diff。
- 未提交修改不进入百分比分母；它只影响可复现性、回滚和交接风险。

### 9.3 建议（不在本次执行）

1. 先做一次只读 diff 审查，按“文档/测试/源码/配置示例”分组。
2. 在真实验收前打一个 checkpoint/tag，记录 Node 版本、测试命令、配置非敏感字段。
3. 把历史报告与本次报告一起归档；不要把 `data/`、`config.local.json`、`qq.config.local.json` 入库。

---

## 10. 工期：未评估

本次**不提供人日区间**。理由：

- 没有工作分解（WBS），没有可复核的历史工时，也没有稳定速率样本；最后一次提交是 `77cc499`，历史证据停在 10/30–31，当前还有 2 万行未提交。
- 在阶段 A 决策和验收场景尚未拆分前，任何具体人日区间都会制造虚假精度，不能作为承诺。
- 需要先完成阶段 A 决策记录、把 P2 验收场景拆成可执行任务，再由执行者按实际分工估算。

---

## 11. 未解决疑点

1. **当前是否在线不可判定**：8787/8788/8799 无监听；锁文件存在但未读；无法确认 QQ/Web 进程是否存活。
2. **阶段 A 决策没有负责人/截止时间**：target design 的“待决策”项仍是开放问题。
3. **真实模型工具选择未验证**：模型是否会在真实对话中调用 `schedule_create`/`schedule_list`/`schedule_cancel`，离线测试不能证明。
4. **presence 文档与代码不同步**：文档说“未接运行时”，代码已接 Web；QQ 仍未接。需要更新文档或明确“Web-only”。
5. **presence 重启持久化**：C06 未实现；C08 的 `buildFollowupState` 从 memory/turns 重建，但没有直接跨重启回访状态测试，日上限/冷却是否在所有路径都保持仍需验证。
6. **记忆 v2 生产数据**：当前非敏感配置显示 v2 + lexical，`data/memory/` 有历史迁移产物；但本次未读正文，不能证明生产数据迁移完整、tombstone 正确、检索无污染。
7. **prompt 预算 M-5 未完成**：没有按 P-3 丢弃顺序和 `memory-budget` journal 事件；B19 只给 0.5。
8. **场景评测矩阵未统一**：15 个场景分散在多个测试文件；没有单一评测器/统一记录格式；B29 只给 0.5。
9. **真实故障注入未开展**：unknown、store-failed、部分发送、断线、超时都只有桩测试；B31 本次未开展（不是“B31 为 0 分”）。
10. **端口默认值不一致**：presence 脚本默认 8788，server 默认 8787；文档提示按实际端口，但集成时容易错。
11. **历史报告计数漂移**：205/230/131/138 与当前 222/252/139 不同；不是失败，但引用时必须注明日期/来源。
12. **`scripts/check.mjs` 脱敏扫描**：11 条警告（新增本报告后 12 条）含启发式误报；扫描规则本身有已知缺陷（memory contract 附录 B.1），本次未修。
13. **外部工具包未验证**：`phone-mcp`/`qzone-mcp` 的 selftest 需要外部设备/服务/凭据，本次未运行；不能声称它们可用。
14. **D/E 没有实现**：D 只列语音 3 项，E 的 3 项均为 0；不要因为仓库有 `phone-mcp`/`qzone` 包就误判 E 阶段有进度。
15. **图片/文件未量化**：目标明确提到图片理解、文件解析，但当前 D 只列语音；44 项是初版能力清单，不是穷尽目标，不能据此宣称图片/文件“已完成”或“已排除”。
16. **本次真实验收覆盖 0 项不等于交付为 0**：分母 31/49 只覆盖本次定义的能力项与验收场景；没有开展真实 QQ 功能验收，也没有把产品决策混入分母。历史合成模型调用/页面状态仍是有效历史证据，但缺少完整真实 QQ 功能验收记录。

---

## 12. 变更范围与交接

### 12.1 变更范围

- 新增：`docs/reports/project-progress-audit-2026-11-17.md`（本报告）。
- 新增：`docs/reports/project-progress-audit-2026-11-17.json`（同名 JSON 明细，供机械复算）。
- 未修改任何源码、测试、配置、数据；未提交；未启停服务；未发送 QQ 消息；未调用真实模型。
- 测试只使用临时目录/桩；`scripts/check.mjs` 的 `.tmp-check` 已清理；`git status` 除本报告/JSON 外与审计开始时一致。

### 12.2 交接摘要

- **阶段 B**：实现 28/29（96.6%），自动化 27.5/29（94.8%），本次真实验收覆盖 0/31（未开展）；**未通过**。
- **B–E 已定义能力清单**：实现 33.5/44（76.1%），自动化 33/44（75.0%），本次真实验收覆盖 0/49（未开展）；**这不是“全路线 A–E 完成率”**：A 单列未闭环，B 29/C 9/D 3/E 3 条目大小不同，且图片/文件未细化。
- **测试**：489/489 通过，0 失败，0 跳过；`check.mjs` 139 通过，0 失败，11 警告（新增本报告后 12；退出码均 0）。
- **最大缺口**：真实 QQ 人工验收/故障注入（P2）、阶段 A 与 B32 决策（P1）、presence QQ 接入/持久化（P3）。
- **工期**：未评估；没有工作分解/历史工时/稳定速率，不给区间或承诺。
- **最大风险**：2 万行未提交、无 checkpoint；历史证据与本次证据不能混用。
- **建议下一步**：先写阶段 A 决策记录，再做真实 QQ 验收；在验收前打 checkpoint；C/D/E 不要因为“代码/包存在”而提前宣布启动。

---

## 附录 A：关键证据索引

| 主题 | 证据 |
|---|---|
| 目标设计/阶段 | `docs/flandre-target-design.md:5-19`、`:82-126`、`:130-178` |
| 群聊永久排除 | `docs/flandre-target-design.md:16`、`:52`；`examples/flandre/qq.js:1039-1070`、`:1990-1994`、`:2054-2060` |
| 私聊白名单/忽略记录 | `examples/flandre/qq.js:945-951`、`:964-1015`、`:1100-1145` |
| 批次冻结/失败重放 | `packages/companion/src/inbox.js:150-237`；`conversation-window.js:65-169` |
| 任务状态机 | `packages/companion/src/agent-loop.js:30-45`、`:106-190`、`:321-370`、`:472-576`、`:733-890` |
| 提醒管理 | `examples/flandre/task-admin-tools.js:26-455`；`examples/flandre/qq.js:2224-2253` |
| 投递回执 | `packages/companion/src/humanize.js:70-139`、`:238-274`；`examples/flandre/qq.js:2606-2660` |
| 模型失败 | `examples/flandre/qq.js:82-185`、`:2339-2390`；`packages/companion/src/brain.js:230-260` |
| 人格内核 | `packages/companion/src/role.js:55-63`、`:123-145`、`:218-244` |
| 记忆账本/纠正 | `packages/companion/src/memory.js:573-1008`；`memory/store.js:243-405` |
| 记忆迁移/检索 | `packages/companion/src/memory/migrate.js:1466`；`tail-window-adapter.js:334`；`lexical-adapter.js:584` |
| presence | `packages/companion/src/presence.js:296-734`；`presence-interaction.js:185-497`；`presence-runtime.js:140-433`；`scripts/flandre-presence-host.ps1:48-280` |
| Web presence | `examples/flandre/server.js:510-737`；`index.html:108-120`、`:375-460` |
| 外部工具未接入 | `examples/flandre/qq.js:53`（只有提醒工具）；`packages/phone-mcp/src/phone-mcp.js:1261`；`packages/qzone-mcp/src/qzone-mcp.js:379`；`packages/own-life/src/own-life.js:56` |
| 历史验收 | `docs/reports/flandre-release-acceptance-2026-10-30.md`、`flandre-reminder-admin-acceptance-2026-10-30.md`、`flandre-persona-ab-2026-10-30.md`、`flandre-qq-model-incident-2026-10-30.md` |

## 附录 B：复现命令（本次实际使用）

```powershell
# 项目自检
node scripts/check.mjs

# 全部测试（Node 24 不接受目录参数，显式列文件）
$files = @()
$files += (Get-ChildItem packages\companion\test -Filter *.test.mjs | ForEach-Object FullName)
$files += (Get-ChildItem examples\flandre\test -Filter *.test.mjs | ForEach-Object FullName)
$files += (Get-ChildItem packages\own-life\test -Filter *.test.mjs | ForEach-Object FullName)
$files += (Resolve-Path scripts\flandre-test-dashboard.test.mjs).Path
node --test @files

# 分套件
node --test (Get-ChildItem packages\companion\test -Filter *.test.mjs).FullName
node --test (Get-ChildItem examples\flandre\test -Filter *.test.mjs).FullName
node --test packages\own-life\test\own-life.test.mjs
node --test scripts\flandre-test-dashboard.test.mjs

# 语法
node --check examples/flandre/qq.js
node --check examples/flandre/server.js
node --check examples/flandre/task-admin-tools.js

# 只读端口/状态（本次没有产品端口监听）
Get-NetTCPConnection -State Listen | Where-Object { $_.LocalPort -in 8787,8788,8799 }
```

## 附录 C：JSON 明细说明

同名 JSON `docs/reports/project-progress-audit-2026-11-17.json` 包含：

- `audit`：日期、基线、范围、限制。
- `scoring`：I/V/R 规则、两套分母、公式。
- `stageB.items`：B01–B31，逐项 I/V/R、状态、证据、备注；`stageB.decisions` 单列 B32（不计分）。
- `stageA`：A1–A8 决策项，单列未闭环，不计分、不进任何分母。
- `bToE.items`：B+C+D+E 的 49 个条目（44 能力 + 5 验收场景），逐项 I/V/R。
- `totals`：两套分子/分母/百分比。
- `tests`：本次命令与计数。
- `gates`：A–E 门槛判定。
- `git`：已改/未跟踪统计（不计分）。
- `historical`：历史证据与本次证据的区别。

JSON 中的 `null` 表示“验收项不适用 I/V”，不是 0；计算时已排除。

---

**报告结论重申**：当前不是“项目完成 96%”，而是“文字 Agent 代码实现接近完整、离线测试接近全绿，但本次未开展真实 QQ 功能验收（覆盖 0 项），阶段 B 未通过”。0 只表示本次审计范围限制，不表示真实交付或产品可用度为 0；历史合成模型调用/页面状态仍是有效历史证据。下一步应优先把阶段 A 决策和真实 QQ 验收补齐，而不是继续增加未提交的代码或把测试通过率当完成率。

**后续规划（2026-11-17）**：执行拆分、文件所有权、接口契约与验收矩阵见 `docs/flandre-execution-plan.md`；阶段 A/B32/C/D/E 的工程默认与待用户确认项见 `docs/flandre-decisions.md`。两者均为规划阶段产物，不含产品代码。

**当前实现验收（2026-11-17）**：见 `docs/reports/flandre-implementation-acceptance-2026-11-17.md`；最终统一 QA 见 `docs/reports/flandre-final-qa-2026-11-17.md`（6 组 749/749、runner 24/237、check 195/0/18warn）。该记录只追加 owner 报告的当前实现证据，**不改变本文历史基线，不无依据重算全项目百分比**。0 平台验收不等于可用率 0；S6 仅完成隔离浏览器基本验收。

**勘误（2026-11-17，扫描修复）**：`scripts/check.mjs` 的 `PATTERNS` 第三项逗号运算符 bug 已由 Lead/T8a 修复：新增 `scripts/check-patterns.mjs` 单一模式源，Windows 路径规则正确识别且不再把中文“疑”误报；`scripts/check-patterns.test.mjs` 4/4 通过，`node --check` 退出 0。**未跑完整 `check.mjs`**（在途 brain 可能失败），等集成稳定后统一跑；详见 `docs/flandre-memory-contract.md` B.1 与 `docs/flandre-execution-plan.md` T8a。

# 芙兰当前实现验收记录（2026-11-17）

> 状态：**实现侧验收汇总 + 最终统一 QA**；最终证据以 `docs/reports/flandre-final-qa-2026-11-17.md` 为准，本记录不替代真实 QQ 平台验收。
> 本记录不把离线/合成测试称为上线能力；S6 只完成隔离浏览器基本验收。
> 原始审计基线保留在 `docs/reports/project-progress-audit-2026-11-17.md`；本文只追加“当前实现验收证据”，不改历史基线、不无依据重算全项目百分比。
> 阶段 A 的工程默认是可逆工程选择，**不是用户确认**；详见 `docs/flandre-decisions.md`。

---

## 1. 证据口径

| 类型 | 含义 | 本记录是否计入 |
|---|---|---|
| 最终统一 QA | S5 的 6 组测试 + B/C runner + check + diff | 计入“最终离线证据” |
| owner 报告 | 各 DSH 会话报告的实现/测试结果 | 计入“当前实现验收证据” |
| 本次重跑 | 本会话重新执行产品测试 | **未做**；只做扫描回归/路径检查 |
| 真实平台验收 | 真实 QQ/OneBot 收发、真实故障注入 | **未做** |
| 浏览器验收 | S6 Web UI 的隔离浏览器走查（8791 假模型/合成数据） | **基本验收完成**；不代表真实 QQ/真实模型/长时上线 |

**0 平台验收 ≠ 可用率 0**：本次没有真实 QQ 平台收发，只表示平台验收未开展，不表示功能不可用。

---

## 2. 总览

| 任务 | 当前实现证据 | 状态 | 边界 |
|---|---|---|---|
| T1 预算模块 | **32/32** | 完成（离线） | 合成/临时数据 |
| T2 Brain/Context | **最终 19 项（相关 74）**；稳定人格 JSON 转义计量 + 所有工具轮 fetch 硬上限闭环 | 完成（离线） | 无真实模型/平台 |
| S1 核心 QQ | **新增 36 通过；flandre 266**；QQ presence 默认关闭且只 owner | 完成（离线集成） | 无真实 QQ 平台验收 |
| S4 Presence 持久化 | **44/44；presence 101**；停机时长不算 active | 完成（离线） | 真实传感器/真实平台待验收 |
| S7 D/E 契约 | **71** | 完成（离线契约/桩） | 实际供应商/硬件未接，不是原 D/E 完整完成 |
| S5 验收/故障框架 | **B 18/150 steps + C 6/87 steps = 24/237 steps** | 完成（离线 runner） | 默认只跑 B；D 显式 `not-covered` |
| S3 M0/M6/M7 | **完成**；memory **120/120**、core **443/443**、flandre **266/266**；最终 QA check **195/0/18warn** | 完成（合成 temp） | M7 只命中列出模式；真实生产数据未读/未迁移 |
| S6 Web/Presence | **基本浏览器验收完成**：8791 假模型 + 临时合成数据；中文页面/合成消息预览/关闭持久/重开传感器连接 | 基本验收完成 | **未做真实 QQ/真实模型/浏览器重启/长时**；不视为完整上线 |
| T8 文档治理 | 文档/扫描修复 | 完成（文档/扫描） | 不宣称产品功能通过 |
| 最终 QA | **6 组 749/749；runner 24/237；check 195/0/18warn** | 完成（离线） | 不替代真实 QQ 平台验收 |
| T9 真实 QQ | 未开展 | 未验收 | 0 平台验收 ≠ 可用率 0；需指定接收对象/测试内容授权 |

---

## 3. 逐项说明

### 3.1 T1 预算模块

- 结果：**32/32**。
- 内容：context/memory budget 深模块；供 T2 接入 Brain。
- 边界：合成/临时数据；未做真实模型/QQ 验收。
- 证据：S3 报告；本记录未重跑。

### 3.2 T2 Brain/Context

- 结果：**最终 19 项（相关 74）**。
- 已闭环：稳定人格 JSON 转义计量；所有工具轮 fetch 硬上限。
- 边界：无真实模型/平台；prompt 预算的 P-3 丢弃顺序/`memory-budget` 事件具体边界仍建议最终 QA 复核（最终 QA 已跑统一套件，但不做真实模型质量判断）。
- 证据：S2 报告；最终 QA 见 `flandre-final-qa-2026-11-17.md`。

### 3.3 S1 核心 QQ

- 结果：**新增 36 通过；flandre 266**。
- 行为：QQ presence 默认关闭；只 owner 私聊；群聊永久关闭；现有投递/journal/任务边界保留。
- 边界：**无真实 QQ 平台验收**；未发送真实消息、未启动生产服务。
- 证据：S1 报告；本记录未重跑。

### 3.4 S4 Presence 持久化

- 结果：**44/44；presence 101**。
- 语义：停机时长不算 active；状态/冷却/会话锚点持久化；内容盲。
- 边界：S6 隔离浏览器基本验收完成；真实传感器/真实 QQ 平台验收仍待做。
- 证据：S4 报告；最终 QA 见 `flandre-final-qa-2026-11-17.md`。

### 3.5 S7 D/E 契约与桩

- 结果：**71**。
- 内容：D0 媒体契约/离线桩、E0 工具注册/确认/审计/桩。
- 边界：**实际供应商、硬件、phone/qzone 未接**；不把 71 项离线契约称为原 D/E 完整完成。
- 证据：S7 报告；本记录未重跑。

### 3.6 S5 验收/故障框架

- 结果：**B 18/150 steps + C 6/87 steps = 24/237 steps**。
- 默认：**只跑 B**；C 需显式 `--suite=C`；D 显式 `not-covered`。
- 边界：离线 runner；不含真实 QQ/真实故障注入；不代表 D/E 完整验收。
- 证据：S5 报告 + 最终 QA `flandre-final-qa-2026-11-17.md`（6 组 749/749、runner 24/237、check 195/0/18warn）。

### 3.7 S3 M0/M6/M7（memory.js / src/memory/**）

- 结果：**M0/M6/M7 完成**；memory **120/120**、core **443/443**、flandre **266/266**；S3 模块报告 check **185/0/18warn**，最终统一 QA check **195/0/18warn**。
- 内容：契约严格写/兼容读；隐私启发式；迁移含 secret 拒绝且不新备份；源不变。
- 证据：S3 报告；**合成 temp 本次证据**；最终 QA 见 `flandre-final-qa-2026-11-17.md`。
- **M7 边界（必须保留）**：不能声称“所有秘密零落盘”，只保证命中**列出模式**的 secret 被拒绝/隔离；未列出的秘密形态仍可能落盘。
- **真实数据边界**：真实生产数据**未读、未迁移**；strict 读取遇到缺字段/未知 layer/旧 v1 行时可能按契约拒绝，兼容读路径必须保留；在真实数据迁移/兼容读验证前，不要把 strict-only 当成生产保证。
- 详见 `docs/flandre-memory-contract.md` §9/§10。

### 3.8 S6 Web/Presence

- 结果：**基本浏览器验收完成**：Codex 在隔离 `http://127.0.0.1:8791` 使用假模型 + 临时合成数据；中文页面正常、发送合成消息得到正确预览回复、关闭本地交互并刷新保留关闭、重新启用后传感器连接。
- 状态：**基本验收完成，不等于完整上线验收**；**未做真实 QQ、真实模型、浏览器重启/长时验收**。
- 边界：不改 `/api/chat` 模型路径；不接 QQ presence；不启动生产服务。

### 3.9 最终统一 QA（S5）

- **6 组互不重叠测试：749/749 通过**（companion 443、flandre 266、own-life 1、dashboard 14、check-patterns 4、acceptance 21）。
- **B/C runner：B 18/150 steps + C 6/87 steps = 24/237 steps，passed 24、failed 0、failedSteps 0**；默认只跑 B；D 显式 `not-covered`。
- **`scripts/check.mjs`：195 通过/0 失败/18 警告**；18 条均为既有基线（文档/示例中的 QQ 号与本机路径），`scripts/acceptance/**` 13 个文件语法全绿；新增 0。
- **`git diff --check` / `git diff --cached --check`：退出码 0；已暂存文件数 0。**
- 边界：全部使用临时目录、假模型/桩传输，不访问外网/真实 QQ/真实模型/生产 `data/`；不替代真实平台验收。

---

## 4. 与原始审计基线的关系

- 原始审计基线（阶段 B 实现 28/29、自动化 27.5/29、本次真实验收覆盖 0/31；B–E 33.5/44、33/44、0/49）**保留不变**，见 `docs/reports/project-progress-audit-2026-11-17.md`。
- 本文追加的是“当前实现验收证据”，**不重算全项目百分比**；owner 报告的数字只用于对应任务，不合并成新的“项目完成率”。
- 历史报告保留原记录；本文不改写历史计数。

---

## 5. 明确未完成/不能声称

1. **真实 QQ 平台验收未做**；0 平台验收不等于可用率 0，但也不能说已上线可用；需指定接收对象/测试内容授权。
2. **S6 只完成隔离浏览器基本验收**；未做真实 QQ、真实模型、浏览器重启/长时验收，不等于完整上线。
3. **D/E 实际供应商/硬件未接**；71 项是离线契约/桩，不是原 D/E 完整完成。
4. **C09 own-life 仍条件暂缓**；未接入 QQ，需 B/C 门槛 + U7。
5. **M7 只覆盖列出模式**；不能声称所有秘密零落盘。
6. **真实生产数据未读/未迁移**；strict 读取兼容风险未在真实数据上验证。
7. **S5 默认只跑 B**；C 6/87 steps 需显式运行，D `not-covered`。
8. **阶段 A 工程默认不是用户确认**；U1–U4 未确认，相关能力保持关闭/桩；供应商/硬件/费用选择仍待用户。
9. **T9 真实 QQ 验收未授权**；发送对象/内容/次数待 Codex 决定最小授权。

---

## 6. Git 归档准备

- 本记录只提供路径/布尔/合成扫描；**未读取本地配置值、未读取 `data/`、未输出匹配值**。
- 按根 `AGENTS.md`：无用户明确要求不 `git add/commit/push`；当前保持未提交，只提供可审查清单，**不再等待 checkpoint 许可**。
- S6 基本浏览器与 S5 最终 QA 已完成；真实 QQ 授权与供应商/硬件选择仍待用户。
- 精确白名单/排除项见 `docs/flandre-execution-plan.md` §10.3 与本文附录 B；原则：只按明确路径 `git add`，禁止 `git add -A`/`git add .`。
- 永久排除：`examples/flandre/config.local.json`、`qq.config.local.json`、`examples/flandre/data/**`、根 `config.json`/`role.md`、`*.log`、`shots/`、真实音视频、`node_modules/`、lockfiles、`work/` 未审目录、`tools/_runtime/`、任何密钥/账号/真实消息/记忆正文。

---

## 7. 下一步

1. S6 隔离浏览器基本验收已完成；如要上线验收，仍需真实 QQ/真实模型/浏览器重启/长时测试（不在本次范围）。
2. S5 最终 QA 已完成（749/749；24/237；195/0/18warn）；如后续改动，需重新跑统一 QA。
3. Codex 决定 T9 真实 QQ 最小授权（接收对象/测试内容/次数）。
4. 供应商/硬件/费用选择仍待用户；D/E 保持离线桩，C09 条件暂缓。
5. 用户决定是否执行 checkpoint；本记录与执行计划、决策记录、审计报告保持一致。

---

## 附录：证据来源

| 来源 | 用途 |
|---|---|
| S3 报告 | T1 32/32；M0/M6/M7；memory 120/120、core 443/443、flandre 266/266；模块 check 185/0/18warn |
| S2 报告 | T2 19 项（相关 74）；stable JSON 转义计量、工具轮 fetch 硬上限 |
| S1 报告 | 新增 36、flandre 266；QQ presence 默认关闭/owner-only |
| S4 报告 | 44/44、presence 101；停机时长不算 active |
| S7 报告 | 71；D0/E0 离线契约/桩 |
| S5 报告 | B 18/150 + C 6/87 = 24/237 steps；默认 B；D not-covered |
| S6 报告 | 8791 隔离浏览器基本验收；未真实 QQ/模型/重启/长时 |
| `docs/reports/flandre-final-qa-2026-11-17.md` | 最终 QA：6 组 749/749；runner 24/237；check 195/0/18warn |
| `docs/reports/project-progress-audit-2026-11-17.md` | 原始审计基线，保留不改 |
| `docs/flandre-execution-plan.md` / `flandre-decisions.md` | 所有权、接口、决策、checkpoint |

---

---

## 附录 B：精确待提交路径清单（2026-11-17，未暂存）

> 仅路径清单；未读取配置值/`data/` 正文，未输出匹配值。当前按 `AGENTS.md` 保持未提交；由用户决定是否 checkpoint。

**计数**：tracked modified 20；untracked 130；合计 150。

### B.1 Tracked modified

```text
README.md
docs/flandre-project-plan.md
examples/flandre/config.example.json
examples/flandre/index.html
examples/flandre/qq.config.example.json
examples/flandre/qq.js
examples/flandre/server.js
examples/flandre/test/qq-workflow.test.mjs
package.json
packages/companion/src/actions.js
packages/companion/src/agent-loop.js
packages/companion/src/brain.js
packages/companion/src/conversation-window.js
packages/companion/src/humanize.js
packages/companion/src/memory.js
packages/companion/src/role.js
packages/companion/src/transport-onebot.js
packages/companion/test/agent-loop-inbox.test.mjs
packages/companion/test/inbox-window.test.mjs
scripts/check.mjs
```

### B.2 Untracked

```text
.github/workflows/ci.yml
AGENTS.md
docs/README.md
docs/architecture.md
docs/capability-matrix.md
docs/decisions/README.md
docs/flandre-decisions.md
docs/flandre-execution-plan.md
docs/flandre-memory-contract.md
docs/flandre-persona-anti-patterns.md
docs/flandre-persona-core.md
docs/flandre-persona-scenarios.md
docs/flandre-presence.md
docs/flandre-target-design.md
docs/flandre-task-admin.md
docs/maintenance/sop-artifacts.md
docs/maintenance/sop-inputs.md
docs/quality-baseline.md
docs/reports/README.md
docs/reports/flandre-final-qa-2026-11-17.md
docs/reports/flandre-implementation-acceptance-2026-11-17.md
docs/reports/flandre-persona-ab-2026-10-30.md
docs/reports/flandre-qq-model-incident-2026-10-30.md
docs/reports/flandre-release-acceptance-2026-10-30.md
docs/reports/flandre-reminder-admin-acceptance-2026-10-30.md
docs/reports/maintenance-baseline-2026-11-17.md
docs/reports/maintenance-dirty-state-2026-11-17.sha256.txt
docs/reports/project-progress-audit-2026-11-17.json
docs/reports/project-progress-audit-2026-11-17.md
docs/runbooks/backup-restore.md
docs/runbooks/release.md
docs/runbooks/start.md
examples/flandre/task-admin-tools.js
examples/flandre/test/companion-status-presence-api.test.mjs
examples/flandre/test/followup-restart.test.mjs
examples/flandre/test/lexical-retrieval-wiring.test.mjs
examples/flandre/test/memory-qq-wiring.test.mjs
examples/flandre/test/persona-web-wiring.test.mjs
examples/flandre/test/presence-ui.test.mjs
examples/flandre/test/presence-web-wiring.test.mjs
examples/flandre/test/qq-alignment.test.mjs
examples/flandre/test/qq-context-budget-wiring.test.mjs
examples/flandre/test/qq-model-failure.test.mjs
examples/flandre/test/qq-presence-wiring.test.mjs
examples/flandre/test/qq-scope-guard.test.mjs
examples/flandre/test/qq-task-admin.test.mjs
examples/flandre/test/server-workflow.test.mjs
examples/flandre/test/support/preview-presence.mjs
examples/flandre/test/task-admin-tools.test.mjs
examples/flandre/test/task-outcome-wiring.test.mjs
examples/flandre/test/web-presence-persistence.test.mjs
packages/companion/src/context-budget.js
packages/companion/src/media/capabilities.js
packages/companion/src/media/contracts.js
packages/companion/src/media/offline-stub.js
packages/companion/src/media/pipeline.js
packages/companion/src/media/store.js
packages/companion/src/memory/lexical-adapter.js
packages/companion/src/memory/migrate.js
packages/companion/src/memory/privacy-rules.js
packages/companion/src/memory/prompt-budget.js
packages/companion/src/memory/record-contract.js
packages/companion/src/memory/store.js
packages/companion/src/memory/tail-window-adapter.js
packages/companion/src/presence-interaction.js
packages/companion/src/presence-runtime.js
packages/companion/src/presence.js
packages/companion/src/presence/persistence.js
packages/companion/src/presence/qq-adapter.js
packages/companion/src/presence/session.js
packages/companion/src/reply-alignment.js
packages/companion/src/tools/confirmation.js
packages/companion/src/tools/registry.js
packages/companion/src/tools/stubs.js
packages/companion/test/agent-loop-coalesce.test.mjs
packages/companion/test/agent-loop-lifecycle.test.mjs
packages/companion/test/brain-context-budget.test.mjs
packages/companion/test/context-budget.test.mjs
packages/companion/test/media-contracts.test.mjs
packages/companion/test/media-pipeline.test.mjs
packages/companion/test/memory-actions.test.mjs
packages/companion/test/memory-adapter.test.mjs
packages/companion/test/memory-contract.test.mjs
packages/companion/test/memory-lexical-adapter.test.mjs
packages/companion/test/memory-migrate.test.mjs
packages/companion/test/memory-privacy.test.mjs
packages/companion/test/memory-prompt-budget.test.mjs
packages/companion/test/memory-regression.test.mjs
packages/companion/test/memory-retrieval-wiring.test.mjs
packages/companion/test/memory-v2.test.mjs
packages/companion/test/persona-core-integration.test.mjs
packages/companion/test/presence-interaction.test.mjs
packages/companion/test/presence-persistence.test.mjs
packages/companion/test/presence-qq-adapter.test.mjs
packages/companion/test/presence-runtime.test.mjs
packages/companion/test/presence-session.test.mjs
packages/companion/test/presence.test.mjs
packages/companion/test/reply-alignment.test.mjs
packages/companion/test/role-dialogue.test.mjs
packages/companion/test/tool-confirmation.test.mjs
packages/companion/test/tool-registry.test.mjs
packages/companion/test/transport-onebot.test.mjs
scripts/acceptance/README.md
scripts/acceptance/acceptance.test.mjs
scripts/acceptance/c-scenarios.mjs
scripts/acceptance/harness.mjs
scripts/acceptance/matrix.test.mjs
scripts/acceptance/model-stub.mjs
scripts/acceptance/real-qq-checklist.md
scripts/acceptance/real-qq-checklist.mjs
scripts/acceptance/registry.mjs
scripts/acceptance/report.mjs
scripts/acceptance/run.mjs
scripts/acceptance/safe.mjs
scripts/acceptance/scenarios.mjs
scripts/check-patterns.mjs
scripts/check-patterns.test.mjs
scripts/ci-workflow.test.mjs
scripts/drill-memory-restore.mjs
scripts/eval-flandre-persona-ab.mjs
scripts/flandre-presence-host.ps1
scripts/flandre-test-dashboard.mjs
scripts/flandre-test-dashboard.test.mjs
scripts/memory-restore-drill.test.mjs
scripts/sanitization-gate.test.mjs
scripts/scan-secrets.mjs
scripts/secret-gate.test.mjs
scripts/verify-entry.test.mjs
scripts/verify.mjs
scripts/warning-baseline.json
```

### B.3 扫描命中（已知基线，不阻断归档）

- `examples/flandre/qq.config.example.json`：扫描命中 `qq-number`（字段 `ownerIds`）；未输出值。属公共示例占位，**不修改示例、不设审批门槛**；归档按既有基线处理。
- `README.md`：扫描命中 `windows-path`；这是安装示例中的公开 Windows 路径，不是凭据。
- `docs/reports/flandre-qq-model-incident-2026-10-30.md`：历史事故报告按原样保留；端点上下文属历史记录，**不修改、不设审批门槛**。

### B.4 扫描结论

- 150 个候选路径中，敏感模式命中 2 个文件（README 的公开路径示例、example config 的 ownerId 占位）；未发现 `api-key` 命中。
- 未读取 `config.local.json`、`qq.config.local.json`、`examples/flandre/data/**`；这些路径已被忽略，未进入清单。
- 合成 `patterns` 测试文件自身 0 命中；不要把测试里的合成值当真实凭据。

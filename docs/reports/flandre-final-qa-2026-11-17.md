# 芙兰最终统一 QA（2026-11-17）

> 独立 QA 记录。执行者：S5/T4（最终 QA 复用会话）。
> 范围：只运行离线测试与统一 runner；**未修改任何产品源码/现有测试/其他文档**，未 `git add/commit/push`。
> 所有测试均使用临时目录、桩模型/桩传输；未访问外网、真实 QQ、真实模型或生产 `data/`。

## 0. 结论

- **全绿**：请求范围内的 6 组 node 测试 + B/C 统一 runner + `scripts/check.mjs` + `git diff --check` 全部通过。
- **产品源码/测试在 QA 前后无变化**：源码/测试清单 SHA-256 前后一致（见 §5）。
- **未发现需要退回 owner 的失败项**。
- **可以进入本地 checkpoint**（需由用户/lead 按§10 规则显式 `git add -- <路径>`；本次未暂存）。
- 预览进程（Codex 浏览的 `127.0.0.1:8791`）全程未被触碰；本次所有检查都不依赖它退出或存活。

## 1. 环境

| 项 | 值 |
|---|---|
| Node | `v24.14.1` |
| Git HEAD（短） | `77cc499` |
| 工作区 | 共享工作区；他人未提交/在途文件全部保留 |
| 预览进程 | 未启停、未探活、未作为测试依赖 |

## 2. 精确命令与结果

> 计数来自 `node --test` 汇总行；**不对聚焦子集重复累加**。矩阵 runner 的 scenario/steps 单列于 §3，不与 node tests 相加。

### 2.1 companion 全部测试（33 个文件）

```text
node --test <packages/companion/test/*.test.mjs，33 个文件>
```

| tests | pass | fail | skipped | todo | cancelled | 退出码 |
|---:|---:|---:|---:|---:|---:|---:|
| 443 | 443 | 0 | 0 | 0 | 0 | 0 |

### 2.2 flandre 全部测试（18 个文件）

```text
node --test <examples/flandre/test/*.test.mjs，18 个文件>
```

| tests | pass | fail | skipped | todo | cancelled | 退出码 |
|---:|---:|---:|---:|---:|---:|---:|
| 266 | 266 | 0 | 0 | 0 | 0 | 0 |

> 包含 `qq-workflow`、`qq-scope-guard`、`qq-presence-wiring`、`qq-context-budget-wiring`、`followup-restart`、`web-presence-persistence` 等；与 S1 报告的 266/266 一致。

### 2.3 own-life

```text
node --test packages/own-life/test/own-life.test.mjs
```

| tests | pass | fail | skipped | todo | 退出码 |
|---:|---:|---:|---:|---:|---:|
| 1 | 1 | 0 | 0 | 0 | 0 |

### 2.4 dashboard

```text
node --test scripts/flandre-test-dashboard.test.mjs
```

| tests | pass | fail | skipped | todo | 退出码 |
|---:|---:|---:|---:|---:|---:|
| 14 | 14 | 0 | 0 | 0 | 0 |

### 2.5 check-patterns

```text
node --test scripts/check-patterns.test.mjs
```

| tests | pass | fail | skipped | todo | 退出码 |
|---:|---:|---:|---:|---:|---:|
| 4 | 4 | 0 | 0 | 0 | 0 |

### 2.6 acceptance 的两个 test

```text
node --test scripts/acceptance/acceptance.test.mjs
node --test scripts/acceptance/matrix.test.mjs
```

| 文件 | tests | pass | fail | skipped | 退出码 |
|---|---:|---:|---:|---:|---:|
| `acceptance.test.mjs` | 7 | 7 | 0 | 0 | 0 |
| `matrix.test.mjs` | 14 | 14 | 0 | 0 | 0 |
| **小计** | **21** | **21** | **0** | **0** | 0 |

### 2.7 node 测试总计（上述 6 组之和，无重叠、无重复累加）

| tests | pass | fail | skipped | todo | 退出码 |
|---:|---:|---:|---:|---:|---:|
| **749** | **749** | **0** | **0** | **0** | 0 |

### 2.8 `scripts/check.mjs`

```text
node scripts/check.mjs
```

| 通过 | 失败 | 警告 | 告警基线 | 退出码 |
|---:|---:|---:|---|---:|
| 195 | 0 | 18 | 18/18 命中 · 新增 0 · 数量变化 0 · 过期 0 | 0 |

> 18 条警告全部是既有基线（docs/小黑盒、phone-mcp、qzone-mcp、own-life、示例配置中的 QQ 号/本机路径）；`scripts/acceptance/**` 13 个文件语法检查全绿、0 警告。

### 2.9 `git diff --check`

```text
git diff --check          → 退出码 0
git diff --cached --check → 退出码 0；已暂存文件数 0
```

仅有 LF/CRLF 提示（Windows 换行），不是空白/冲突错误。

## 3. B/C 统一 runner（与 §2 分开计数）

```text
node scripts/acceptance/run.mjs --offline --suite=B,C --json=<临时路径>
```

| 场景 | 通过 | 失败 | not-covered | steps | failedSteps | 退出码 |
|---:|---:|---:|---:|---:|---:|---:|
| 24 | 24 | 0 | 0 | 237 | 0 | 0 |

分套件：

| 套件 | 场景 | 通过 | 失败 | not-covered | steps |
|---|---:|---:|---:|---:|---:|
| B（默认矩阵） | 18 | 18 | 0 | 0 | 150 |
| C（显式） | 6 | 6 | 0 | 0 | 87 |
| D（未选） | 0 | 0 | 0 | 0 | 0 |

- B 的 18 个场景与 C 的 6 个场景全部 passed；`C-03/C-04/C-06/C-07/C-08/C-09` 覆盖默认关闭、sent/accepted、重启额度、quietHours、过时 intent、失败不重试。
- D-02 未被选中，因此本次不产生 not-covered；显式 `--suite=D` 仍会以退出 1 报 not-covered（不伪过）。
- 默认 `--offline`（不带 suite）仍只跑 B 18 项，规则未改变。

## 4. 未运行项（明确边界）

以下不在本次请求范围，**未运行**，因此不作为本次结论：

- `scripts/ci-workflow.test.mjs`、`scripts/memory-restore-drill.test.mjs`、`scripts/sanitization-gate.test.mjs`、`scripts/secret-gate.test.mjs`、`scripts/verify-entry.test.mjs`（属于其它验证入口，避免与在途套件叠加）。
- 真实 QQ 人工验收（`real-qq-checklist.md` R-01…R-12）：未授权、未发送、未执行。
- 真实模型/真实网页人工浏览：Codex 已单独完成 `127.0.0.1:8791` 的“真实网页+假模型”检查；本次离线 QA 不访问该端口、不依赖预览进程。
- 未做性能/压力/长时间稳定性测试。

## 5. 源码/测试 hash 前后一致性

QA 开始时与结束后，对以下范围计算 SHA-256 清单（排除 `node_modules/`、`.git/`、`data/`、`shots/`、`out/`、`state/`）：

- `packages/**`（源码与测试）
- `examples/flandre/**`（源码、测试、示例配置、角色卡文本）
- `scripts/**`
- 根 `package.json`

包含扩展名：`.js .mjs .json .ps1 .html .md .txt`。

| 项 | 值 |
|---|---|
| 文件数 | 155 |
| 清单 SHA-256（前） | `94ede64e00df224f4022ef8081825aa3e63639ed404329ec7d044af7b05ed915` |
| 清单 SHA-256（后） | `94ede64e00df224f4022ef8081825aa3e63639ed404329ec7d044af7b05ed915` |
| 差异 | **无（逐行对比一致）** |

> 该 hash 只覆盖源码/测试清单内容，不含 `docs/` 与本 QA 报告；本报告是唯一新增文档。

## 6. 失败项与 owner

**无失败项。** 若后续其他会话改动导致失败，最小证据格式为：

```text
命令 / 退出码 / tests-pass-fail-skip / 失败测试名 / 断言差异（脱敏）/ 可复现的最小输入
```

本次未代改任何 owner 源码。

## 7. 产物与敏感数据

- 报告/JSON 只含计数、状态、`taskId`、时间等标量；**不含真实聊天正文、记忆正文、账号、密钥、URL**。
- 测试使用合成输入（`S-xx` / `合成…`）与临时目录；presence 状态文件写入临时目录。
- 未读取 `examples/flandre/config.local.json` / `qq.config.local.json` / `data/`。
- 未发真实 QQ 消息、未调用真实模型、未访问外网。

## 8. 已知局限

1. 离线全绿不等于 B/C 门槛通过：B 仍需真实 QQ 人工验收（R-01…R-12）；C 的真实主动消息质量不在离线范围。
2. C 套件使用真实 `createQQPresenceHost` + T3 模块，但时钟/策略阈值按测试缩放，验证的是边界逻辑，不是 50 分钟真实在场节奏。
3. D-02（语音转写失败）仍是 `not-covered`；不代表 D 能力可用。
4. `node --test` 的 `skipped/todo` 为 0 是基于本次运行；个别平台相关用例若被条件跳过，会体现在对应命令的汇总行中（本次没有）。
5. 共享工作区仍有他人在途改动；本报告只保证 QA 时刻的 155 文件清单未变化，不代表这些改动已 review。

## 9. 复现命令汇总

```text
node --version
git rev-parse --short HEAD

# 6 组 node 测试（各自一次，不重复累加）
node --test <packages/companion/test 下 33 个 *.test.mjs>
node --test <examples/flandre/test 下 18 个 *.test.mjs>
node --test packages/own-life/test/own-life.test.mjs
node --test scripts/flandre-test-dashboard.test.mjs
node --test scripts/check-patterns.test.mjs
node --test scripts/acceptance/acceptance.test.mjs
node --test scripts/acceptance/matrix.test.mjs

# B/C 统一矩阵（scenario/steps 单独计）
node scripts/acceptance/run.mjs --offline --suite=B,C

# 仓库自检与 diff
node scripts/check.mjs
git diff --check
git diff --cached --check
```

## 10. 是否可进入本地 checkpoint

**可以。** 建议 lead/用户按既有规则执行：

1. `git status --short` 人工 review；
2. `git check-ignore -v <每个拟提交路径>`；
3. `git diff --check`；
4. 只 `git add -- <明确路径>`（**禁止** `git add -A` / `git add .`）；
5. 提交前确认无 `data/`、`*.log`、`*.config.local.json`、真实消息/账号/密钥。

本次 QA 未暂存、未提交；工作区中的新增/在途文件全部保留。

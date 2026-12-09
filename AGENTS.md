# AGENTS.md

`ai-companion-kit`：自托管的 AI 陪伴项目 —— companion 库（记忆 / 角色 / 模型循环 / 拟人化 / 在场）、`examples/flandre` 的 QQ 与 Web 接线，外加手机、QQ 空间两个 MCP 包。

## 命令

- **一条命令跑全部离线检查**：`npm run verify`
  它扫描发现仓库内所有 `*.test.mjs`（不维护固定清单），再跑 `scripts/check.mjs` 与维护文档结构检查。
- 只看发现清单：`npm run verify -- --list`；某组单独重跑：`npm run verify -- --only <分组目录>`。
- 单跑结构检查：`npm run check`。

## 硬边界

- 真实密钥只放 `examples/flandre/*.config.local.json`（已 git 忽略）。提交内容里出现 `sk-` / `AKIA` / `ghp_` / 私钥材料形状，`npm run verify` 会**阻断**失败；QQ 号与本机路径只告警，属于已知基线。
- 人格、记忆、投递终态、主动性属于产品契约：改之前先看 `docs/quality-baseline.md` 里对应行的验证方式，改完补同层证据。
- 没有用户明确要求时：不 `git add/commit/push`，不动 `data/` 与真实配置，不调付费模型，不迁移真实数据，不部署。

## 从这里读起

- **芙兰产品总纲（所有相关任务开工前必读）**：[docs/flandre-product-charter.md](docs/flandre-product-charter.md)
- 芙兰新任务的派发入口、依赖、写入归属与验收：[docs/maintenance/flandre-task-pack/README.md](docs/maintenance/flandre-task-pack/README.md)。旧七项账本只记录该基础批次，不代表总纲完成。
- **改动实现代码后、提交 PR 前**：运行 `npm run docs:generate` 更新机器生成的开发者说明，审阅 `docs/codewiki/` 生成 diff，再运行 `npm run docs:check -- --base <PR 基线 SHA>`；流程与限制见 [docs/code-docs/README.md](docs/code-docs/README.md)。生成页由独立 CodeWiki 进程维护，不由编码 Agent 手写。
- **开始修改某个实现模块时**：先从 `docs/codewiki/overview.md` 定位对应模块页，按本次涉及的接口、状态和错误路径定向检索；把生成页当作源码导航和当前行为索引，并对照实际源码/测试核实。生成页不定义产品目标；尚未通过模块审阅的页面也不取代旧契约。只加载任务卡或权威索引明确需要的规划、历史材料，不把整批旧教程和历史报告默认带入编码上下文。
- 文档冲突时按以下顺序判断：用户在当前对话中的明确决定 > 产品总纲中的已确认产品契约 > 详细契约中未冲突的实现要求 > 代码/测试（只证明当前行为，不决定产品目标）> 决策底稿和路线图 > 历史报告、教程与研究稿。不得把旧文件中的“工程默认/待用户确认”提升为用户决定。
- 维护者索引（按任务选文件）：[docs/README.md](docs/README.md)
- 模块职责与数据流：[docs/architecture.md](docs/architecture.md)
- 各渠道能力与验收状态：[docs/capability-matrix.md](docs/capability-matrix.md)
- 起服务 / 备份恢复 / 发布：[docs/runbooks/start.md](docs/runbooks/start.md)
- 已有的产品级契约：`docs/flandre-memory-contract.md`、`docs/flandre-task-admin.md`、`docs/flandre-target-design.md`（本文档不复制其内容）

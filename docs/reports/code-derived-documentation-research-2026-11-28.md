# 从代码生成并同步文档：研究与工具核查

核查日期：2026-11-28（Asia/Shanghai）。本文记录外部官方资料调查，未在本项目试装或生成文档。

## 范围与版本

- 用户问题：能否把实现说明交给独立服务，由代码生成供人和 AI 阅读的文档，减少多个 Agent 维护代码与文档时产生的不一致？
- 本项目观察位置：`D:/2024_code/Apython_code/ai-companion-kit`。
- 分支：`codex/loopforge-issue-57`。
- HEAD：`6a1b71d072a019de98a4ddf65b77fe92e321a17f`。
- 调查时工作树有 135 条 `git status --porcelain` 记录，本文新增前计数；保留原有修改。
- Node：`v24.14.1`。
- FSoft CodeWiki 调查快照：`bfa95b6b201a12164e8713d4a802639a1c9a6dbe`，GitHub API 返回提交时间为 2026-11-27T07:41:04Z。以下对 main 文档的描述指本次快照，并不保证某个安装包具有同样功能。

## 结论

**已有很接近这个设想的产品，也有公开论文和开源实现。** Google Code Wiki、Cognition DeepWiki 提供托管知识服务；FSoft CodeWiki 提供本地分析、Markdown/HTML 输出、MCP 和增量更新。[S1–S7]

但应把两种责任分开：

1. **实现说明可以成为代码的派生产物。** 模块职责、调用关系、接口、构建配置和当前实现行为，可以由固定代码快照生成，供人通过网页阅读，供 Agent 通过 Markdown、检索或 MCP 使用。
2. **产品规范不能由现有代码决定。** 已定稿但尚未实现的功能、为什么选择某个设计、授权边界，以及真实 QQ/模型/设备验收是否发生，不能仅从代码推导出来。这是本报告的工程判断，不是工具厂商的保证。

因此，适合逐步减少手工“重复解释实现”的文档；不适合直接删除《芙兰项目总纲》、任务契约和验收记录。自动生成与自动正确是两个不同的要求。

## 产品与研究进展

### Google Code Wiki：托管持续生成

Google 于 **2025-11-13** 发布 Code Wiki。官方发布说明称：扫描代码库，在代码变化后重新生成结构化 wiki；提供 Gemini 问答、源码链接，以及架构图、类图和时序图。[S1]

这与用户描述的“输入代码库，输出可阅读和可查询的项目知识”很接近。发布说明明确的初始范围是公开仓库和 public preview。[S1]

**不能把旧发布说明中的路线图当作今天已交付的能力。** 该文章把私有/内部仓库的 Gemini CLI 扩展列为 coming soon，并给出候补名单。本次能访问产品首页，但其静态响应仅提供页面壳，未独立核实到该扩展截至今天的正式可用性、通用 MCP、更新延迟或按 commit 查询保证。因此这些能力标记为“本次未确认”，不是“确定没有”。[S1, S2]

### Cognition DeepWiki：人用 wiki，Agent 用 MCP

官方文档说明，DeepWiki 自动生成代码库说明、架构图和源码链接；连接仓库时会索引和生成 wiki。公开 GitHub 仓库可以使用免费 DeepWiki。[S3]

**DeepWiki MCP** 是公开仓库知识的读取和问答接口，官方列出三个工具：[S4]

- `read_wiki_structure`
- `read_wiki_contents`
- `ask_wiki_question`

它是远程、免费、无需认证的公开仓库服务；私有仓库需要 Devin 账户和经过认证的 **Devin MCP**，不能把免费公开端点当作私库接口。[S4, S5]

官方仓库索引说明支持默认分支及额外指定分支。[S6] 本次阅读资料没有给出“任何本地未提交工作树均实时可见”的承诺，也未确认 wiki 每次推送后的严格刷新时限、原子版本一致性或每个 MCP 回答都返回目标 commit 的保证。因此，不应默认多个本地 Agent 所见代码与远端 wiki 一致。

官方还提供 `.devin/wiki.json` 控制页面和重点，并提醒大型仓库可能遗漏组件，需要明确列出页面。[S3] 这说明自动规划文档仍存在覆盖问题。

### FSoft CodeWiki：研究开源，已有增量和本地 MCP

**注意名称：FSoft CodeWiki 与 Google Code Wiki 是不同项目。**

论文 *CodeWiki: Evaluating AI's Ability to Generate Holistic Documentation for Large-Scale Codebases* 发表在 **Findings of ACL 2026，2026 年 7 月**。方法结合依赖关系、从上到下的模块拆分、多 Agent 写作及从下到上的概述合成；同时提出 CodeWikiBench 评测。[S7]

论文摘要报告 68.79% 的质量分数，较其 DeepWiki 基线提高 4.73 个百分点。这是论文设定下的评测分数，**不是“68.79% 的代码事实准确”，也不是对芙兰项目的验收结果**。[S7]

仓库 Changelog 列出 **2.0.0，2026-09-18**，包括组件级增量更新、配置/构建等 artifact 分析、Codex/Claude CLI 集成和 MCP。[S8] 当前 main 还存在 `Unreleased` 功能，故不可把所有 main 功能都归入已发布 2.0.0。

当前官方 README 明确：原来的 hosted web app 已停止支持，应使用 CLI、MCP 或 Docker CLI jobs。它更适合当作可自托管的生成引擎，而不是直接当作已有完整托管网站。[S8, S9]

#### 更新机制

CLI 的 `codewiki generate --update` 对比保存的依赖图与当前代码，识别类、函数或构建文件的变化，修补受影响模块及引用页面。大量变化时回退到全量生成；决策写入 `update_record.json`，构建信息包含 commit。[S10]

这已经超出“每次把整个仓库再发给模型”。但它是一套**需要触发执行的更新流水线**；仅安装 CLI 并不会自动建立 webhook、CI 或本地事件监听服务。需要由集成流程选择触发点。

#### MCP 与未提交代码

CodeWiki MCP 的细粒度工具负责分析、读组件、模块树及文档写入；这些工具本身不调用 LLM，由客户端 Agent 提供推理与写作。[S11]

官方区分两种增量粒度：

- CLI：依赖图的组件级更新。
- MCP：按改动文件映射到模块，并提示相关模块和父级需要更新。[S10, S11]

MCP 文档明确把已暂存、未暂存和未跟踪文件纳入检测。源码 `analysis.py` 也显示了 `index.diff("HEAD")`、`index.diff(None)` 和 `repo.untracked_files` 路径；无法使用 Git 时回退到 mtime。[S11, S12]

这使它比只看远端仓库的服务更贴近本项目多 worktree 开发。但**检测到变化不是获得不可变快照**：分析期间继续改文件、只记 HEAD 而没有工作树内容指纹，仍可能造成文档版本含糊。源码还把未提交变化枚举异常作为 best-effort 处理；生产集成应对失败及回退明确标记，不能一律宣称“已同步”。[S12]

另外，当前 MCP 的大文本通过本地文件路径交给客户端读取。[S11] 这要求客户端能访问同一文件系统；不能直接推断远程 Agent 无需共享存储也能正常使用。

#### 输出与模型

README 列出 Markdown、模块树和 metadata；可生成 HTML viewer。当前 main 还支持 TechDocs 导出，为页面添加 commit、日期、模型及对应 commit 的源码组件链接；该导出在 Changelog 的 `Unreleased` 段，采用前须固定实际版本。[S8, S9, S13]

官方 provider 文档列出 Codex CLI 集成，可使用已有 CLI 登录。**本地分析或本地服务不代表模型推理全在本机**；是否向外发送代码取决于选用的模型/客户端。[S14]

本次没有验证本机安装、Windows 兼容性、当前账户可用模型或指定模型版本，不能据此承诺现有 Codex 配置可直接运行。

### 更早的 RepoAgent 与自托管 DeepWiki-Open

OpenBMB RepoAgent 的 2024 年工作已经提供 AST/对象关系分析、Git 变化检测及文档更新，可通过 pre-commit hook 触发。当前 README 的 hook 示例及路线图仍注明 Python 范围，多语言能力不能直接套用到本项目 JavaScript。[S15]

DeepWiki-Open 是社区独立实现，官方 README 与中文说明提供自托管、私有 Git 仓库令牌、RAG 问答以及 Ollama 等模型路径。[S16, S17] 它不是 Cognition 官方 DeepWiki。本次未核实其具有与 CodeWiki 2.0 等价的组件级更新、严格快照版本或通用 MCP，不能因为名称相近就认为能力相同。中英文 README 也有明显内容差异，采用前应以固定版本代码为准。

## 对芙兰项目的建议

以下是方案建议，尚未执行或加入产品任务承诺。

### 文档责任

| 内容 | 建议维护方式 |
| --- | --- |
| 总纲、人格/记忆目标、五维情绪设计、授权边界 | 保留经过讨论定稿的规范文档 |
| 模块关系、函数接口、数据流、当前配置结构 | 优先评估从代码与 schema 生成 |
| 任务依赖、实现范围、文件归属 | 保留任务包与协调记录 |
| 离线测试、真实 QQ/模型/设备验收 | 来自实际执行证据；wiki 可引用，不能生成“已验收”事实 |
| 为什么作某项决定 | 保留必要的设计决策记录，避免从代码猜测动机 |

### 在多 Agent 工作中的位置

建议把生成器放在 LoopForge 候选/集成验收流程旁边，由固定代码快照生成知识包：

```text
总纲与任务契约 ───────────────→ 实现 Agent
                                   │
候选源码 + 测试/schema ─→ 固定快照 ──┼─→ 验收
                         │         │
                         └→ 文档生成器 → Markdown / 人用网页 / Agent 查询
```

每个知识包至少带仓库、候选/分支、commit、未提交内容指纹和生成状态；Agent 查询时指定自己工作的版本。生成失败或落后时应显示过期，避免悄悄把旧文档当作新代码的事实。

同一份文档知识可以同时供人和 AI 使用，不必再养两套内容。MCP 只是访问方式之一，Markdown 本身也可以供 Agent 阅读。

**优先验证对象是 FSoft CodeWiki 的本地生成能力，而非立即决定采用。** 理由是它公开了更新机制、可读本地候选、支持 MCP，且可配置独立输出目录。[S9–S12] 其当前 MCP 还需要客户端 Agent 写文档，所以不能宣称已经完全移除写作 Agent；可把这项责任集中给专门的生成流程。

最小评估应覆盖：

1. 对一个不含真实配置、数据与凭据的隔离代码快照生成文档，输出放在现有规范文档之外。
2. 人工抽核本项目关键路径：渠道与本地主体的边界、记忆、主动回复、睡眠状态及投递终态。
3. 改动一个接口并增删组件，验证文档删掉旧行为、更新引用方，并保留不受影响页面。
4. 比较两个候选版本及未提交改动，确认查询能区分版本。
5. 记录漏写、错误推断、花费及耗时，再决定是否接入 LoopForge。

即使生成文档通过抽核，也只能说明该范围内生成结果可用；不能替代产品测试或真实渠道验收。

## 跑了什么

- `git branch --show-current`、`git rev-parse HEAD`、`node --version`、`git status --porcelain`：退出码 0；观察结果见范围与版本。
- `Get-Content docs/reports/README.md`：退出码 0，确认报告命名与证据约定。
- 使用 PowerShell `Invoke-WebRequest` 读取 Google Code Wiki 首页：HTTP 200。
- 使用 Python 标准库 `urllib.request` 并行读取下列官方页面、原始 README/指南及 GitHub API：成功资料见来源表。曾尝试的 Devin `repo-indexing.md` 路径返回 404，随后从官方文档找到有效 `index-repo.md`，未把 404 当作产品能力结论。
- Web 搜索/打开工具调用未提供可用内容，因此改为直接读取原始官方资料。此限制影响广泛检索及“最新发布”发现能力；本文不声称穷尽所有新研究。
- 研究子 Agent 多次回报任务正文不可见，未执行调查或修改；本文事实核查与报告由当前会话完成。
- 未安装或运行候选工具；未上传本项目代码；未调用付费模型；未修改产品代码；未执行 git add/commit/push。

## 结论类别、未覆盖与限制

- **资料核查**：确认上述官方文档/论文/源码在调查时可读取，记录其明确说明。
- **本项目结构/行为验证**：未运行生成器，未验证其对本仓库的覆盖率、准确率、更新正确性或 Windows 可用性。
- **真实验收**：未进行真实模型、QQ、设备或部署验收。
- 产品页的“持续更新”表述不等于已经验证更新延迟、无遗漏、准确率或跨分支一致性。
- 论文质量分数、仓库后续自评和本项目验收是三类不同证据，不相互替代。
- CodeWiki 当前 main 和已发布版本有差别；采用前需固定 commit/版本并核对相应功能。
- 对 Google 本地/私库扩展的最新可用状态与各托管服务的完整隐私条款，本次未完成核实。

## 原始来源

以下均于 2026-11-28 读取。FSoft GitHub main 内容调查时对应上文固定快照。

- **S1** Google 官方发布说明（2025-11-13）：https://developers.googleblog.com/en/introducing-code-wiki-accelerating-your-code-understanding/
- **S2** Google Code Wiki 官网：https://codewiki.google/
- **S3** Cognition DeepWiki 文档：https://docs.devin.ai/work-with-devin/deepwiki
- **S4** DeepWiki MCP 官方说明：https://docs.devin.ai/work-with-devin/deepwiki-mcp.md
- **S5** Devin MCP 官方说明：https://docs.devin.ai/work-with-devin/devin-mcp.md
- **S6** Devin 仓库/分支索引说明：https://docs.devin.ai/onboard-devin/index-repo.md
- **S7** CodeWiki 论文（ACL 官方）：https://aclanthology.org/2026.findings-acl.288/
- **S8** FSoft CodeWiki Changelog：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/CHANGELOG.md
- **S9** FSoft CodeWiki README：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/README.md
- **S10** CLI 增量机制：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/guides/incremental-updates.md
- **S11** MCP 机制：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/guides/mcp-ide-mode.md
- **S12** MCP 变化检测源码：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/codewiki/mcp/tools/analysis.py
- **S13** TechDocs 导出：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/guides/backstage-techdocs.md
- **S14** 模型 provider：https://github.com/FSoft-AI4Code/CodeWiki/blob/bfa95b6b201a12164e8713d4a802639a1c9a6dbe/guides/providers.md
- **S15** OpenBMB RepoAgent：https://github.com/OpenBMB/RepoAgent
- **S16** DeepWiki-Open：https://github.com/AsyncFuncAI/deepwiki-open
- **S17** DeepWiki-Open 中文说明：https://github.com/AsyncFuncAI/deepwiki-open/blob/main/README.zh.md

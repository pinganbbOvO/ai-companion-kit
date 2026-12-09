# 仓库校验、持续集成与代码文档

本模块维护三条独立路径：用 Node.js 执行离线校验、生成开发者文档并在拉取请求中检查文档配对、为 Windows 一键包准备便携版 Node.js。根清单提供统一入口，但没有定义单独的编译或打包命令。应用的启动、模拟运行和日记入口见[陪伴包与入口](companion_package_and_entry_points.md)；本模块在系统中的位置见[构建验证与运行时引导](../build_verification_and_runtime_bootstrap.md)。

```mermaid
flowchart LR
    A["根目录 package.json"] --> B["离线校验 scripts/verify.mjs"]
    C["持续集成工作流"] --> B
    B --> D["按目录运行测试"]
    B --> E["结构与冒烟检查 scripts/check.mjs"]
    B --> F["维护文档引用检查"]
    A --> G["文档入口 scripts/code-docs.mjs"]
    H["拉取请求文档工作流"] -->|仅检查配对| G
    G --> I["读取 Git 差异与生成元数据"]
    G -->|生成或配置| J["锁定的 CodeWiki 环境"]
    J -->|写入生成产物| K["docs/codewiki/"]
    K --> I
    L["Windows 一键包"] --> M["便携运行时 tools/install-node.ps1"]
```

## 根清单与本地入口

`package.json` 将根项目声明为私有 ESM 项目 `ai-companion-kit`，工作区为 `packages/*`，声明 Node.js `>=18`。离线 CI 和文档配对 CI 均使用 Node.js 24；便携脚本默认下载 `v22.23.3`。三者分别是清单约束、工作流测试环境与引导默认值，不能互相替代。

| 命令 | 实际入口与用途 |
| --- | --- |
| `npm run verify` / `npm test` | 均直接运行 `node scripts/verify.mjs`，默认执行完整离线基线。 |
| `npm run check` | 运行 `node scripts/check.mjs`，不替代统一校验。 |
| `npm run docs:generate` | 运行 `node scripts/code-docs.mjs generate`，生成或增量更新 CodeWiki 文档。 |
| `npm run docs:config` | 运行 `node scripts/code-docs.mjs config`；不传参数时显示配置帮助。 |
| `npm run docs:check` | 运行 `node scripts/code-docs.mjs check`；默认以 `HEAD` 为比较基准。 |
| `npm run demo` | 运行 `node packages/companion/examples/demo.js`。 |
| `npm run phone` / `npm run phone:test` | 运行 `node packages/phone-mcp/src/phone-mcp.js`；后者附加 `--selftest`。见[手机 MCP 与音乐集成](../external_tools_and_action_controls/phone_mcp_and_music_integration.md)。 |
| `npm run qzone` / `npm run qzone:test` | 分别运行 `node packages/qzone/open-zone.mjs` 和 `node packages/qzone-mcp/src/qzone-mcp.js --selftest`。见[QQ 空间 MCP](../external_tools_and_action_controls/qzone_mcp.md)。 |

## 离线验证与 CI 判定

### 本地执行过程

1. `scripts/verify.mjs::collectTestFiles` 递归发现 `*.test.mjs`，排除 `node_modules`、`.git`、`data`、`work`、`.cache`、`coverage`、`.venv` 和本地配置文件。非排除目录读取失败会被记录并使校验失败；零发现也不能通过。
2. `groupTests` 按相对目录分组，每组单独调用 `node --test`。`parseNodeTestCounts` 读取测试汇总，`skipViolations` 拒绝缺少测试条目计数或条目为零的分组；全量模式还拒绝非零的 `skipped`、`todo` 和 `cancelled`。子进程非零退出同样使该组失败。
3. 除非传入 `--skip-check`，运行 `scripts/check.mjs`。该脚本检查 JS/MJS 语法、陪伴库导出、离线冒烟场景与敏感数据规则。`scripts/check-patterns.mjs` 提供扫描规则；告警基线位于 `scripts/warning-baseline.json`。新增告警、命中次数变化和过期条目都要处理；`node scripts/check.mjs --print-warning-baseline` 仅输出候选 JSON，不写文件，应审查后再更新基线。
4. `checkDocsStructure` 检查 `AGENTS.md` 以及 `docs/README.md`、`docs/architecture.md`、`docs/quality-baseline.md`、`docs/capability-matrix.md` 中匹配到的本地链接目标和 `npm run` 脚本名是否存在。它不验证锚点、内容正确性或生成产物配对；后者由独立命令检查。

```bash
npm run verify
npm run verify -- --list
npm run verify -- --only scripts --skip-check
npm run verify -- --json
```

`--list` 只发现并列出测试；`--json` 输出分组计数、退出状态、策略违规及结构检查结果。`--only` 精确匹配一个分组目录，未匹配即失败；`--only` 或 `--skip-check` 会将执行标为 `PARTIAL`，正常进入检查阶段时仍检查维护文档结构。校验退出码 `0` 表示本次范围通过，`1` 表示失败；部分模式的 `0` 不是全量基线通过。入口行为见 `scripts/verify-entry.test.mjs`。

### 工作流与结果汇总

`.github/workflows/ci.yml` 的 `verify` 工作流响应 `main` 和 `codex/**` 上的推送、拉取请求和手动触发。它只授予 `contents: read`，按 `verify-${{ github.ref }}` 归组并取消同组旧运行。`verify` 作业在 `windows-latest` 上检出代码、设置 Node.js 24、打印版本并运行 `npm run verify`，超时为 20 分钟。`aggregate` 作业在 `ubuntu-latest` 上依赖 `verify`，设置 `if: always()`，仅当 `needs.verify.result` 为 `success` 才通过；失败、取消或跳过均不被判为成功。Ubuntu 作业不重跑测试。

工作流不运行 `npm install` 或 `npm ci`：校验入口内的测试与检查不依赖安装 npm 第三方包，仓库也未提交供 `npm ci` 使用的 npm 锁文件。手机和 QQ 空间的 MCP 自检不在该门禁内。若向离线基线引入需安装的依赖，应同时提交 npm 锁文件并调整工作流及 `scripts/ci-workflow.test.mjs` 中的无安装断言。该测试只断言工作流文本结构；本地通过不证明远端执行或分支保护配置。离线门禁也不验证真实 QQ/Web 链路、真实模型质量、实际数据恢复或依赖可重建性。

## CodeWiki 生成与拉取请求配对

### 生成环境与产物状态

`tools/codewiki/pyproject.toml` 定义仅用于文档工具的项目 `ai-companion-code-docs`，要求 Python `>=3.12,<3.13`，以 `tool.uv.package = false` 禁用项目打包，并将 CodeWiki 固定在 Git 提交 `bfa95b6b201a12164e8713d4a802639a1c9a6dbe`。运行通过 `uv run --project tools/codewiki --locked` 使用 `tools/codewiki/uv.lock`；这与 npm 离线验证是不同的依赖环境。

- 非 Windows：`scripts/code-docs.mjs::runCodewiki` 启动 `tools/codewiki/runner.py`，按 `uv.lock` 的 SHA-256 前 16 位选取缓存目录，缓存根依次取 `LOCALAPPDATA`、`XDG_CACHE_HOME`、`~/.cache`。
- Windows：通过 `wsl.exe` 和 `wslpath` 将仓库路径转换为 WSL 路径，再执行 `scripts/code-docs-wsl.sh`。默认 WSL 发行版内须能找到 `uv`；脚本使用 `~/.cache/ai-companion-kit/codewiki/wsl-env`。若能通过 `cmd.exe` 找到 Windows 的 `codex.exe`，会在 WSL 缓存目录建立 `codex` 链接并前置到 `PATH`。
- `tools/codewiki/runner.py::main` 将配置命令交给 CodeWiki CLI；生成时对模型设置增加兼容处理，默认 `CODEWIKI_REASONING_EFFORT=low`，对 `openai-compatible` 提供方写入 `openai_reasoning_effort`，并调整工具调用与推理组合所用的模型配置。

`scripts/code-docs.mjs::generate` 读取 `docs/code-docs/generation-instructions.md`，输出到 `docs/codewiki/`，指定 `--language zh`、`--doc-type developer`、`--update-rung 3`。其状态分支如下：

| 当前产物 | 生成方式 |
| --- | --- |
| 输出目录不存在或为空，且没有元数据 | 全量生成。 |
| 非空输出目录没有 `metadata.json` | 拒绝覆盖，退出 `1`。 |
| 元数据存在但基线不完整 | 全量生成并附加 `--no-cache`。 |
| 已有完整基线 | 附加 `--update`，执行增量更新。 |

`hasCompleteCodeWikiBaseline` 要求 `metadata.json` 和 `module_tree.json` 存在，并至少找到一个不在 `temp` 子目录中的 Markdown 文件。`isCompleteGenerationMetadata` 要求元数据包含对象形式且非数组的 `generation_info`，并且 `usage.incomplete` 不为 `true`。这是对产物结构的判断，不是文档正确性判断。

### 配对规则与数据流

```mermaid
sequenceDiagram
    participant W as 拉取请求工作流
    participant C as 文档配对检查
    participant G as Git
    participant D as 生成产物目录
    W->>C: 传入拉取请求基准 SHA
    C->>G: 验证基准提交并收集变更路径
    G-->>C: 返回跟踪差异与未忽略的未跟踪路径
    alt 存在受管实现变更
        C->>D: 读取 metadata.json
        D-->>C: 返回当前生成状态
        C-->>W: 返回路径配对与元数据判定
    else 没有受管实现变更
        C-->>W: 直接通过
    end
```

`.github/workflows/code-docs.yml` 仅在拉取请求上运行，权限为 `contents: read`，按拉取请求编号取消同组旧运行。`implementation-docs-paired` 作业使用 `ubuntu-latest` 和 Node.js 24，超时 5 分钟；以 `fetch-depth: 0` 检出拉取请求头部 SHA，再用拉取请求基准 SHA 执行 `node scripts/code-docs.mjs check --base <git-ref>`。该作业不运行生成器，也不需要 Python、`uv` 或模型配置。

`collectChangedPaths` 以指定提交为基准比较工作树，并附加未被忽略的未跟踪文件；差异关闭重命名识别，因此也会计入实现路径的删除。`isDocumentedSource` 排除 `docs/` 下的文件，再按扩展名白名单判断实现路径（包括 `.js`、`.mjs`、`.json`、`.ps1`、`.toml` 和 `.yml`）。若有实现变更，`evaluatePairingState` 要求同时满足：

- `docs/codewiki/metadata.json` 在变更集合中，且当前文件通过完整元数据检查。
- `docs/codewiki/` 中有 Markdown 页面变更，或者 `docs/codewiki/update_record.json` 在变更集合中。没有页面差异的增量更新可走后一路径。

配对检查按路径和元数据判定，不要求每个源文件对应一篇文档，也不执行生成阶段的 `module_tree.json` 与 Markdown 产物存在性检查。手工修改普通维护文档不能替代配对。`scripts/code-docs.test.mjs` 覆盖路径判定、更新记录配对、拒绝不完整元数据、完整基线判定与 Git 路径收集。

## Windows 便携 Node.js 引导

`tools/install-node.ps1` 是独立的 PowerShell 引导脚本，不参与两个 CI 工作流，也不配置 CodeWiki。默认 `-Dest` 为脚本目录下的 `_runtime\node`，`-Version` 为 `v22.23.3`，`-TimeoutSec` 为 `600`（单次下载超时）。`PROCESSOR_ARCHITECTURE` 匹配 `ARM64` 时选 `arm64`，其余选 `x64`。

```mermaid
flowchart TD
    A["检查目标目录的 node.exe"] --> B{"执行 -v 得到输出？"}
    B -->|是| C["复用现有运行时并退出 0"]
    B -->|否| D["依次尝试三个下载源"]
    D --> E{"下载文件大于 10 MB？"}
    E -->|无可用来源| F["清理临时目录并退出 1"]
    E -->|有| G["解压并移动首个子目录到目标目录"]
    G -->|失败| F
    G -->|成功| H["清理临时目录并检查 node.exe"]
    H -->|缺失或执行时抛错| I["退出 1"]
    H -->|通过| J["报告版本和 npm.cmd 是否存在并退出 0"]
```

下载顺序为 `npmmirror.com`、`mirrors.tuna.tsinghua.edu.cn`、`nodejs.org`。文件大小只是初筛，脚本不校验归档散列或签名；选定归档后若解压失败，不再尝试下一个镜像。复用分支不比较现有版本和 `-Version`；安装分支会递归删除旧目标目录再移动解压结果，因此 `-Dest` 应指向专用目录。脚本不修改注册表或系统 `PATH`；装好后应通过目标路径调用 `node.exe`。缺少 `npm.cmd` 只提示，不影响新安装分支的成功退出。

```powershell
powershell -NoProfile -ExecutionPolicy Bypass -File tools/install-node.ps1
```

## 提交前检查与变更影响

1. 新增离线测试时使用 `*.test.mjs`；用 `npm run verify -- --list` 确认已发现，再用 `npm run verify` 跑全量基线。用 `--only` 调试后仍需复跑全量。
2. 实现变更定稿后运行 `npm run docs:generate` 并审查 `docs/codewiki/`。提交生成元数据及生成页面或更新记录；若本地已提交实现变更，用 `npm run docs:check -- --base origin/main`（按实际目标分支替换）检查整组改动，避免默认 `HEAD` 只看到尚未提交的差异。
3. 修改 CI 的入口、平台、依赖安装策略或汇总规则时，同步审查 `scripts/ci-workflow.test.mjs`；修改配对判定、扩展名范围或生成基线规则时，同步维护 `scripts/code-docs.test.mjs`。调整 Node.js 版本时分别核对根清单、两个工作流和便携引导，不把某个入口的版本变化当成其余入口已迁移。

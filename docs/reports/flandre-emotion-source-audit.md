# F01 · 原五维情绪设计来源调查

调查日期：2026-11-28。状态：调查候选待集成负责人复核；未实现五维情绪，未启动 G06 Run。

## 1. 结论与 F14 入口

**F14 当前不可进入情绪实现。** 本轮在冻结候选的限定目录内未找到可引用的原五维定义：没有五个维度的名称、范围或必要更新规则，也没有可据以选择的原设计版本。F01 的来源调查可提交复核，但不能据此解除 F14 的“原定义齐全”条件。F02 是否合入属于另一个入口条件，本调查没有验收它。

可以依据的产品方向是本基线 `docs/flandre-product-charter.md` §2.2：保留用户所述已有五维架构，先找到原始设计或另行讨论。它不是五维规格本身。不存在本报告可推荐给 F14 的情绪 schema、参数版本或历史实现版本；不得从人格倾向或常见情绪理论推导替代。

本结论仅适用于下述冻结树、目录和排除项，**不能证明其他历史目录、其他 Git 版本或用户持有资料中不存在原稿**。其他 F 卡按任务包继续，情绪使用显式 `unavailable`，不能以五个零值或单一心情代替。调查完成、情绪实现完成、真实模型表现与用户验收分别计数。

## 2. 实际基线与文件范围

- 隔离工作树：`C:/Users/wmc/.codex/worktrees/04b9/ai-companion-kit`。
- 固定 ref：`refs/snapshots/g06-20261128-batch1`。
- 固定 commit：`0516e2b1fcfac4ebcfb3812cc50acd76bfad9551`。
- 开工时 `git rev-parse HEAD` 与上述 ref 均返回该 SHA；`git branch --show-current` 无输出，即 detached HEAD。开工时 `git status --short` 无输出。
- 检索内容直接来自该 commit 的 Git 对象，不跟随变化中的项目源目录。必读资料也从与该 commit 一致的干净工作树读取。
- 唯一新增文件：`docs/reports/flandre-emotion-source-audit.md`。人格、角色卡、情绪代码、任务索引和总纲保持只读。没有访问项目源目录或本机其他历史目录。

已阅读：仓库 `AGENTS.md`、总纲、任务包 `README.md`、`tasks/F01.md`、`dispatch.md`、`flandre-persona-core.md`、`flandre-target-design.md`。另沿人格来源表阅读 `flandre-persona-derived.md`；沿任务包 F14 指针和共享契约指针核对 F14 入口及 emotion 端口。其余材料仅取限定关键词命中行，不把整批历史规划或报告作为上下文。

以下 Git blob ID 是**冻结内容指纹**，不代表用户签署的设计版本：

| 文件 | Git blob ID |
|---|---|
| `docs/maintenance/flandre-task-pack/tasks/F01.md` | `28d75df194c065daa740ed96551acc1c4355c6ca` |
| `docs/maintenance/flandre-task-pack/tasks/F14.md` | `09d4400526024625f7bff7d658932ae02b714d15` |
| `docs/flandre-product-charter.md` | `eee648e1c3e080baa4663e609c2358c428a4429f` |
| `docs/flandre-persona-core.md` | `ff964346da4f29cb0f23de14443cb7232a9840b3` |
| `docs/flandre-persona-derived.md` | `fd1497e4e5f8862962bce2c4572d030e5f62d056` |
| `docs/flandre-target-design.md` | `e584af7677e41e4193a57c7fbaba296a0e9c6037` |
| `docs/maintenance/flandre-task-pack/contracts.md` | `54494cc5a76d12ba7d5d8ba06ec5e522fbce70a5` |

## 3. 实际检索与排除

检索目录只有冻结树中的 `docs/`、`packages/`、`examples/`。关键词为“五维”“5维”“情绪向量”“emotion”“valence”“arousal”，英文大小写不敏感，采用子串匹配。

排除路径段 `data/`、`logs/`、`chats/`、`conversations/`；排除路径名含 `config` 的文件以及 `.json`、`.jsonl`、`.sqlite`、`.db`、`.pem`、`.key` 文件。排除全部 JSON 是本轮保守边界，也会排除非私密机器报告；故结论不覆盖那些文件。未读真实数据、配置、凭据、聊天原文、未跟踪/被忽略文件、其他 Git 历史、外部网页或其他本地仓库。没有进行联网来源验证。

执行证据：

1. `git grep -n -i -E '五维|5维|情绪向量|emotion|valence|arousal' <固定 SHA> -- docs packages examples`，附上述 Git pathspec 排除项，退出码 0。命中 **35 行、16 个文件**，全部位于 `docs/`；`packages/` 与 `examples/` 在此关键词/排除范围内均无命中。
2. 为核对检索总量，用 Python 调用 `git ls-tree -r -z <固定 SHA> -- docs packages examples` 列出树对象，以相同排除规则筛选，然后逐个 `git cat-file blob <blob ID>` 匹配。退出码 0，共 **282 个文件：docs 152、packages 98、examples 32**；再次得到 35 行、16 个文件。
3. 每关键词命中行数（可重叠，不应相加作为总行数）：五维 23、5维 1、情绪向量 2、emotion 13、valence 2、arousal 1。F01 卡列出的关键词本身也算命中；另一处 `valence` 命中是 `byte-equivalence` 子串，不是效价定义。
4. 第一次逐路径 `git show <SHA>:<path>` 的计数尝试因 Windows 长路径 stat 失败，退出码 1；未形成完整计数。随后改为按 blob ID 读取，完整复核成功，没有跳过该长路径文件或修改 Git 配置。
5. `git ls-tree -r --name-only HEAD -- qq-bridge` 退出码 0、无输出：本冻结树中无该历史相对路径内容。该命令只查路径，不读运行数据。

上述为来源调查检查，不是产品测试、真实平台验收或情绪行为覆盖率。没有运行付费模型、真实 QQ、部署、G06 或全量代码回归。

主会话独立复跑了同一排除规则的逐 blob 计数（退出码 0），确认 282 文件、35 命中行和 16 命中文件；另复跑下述完整 Git 检索（退出码 0，35 行，标准错误为空），并用 `git rev-parse <固定 SHA>:<文件>` 逐一核对 §2 的七个 blob ID。

可复制到 Git Bash 的检索命令如下。排除规则按此候选中的实际小写路径匹配；逐 blob 复核使用路径转小写后相同的目录段、文件名子串和扩展名筛选，得到相同命中。

```bash
git grep -n -i -E '五维|5维|情绪向量|emotion|valence|arousal' \
  0516e2b1fcfac4ebcfb3812cc50acd76bfad9551 -- docs packages examples \
  ':(glob,exclude)**/data/**' \
  ':(glob,exclude)**/logs/**' \
  ':(glob,exclude)**/chats/**' \
  ':(glob,exclude)**/conversations/**' \
  ':(glob,exclude)**/*config*' \
  ':(glob,exclude)**/*.json' \
  ':(glob,exclude)**/*.jsonl' \
  ':(glob,exclude)**/*.sqlite' \
  ':(glob,exclude)**/*.db' \
  ':(glob,exclude)**/*.pem' \
  ':(glob,exclude)**/*.key'
```

## 4. 命中证据与来源分层

所有行号均针对本节所列固定 commit；章节名是主要定位依据。

| 层次 | 文件 / 位置 | 实际证据与边界 |
|---|---|---|
| 用户方向的仓库转述 | `docs/flandre-product-charter.md` §2.2，L26；§6，L110；§7，L127 | 短摘录：“用户提过已有五维向量情绪架构。”随后明确具体维度和计算规则未核实。本调查未访问用户原稿或私人对话，不能把这段转述当作原始维度定义。 |
| 历史工程约束 | `docs/maintenance/flandre-implementation-backlog.md` K00 后说明，L59 | 短摘录：“可以把情绪状态作为不透明输入保留。”明确原维度/计算未核实，P04 不得定义或替换。是保留边界，不是情绪引擎实现。 |
| 当前接口与派发约束 | `docs/maintenance/flandre-task-pack/contracts.md` §3，L46、L52 及情绪未知说明；README L47、L70；F14 §入口条件及行为验收 | emotion 封装带 available/unavailable、schemaId/version/state；F14 要求可引用维度、范围及更新规则。这些约束没有给出五维业务字段或参数值。 |
| 人格基线整理 | `docs/flandre-persona-core.md` §0、§5 E1–E8、开头现行性说明 | §5 记录情绪幅度、恢复倾向、兴趣和沉默等描述，不是五维名称/数值/方程。文稿自述为旧角色卡与资料的整理，且区分【源】与【推】；不能把 E1–E8 或 §2 D1–D5 误作五维定义。 |
| 后人蒸馏 / 历史来源指针 | `docs/flandre-persona-derived.md` §稳定人格、§行为策略、§运行机制 | 明确为旧工程整理出的 MVP 设计输入；没有五维规格。它给出旧角色卡及行为规则的相对指针，见下一节。 |
| 目标与历史默认 | `docs/flandre-target-design.md` §2、开头产品方向优先级及历史快照说明 | 列举心情、感情、兴趣度、精力等决策因素，但没有宣称它们构成五维，更未给向量规则。不能自行从这些因素凑出五个维度。旧默认受总纲优先级约束。 |
| 检索噪声 | `docs/flandre-execution-plan.md` L823 | `byte-equivalence` 为预算回退测试用语，与情绪无关。 |
| 任务/覆盖记录 | `docs/maintenance/flandre-task-pack/{README,coverage,review}.md`，`tasks/{F01,F02,F04,F07,F14,F15,A01,A04}.md`；`docs/reports/code-derived-documentation-research-2026-11-28.md` L107 | 为来源调查、条件阻塞、端口占位或资料保留职责的记录，没有原五维定义。 |

这里未发现两份可逐字段比较的五维规格，因此没有可裁决的“五维版本冲突”。存在的是人格整理稿、旧工程默认和总纲之间的适用范围差别；本报告保留各自位置，不把其中任一项升级为用户原定义。

## 5. 历史资料指向与未访问边界

`docs/flandre-persona-core.md` §0 指向 `docs/flandre-persona-derived.md`，后者明确引用：

- §稳定人格，L9：`qq-bridge/roles/芙兰.md`。
- §行为策略，L19：`qq-bridge/dsh/agent-presets/qq-chat-v2/agent.cordis.yml`。

这两个是**历史相对指针**，本冻结树没有 `qq-bridge` 路径。材料未给出它们所处旧仓库的可靠绝对根目录，本轮未猜测根目录、未跨目录寻找、未读取这些文件；也不能声称这些文件必然含情绪原稿。集成负责人应先复核来源映射，若能提供获准的非私密历史文件绝对路径与版本，再安排限定补查。

没有访问本地历史资料，因此没有“实际读取的历史资料绝对路径”可登记；隔离工作树绝对路径已在 §2 列出。未访问外链，不对外链是否真实、有效或含原稿作断言。

## 6. 原定义字段缺失表

以下“缺失”均指本轮限定检索未取得可引用原定义，不代表用户从未定义。由于连维度名称和顺序都未找到，暂用待识别槽位编号，**编号不是 schema 字段名**。

| 待识别槽位 | 名称 / 语义 / 顺序 | 范围 / 单位 | 初值 | 更新 / 衰减 | 持久化 | 对行为影响 |
|---|---|---|---|---|---|---|
| 1 | 缺失 | 缺失 | 缺失 | 缺失 | 原定义缺失 | 原定义缺失 |
| 2 | 缺失 | 缺失 | 缺失 | 缺失 | 原定义缺失 | 原定义缺失 |
| 3 | 缺失 | 缺失 | 缺失 | 缺失 | 原定义缺失 | 原定义缺失 |
| 4 | 缺失 | 缺失 | 缺失 | 缺失 | 原定义缺失 | 原定义缺失 |
| 5 | 缺失 | 缺失 | 缺失 | 缺失 | 原定义缺失 | 原定义缺失 |

另缺：原稿版本/日期/内容指纹与适用性确认、维度耦合或权重（如原设计有）、事件如何映射到增量、时间基准和离线衰减、越界与异常值处理，以及原状态兼容规则。这里不补常见理论、不设中性零向量、不写推导公式。

F14 已规定“带版本恢复、同一芙兰跨窗口连续、事件来源/幂等、异常可观察、进入决策上下文且不变固定剧情”等**实现验收要求**。这些要求能约束未来工程实现，但不能证明用户原稿已经定义了存储格式、更新方程或行为权重。恢复实现需以取得的原定义逐条映射；人格体验相关缺口应带证据交用户决定。

## 7. 最小缺件、下一责任人与复核交接

1. **集成负责人先复核本报告资料指向和冻结基线**，确认上述旧工程相对指针能否映射到获准的非私密文件。需要的是明确绝对文件路径及可冻结版本，或可引用的设计摘录；不是整个旧项目、真实数据或聊天导出。
2. **原稿持有人 / 用户在确无可用来源时补具体缺件**：五维名称、语义与顺序；范围/单位与初值；必要的事件更新、时间衰减规则。优先提供原设计文件，不能让执行者自行猜五个维度。
3. **F14 执行者取得资料后列条款映射与缺口**：区分原稿已定义项、历史实现差异和拟议工程参数；持久化、耦合及行为影响等仍未定义且会影响人格体验的部分，交用户作具体决定。不得把历史实现自动当作用户定稿。
4. **集成负责人核对放行条件**：原定义版本可引用、维度/范围/必要更新规则齐全，F01 报告经复核且 F02 已合入并冻结新基线，才派发 F14。索引与总纲由集成职责回写，本报告没有代改。

当前交付是 F01 来源调查候选。F14 保持条件阻塞；其他卡继续使用 `unavailable`。未有真实情绪实现、真实模型/QQ 验收或用户签收证据。

## 8. 文档与写入范围核验

- `git diff --exit-code 0516e2b1fcfac4ebcfb3812cc50acd76bfad9551`：退出码 0，已跟踪文件没有差异。
- `git diff --cached --exit-code`：退出码 0，暂存区没有差异。
- `git status --short`：退出码 0，仅列出本报告为未跟踪新增文件。
- `git diff --check --no-index -- /dev/null docs/reports/flandre-emotion-source-audit.md`：退出码 1，表示与空文件存在新增差异；没有空白错误诊断，仅有 Git 的 LF/CRLF 转换提示。
- `git rev-parse HEAD refs/snapshots/g06-20261128-batch1`：退出码 0，两项仍为本报告固定 SHA。

本轮只新增调查文档，没有实现代码变化；未运行代码生成、产品测试或全量回归。集成负责人复核本报告及来源指针后，再负责回写任务索引和计数。

## 9. 2026-11-29 历史指针补查

用户授权继续查找缺失上下文后，沿 §5 的两个明确相对路径，在 `D:/2024_code/Apython_code/qq-bridge` 做了限定只读复核；未搜索真实数据、配置或聊天记录，也未修改该目录。

| 指针 | 复核内容 | 版本与来源边界 |
|---|---|---|
| `roles/芙兰.md` | 当前文件包含人格、关系和对话行为约束；没有五个维度、状态范围、初值、数值更新或衰减规则。 | 仓库 `HEAD` 为 `a49877f4e58d04e47532d44b803360d0f001160d`，文件在该仓库显示为未跟踪；SHA-256 `fa665a2ae0eacc1823bf27f4e36820db8af92f0427156c24cc3c5f72dabe428e` 仅指纹当前文件内容，不能据此证明其为用户原始设计或已签署版本。 |
| `dsh/agent-presets/qq-chat-v2/agent.cordis.yml` | 当前与可定位的历史版本描述主体性、兴趣、情绪表达和对话节奏；未找到结构化五维状态或计算规则。限定检索到的旧版本也没有五维定义。 | 当前仓库 `HEAD` 为 `a49877f4e58d04e47532d44b803360d0f001160d`，当前 blob `a87bf90ec22e6820cf166235b2087e52a272632b`；路径最近变更记录为 `374cb4f5d4023f46feff85d2ce4e99fd82b7989c`。查询的内容指纹不等于用户确认的设计版本。 |

对整个 `qq-bridge` 仓库中受限的 Markdown 与源码文本按“五维”“5维”“情绪向量”“情绪维度”“emotion vector/state”“valence”“arousal”搜索，排除了 `data/`、`logs/`、`chats/` 及配置文件，没有得到可引用定义。对上述预设路径可访问的 Git 历史复查，也未找到五维规格。搜索范围仍有限，不证明用户的其他仓库、离线资料或个人文件中不存在原稿。

**结论不变：F14 仍条件阻塞。** 当前旧角色材料不足以确定五个维度的名称、含义与顺序、范围/单位和初值、必要的事件更新或时间衰减规则，也不能判定哪些历史行为约束属于数值维度。不能把这些行为约束凑成五维情绪实现。若要解除阻塞，需要原始设计文件/可引用摘录及其版本，至少能对应上述缺失字段；其余 F 卡继续使用 `unavailable`。

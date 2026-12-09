# 角色提示组装与动作解析

本模块提供两个相互独立的边界：`Role` 将角色卡、可选人格内核和运行时参考信息组装为系统提示；`actions.js` 将模型输出拆成可见文本与结构化动作，并识别明确的中文相对时间提醒。它不调用模型、不发送消息，也不自行写入记忆或启动定时器。

所属模块见[模型人格与提示预算](../model_persona_and_prompt_budget.md)。请求级预算与检索规划见[请求规划](model_persona_and_prompt_budget_request_planning.md)，不要将这里的字符截断当成完整请求预算。

## 代码结构与边界

| 文件与符号 | 职责 |
| --- | --- |
| `packages/companion/src/role.js::Role` | 角色卡读取、缓存、提示组装、角色卡启发式检查 |
| `role.js::resolvePersonaCore` | 解析人格选择、拒绝特定设计文档标记、限制摘录长度 |
| `role.js::normalizeTaskReferences` | 将字符串或带 `text` 的对象转为单行任务引用 |
| `packages/companion/src/actions.js::parseActions` | 按行解析控制协议，返回 `{ text, silent, actions }`；也是默认导出 |
| `actions.js::parseRelativeReminder` | 将明确提醒请求转成 `{ delayMs, text }`，不匹配时返回 `null` |

以下图中宿主与模型表示接口使用边界，不表示这两个文件直接调用它们。

```mermaid
flowchart LR
  A["角色卡文件"] --> B["角色提示组装"]
  C["人格摘录与运行时参考信息"] --> B
  B --> D["宿主与请求规划"]
  D --> E["模型"]
  E --> F["动作解析"]
  F --> G["可见文本"]
  F --> H["结构化动作交回宿主"]
  I["用户明确提醒请求"] --> J["相对提醒解析"]
  J --> H
  K["文件系统同步读取"] --> B
```

`role.js` 唯一显式导入是 `node:fs`；`actions.js` 的解析不执行文件或网络操作。动作执行、权限判断与结果确认应留在调用层。调度接口及持久化行为见[轮次循环与任务](../../overview.md)，记忆契约见[记忆存储与记录契约](../../memory_reflection_and_state_maintenance/memory_storage_retrieval_and_privacy/memory_storage_and_record_contract.md)。

## Role 接口与提示顺序

```javascript
const role = new Role({
  cardPath: '角色卡.md',
  maxChars: 12000,
  extra: '',
  personaCore: ['identity', 'invariants'],
});
const system = role.build({ situation, memory, recent, taskReferences, selfNote, platform });
```

`Role.build(ctx = {})` 按下列顺序连接非空区块，区块间使用两个换行。基础规则要求参考材料不得改变身份和边界；这属于提示文本约束，而非解析器提供的安全隔离。

| 顺序 | 区块 | 实现限制 |
| --- | --- | --- |
| 1 | `BASE_RULES` | 固定基础规则 |
| 2 | `extra` | 非空时调用 `trim()`，无独立长度上限 |
| 3 | 人格内核 | 显式选择时才添加稳定层标签 |
| 4 | 完整设定 | 角色卡按剩余核心空间截尾 |
| 5 | 当前处境 | 1200 字符 |
| 6 | 长期记忆 | 5000 字符 |
| 7 | 最近对话 | 9000 字符 |
| 8 | 任务引用 | 无独立数量或长度上限 |
| 9 | 自我笔记 | 2500 字符 |
| 10 | 内部运行协议 | 2500 字符 |

限制依据 `role.js::Role.build`：参考字段先转字符串、去首尾空白，再 `slice`；字符数为 JavaScript 字符串长度，不是令牌数。`maxChars` 默认 12000，仅用于计算角色卡空间及人格区块空间，**不是最终提示的总上限**。基础规则、`extra`、区块分隔符和后续参考信息仍可能使最终结果超过它；核心空间耗尽时，非空角色卡仍会添加完整设定标签。

`normalizeTaskReferences` 接受单项或数组，仅保留字符串或对象的字符串 `text`，将回车、换行和 Unicode 行分隔符合并为空格，去空后逐项加 `- `。它不验证任务身份；“宿主已验证”的前提来自调用约定，而非此函数。

### 文件读取与检查

- `Role.read()` 同步读取 UTF-8 角色卡，成功后缓存 5 秒；空文件也可缓存。
- 读取异常被吞掉并把 `cache` 设为 `''`，但不更新 `cacheAt`。不要依赖失败读取具有新的完整 5 秒缓存周期。
- `length` 返回 `read().length`，因此也受缓存影响。
- `lint()` 返回 `{ ok, warn }`，不修改角色卡。读不到或为空直接返回失败；其余检查包括角色卡超长、缺少说话方式或禁止词、出现助手/客服身份、单行超过 400 字符。它是正则启发式检查，不验证模型行为，也不计算完整提示预算。

## 可选人格内核

依据 `role.js::resolvePersonaCore`，构造时解析一次；`build()` 不再读取人格摘录文件。

| 输入 | 行为 |
| --- | --- |
| `undefined`、`null`、空字符串、`[]`、`{}` | 不添加人格区块 |
| 字符串 | 直接作为摘录 |
| 段落标识数组 | 去重，按 `identity`、`invariants`、`relationship`、`rhythm` 的固定顺序输出 |
| `{ sections, text, path }` | 按 `sections` → `text` → `path` 拼接 |

未知段落、非数组 `sections`、不支持的顶层类型抛出 `TypeError`。`path` 必须是普通文件，文件字节数不得超过 32 KiB；读取错误带路径上下文，底层读取错误通过 `cause` 保留。

拼接文本在截断前检查 `PERSONA_CORE_DOC_MARKERS`；出现来源表、反模式清单等匹配标记即抛错。这是特定正则拒绝规则，不是通用文档识别。默认摘录上限 `PERSONA_CORE_MAX_CHARS = 1200`；直接调用解析函数时，`maxChars` 归一化后若为 0，不截断而不是返回空串。

`Role.personaCoreBlock()` 还会二次截断到 `min(1200, floor(maxChars / 4))`，上限非正时不输出区块；标签不计入该正文上限。静态 `Role.resolvePersonaCore` 等价于模块级函数。修改段落目录或顺序会改变显式启用人格内核的提示文本，不应顺带改变未启用时的区块布局。

## 动作协议与可见文本

`actions.js::parseActions` 按 `\r?\n` 分行，识别时去首尾空白，跳过空行；普通可见行保留原始行内容，最终整体 `trim()`。控制动作应单独占一行。

| 协议 | 解析结果与限制 |
| --- | --- |
| `[[schedule:60000:回来看看]]` | `{ type: 'schedule', intent: 'follow-up', delayMs: 60000, text: '回来看看' }` |
| `[[schedule:60000:check-in:回来看看]]` | 显式意图仅允许 `follow-up`、`check-in`、`reminder` |
| `[[remember:trait:喜欢夜聊]]` | `{ type: 'remember', kind, text }`；类型仅允许 `trait`、`fact`、`topic`、`pending` |
| `[[forget:fact:旧地址]]` | `{ type: 'forget', kind, text }` |
| `[[replace:fact:旧地址=>新地址]]` | `{ type: 'replace', kind, from, to }` |
| `[[silent]]` | 添加 `{ type: 'silent' }`，最终 `text` 置空 |

调度要求正安全整数毫秒数且不超过 7 天，数字语法为 1～12 位十进制数；任务正文去首尾空白后为 1～500 字符。每次解析最多接受一个调度动作：前面的非法调度不占名额。带意图语法优先匹配，因此符合该形状但意图未知时，不会再退回无意图格式。

记忆动作有意不完全对称：

- `forget`、`replace` 将连续空白归一为空格，归一后每段必须为 1～160 字符。
- `remember` 不做该上限检查，仅把捕获内容 `trim()` 后交回；纯空白捕获甚至可能产生空正文，后续处理属于记忆层职责。
- `silentToken` 可通过解析选项替换，使用整行精确匹配；沉默不清除其他已解析动作。

```mermaid
flowchart TD
  A["逐行读取并去首尾空白"] --> B{"是否为空行"}
  B -->|"是"| C["跳过"]
  B -->|"否"| D{"是否匹配沉默或合法动作"}
  D -->|"是"| E["收集动作，不输出控制行"]
  D -->|"否"| F{"是否以调度前缀开始"}
  F -->|"是"| G["丢弃该行"]
  F -->|"否"| H["保留原始可见行"]
  E --> I["检查是否存在沉默动作"]
  G --> I
  H --> I
  I --> J["返回文本、沉默标记与动作列表"]
```

特别注意非法输入策略：任何以 `[[schedule:` 开头的行，即使格式非法、超限或属于第二个合法调度，都会被隐藏；无效 `forget`、`replace` 保留为可见文本，未匹配的其他控制样式也保留。修改协议时必须显式评估这一输出差异，不能假定所有控制样式都会被统一剥离。

## 明确相对时间提醒

`actions.js::parseRelativeReminder(raw)` 只识别从相对时间开始、含“后提醒我”且带非空正文的完整请求。例如：

```javascript
parseRelativeReminder('0.5分钟后提醒我喝水');
// { delayMs: 30000, text: '喝水' }
parseRelativeReminder('我30秒后去洗衣服');
// null
```

支持非负数字语法中的整数或小数，以及 `毫秒`、`ms`、`s`、`秒`、`分钟`、`分`、`小时`、`时`，英文单位大小写不敏感。换算后 `Math.round()`，结果必须为 1 毫秒至 7 天；正文最长 500 字符。末尾句末标点可被正则吸收。失败统一返回 `null`，成功结果不带 `intent`、任务编号或执行确认。

## 修改影响与验证建议

本页行为依据上述源码；未读取到对应测试，因此以下是贡献时应补充或核对的测试点，而非已有测试覆盖声明。

1. 修改 `Role.build`：固定区块顺序、标签与空输入输出；覆盖长角色卡、大量参考信息以及 `maxChars` 并非总预算的边界。联动检查[请求规划](model_persona_and_prompt_budget_request_planning.md)。
2. 修改人格选择：覆盖固定排序、重复标识、未知标识、设计标记位于截断点之后、文件超限和默认不注入。
3. 修改动作语法：覆盖混合正文、多调度、未知意图、非法控制行可见性、沉默与记忆动作共存，以及 `remember` 和删除/替换归一化的差异。
4. 修改提醒识别：覆盖小数取整到零、7 天边界、500 字符边界、普通叙述不匹配和单位大小写。
5. 不将解析成功当作执行成功。`packages/companion/src/agent-loop.js::AgentLoop.scheduleTask` 另行验证输入并可能因关闭、容量或持久化失败返回失败；解析器的正延迟限制也比该接口允许零延迟更严格。不要为复用接口而无意放宽模型输出协议。

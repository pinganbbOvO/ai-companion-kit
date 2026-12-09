# 媒体临时存储与删除审计

`packages/companion/src/media/store.js` 的 `createMediaStore` 为 [媒体与语音管线](../media_and_voice_pipeline.md) 提供同步、本地的临时字节存储。它把调用方提供的字节写入磁盘，在当前实例内索引媒体元数据，并记录写入和删除的审计事件。它不下载、解码或回读媒体，也不是长期记忆或持久化审计服务。

## 结构与依赖

```mermaid
flowchart LR
    P["媒体编排或直接调用方"] -->|"注入或调用存储接口"| S["createMediaStore 实例"]
    S -->|"共享常量、错误码与元数据校验"| C["媒体契约"]
    S -->|"同步写入、重命名与删除"| D["本地临时目录"]
    S -->|"通过 list 和 stats 查看"| M["实例内条目索引"]
    S -->|"通过 audit 查看"| A["实例内审计日志"]
```

存储层依赖 Node.js 的 `node:fs`、`node:os`、`node:path` 和 `node:crypto`，以及 `packages/companion/src/media/contracts.js` 的 `MAX_AUDIO_BYTES`、`MEDIA_ERROR`、`validateMediaArtifact`。存储只校验 MIME 字符串的格式，音频白名单由管线的输入契约校验；详情见[媒体契约与适配器](media_and_voice_pipeline_contracts_and_adapters.md)。

## 实例配置与接口

| `createMediaStore` 选项 | 默认值 | 行为 |
| --- | --- | --- |
| `root` | 在 `os.tmpdir()` 下创建以 `companion-media-` 开头的独立目录 | 提供非空路径时以 `path.resolve` 解析，再递归创建目录；初始化不扫描已有文件。 |
| `now` | `Date.now` | 记录写入、删除与清理的时间；测试可注入毫秒时钟。构造时只检查其是否为函数。 |
| `retentionMs` | `3600000`（一小时） | 未提供有效 `ttlMs` 时使用的保留期。 |
| `maxBytes` | `MAX_AUDIO_BYTES`（10 MiB） | 单条字节上限，不是累计大小配额。 |
| `maxEntries` | `100` | 当前实例最多索引的条目数。 |

后三个数值选项必须为正整数，否则构造抛出 `TypeError`；目录初始化失败直接抛出文件系统错误。实例对象被冻结，接口均为同步调用：

| 接口 | 返回值与副作用 |
| --- | --- |
| `put({ bytes, mime, kind, ttlMs })` | 保存字节并返回冻结的媒体元数据；失败时抛出异常。 |
| `delete(ref, reason = 'delete')` | 对应内部 `remove`；返回结构化删除结果，并附本次审计记录。 |
| `purgeExpired()` | 尝试删除当前已过期的条目，返回 `{ removed, refs }`；`removed` 是尝试数，不是成功数。 |
| `list()` | 按索引插入顺序返回新的元数据数组；包含尚未被删除的过期条目，不检查文件是否仍在磁盘。 |
| `audit()` | 对应内部 `auditEntries`；返回按记录顺序排列的浅拷贝数组，其中每条记录被冻结。 |
| `stats()` | 返回 `{ entries, bytes, maxEntries, maxBytes, retentionMs }`；`bytes` 是索引内各条目的字节数之和，不扫描磁盘，也不排除过期条目。 |

## 写入流程

```mermaid
flowchart TD
    I["接收字节并校验大小、种类和 MIME"] --> C{"索引已满？"}
    C -->|"是"| P["尝试清理过期条目"]
    P --> F{"仍然已满？"}
    F -->|"是"| E["抛出 store-full"]
    F -->|"否"| W["生成引用、时间和摘要，同步写入并重命名"]
    C -->|"否"| W
    W --> V["校验媒体元数据"]
    V --> S["登记索引、追加写入审计并返回元数据"]
```

1. `put` 接受非空 `Buffer`、`ArrayBuffer` 或 `ArrayBuffer` 视图（包括 `Uint8Array` 和 `DataView`）。视图只使用其 `byteOffset` 和 `byteLength` 指定的范围。无效或空字节抛出 `invalid-input`，超过 `maxBytes` 抛出 `oversize`。
2. `kind` 默认为 `audio-input`，去除首尾空白后须为 1 至 32 个字符，以小写字母开头，其余字符可为小写字母、数字、点、下划线或连字符。`mime` 会去除首尾空白并转为小写，须为不带参数的 `type/subtype`；缺省、`null` 或空白字符串使用 `application/octet-stream`。格式无效抛出 `invalid-input`；共享元数据校验还要求 MIME 长度不超过 128。模块不检查字节内容与 MIME 是否相符。
3. 只有在索引已达 `maxEntries` 时，`put` 才在写入前调用 `purgeExpired()`；清理后仍满即抛出 `store-full`，不会淘汰未过期条目。每次写入用 `crypto.randomUUID()` 生成新的 `media://<uuid>`，不会按摘要去重。`expiresAt` 为 `createdAt` 加有效的 `ttlMs`（正整数），否则使用实例的 `retentionMs`。
4. 字节先以 `mode: 0o600` 写入 `<uuid>.bin.tmp`，再重命名为 `<uuid>.bin`。写入或重命名失败时尽力清理临时文件并抛出 `store-failed`。随后以 `validateMediaArtifact` 校验 `{ ref, kind, mime, bytes, sha256, createdAt, expiresAt }`；若失败，尽力移除最终文件并抛出 `invalid-input`。只有校验通过才更新索引并记 `put` 审计；失败的写入尝试没有自己的 `put` 记录。

## 到期、删除与审计

`purgeExpired()` 比较 `expiresAt <= now()`，先收集符合条件的引用，再逐条调用 `delete(ref, 'expired')` 对应的内部实现。没有后台定时器，也没有独立的汇总清理审计事件。删除失败的条目仍计入 `removed` 且仍在索引中；需要确认成功时，检查对应审计结果和剩余条目。

| `delete` 分支 | 返回值（所有分支还返回 `ref` 和 `audit`） | 审计 `outcome` |
| --- | --- | --- |
| 引用格式不符或未索引 | `{ ok: true, deleted: false, code: 'not-found' }` | `not-found` |
| 删除文件时抛出异常 | `{ ok: false, deleted: false, code: 'store-failed' }`；保留索引 | `failed` |
| `fs.rmSync(file, { force: true })` 正常返回 | `{ ok: true, deleted: true }`；移除索引。文件原本已不存在也可走此分支。 | `deleted` |

`parseRef` 先去除首尾空白，仅接受 `media://` 加 36 个小写十六进制字符或连字符，不检查完整 UUID 结构；删除使用索引里的路径，不使用调用方提供的路径。格式不符的引用在返回值和审计中统一记为 `invalid`，格式正确但未索引的引用则以规范化形式保留。`MEDIA_STORE_DELETE_REASONS` 只允许 `delete`、`expired`、`cleanup`；其他值在审计中记为 `invalid`，**不会阻止删除**。

审计记录不保存原始字节、文件路径或底层异常文本。`put` 记录 `at`、`action`、`ref`、`kind`、`mime`、`bytes`、`sha256`、`expiresAt`。`delete` 总是记录 `at`、`action`、`ref`、`outcome`、`reason`；失败时另外记录 `kind`、`bytes`，成功时另外记录 `kind`、`mime`、`bytes`、`sha256`。日志存在实例内存中，没有独立上限或持久化机制；摘要仍可用于关联相同内容，不应视作匿名数据。

## 管线如何使用存储

源码见 `packages/companion/src/media/pipeline.js` 的 `ingestAudio` 和 `renderVoice`；适配器与回退逻辑详见[媒体管线编排](media_and_voice_pipeline_orchestration.md)。

```mermaid
sequenceDiagram
    participant P as 音频输入编排
    participant S as 临时存储
    participant A as 识别适配器
    P->>S: 注入存储且存在音频字节时调用 put
    S-->>P: 返回临时媒体元数据
    P->>A: 使用已校验的原始输入调用 transcribe
    A-->>P: 返回识别结果或发生失败
    opt 未要求保留输入
        P->>S: 在 finally 中调用 delete
        S-->>P: 返回删除结果及审计
    end
```

- `ingestAudio` 写入 `audio-input`，把管线的 `retentionMs` 传给存储的 `ttlMs`。临时引用记录在 `metadata.temporary.ref`，不会取代传给识别适配器的原始引用。默认在 `finally` 尝试删除；`retainInput: true` 时由调用方后续显式删除或触发过期清理。清理失败以 `metadata.temporary.cleanupError` 表示，不覆盖识别结果。
- `renderVoice` 在取得适配器音频引用后，若注入了存储且结果包含字节，则写入 `tts-audio`，使用存储默认保留期。`audioRef` 仍是适配器的引用，`artifact.ref` 才是存储引用；渲染结束后不会自动删除。
- 两条管线都保留 `store-full`，并把其他存储写入异常映射为 `store-failed`。输入侧写入失败会在调用识别适配器前返回文字回退；输出侧写入失败仍保留 `fallbackText`。

## 维护与验证

- **目录由宿主清理。** 实例没有关闭、重启恢复或移除根目录的接口。进程退出或文件删除失败可能留下文件，新实例不会重新索引这些文件。`mode: 0o600` 是写入选项，不代表加密、安全擦除或按用户隔离；不要把此模块用于真实音频的长期保留。
- **修改存储行为时交叉检查调用方。** 修改引用、返回字段、错误码或 TTL 时，同时检查 `store.js`、`contracts.js::validateMediaArtifact` 和 `pipeline.js` 的两个调用点。调整清理策略时，建议用注入时钟覆盖到期边界、满容量清理、删除失败后仍在索引以及审计脱敏。
- **回归测试。** `packages/companion/test/media-pipeline.test.mjs` 使用合成字节和临时目录，覆盖识别成功或失败后的删除、显式保留和后续删除、清理异常不丢转写、`store-full` 阻止识别、语音产物入库及写入失败保留回退文本。可从仓库根目录运行 `node --test packages/companion/test/media-pipeline.test.mjs`；根 `package.json` 另将 `npm test` 和 `npm run verify` 都指向 `scripts/verify.mjs`。
- **运行与导入。** `packages/companion/package.json` 声明 Node.js `>=18` 和 ES 模块，`exports` 未声明此模块的子路径；仓库内测试直接从 `../src/media/store.js` 导入。参见[伴侣包与入口](../../build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md)。

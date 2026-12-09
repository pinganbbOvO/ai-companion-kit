# 媒体契约与离线适配器

本模块定义媒体管线的输入输出契约、注入式能力报告和可控的离线测试替身。它不识别或合成真实语音，不解析图片或文件，也不解析媒体引用、验证实际编码或加载供应商 SDK。能力报告中的 `available: true` 只表示所需方法存在，不表示服务健康或输出可播放。

## 代码结构与依赖

```mermaid
flowchart LR
    A["调用方"] -->|查询已注入能力| B["能力探测"]
    A -->|提交音频或文本| P["媒体编排"]
    B -->|读取契约版本| C["媒体契约"]
    B -->|检查方法并读取自述| D["注入的适配器"]
    P -->|校验并规范化数据| C
    P -->|传入请求和取消信号| D
    S["离线测试替身"] -->|作为适配器注入| D
    S -->|复用错误码和格式映射| C
    P -->|可选写入| T["临时媒体存储"]
```

| 源文件 | 职责与主要符号 |
| --- | --- |
| `packages/companion/src/media/contracts.js` | `MEDIA_CONTRACT_VERSION`、冻结的模式与常量、运行时校验、错误码和 MIME 映射。 |
| `packages/companion/src/media/capabilities.js` | `probeMediaCapabilities` 生成只读能力快照；内部 `describeAdapter` 检查方法并读取自述。 |
| `packages/companion/src/media/offline-stub.js` | `createOfflineAsrStub`、`createOfflineTtsStub` 生成冻结的测试适配器；`onAbort` 是内部 `delay` 的局部回调，不是导出接口。 |

编排层直接检查注入的方法，不以能力报告作为前置条件。超时、回退和转写写入记忆的条件见[媒体编排](media_and_voice_pipeline_orchestration.md)；临时文件、保留期限及审计见[临时媒体存储](media_and_voice_pipeline_temporary_storage.md)；整体边界见[媒体与语音管线](../media_and_voice_pipeline.md)。

## 数据契约与规范化

`contracts.js` 的版本为 `1`，导出四份递归冻结的模式。校验函数要求普通对象（允许空原型，不接受数组或类实例），不修改入参；成功返回 `{ ok: true, value }`，失败返回 `{ ok: false, errors }`，每个错误含 `field`、`code`、`message`。同一对象的多个字段错误可同时返回。文本限长按 JavaScript 的 `.length` 计算。

| 模式与校验函数 | 字段与返回值 |
| --- | --- |
| `AUDIO_INPUT_SCHEMA` / `validateAudioInput(input, options)` | 必填 `mime`、`size`、`ref`。`kind` 默认 `audio`，`image` 和 `file` 报 `unsupported-kind`，其他非 `audio` 值报 `invalid-input`。`mime` 去空白并转小写后匹配白名单；`size` 和可选 `durationMs` 是正整数，默认上限分别为 10 MiB 和 300000 毫秒。`maxBytes`、`maxDurationMs` 可用整数覆盖默认上限。`ref` 去空白后须为 1 至 512 个字符；仅 `confirmed === true` 时保留该字段。可选 `bytes` 的长度必须与声明的 `size` 一致。 |
| `TRANSCRIPT_SCHEMA` / `validateTranscript(transcript)` | 必填 `text`（非空白，最多 4000 字符，保留原值）与 `confidence`（有限数值，含 0 和 1）。可选 `language`、`provider` 最多 16、64 字符，规范化时去空白，缺省分别为 `und`、`unknown`。可选 `durationMs` 为 0 至 300000 的整数。 |
| `TTS_REQUEST_SCHEMA` / `validateTtsRequest(request, options)` | `text` 必填且不能全为空白，原值保留，默认上限 2000 字符，可用整数 `maxChars` 覆盖。可选 `voice` 不得为空白，最多 64 字符，返回值去空白；`format` 去空白并转小写，缺省为 `ogg`。 |
| `MEDIA_ARTIFACT_SCHEMA` / `validateMediaArtifact(artifact)` | 必填 `ref`、`kind`、`mime`、`bytes`、`sha256`。前三项分别最多 512、32、128 字符，不得为空白，返回值去空白。`bytes` 是字节数，不是字节载荷；`sha256` 须为 64 位小写十六进制。可选 `createdAt`、`expiresAt` 的运行时检查只验证数值类型且不小于零（未排除 `NaN` 或正无穷），不比较两者顺序。 |

- `AUDIO_MIME_TYPES`：`audio/ogg`、`audio/opus`、`audio/wav`、`audio/x-wav`、`audio/mpeg`、`audio/mp4`、`audio/aac`、`audio/webm`。按完整字符串匹配，不接受附带参数的 MIME。
- `TTS_FORMATS` 和 `mimeForFormat`：`ogg` → `audio/ogg`，`opus` → `audio/opus`，`wav` → `audio/wav`，`mp3` → `audio/mpeg`；未知格式返回 `null`。
- 私有 `byteLength` 读取 `Buffer.length`、任意 `ArrayBuffer` 视图的 `.byteLength`（包括 `DataView`）或 `ArrayBuffer.byteLength`，其他类型返回 `null`。不读取内容；`validateAudioInput` 保留原字节对象，不复制。`pipeline.js` 的 `readAttachmentMetadata` 有独立的同名逻辑，并未导入此私有函数。
- 模式与手写校验不可互换：模式声明 `additionalProperties: false`，运行时通常丢弃额外字段而非拒绝，并接受模式未声明的音频 `bytes`。`MEDIA_ARTIFACT_SCHEMA` 为 `bytes` 声明了 10 MiB 上限，而 `validateMediaArtifact` 只检查非负整数，不读取文件或核对哈希。修改字段时应分别审查这两层。

### 错误与管线默认值

`MEDIA_ERROR` 提供稳定的机器分支值。常见校验错误包括 `invalid-input`、`unsupported-kind`、`unsupported-mime`、`invalid-size`、`oversize`、`invalid-duration`、`too-long`、`invalid-ref`、`size-mismatch`、`invalid-transcript`、`invalid-confidence`；适配器和存储侧还使用 `adapter-missing`、`provider-required`、`timeout`、`asr-failed`、`tts-failed`、`store-failed`、`store-full`、`not-found`。`toStructuredError(errors, fallbackCode)` 只投影首条错误的 `code` 和 `message`，无可用值时分别回退到 `fallbackCode`（默认 `invalid-input`）和通用消息。编排仍可重新映射错误，不能假设校验码或适配器异常原样透传。

契约导出的预算值是 `DEFAULT_ASR_TIMEOUT_MS = 15000`、`DEFAULT_TTS_TIMEOUT_MS = 20000`、`MAX_MEDIA_TIMEOUT_MS = 60000`、`DEFAULT_MIN_CONFIDENCE = 0.6`。超时由编排执行；默认置信度用于编排判断是否允许写入记忆，不是 `validateTranscript` 的接受下限。

## 能力探测

`probeMediaCapabilities({ asr, tts, now } = {})` 返回冻结的 `{ version, asr, tts, image, file }`，各能力条目也冻结。仅当 `now` 为函数时调用它并直接附加 `checkedAt`；默认不读时钟。`checkedAt` 的类型与格式由回调决定。`packages/companion/src/autonomy/controller.js` 中的 `now()` 是 `createAutonomyController` 的局部函数，通过 `new Date(clock()).toISOString()` 为决策上下文生成时间。能力探测中的 `now` 来自调用参数。

| 能力条目 | 判定与结果 |
| --- | --- |
| `asr` / `audio-input` | 检查 `transcribe` 是否为函数。 |
| `tts` / `audio-output` | 检查 `synthesize` 是否为函数。 |
| `image` / `image-input`、`file` / `file-input` | 固定不可用：`adapter: null`、`offline: false`、`reason: 'provider-required'`、`requiresUserDecision: 'U2'`。 |

音频方法缺失时返回 `available: false`、`adapter: null`、`offline: false`、`reason: 'provider-required'`；这不同于真正执行媒体操作时编排层返回的 `adapter-missing`。方法存在时优先同步调用可选的 `describe()`，其抛错会被忽略。`adapter` 依次取非空的 `describe().provider`、`adapter.provider`（均去空白），最后回退到 `injected`。自述或适配器任一处的 `offline` 严格等于 `true` 即标记离线，原因是 `offline-stub`，否则为 `adapter-injected`。探测本身不执行转写或合成，不创建供应商实例，也不检查设备。

## 离线适配器与调用流程

```mermaid
sequenceDiagram
    participant C as 调用方
    participant P as 媒体编排
    participant V as 媒体契约
    participant A as 注入的适配器
    C->>P: 提交音频输入或待朗读文本
    P->>V: 校验并规范化请求
    alt 请求不合法或方法缺失
        P-->>C: 返回结构化失败和回退信息
    else 请求合法且方法存在
        P->>A: 调用 transcribe 或 synthesize，传入 signal 和 timeoutMs
        A-->>P: 返回结果或拒绝
        P->>P: 检查转写或音频引用，处理超时与回退
        P-->>C: 返回结果和适用的元数据
    end
```

- **ASR：** `createOfflineAsrStub({ transcripts = [], delayMs = 0, failWith = null })` 接受字符串或带字符串 `text` 的对象数组，构造时复制条目的受支持字段。默认 `confidence: 0.9`、`language: 'und'`、`provider: 'offline-asr-stub'`。`transcribe(input, options)` 只检查 `ref` 非空，不读取字节；按队列顺序返回独立的浅拷贝，耗尽后抛 `asr-failed`。`describe().queued` 是初始队列长度，不是剩余量。工厂不做完整转写校验，例如数字类型但越界的置信度可用于测试编排校验。
- **TTS：** `createOfflineTtsStub({ audioRef = 'stub://audio', format = 'ogg', delayMs = 0, failWith = null, bytes = null })` 校验引用非空、工厂格式受支持、字节类型可转换。`synthesize(request, options)` 只检查 `text` 非空，返回 `{ audioRef, mime, bytes, durationMs }`。引用去空白；MIME 取 `request.format || format` 的映射，映射失败回退 `audio/ogg`。默认载荷是 UTF-8 标记 `offline-tts:${format}`，使用工厂格式生成，不随请求格式改变，**不是可播放音频**。可注入 `Buffer`、`ArrayBuffer` 或其视图；每次返回新的 `Buffer`，但构造时从非 `Buffer` 的视图或 `ArrayBuffer` 转换可能共享原内存。`durationMs` 为 `Math.max(1, request.text.length * 100)`，不是测量值。`describe()` 报告工厂格式和离线身份。
- **故障注入：** 两个工厂都要求 `delayMs` 为非负整数，非法构造参数抛 `TypeError`。调用时先处理真值 `failWith`，再检查输入和执行延迟。`true` 使用对应的 `asr-failed` 或 `tts-failed`；`'timeout'` 立即抛出编码为 `timeout` 的错误；其他字符串作为消息并使用默认码。对象可提供 `code`，传入 `Error` 时还保留 `cause`。
- **取消：** 仅 `delayMs > 0` 时进入 `delay`。预先取消会立即拒绝；等待中取消会触发 `onAbort` 清除定时器并以 `timeout` 拒绝。取消监听为一次性，正常到期时主动移除。未延迟的替身不检查 `signal`，替身也不读取 `options.timeoutMs`；要测试定时器触发取消，应使用有延迟的替身，而不是只注入 `'timeout'`。

## 验证与变更检查

`packages/companion/package.json` 声明 Node.js `>=18` 和 ESM，没有为这些媒体源文件声明独立的包子路径导出；仓库内测试使用相对路径导入。可从仓库根目录运行：

```sh
node --test packages/companion/test/media-contracts.test.mjs packages/companion/test/media-pipeline.test.mjs
```

`packages/companion/test/media-contracts.test.mjs` 覆盖模式冻结、音频规范化与字节对象保留、错误码、转写缺省值、格式映射、能力探测及附件元数据不回显内容，并对媒体源码执行离线约束的静态检查；调用方行为应同时查看 `packages/companion/test/media-pipeline.test.mjs`。

修改允许格式时，同时检查 `TTS_FORMATS`、`mimeForFormat`、替身输出及存储对 MIME 的约束。修改错误码或默认预算时，核查编排如何选择回退与重试。修改 `transcribe` 或 `synthesize` 的签名时，同步检查 `probeMediaCapabilities` 的方法检测、编排调用和离线替身；添加测试应优先使用合成载荷、注入时钟与可控失败，不引入真实音频或供应商调用。

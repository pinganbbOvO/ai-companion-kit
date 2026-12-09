# 媒体与语音管线编排

本模块位于媒体子系统的编排层，负责把输入校验、注入式 ASR/TTS 适配器调用、超时控制、临时存储及结构化结果连接起来。它不直接访问网络或供应商 SDK，也不解析图片、文件内容。实现位于 `packages/companion/src/media/pipeline.js`。

## 范围与职责

`pipeline.js` 导出三个接口：

- `ingestAudio`：校验音频输入，调用 ASR，清理可选暂存输入，并按置信度与显式确认状态决定是否经 memory port 写入转写。
- `renderVoice`：可选地先做人性化处理，再校验文本并调用 TTS；在语音生成失败时保留 `fallbackText`，成功时可把音频字节写入存储。
- `readAttachmentMetadata`：从附件声明和字节视图提取有限元数据；图片、文件不做内容处理，音频要求改走音频管线。

适配器、契约和临时存储的具体接口分别见[契约与适配器](media_and_voice_pipeline_contracts_and_adapters.md)及[临时存储](media_and_voice_pipeline_temporary_storage.md)。整个媒体模块的边界见[媒体与语音管线](../media_and_voice_pipeline.md)。

## 组件关系

```mermaid
flowchart LR
  Caller["调用方"] --> Pipe["pipeline.js 编排"]
  Pipe --> Contracts["contracts.js 校验与错误契约"]
  Pipe --> ASR["注入的 ASR 适配器"]
  Pipe --> TTS["注入的 TTS 适配器"]
  Pipe --> Store["可选临时存储 port"]
  Pipe --> Memory["可选 memory port"]
  Pipe --> Humanizer["可选 Humanizer"]
  Pipe --> Result["结构化结果与回退文本"]
```

`Humanizer` 与 memory port 均通过参数注入；管线本身不负责构造这些服务。有关回复文本处理，可参阅[回复规划与投递](../reply_planning_and_delivery.md)；长期记忆实现参阅[记忆存储、检索与隐私](../../memory_reflection_and_state_maintenance/memory_storage_retrieval_and_privacy.md)。

## 接口速查

| 接口 | 选项与默认值 | 成功结果 |
|---|---|---|
| `ingestAudio({ asr, input, store, memory, minConfidence, timeoutMs, retainInput, retentionMs })` | `minConfidence` 默认 `DEFAULT_MIN_CONFIDENCE`，`timeoutMs` 默认 `DEFAULT_ASR_TIMEOUT_MS`，`retainInput` 默认 `false`；`retentionMs` 原样传给输入存储的 `ttlMs` | `{ ok: true, transcript, metadata, memory }` |
| `renderVoice({ tts, text, humanizer, store, voice, format, timeoutMs, maxChars })` | `format` 默认 `'ogg'`，`timeoutMs` 默认 `DEFAULT_TTS_TIMEOUT_MS`，`maxChars` 默认 `MAX_TTS_CHARS`；`humanizer` 接受同步函数或带同步 `humanize` 方法的对象 | `{ ok: true, fallbackText, audioRef, mime, artifact }` |
| `readAttachmentMetadata(input)` | 同步接口；省略参数时按空对象处理 | `{ kind, mime, size, ref, supported, reason, capabilities, providerRequired }` |

`runWithTimeout` 仅限制适配器调用，不限制记忆写入或存储操作。它用 `Promise.race` 等待结果并在结束时清除定时器；超时发出的 `AbortSignal` 需要适配器主动响应，不能强制停止适配器。ASR 和 TTS 都将 `AbortError` 映射为 `TIMEOUT`。存储端口的 `put` 和 `delete` 是同步调用，`memory.remember` 则会被等待。

## 音频转写流程

```mermaid
sequenceDiagram
  participant C as 调用方
  participant P as ingestAudio
  participant V as 输入与转写校验
  participant S as 临时存储
  participant A as ASR 适配器
  participant M as memory port
  C->>P: 提交 input 与注入端口
  P->>V: validateAudioInput(input)
  alt 输入无效
    V-->>P: 校验错误
    P-->>C: ok=false，text-fallback
  else 输入有效
    opt 存储端口与音频字节均存在
      P->>S: put(audio-input)
      S-->>P: 临时 ref
    end
    P->>A: transcribe(audio, signal, timeoutMs)
    A-->>P: 原始转写
    P->>V: validateTranscript(raw)
    opt 暂存且 retainInput 不为 true
      P->>S: delete(ref)
    end
    opt 达到置信度门槛或 confirmed=true，且 memory port 可用
      P->>M: remember(转写文本与来源)
      M-->>P: 完成或失败
    end
    P-->>C: 转写、metadata、memory 状态
  end
```

执行顺序及可观察行为：

1. 先生成 `baseMetadata(input)`，再调用 `validateAudioInput`。无效输入返回 `ok: false`、空 `transcript`、结构化校验错误和不可重试的 `text-fallback`。
2. 缺少 `asr.transcribe` 时返回 `ADAPTER_MISSING`，同样采用不可重试的文字回退。
3. 若传入 `store` 且校验后的 `audio.bytes` 存在，则先以 `kind: 'audio-input'` 调用 `store.put`。无效 artifact 或异常会终止 ASR 调用，返回 `STORE_FAILED` 或 `STORE_FULL`。
4. ASR 调用由 `runWithTimeout` 包装；传入适配器的选项含 `signal` 和有效 `timeoutMs`。超时会 abort signal。无效转写归为 `INVALID_TRANSCRIPT`；适配器失败归为 `ASR_FAILED`。这些失败返回 `ask-repeat`，只有无效转写不可重试。
5. ASR 调用阶段通过 `finally` 清理暂存数据：`retainInput !== true` 时调用 `store.delete`，并把删除状态写入 `metadata.temporary`；清理失败记入 `cleanupError`，不改变转写结果。若设置 `retainInput: true`，记录保留且不调用删除。
6. 记忆资格为 `confidence >= clampConfidence(minConfidence)` 或输入 `confirmed === true`。不符合时不写入并标记 `low-confidence-needs-confirmation`；缺少 memory port 标记 `memory-port-missing`；写入异常被捕获并标记 `memory-write-failed`，不会使成功转写变成失败。

`timeoutMs` 必须是正整数，否则使用默认值；有效值上限受 `MAX_MEDIA_TIMEOUT_MS` 限制。置信度阈值仅接受 0 到 1 间有限数字，否则回落到 `DEFAULT_MIN_CONFIDENCE`。相关常量与输入/输出契约定义在 `packages/companion/src/media/contracts.js`。

## 语音生成流程

`renderVoice` 将输入字符串作为初始 `fallbackText`。若存在可调用的 humanizer 且文字非空，则尝试改写；异常、非字符串或空白结果不会覆盖原文。空文本、TTS 请求校验失败、缺少适配器、超时、合成失败、缺少音频引用或存储失败均返回 `ok: false`，并保留可用的 `fallbackText`。

TTS 适配器通过 `synthesize(request.value, { signal, timeoutMs })` 调用。`timeoutMs` 按与 ASR 相同的正整数及最大值规则裁剪；请求由 `validateTtsRequest` 使用 `maxChars` 校验。成功结果中的音频引用优先取非空 `output.audioRef`，否则使用 `output.ref`。MIME 优先取适配器值，再依据格式推导，最终退回 `application/octet-stream`。

当同时提供 `store` 和 `output.bytes` 时，字节必须为 `Buffer` 或 `ArrayBuffer` 视图，随后以 `kind: 'tts-audio'` 写入存储。该分支失败会返回错误，但保留已取得的 `audioRef`。若没有字节或没有存储端口，仍可返回适配器提供的引用，`artifact` 为 `null`。

## 附件元数据与边界

`readAttachmentMetadata` 不读取或解释附件内容。它先规范化 `kind` 和 MIME：显式 `image`、`file`、`audio` 优先；否则根据 `image/` 或 `audio/` MIME 前缀推断。尺寸优先采用非负整数 `size`，否则从 `Buffer`、`ArrayBuffer` 或视图计算；引用只接受去空白后非空且长度不超过 512 的字符串。

- 音频返回 `supported: false`、`reason: 'use-audio-pipeline'`，应交给 `ingestAudio` 路径。
- 图片和文件返回 `supported: false`、`reason: 'provider-required'`，并注明 `image-input` 或 `file-input` 能力及 `requiresUserDecision: 'U2'`。
- 其他类型返回 `unknown` 与 `unsupported-kind`。
- 所有分支均声明 `vision: false`、`contentParsing: false`。非对象输入返回统一的未知元数据结果。

## 错误与结果约定

| 操作 | 失败分类 | 结果特点 |
|---|---|---|
| 音频输入校验或缺少 ASR | 校验错误、`ADAPTER_MISSING` | `ok: false`，建议 `text-fallback`，不重试 |
| 输入暂存 | `STORE_FAILED` 或 `STORE_FULL` | 不启动 ASR，建议文字回退 |
| ASR 调用 | `TIMEOUT`、`INVALID_TRANSCRIPT`、`ASR_FAILED` | `ask-repeat`；无效转写不可重试 |
| 记忆写入 | 记忆状态中的失败原因 | 转写仍可 `ok: true`，不抛出记忆异常 |
| TTS 调用或输出检查 | `INVALID_INPUT`、`ADAPTER_MISSING`、`TIMEOUT`、`TTS_FAILED` | `ok: false`，保留文字回退 |
| TTS 输出存储 | `STORE_FAILED` 或 `STORE_FULL` | 保留 `fallbackText` 和已有 `audioRef` |

错误消息由管线归一化，不将适配器异常原文直接作为外部错误消息返回。`ingestAudio` 的 ASR 失败分支在 `finally` 中尽力清理暂存对象；存储失败时不会产生该临时对象。

## 改动影响与验证提示

修改输入/输出字段或错误码时，应同时检查 `packages/companion/src/media/contracts.js`、适配器实现和存储端口约定；修改保留策略需特别验证 `retainInput`、删除失败及 `metadata.temporary`。改动人性化或回退逻辑时，确认 TTS 失败仍返回文本。附件能力变化会影响上游对图片、文件是否可处理的判断，不应在本编排层悄然加入内容解析。

从仓库根目录运行 `node --test packages/companion/test/media-pipeline.test.mjs` 可验证本模块。该文件使用离线适配器和临时目录，覆盖 ASR 输入拒绝、超时、无效转写、低置信度确认、记忆写入失败、暂存清理及 TTS 失败时的文字回退。根目录 `package.json` 声明 Node.js `>=18`，且 `npm test` 和 `npm run verify` 均调用 `node scripts/verify.mjs`。
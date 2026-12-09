# 媒体与语音管线

`packages/companion/src/media/` 提供供应商无关的音频转写、语音渲染及文字回退，并为图片和文件返回元数据。模块不加载供应商 SDK、不直接发起网络请求，也不发送消息。离线适配器用于验证接口和失败分支，其输出不是可播放的语音。

## 架构与调用边界

```mermaid
flowchart LR
    C["调用方"] --> P["语音编排与附件元数据"]
    C --> Q["能力探测"]
    Q -->|检查方法和自述| A["注入的语音适配器"]
    P -->|校验输入与输出| V["媒体契约"]
    P -->|调用并传入取消信号| A
    P -->|可选写入和清理| S["临时媒体存储"]
    S -->|校验产物元数据| V
    P -->|可信或已确认的转写| M["注入的记忆接口"]
    P -->|结果或回退信息| C
```

| 源码 | 责任 |
| --- | --- |
| `packages/companion/src/media/pipeline.js` | `ingestAudio` 转写并决定是否调用记忆接口；`renderVoice` 渲染语音并保留文字；`readAttachmentMetadata` 不读取内容。 |
| `packages/companion/src/media/contracts.js` | 定义版本、格式、限制、运行时校验和结构化错误。 |
| `packages/companion/src/media/capabilities.js` | `probeMediaCapabilities` 根据注入对象的方法与自述报告可用性；不验证供应商连通性。 |
| `packages/companion/src/media/offline-stub.js` | 提供队列式转写和合成字节标记，可配置失败与延迟。 |
| `packages/companion/src/media/store.js` | `createMediaStore` 提供本地临时文件、进程内索引及元数据审计。 |

## 子模块详解

- [语音编排与附件元数据](media_and_voice_pipeline/media_and_voice_pipeline_orchestration.md)：转写和渲染的调用顺序、错误映射、清理与回退。
- [媒体契约与离线适配器](media_and_voice_pipeline/media_and_voice_pipeline_contracts_and_adapters.md)：输入输出校验、能力报告和离线失败模拟。
- [临时媒体存储](media_and_voice_pipeline/media_and_voice_pipeline_temporary_storage.md)：文件写入、保留期限、容量、删除与审计。

## 两条语音路径

```mermaid
flowchart TD
    I["音频输入"] --> V["校验元数据与可选字节长度"]
    V --> A["可选暂存后调用转写适配器"]
    A --> T["校验转写并清理未保留的输入"]
    T --> M{"达到置信度阈值或已确认？"}
    M -->|是| W["尝试写入记忆接口"]
    M -->|否| R["仅返回转写"]
    X["回复文字"] --> H["可选拟人化并校验文字"]
    H --> B["调用语音合成适配器"]
    B --> O["校验引用并按需暂存字节"]
    H -->|失败| F["保留回退文字"]
    B -->|失败| F
    O -->|失败| F
```

`pipeline.js` 的 `runWithTimeout` 只限制适配器调用：转写默认 15 秒，合成默认 20 秒，上限 60 秒。超时发出 `AbortSignal` 并结束等待，适配器仍须自行响应取消；计时不覆盖存储或记忆写入。图片与文件分别报告 `provider-required` 和 `requiresUserDecision: 'U2'`，不执行识图或内容解析。

## 与其他模块的关系

- 此处返回 `recovery` 或 `fallbackText`，不调度重试或发送。消息计划和 OneBot 送达见[回复规划与投递](reply_planning_and_delivery.md)。`renderVoice` 可接收同步拟人化函数或带 `humanize` 方法的对象，不直接依赖该模块。
- `ingestAudio` 只调用注入的 `memory.remember`，默认阈值为 `0.6`，`confirmed: true` 可使低置信度文本具备写入资格。写入失败单独记录在 `memory` 状态中，不撤销转写成功。持久化和隐私规则见[记忆存储、检索与隐私](../memory_reflection_and_state_maintenance/memory_storage_retrieval_and_privacy.md)。
- `packages/companion/package.json` 声明 Node.js `>=18` 和 ESM；其 `exports` 没有媒体子路径。仓库内示例和测试使用源码相对路径。包入口见[陪伴模块包与入口](../build_verification_and_runtime_bootstrap/companion_package_and_entry_points.md)。

## 修改与验证

改动契约时同时检查校验器、导出的模式、编排错误映射和存储限制，它们不是同一层校验。例如 `validateAudioInput` 支持 `ArrayBuffer` 视图和裸 `ArrayBuffer`，但 `renderVoice` 在暂存输出时只接受 `Buffer` 或视图。修改适配器接口时同步检查能力探测和离线替身；新增文件保留逻辑时检查成功、失败以及超时后的清理。

从仓库根目录运行定向离线测试：

```sh
node --test packages/companion/test/media-contracts.test.mjs packages/companion/test/media-pipeline.test.mjs
```

根 `package.json` 中的 `npm test` 和 `npm run verify` 均执行 `scripts/verify.mjs`；全仓验证见[构建、持续集成与文档检查](../build_verification_and_runtime_bootstrap/repository_build_ci_and_documentation.md)。

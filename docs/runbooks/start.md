# 运行手册 · 启动与诊断

目标：从零起一次，并且**知道起来了吗**。不需要懂代码。

## 最短路径（给最终用户）

`tools/安装.bat` → `tools/启动.bat`。这两步会装 Node、装依赖、起服务。详细图文在 `docs/快速开始-15分钟跑起来.md` 与 `docs/完整教程-从零搭一只小鲸鱼.md`。

## 命令行路径（给维护者）

```bash
npm run demo                 # 跑一遍陪伴库演示，不联网
node examples/flandre/cli.js # 本地文字入口，不依赖 QQ 连接器；对话会调用已配置模型
npm run phone:test           # 手机 MCP 自检（需要 ADB 环境）
npm run qzone:test           # QQ 空间 MCP 自检（需要令牌）
node examples/flandre/qq.js  # 起 QQ 机器人（读取本地真实配置）
node examples/flandre/server.js  # 起 Web 服务
```

顺序：先 `npm run verify`（离线全绿）→ 再起服务。**离线绿不代表渠道通**。

## 本地核心与窗口配置

产品目标见 [总纲](../flandre-product-charter.md)，本批是否已验收以 [实施账本](../maintenance/flandre-implementation-backlog.md) 为准。CLI 是可独立启动的本地入口，QQ 和 Web 是同一逻辑身份的窗口；不要求它们跨进程共享一个 JavaScript 实例。

共享配置放在已忽略的 `examples/flandre/core.config.local.json`。模型地址、模型名、凭据以及 `dataDir`、`rolePath`、`memoryLayoutVersion` 由三入口共用；`LLM_API_KEY`、`LLM_BASE_URL`、`LLM_MODEL` 可显式覆盖模型配置。空模型配置不会回退到已停用供应商。这里只说明配置契约，本轮不创建或修改真实配置。

同一用户在各窗口的账号不同，需要显式配置 `memoryIdentityBindings` 才能映射到共同记忆主体。例如下面仅展示合成身份，不包含凭据：

```json
{
  "memoryIdentityBindings": {
    "cli": { "local-user": "shared-person" },
    "qq": { "example-owner": "shared-person" },
    "web": { "web-user": "shared-person" }
  }
}
```

CLI 的源身份来自渠道 `userId`（默认 `local-user`），Web 的源身份是 `web-user`，QQ 使用已获准的原渠道账号。绑定不新增 QQ owner、不改变投递对象、不合并窗口近期历史；无绑定保留原身份隔离。既有数据不会自动迁移到新主体，真实历史迁移须另外授权和验证。

深浅睡眠、维护处理器与唤醒决策的接线支持注入 provider。实际入口没有配置 `decideWake` 时，首次唤醒默认等待；这不是已经接好真实模型的自主性。内部清洗需要明确的数据输入 provider，缺失时记阻塞；不会自行扫描真实数据或训练 LoRA。当前离线证据及未验证边界见实施账本，不能用一次启动代替真实模型/QQ 验收。

## 起来了吗

| 看什么 | 正常 | 异常含义 |
|---|---|---|
| 进程是否在 | 服务不退出 | 立刻退出 = 配置缺失，先看日志第一行 |
| 配置是否被读到 | 日志里出现真实配置文件名（不打印其内容） | 没读到 = 走的是示例默认值，行为会不符合预期 |
| QQ 侧 | 能收到一条自己的测试消息并有回执 | 收到但没回 = 唤醒判定或模型侧；回了但没发 = 投递侧 |
| Web 侧 | 页面能连上状态接口 | 连不上 = 端口或 presence 状态文件 |

## 诊断顺序（别跳步）

1. `npm run verify` —— 区分"代码/环境坏了"和"接线坏了"。
2. `npm run check` 的警告区 —— 有没有本机路径/账号混进配置。
3. 日志里找请求关联标识与投递终态 —— 区分"生成成功"和"已送达"。
4. 仍然不通，用离线验收矩阵定位：`node scripts/acceptance/run.mjs --list` 看有哪些场景，再 `--offline --scenario=<ID>` 单独跑；注意 not-covered 也会非零退出。

## 硬规则

- 真实配置只在 `examples/flandre/*.config.local.json`，永不复述其内容。
- 端口、令牌、QQ 号不外泄到文档、提交、截图。
- 起不来时**不要把示例默认值改成"看起来能跑"的值**再继续，先判断是环境问题还是代码问题。

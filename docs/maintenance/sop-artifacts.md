# 走 LoopForge SOP 时要交回的产物

产物写在 **run 根**（不是仓库子目录）；仓库 checkout 在 run 根下的一个一级子目录里。这个布局和 `ai-companion-*.sop.json` 的 `executionScope=repositories` 约定一致：`git` 命令在仓库子目录跑，汇总写回 run 根。

## 四个产物文件

| 文件 | 内容 | 谁看 |
|---|---|---|
| `baseline/*` 或 `change/*` | 目标、改动文件清单、触碰到哪几条基线（B1..B11） | 审查者 |
| `commands.json` | 每条命令 + 退出码 + 关键输出摘要（不含密钥、不含真实内容） | 审查者 + 下次接手 |
| `unverified.md` | 这次明说没验证的东西：真实模型、真实渠道、恢复指标、依赖重建 | 用户决策 |
| `review.md` | 独立审查意见：契约是否被改、期望值是否被顺手放松 | 用户 |

## `commands.json` 最小形状

```json
{
  "verify": { "command": "npm run verify", "exitCode": 0, "note": "测试条目数与结构检查计数" },
  "check": { "command": "npm run check", "exitCode": 0, "warnings": 18 },
  "drill": { "command": "node scripts/drill-memory-restore.mjs", "exitCode": 0 }
}
```

## 三条纪律

1. **结构 ≠ 行为 ≠ 真实验收**：三类别混写等于骗人。
2. 期望值被改动（测试断言、快照、阈值）必须单列一行说明理由；"改到绿"不算通过。
3. 平台停机时，同样的命令必须能在本地跑完——产物是证据，不是依赖。

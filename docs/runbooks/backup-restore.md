# 运行手册 · 备份、迁移与恢复

**代码回滚 ≠ 数据恢复。** 本页的顺序是先备份、再迁移、最后才是恢复，并且恢复必须演练过一次。

## 数据在哪

| 版本 | 文件 | 说明 |
|---|---|---|
| v1 | `data/people.json`、`data/turns.jsonl` | 旧布局；只读的一层门面 |
| v2 | `records.jsonl`、`tombstones.jsonl`、`index.json`、`manifest.json`、`backup/` | 现布局；删除靠 tombstone |

`data/` 与 `examples/flandre/*.config.local.json` 都被 git 忽略，**不进仓库、不进 CI、不进报告**。

## 备份

1. 停服务（避免写入过程中拷贝）。
2. 整目录复制 `data/` 到仓库外位置，并在目录名里写日期。
3. 记录：文件大小、行数、`sha256`（只留哈希，不留内容）。
4. 备份同样受保护：它含有删除前的历史事实，按用户的保留期要求管理，不要"备份了就一直留着"。

## 迁移（v1 → v2）

```bash
node -e "import('./packages/companion/src/memory/migrate.js').then(m=>console.log(m.inventoryMemory({sourceDir:'data'})))"
```

`inventoryMemory` 只盘点、不写。确认无误后再调 `migrateMemory({ sourceDir, outputDir })`：它会在写 v2 之前把 v1 快照放进 `backup/`，并在 `manifest.json` 里记源文件哈希。二次运行必须零变更（幂等）。

## 恢复（唯一被验证过的顺序）

```bash
node scripts/drill-memory-restore.mjs      # 先演练：合成数据，退出码 0 才算这套流程可复用
```

真实恢复的顺序是：

1. 用 `backup/` 里的 `people.json.bak-*` / `turns.jsonl.bak-*` 以原文件名放回一个**临时目录**，迁移到新的 v2 目录。
2. **把删除后产生的 `tombstones.jsonl` 重放到恢复后的目录**（追加即可，tombstone 优先于 records）。
3. 读一次，确认：已删除的事实不再 active，其余事实仍在。
4. 通过后再替换线上目录；替换前保留旧目录。

演练脚本已对上面四步逐条断言，其中包含两个反例：
- **只回滚备份** → 已删除事实复活（这是快照的必然结果，不能当恢复方案）；
- **只改 `memoryLayoutVersion` 回 1** → 丢掉 v2 新写入，且可能让删除失效。**不要这么做**。

## 恢复指标由谁定

`RPO` / `RTO` / 备份里保留多久已删除事实，是**产品决策**，本文档不预设数字。在用户给出前：只保证流程可跑、语义可验证，不承诺"零丢失"。

## 出问题时的止血顺序

1. 停写（停服务），保住现场。
2. 拷走当前目录（哪怕它是坏的）。
3. 用演练脚本在临时目录重现语义，确认是哪一步坏了。
4. 只有演练通过才动线上数据。

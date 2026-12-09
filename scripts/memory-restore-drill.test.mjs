/**
 * 把记忆恢复演练纳入统一门禁：演练只在临时目录跑合成数据，不触碰真实 data/。
 * 详细步骤见 scripts/drill-memory-restore.mjs（可直接 node 运行看逐步报告）。
 */
import test from 'node:test';
import assert from 'node:assert/strict';

import { runDrill } from './drill-memory-restore.mjs';

test('记忆恢复演练：备份、幂等、fail-closed、恢复后重放 tombstone', () => {
  const result = runDrill();
  const failed = result.checks.filter((item) => !item.ok);
  assert.deepEqual(failed, [], '演练存在失败项：' + JSON.stringify(failed));
  assert.ok(result.counts.initialActiveRecords > 0, '合成数据应产生记录');
  assert.ok(result.counts.tombstonesReplayed > 0, '应记录到至少一条 tombstone');
  // 明确断言演练覆盖了两个关键语义
  const ids = result.checks.map((item) => item.id);
  for (const required of ['migrate-idempotent', 'corruption-fails-closed', 'naive-restore-resurrects-deleted', 'restore-then-replay-deletes-again']) {
    assert.ok(ids.includes(required), '缺少关键检查：' + required);
  }
});

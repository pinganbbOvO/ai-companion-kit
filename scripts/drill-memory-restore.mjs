/**
 * 记忆恢复演练（合成数据，绝不碰真实 data/）
 * ─────────────────────────────────────────────────────────────
 * 目的：用**现有代码路径**证明"代码回滚"和"数据恢复"不是一回事。
 *
 * 演练顺序：
 *   1. 造一份合成 v1 记忆 → migrateMemory 迁到 v2（会写 backup/）
 *   2. 二次迁移必须是零变更（幂等）
 *   3. 在 v2 上删除一条事实（tombstone）→ 读出来状态是 deleted
 *   4. 模拟故障：破坏 records.jsonl → 读必须 fail-closed（corrupt + fallback v1）
 *   5. **天真恢复**：只把 backup/ 里的 v1 快照迁回来 → 已删除的事实会复活（这就是限制）
 *   6. **正确恢复**：恢复后再重放运行时的 tombstones.jsonl → 删除语义恢复
 *   7. v1 源文件全程哈希不变
 *
 * 用法：node scripts/drill-memory-restore.mjs [--json]
 * 退出码：0 = 全部检查通过；1 = 有检查失败（失败项如实打印）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';

import { migrateMemory } from '../packages/companion/src/memory/migrate.js';
import { MemoryStore } from '../packages/companion/src/memory/store.js';

const FIXED_NOW = Date.UTC(2030, 0, 1);
const T1 = 1700000000000;

const sha256 = (file) => createHash('sha256').update(fs.readFileSync(file)).digest('hex');

const SYNTHETIC_PEOPLE = {
  u1: {
    traits: ['常熬夜'],
    facts: ['养了一只猫', '在做一个陪伴项目'],
    topics: ['猫 → 嗯，我喜欢猫'],
    pending: [],
    lastSeenAt: '2030-01-01T00:00:00.000Z',
  },
};

const SYNTHETIC_TURNS = [
  { t: T1, userId: 'u1', text: '在吗', reply: '在的。' },
  { t: T1 + 1000, userId: 'u1', text: '今天好累', reply: '那就早点睡。' },
];

/** 读 tombstones 文件里的非空行。 */
function readLines(file) {
  if (!fs.existsSync(file)) return [];
  return fs.readFileSync(file, 'utf8').split(/\r?\n/).filter((line) => line.trim());
}

/** 快照里是否存在"仍然 active 的猫事实"。 */
function hasActiveCat(snapshot) {
  return [...snapshot.byId.values()].some(
    (record) => JSON.stringify(record).includes('养了一只猫') && record?.correction?.status !== 'deleted',
  );
}

/**
 * 跑一次完整演练。
 * @returns {{ok:boolean, checks:Array<{id:string,ok:boolean,detail:string}>, notes:string[], counts:object}}
 */
export function runDrill() {
  const checks = [];
  const notes = [];
  const check = (id, ok, detail) => {
    checks.push({ id, ok: Boolean(ok), detail: String(detail) });
    return ok;
  };

  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ack-restore-drill-'));
  try {
    // ── 1. 合成 v1 + 首次迁移 ───────────────────────────────
    const v1Dir = path.join(root, 'v1');
    const v2Dir = path.join(root, 'v2');
    fs.mkdirSync(v1Dir, { recursive: true });
    fs.writeFileSync(path.join(v1Dir, 'people.json'), JSON.stringify(SYNTHETIC_PEOPLE, null, 2), 'utf8');
    fs.writeFileSync(
      path.join(v1Dir, 'turns.jsonl'),
      SYNTHETIC_TURNS.map((row) => JSON.stringify(row)).join('\n') + '\n',
      'utf8',
    );
    const v1HashBefore = {
      people: sha256(path.join(v1Dir, 'people.json')),
      turns: sha256(path.join(v1Dir, 'turns.jsonl')),
    };

    const first = migrateMemory({ sourceDir: v1Dir, outputDir: v2Dir, now: FIXED_NOW });
    check('migrate-first-ok', first.ok === true, 'ok=' + first.ok + ' degraded=' + (first.degraded ? first.degraded.reason : 'none'));

    const backupDir = path.join(v2Dir, 'backup');
    const backupFiles = fs.existsSync(backupDir) ? fs.readdirSync(backupDir) : [];
    check(
      'migrate-backup-written',
      backupFiles.some((name) => name.startsWith('people.json.bak-')) && backupFiles.some((name) => name.startsWith('turns.jsonl.bak-')),
      backupFiles.join(', '),
    );

    const store = new MemoryStore({ dir: v2Dir });
    const initial = store.read();
    check('store-ready', initial.ok === true && initial.state === 'ready', 'state=' + initial.state + ' records=' + initial.records.length);
    const initialActive = [...initial.byId.values()].filter((record) => record?.correction?.status !== 'deleted');
    check('records-present', initialActive.length > 0, initialActive.length + ' 条 active');

    // ── 2. 幂等：再迁一次必须零变更 ───────────────────────────
    const second = migrateMemory({ sourceDir: v1Dir, outputDir: v2Dir, now: FIXED_NOW });
    check(
      'migrate-idempotent',
      second.ok === true && second.changes && second.changes.changed === false && second.changes.writtenFiles.length === 0,
      'changed=' + second.changes?.changed + ' written=' + JSON.stringify(second.changes?.writtenFiles ?? []),
    );

    // ── 3. 删除一条事实 ────────────────────────────────────
    const target = [...initial.byId.values()].find((record) => JSON.stringify(record).includes('养了一只猫'));
    check('target-fact-found', Boolean(target), target ? 'id=' + target.id.slice(0, 12) + '…' : '未找到包含"养了一只猫"的记录');
    if (target) {
      store.appendTombstone({ id: target.id, at: '2030-01-02T00:00:00.000Z', by: 'user', reason: 'user-deleted' });
    }
    const afterDelete = store.read();
    const deletedStatus = target ? afterDelete.byId.get(target.id)?.correction?.status : null;
    check('delete-visible', deletedStatus === 'deleted', 'status=' + deletedStatus);

    // ── 4. 模拟故障：破坏 records.jsonl ──────────────────────
    const recordsFile = path.join(v2Dir, 'records.jsonl');
    const goodRecords = fs.readFileSync(recordsFile, 'utf8');
    fs.writeFileSync(recordsFile, goodRecords + '{ this is not json\n', 'utf8');
    const corrupted = store.read();
    check(
      'corruption-fails-closed',
      corrupted.state === 'corrupt' && corrupted.degraded?.fallback === 'v1',
      'ok=' + corrupted.ok + ' state=' + corrupted.state + ' fallback=' + (corrupted.degraded?.fallback ?? 'none'),
    );
    fs.writeFileSync(recordsFile, goodRecords, 'utf8');

    // ── 5. 天真恢复：只从 backup 迁回 ────────────────────────
    const naiveSource = path.join(root, 'restore-src');
    fs.mkdirSync(naiveSource, { recursive: true });
    const peopleBackup = backupFiles.find((name) => name.startsWith('people.json.bak-'));
    const turnsBackup = backupFiles.find((name) => name.startsWith('turns.jsonl.bak-'));
    check('backup-usable-as-source', Boolean(peopleBackup) && Boolean(turnsBackup), '备份文件名可定位');
    if (peopleBackup && turnsBackup) {
      fs.copyFileSync(path.join(backupDir, peopleBackup), path.join(naiveSource, 'people.json'));
      fs.copyFileSync(path.join(backupDir, turnsBackup), path.join(naiveSource, 'turns.jsonl'));
    }
    const naiveOut = path.join(root, 'naive-restored');
    const naive = migrateMemory({ sourceDir: naiveSource, outputDir: naiveOut, now: FIXED_NOW });
    const naiveRead = new MemoryStore({ dir: naiveOut }).read();
    check('naive-restore-succeeds', naive.ok === true, 'ok=' + naive.ok);
    check('naive-restore-resurrects-deleted', hasActiveCat(naiveRead) === true, '备份迁回后猫事实又变成 active');
    notes.push('天真恢复会复活已删除事实——备份里本来就有删除前的快照。单独回滚备份不能作为恢复方案。');

    // ── 6. 正确恢复：恢复 + 重放 tombstone ───────────────────
    const runtimeTombstones = readLines(path.join(v2Dir, 'tombstones.jsonl'));
    check('tombstone-recorded', runtimeTombstones.length > 0, runtimeTombstones.length + ' 条 tombstone');
    const restoredTombstones = readLines(path.join(naiveOut, 'tombstones.jsonl'));
    fs.writeFileSync(
      path.join(naiveOut, 'tombstones.jsonl'),
      [...restoredTombstones, ...runtimeTombstones].join('\n') + '\n',
      'utf8',
    );
    const correctRead = new MemoryStore({ dir: naiveOut }).read();
    check('restore-then-replay-deletes-again', hasActiveCat(correctRead) === false, '重放 tombstone 后猫事实不再 active');
    check('restore-keeps-other-facts', [...correctRead.byId.values()].some((record) => JSON.stringify(record).includes('在做一个陪伴项目')), '未删除的事实仍在');

    // ── 7. v1 源文件全程未被改写 ────────────────────────────
    const v1HashAfter = {
      people: sha256(path.join(v1Dir, 'people.json')),
      turns: sha256(path.join(v1Dir, 'turns.jsonl')),
    };
    check('v1-source-untouched', v1HashBefore.people === v1HashAfter.people && v1HashBefore.turns === v1HashAfter.turns, 'SHA-256 前后一致');

    return {
      ok: checks.every((item) => item.ok),
      checks,
      notes,
      counts: {
        initialActiveRecords: initialActive.length,
        naiveRestoredRecords: naiveRead.records.length,
        tombstonesReplayed: runtimeTombstones.length,
      },
    };
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
}

const invokedDirectly = process.argv[1] && path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url));
if (invokedDirectly) {
  const result = runDrill();
  if (process.argv.includes('--json')) {
    console.log(JSON.stringify(result, null, 2));
  } else {
    console.log('记忆恢复演练（合成数据，仅临时目录）');
    for (const item of result.checks) console.log('  ' + (item.ok ? '✅' : '❌') + ' ' + item.id + ' — ' + item.detail);
    for (const note of result.notes) console.log('  ℹ️  ' + note);
    console.log('\n  ' + (result.ok ? '✅ 演练通过' : '❌ 演练失败'));
  }
  process.exitCode = result.ok ? 0 : 1;
}

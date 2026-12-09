/**
 * 记忆账本 · 按「人」存，而不是按「会话」存
 * ─────────────────────────────────────────────────────────────
 * 大多数聊天机器人把记忆按会话存：私聊一份、群聊一份、不同群各一份。
 * 结果就是同一个人换了地方，AI 就"不认识"他了。
 *
 * 这里换一种做法：**所有记忆都挂在人身上**（用 QQ 号当 key）。
 * 不管他出现在私聊、群 A 还是群 B，读写的都是同一本账。
 *
 * 账本里存什么：
 *   traits        你了解他的性格/习惯     "常熬夜" "嘴上嫌我笨其实一直给我加功能"
 *   facts         他告诉过你的事实         "他的 QQ 是 123456"
 *   topics        你们聊过的话题（滚动）   "凌晨他说通了"
 *   pending       他心里还没说出口的事
 *   interactions  互动过多少次
 *   firstSeenAt / lastSeenAt
 *
 * 另外还有一个「共享对话流」：把各个场合的真实一来一回按时间排成一条线。
 * 唤醒时把最近 N 条喂给模型，它就知道"刚才在别处发生了什么"。
 *
 * ── v2 布局（显式 opt-in）────────────────────────────────────
 * 默认 `new Memory({ dir })` 仍是原来的 people.json + turns.jsonl，行为不变。
 * `new Memory({ dir, layoutVersion: 2 })` 改读 `<dir>/memory/`：
 *
 *   records.jsonl      append-only MemoryRecord；同 id 后写版本生效
 *   tombstones.jsonl   删除事实；优先于 records
 *   index.json         可重建缓存
 *   manifest.json      迁移清单（迁移工具写，本类只当审计文件）
 *
 * v2 模式下：
 *   - 公开方法签名/返回形状保持 v1（person / remember / forget / forgetMatching /
 *     replace / touch / logTurn / recentTurns / recentHistory / renderPerson /
 *     renderRecent / dump）。
 *   - 写入只追加 v2 记录，不修改 legacy people.json / turns.jsonl。
 *   - 删除/纠正写 tombstone + 新版本行；读取永远不返回 deleted / quarantined /
 *     superseded 记录。
 *   - 存储缺失/损坏时 status() 显式报告 degraded；读返回空、写抛
 *     MemoryStoreError，绝不把空记忆伪装成成功。
 *   - legacy people.json 只作为 name / interactions 的只读兼容元数据，不读它的
 *     traits/facts/topics/pending，避免把已删除/已隔离的旧条目复活。
 *
 * 新增 v2 专用方法（v1 实例上不会产生写入）：
 *   status()                 存储健康与计数
 *   listRecords(opts)        读取原始 MemoryRecord（含状态，供检索适配器）
 *   delete(recordId, opts)   按 id 删除并写 tombstone
 *   correct(recordId, opts)  按 id 纠正：旧记录 superseded，新记录 active
 */
import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';

import { MemoryStore, MemoryStoreError } from './memory/store.js';
import {
  classifyMemoryWrite,
  scanSecrets,
  REDACTION_MARKER,
} from './memory/privacy-rules.js';

/** 祈使注入隔离策略名（写进 record.quarantine.policy，只记策略与规则名，不记正文） */
const IMPERATIVE_QUARANTINE_POLICY = 'imperative-v1';
/** 对话流秘密脱敏策略名（写进 record.redactions.policy） */
const SECRET_REDACTION_POLICY = 'secret-redaction-v1';

const ENTRY_MAX_LENGTH = 160;

/** 单数类别（动作语法用）和复数字段名（账本用）都接受。 */
const FIELD_BY_KIND = Object.freeze({
  trait: 'traits',
  fact: 'facts',
  topic: 'topics',
  pending: 'pending',
  traits: 'traits',
  facts: 'facts',
  topics: 'topics',
});

const V2_LEDGER_KINDS = Object.freeze(['trait', 'fact', 'topic', 'pending']);

/** kind → 契约 layer（§3 / §5.1）。 */
const V2_LAYER_BY_KIND = Object.freeze({
  trait: 'user_fact',
  fact: 'user_fact',
  pending: 'user_fact',
  topic: 'shared_experience',
  turn: 'shared_experience',
  interaction: 'relationship',
});

/** kind → 契约 stability。 */
const V2_STABILITY_BY_KIND = Object.freeze({
  trait: 'stable',
  fact: 'stable',
  pending: 'volatile',
  topic: 'volatile',
  turn: 'volatile',
  interaction: 'volatile',
});

/** §4.2 的 source → 默认 confidence；显式 confidence 仍可覆盖。 */
const V2_CONFIDENCE_BY_SOURCE = Object.freeze({
  user_message: 0.85,
  host_verified: 0.95,
  model_claim: 0.45,
  derived: 0.4,
  migration: 0.3,
});

const V2_SCOPE_BY_WHERE = Object.freeze({
  private: 'private',
  group: 'group',
  web: 'flandre-web',
  cli: 'cli',
});

/** 与 remember 一致的归一化：折叠空白、去首尾、限长。 */
function normalizeEntry(value) {
  return String(value || '').replace(/\s+/g, ' ').trim().slice(0, ENTRY_MAX_LENGTH);
}

/** 查询目标不截断：比账本条目更长的目标不应误匹配到被截断的前缀。 */
function normalizeTarget(value) {
  return String(value || '').replace(/\s+/g, ' ').trim();
}

function fieldForKind(kind) {
  const field = FIELD_BY_KIND[String(kind || '').trim().toLowerCase()];
  if (!field) throw new TypeError('未知的记忆类别：' + String(kind));
  return field;
}

function scopeForWhere(where) {
  const value = String(where ?? '').trim();
  if (!value) return null;
  for (const [scope, prefix] of Object.entries(V2_SCOPE_BY_WHERE)) {
    if (value === prefix || value.startsWith(prefix + ':')) return scope;
  }
  return null;
}

function whereForScope(scope) {
  return scope === 'web' ? 'flandre-web' : String(scope || '');
}

function isoFrom(value, fallbackMs) {
  const raw = value instanceof Date ? value.getTime() : value;
  const ms = typeof raw === 'number' ? raw : Date.parse(String(raw ?? ''));
  const base = Number.isFinite(ms) && ms > 0 ? ms : fallbackMs;
  try {
    return new Date(base).toISOString();
  } catch {
    return new Date().toISOString();
  }
}

function emptyCorrection() {
  return { status: 'active', supersedes: null, correctedBy: null, tombstone: null };
}

function emptyPrivacy() {
  return { level: 'normal', pii: false, redacted: false, retainUntil: null };
}

function zeroScore() {
  return { total: 0, relevance: 0, recency: 0, components: { relevance: 0, recency: 0 } };
}

function cloneRecord(record) {
  const provenance = record?.provenance && typeof record.provenance === 'object'
    ? {
      ...record.provenance,
      refs: Array.isArray(record.provenance.refs)
        ? record.provenance.refs.map((ref) => (ref && typeof ref === 'object' ? { ...ref } : ref))
        : record.provenance.refs,
    }
    : record?.provenance;
  const correction = record?.correction && typeof record.correction === 'object'
    ? {
      ...record.correction,
      tombstone: record.correction.tombstone && typeof record.correction.tombstone === 'object'
        ? { ...record.correction.tombstone }
        : record.correction.tombstone,
    }
    : record?.correction;
  const privacy = record?.privacy && typeof record.privacy === 'object' ? { ...record.privacy } : record?.privacy;
  const score = record?.score && typeof record.score === 'object'
    ? { ...record.score, components: record.score.components && typeof record.score.components === 'object' ? { ...record.score.components } : record.score.components }
    : zeroScore();
  const out = { ...record, provenance, correction, privacy, score };
  if (record?.quarantine && typeof record.quarantine === 'object') {
    out.quarantine = {
      ...record.quarantine,
      rules: Array.isArray(record.quarantine.rules) ? [...record.quarantine.rules] : record.quarantine.rules,
    };
  }
  return out;
}

export class Memory {
  /**
   * @param {object} opts
   * @param {string} opts.dir            数据目录
   * @param {number} [opts.maxTopics]    每人最多留多少条话题
   * @param {number} [opts.maxTurns]     共享对话流最多留多少条
   * @param {number} [opts.layoutVersion] 1（默认，legacy）| 2（<dir>/memory/ v2 存储）
   * @param {() => number} [opts.now]    时钟注入（v2 写入时间；默认 Date.now）
   */
  constructor({ dir, maxTopics = 20, maxTurns = 400, layoutVersion = 1, now } = {}) {
    this.dir = dir;
    this.layoutVersion = Number(layoutVersion) === 2 ? 2 : 1;
    this.maxTopics = maxTopics;
    this.maxTurns = maxTurns;
    this.now = typeof now === 'function' ? now : () => Date.now();
    // M-7：写入侧隐私计数。只记次数，不记正文；v1 status 形状保持不变，
    // v2 status() 额外暴露这份计数（新增字段，不改既有字段）。
    this.privacyStats = { rejectedSecrets: 0, rejectedImperative: 0, redactedTurns: 0 };

    if (this.layoutVersion === 2) {
      this.peopleFile = path.join(dir, 'people.json');
      this.turnsFile = path.join(dir, 'turns.jsonl');
      this.store = new MemoryStore({ dir: path.join(dir, 'memory') });
      this.storeState = null;
      this.degraded = null;
      this.#refreshV2();
    } else {
      this.peopleFile = path.join(dir, 'people.json');
      this.turnsFile = path.join(dir, 'turns.jsonl');
      this.store = null;
      this.storeState = null;
      this.degraded = null;
    }
    fs.mkdirSync(dir, { recursive: true });
  }

  // ── v2 存储健康 / 显式降级 ──────────────────────────────────
  /** 存储健康快照；v1 恒为 ok。 */
  status() {
    if (this.layoutVersion !== 2) {
      return { layoutVersion: 1, ok: true, state: 'legacy', degraded: null, counts: null };
    }
    const snapshot = this.#refreshV2();
    return {
      layoutVersion: 2,
      ok: snapshot.ok,
      state: snapshot.state,
      degraded: snapshot.degraded,
      counts: snapshot.counts,
      // M-7 可观测性：只记次数与规则名，不含任何正文（v1 status 不新增字段）。
      privacy: { ...this.privacyStats },
      files: {
        dir: this.store.dir,
        records: this.store.recordsFile,
        tombstones: this.store.tombstonesFile,
        index: this.store.indexFile,
        manifest: this.store.manifestFile,
      },
    };
  }

  #refreshV2() {
    if (!this.store) {
      const snapshot = {
        ok: false,
        state: 'missing',
        degraded: { reason: 'store-missing', fallback: 'v1' },
        records: [],
        byId: new Map(),
        tombstones: [],
        tombstoneIds: new Set(),
        firstSeq: new Map(),
        lastSeq: new Map(),
        counts: null,
        checksum: null,
        diagnostics: [],
      };
      this.storeState = snapshot;
      this.degraded = snapshot.degraded;
      return snapshot;
    }
    let snapshot;
    try {
      snapshot = this.store.read();
    } catch {
      snapshot = {
        ok: false,
        state: 'unreadable',
        degraded: { reason: 'store-unreadable', fallback: 'v1' },
        records: [],
        byId: new Map(),
        tombstones: [],
        tombstoneIds: new Set(),
        firstSeq: new Map(),
        lastSeq: new Map(),
        counts: null,
        checksum: null,
        diagnostics: [],
      };
    }
    this.storeState = snapshot;
    this.degraded = snapshot.ok ? null : snapshot.degraded;
    return snapshot;
  }

  #requireV2() {
    return this.#requireSnapshot(this.#refreshV2());
  }

  #requireSnapshot(snapshot) {
    if (!snapshot || !snapshot.ok) {
      const state = snapshot?.state || 'unavailable';
      throw new MemoryStoreError(
        'v2 记忆存储不可用：' + state,
        snapshot?.degraded?.reason || 'store-unavailable',
      );
    }
    return snapshot;
  }

  /**
   * M-7：称呼（name / who）也是会落盘的正文。命中秘密就不存，回退到 id / 占位符；
   * 只记一次计数，不记正文。非字符串按旧行为返回空串。
   */
  #safeName(value) {
    if (typeof value !== 'string' || !value.trim()) return '';
    const name = value.trim().slice(0, 40);
    if (scanSecrets(name).length) {
      this.privacyStats.rejectedSecrets += 1;
      return '';
    }
    return name;
  }

  #v2Renderable(record) {
    return Boolean(record)
      && record.correction?.status === 'active'
      && record.privacy?.redacted !== true
      && record.privacy?.level !== 'restricted'
      && typeof record.text === 'string'
      && record.text.trim() !== '';
  }

  /** 纠正后的新记录沿用被替代记录的原始位置（§4.5「位置稳定」）。 */
  #v2OrderOf(record, snapshot, seen = new Set()) {
    if (!record) return 0;
    const id = String(record.id || '');
    if (seen.has(id)) return snapshot.firstSeq.get(id) || 0;
    seen.add(id);
    const supersedes = record.correction?.supersedes;
    if (supersedes && snapshot.byId.has(String(supersedes))) {
      return this.#v2OrderOf(snapshot.byId.get(String(supersedes)), snapshot, seen);
    }
    return snapshot.firstSeq.get(id) || 0;
  }

  #v2SortRecords(records, snapshot) {
    return records.slice().sort((a, b) => {
      const order = this.#v2OrderOf(a, snapshot) - this.#v2OrderOf(b, snapshot);
      if (order !== 0) return order;
      return (snapshot.lastSeq.get(a.id) || 0) - (snapshot.lastSeq.get(b.id) || 0);
    });
  }

  #v2LegacyMeta(id) {
    try {
      const all = JSON.parse(fs.readFileSync(this.peopleFile, 'utf8'));
      return all && typeof all === 'object' ? all[String(id)] : null;
    } catch {
      return null;
    }
  }

  #v2SubjectName(id, snapshot) {
    let best = '';
    let bestSeq = -1;
    for (const record of snapshot.records) {
      if (record.subjectId === null || record.subjectId === undefined) continue;
      if (String(record.subjectId) !== String(id)) continue;
      if (record.correction?.status !== 'active') continue;
      if (typeof record.subjectName !== 'string' || !record.subjectName.trim()) continue;
      const seq = snapshot.lastSeq.get(record.id) || 0;
      if (seq >= bestSeq) {
        best = record.subjectName.trim().slice(0, 40);
        bestSeq = seq;
      }
    }
    if (best) return best;
    const meta = this.#v2LegacyMeta(id);
    if (meta && typeof meta.name === 'string' && meta.name.trim()) {
      // legacy people.json 的 name 只是兼容元数据；命中秘密也不回显（M-7）。
      const legacyName = meta.name.trim().slice(0, 40);
      return scanSecrets(legacyName).length ? '' : legacyName;
    }
    return '';
  }

  #v2LedgerRecords(snapshot, id, kind) {
    const key = String(id);
    const records = snapshot.records.filter((record) => (
      record.subjectId !== null
      && record.subjectId !== undefined
      && String(record.subjectId) === key
      && record.kind === kind
      && this.#v2Renderable(record)
    ));
    const byText = new Map();
    for (const record of records) {
      const text = String(record.text);
      const prior = byText.get(text);
      if (!prior || (snapshot.lastSeq.get(record.id) || 0) >= (snapshot.lastSeq.get(prior.id) || 0)) {
        byText.set(text, record);
      }
    }
    return this.#v2SortRecords([...byText.values()], snapshot);
  }

  #v2Person(id, { name } = {}) {
    const snapshot = this.#refreshV2();
    if (!snapshot.ok) return null;
    const key = String(id);
    const records = snapshot.records.filter((record) => (
      record.subjectId !== null && record.subjectId !== undefined && String(record.subjectId) === key
    ));
    const legacy = this.#v2LegacyMeta(key);
    const derivedName = this.#v2SubjectName(key, snapshot);
    // M-7：调用方传进来的称呼同样先过秘密扫描；命中则忽略，回退到已存称呼/id。
    const requestedName = this.#safeName(name);
    const person = {
      name: requestedName || derivedName || key,
      traits: [],
      facts: [],
      topics: [],
      pending: [],
      interactions: 0,
      firstSeenAt: this.now(),
      lastSeenAt: this.now(),
    };
    for (const kind of V2_LEDGER_KINDS) {
      person[FIELD_BY_KIND[kind]] = this.#v2LedgerRecords(snapshot, key, kind).map((record) => record.text);
    }

    const legacyBase = Number.isFinite(Number(legacy?.interactions)) ? Math.max(0, Math.trunc(Number(legacy.interactions))) : 0;
    const touchCount = records.filter((record) => (
      record.kind === 'interaction'
      && record.correction?.status === 'active'
      && record.countsAsInteraction !== false
    )).length;
    person.interactions = legacyBase + touchCount;

    const times = records
      .filter((record) => record.correction?.status === 'active')
      .map((record) => Date.parse(record.observedAt))
      .filter((ms) => Number.isFinite(ms) && ms > 0);
    if (times.length) {
      person.firstSeenAt = Math.min(...times);
      person.lastSeenAt = Math.max(...times);
    } else {
      if (Number.isFinite(Number(legacy?.firstSeenAt)) && Number(legacy.firstSeenAt) > 0) person.firstSeenAt = Number(legacy.firstSeenAt);
      if (Number.isFinite(Number(legacy?.lastSeenAt)) && Number(legacy.lastSeenAt) > 0) person.lastSeenAt = Number(legacy.lastSeenAt);
    }

    if (requestedName && requestedName !== derivedName) {
      this.#v2AppendName(key, requestedName);
      person.name = requestedName;
    }
    return person;
  }

  #v2Source(opts) {
    const source = String(opts?.source || 'model_claim').trim();
    return Object.hasOwn(V2_CONFIDENCE_BY_SOURCE, source) ? source : 'model_claim';
  }

  #v2Confidence(source, opts) {
    const raw = Number(opts?.confidence);
    if (Number.isFinite(raw) && raw >= 0 && raw <= 1) return raw;
    return V2_CONFIDENCE_BY_SOURCE[source] ?? V2_CONFIDENCE_BY_SOURCE.model_claim;
  }

  /** 合并隐私等级时只允许变严，不允许纠正把 restricted/sensitive 放宽。 */
  #v2MergePrivacy(left, right) {
    const rank = { normal: 0, sensitive: 1, restricted: 2 };
    const a = left && typeof left === 'object' ? left : {};
    const b = right && typeof right === 'object' ? right : {};
    const aLevel = rank[a.level] ?? 0;
    const bLevel = rank[b.level] ?? 0;
    return {
      ...emptyPrivacy(),
      ...a,
      ...b,
      level: bLevel > aLevel ? b.level : (a.level || 'normal'),
      pii: a.pii === true || b.pii === true,
      redacted: a.redacted === true || b.redacted === true,
      retainUntil: a.retainUntil || b.retainUntil || null,
    };
  }

  #v2NormalizeScope(value) {
    const raw = String(value ?? '').trim().toLowerCase();
    if (!raw) return '';
    // 入口历史上把 web 写成 flandre-web；两者是同一 scope。
    if (raw === 'flandre-web') return 'web';
    return raw;
  }

  /**
   * 命中已存在 target 时的 scope 合并：只接受“相同”或“一方为空”。
   * 不凭 private/group/web/cli 排全序，也不把旧记录搬到更宽/不相容的范围；
   * 两个方向不一致时直接拒绝合并（调用方返回 0，不写任何记录）。
   */
  #v2MergeScope(oldScope, targetScope) {
    const a = this.#v2NormalizeScope(oldScope);
    const b = this.#v2NormalizeScope(targetScope);
    if (!a && !b) return { ok: true, scope: null };
    if (!a) return { ok: true, scope: b };
    if (!b) return { ok: true, scope: a };
    if (a === b) return { ok: true, scope: a };
    return { ok: false, scope: null };
  }

  #v2MakeRecord({
    subjectId, kind, text = '', reply, layer, stability, source, confidence, refs,
    observedAt, recordedAt, scope, privacy, subjectName,
  }) {
    const nowMs = this.now();
    const record = {
      schemaVersion: 1,
      id: 'mem_live_' + randomUUID(),
      subjectId: subjectId === null || subjectId === undefined ? null : String(subjectId),
      layer,
      kind,
      text: String(text ?? ''),
      ...(typeof reply === 'string' && reply ? { reply } : {}),
      ...(scope ? { scope } : {}),
      provenance: {
        source,
        refs: Array.isArray(refs) && refs.length ? refs : [{ kind: 'action', line: 'remember:' + kind }],
        adapter: 'memory-v2',
      },
      observedAt: isoFrom(observedAt, nowMs),
      recordedAt: isoFrom(recordedAt, nowMs),
      lastConfirmedAt: null,
      confidence,
      stability,
      correction: emptyCorrection(),
      privacy: privacy && typeof privacy === 'object' ? { ...emptyPrivacy(), ...privacy } : emptyPrivacy(),
      score: zeroScore(),
      ...(subjectName ? { subjectName: String(subjectName).slice(0, 40) } : {}),
    };
    return record;
  }

  #v2Append(record) {
    this.store.appendRecord(record);
    return record;
  }

  #v2NameRecord(id, name) {
    const record = this.#v2MakeRecord({
      subjectId: id,
      kind: 'interaction',
      text: '',
      layer: V2_LAYER_BY_KIND.interaction,
      stability: V2_STABILITY_BY_KIND.interaction,
      source: 'host_verified',
      confidence: 0.95,
      refs: [{ kind: 'action', line: 'name' }],
      subjectName: name,
    });
    record.countsAsInteraction = false;
    return record;
  }

  #v2AppendName(id, name) {
    this.#v2Append(this.#v2NameRecord(id, name));
  }

  // ── 底层读写（v1）───────────────────────────────────────────
  #readAll() {
    try { return JSON.parse(fs.readFileSync(this.peopleFile, 'utf8')); } catch { return {}; }
  }
  #writeAll(j) {
    fs.writeFileSync(this.peopleFile, JSON.stringify(j, null, 2), 'utf8');
  }

  /** 取某个人的账（不存在就建） */
  person(id, { name } = {}) {
    if (this.layoutVersion === 2) return this.#v2Person(id, { name });
    const all = this.#readAll();
    const key = String(id);
    const requested = this.#safeName(name);
    if (!all[key]) {
      all[key] = {
        name: requested || key,
        traits: [], facts: [], topics: [], pending: [],
        interactions: 0,
        firstSeenAt: Date.now(),
        lastSeenAt: Date.now(),
      };
      this.#writeAll(all);
    }
    const p = all[key];
    // 补字段（老数据兼容）
    for (const k of ['traits', 'facts', 'topics', 'pending']) if (!Array.isArray(p[k])) p[k] = [];
    if (requested && p.name !== requested) { p.name = requested; this.#writeAll(all); }
    return p;
  }

  /** 往某人账上写一条 */
  remember(id, { trait, fact, topic, pending, name, ...opts } = {}) {
    if (this.layoutVersion === 2) {
      return this.#v2Remember(id, { trait, fact, topic, pending, name, ...opts });
    }
    const all = this.#readAll();
    const key = String(id);
    const requestedName = this.#safeName(name);
    if (!all[key]) {
      all[key] = { name: requestedName || key, traits: [], facts: [], topics: [], pending: [], interactions: 0, firstSeenAt: Date.now(), lastSeenAt: Date.now() };
    }
    const p = all[key];
    for (const k of ['traits', 'facts', 'topics', 'pending']) if (!Array.isArray(p[k])) p[k] = [];

    if (requestedName) p.name = requestedName;

    const put = (arr, v) => {
      const s = normalizeEntry(v);
      if (!s) return;
      // M-7 / P-7：秘密不落盘；v1 没有 quarantined 状态位，祈使注入也按拒绝处理。
      const decision = classifyMemoryWrite(s);
      if (decision.action === 'reject') {
        this.privacyStats.rejectedSecrets += 1;
        return;
      }
      if (decision.action === 'quarantine') {
        this.privacyStats.rejectedImperative += 1;
        return;
      }
      const i = arr.indexOf(s);
      if (i >= 0) arr.splice(i, 1);      // 提过的挪到最新
      arr.push(s);
    };

    if (trait) put(p.traits, trait);
    if (fact) put(p.facts, fact);
    if (topic) put(p.topics, topic);
    if (pending) put(p.pending, pending);

    while (p.topics.length > this.maxTopics) p.topics.shift();
    while (p.traits.length > 40) p.traits.shift();
    while (p.facts.length > 60) p.facts.shift();
    while (p.pending.length > 12) p.pending.shift();

    p.lastSeenAt = Date.now();
    this.#writeAll(all);
    return p;
  }

  #v2Remember(id, { trait, fact, topic, pending, name, ...opts } = {}) {
    const key = String(id);
    // M-7：称呼也是会落盘的正文，命中秘密就不存（回退到 id），不能只扫描账本条目。
    const subjectName = this.#safeName(name);
    const source = this.#v2Source(opts);
    const confidence = this.#v2Confidence(source, opts);
    const values = { trait, fact, topic, pending };

    this.store.transaction((tx) => {
      const snapshot = this.#requireSnapshot(tx.read());
      let wroteField = false;
      const pendingRecords = [];

      for (const kind of V2_LEDGER_KINDS) {
        const text = normalizeEntry(values[kind]);
        if (!text) continue;
        // M-7：秘密直接拒绝（一个字符都不落盘）；祈使注入按 P-7 隔离。
        // P-9 边界：`host_verified` 只豁免“隔离”，不豁免“秘密拒绝”。
        const decision = classifyMemoryWrite(text);
        if (decision.action === 'reject') {
          this.privacyStats.rejectedSecrets += 1;
          continue;
        }
        const existing = snapshot.records.filter((record) => (
          record.subjectId !== null
          && record.subjectId !== undefined
          && String(record.subjectId) === key
          && record.kind === kind
          && String(record.text) === text
        ));
        const active = existing.find((record) => record.correction?.status === 'active');
        if (decision.action === 'quarantine' && source !== 'host_verified') {
          // 已经隔离过就不重复写；已有 active 版本时用同 id 追加一条 quarantined 版本，
          // 让它立刻从 person()/renderPerson()/检索里消失，而不是留一条 active 继续渲染。
          if (existing.some((record) => record.correction?.status === 'quarantined')) {
            wroteField = true;
            continue;
          }
          const base = active || this.#v2MakeRecord({
            subjectId: key,
            kind,
            text,
            layer: V2_LAYER_BY_KIND[kind],
            stability: V2_STABILITY_BY_KIND[kind],
            source,
            confidence,
            refs: opts.refs,
            observedAt: opts.observedAt,
            scope: opts.scope,
            privacy: opts.privacy,
            subjectName,
          });
          pendingRecords.push({
            ...base,
            correction: { ...base.correction, status: 'quarantined', correctedBy: null, tombstone: null },
            quarantine: { rules: decision.rules, policy: IMPERATIVE_QUARANTINE_POLICY },
            lastConfirmedAt: isoFrom(undefined, this.now()),
            ...(subjectName ? { subjectName } : {}),
          });
          this.privacyStats.rejectedImperative += 1;
          wroteField = true;
          continue;
        }
        if (active) {
          pendingRecords.push({
            ...active,
            lastConfirmedAt: isoFrom(undefined, this.now()),
            ...(subjectName ? { subjectName } : {}),
          });
          wroteField = true;
          continue;
        }
        // 隔离记录不因再次 remember 而复活；删除/替代记录可以显式重新记住（新 id）。
        if (existing.some((record) => record.correction?.status === 'quarantined')) continue;
        pendingRecords.push(this.#v2MakeRecord({
          subjectId: key,
          kind,
          text,
          layer: V2_LAYER_BY_KIND[kind],
          stability: V2_STABILITY_BY_KIND[kind],
          source,
          confidence,
          refs: opts.refs,
          observedAt: opts.observedAt,
          scope: opts.scope,
          privacy: opts.privacy,
          subjectName,
        }));
        wroteField = true;
      }

      if (subjectName && !wroteField) pendingRecords.push(this.#v2NameRecord(key, subjectName));
      if (pendingRecords.length) tx.appendBatch({ records: pendingRecords });
    });
    return this.person(key);
  }

  // ── 修正：删除 / 替换 ───────────────────────────────────────
  /**
   * 删除某类记忆里与 text 完全一致（空白归一化后）的条目。
   *
   * 幂等：目标不存在时返回 0，不创建人物、不写盘。空目标直接抛错，
   * 避免把「删掉一切」当成一次合法纠正。
   *
   * @param {string|number} id
   * @param {{ kind: 'trait'|'fact'|'topic'|'pending', text: string }} opts
   * @returns {number} 实际删除的条数
   */
  forget(id, { kind, text } = {}) {
    const field = fieldForKind(kind);
    const target = normalizeTarget(text);
    if (!target) throw new TypeError('forget 需要非空的 text');
    if (this.layoutVersion === 2) return this.#v2Forget(id, kind, target);

    const all = this.#readAll();
    const p = all[String(id)];
    if (!p || !Array.isArray(p[field])) return 0;

    const kept = p[field].filter((entry) => entry !== target);
    const removed = p[field].length - kept.length;
    if (!removed) return 0;

    p[field] = kept;
    this.#writeAll(all);
    return removed;
  }

  #v2Forget(id, kind, target) {
    return this.store.transaction((tx) => {
      const snapshot = this.#requireSnapshot(tx.read());
      const key = String(id);
      const matches = snapshot.records.filter((record) => (
        record.subjectId !== null
        && record.subjectId !== undefined
        && String(record.subjectId) === key
        && record.kind === kind
        && record.correction?.status === 'active'
        && String(record.text) === target
      ));
      if (!matches.length) return 0;
      const at = isoFrom(undefined, this.now());
      const records = [];
      const tombstones = [];
      for (const record of matches) {
        records.push({
          ...record,
          correction: {
            ...record.correction,
            status: 'deleted',
            correctedBy: null,
            tombstone: { at, by: 'user', reason: 'forget' },
          },
        });
        tombstones.push({ id: record.id, at, by: 'user', reason: 'forget' });
      }
      tx.appendBatch({ records, tombstones });
      return matches.length;
    });
  }

  /**
   * 删除某类记忆里包含 match 子串的所有条目（用于「忘掉和猫有关的」这类纠正）。
   *
   * 幂等：没有匹配时返回 0，不写盘。
   *
   * @param {string|number} id
   * @param {{ kind: 'trait'|'fact'|'topic'|'pending', match: string }} opts
   * @returns {number} 实际删除的条数
   */
  forgetMatching(id, { kind, match } = {}) {
    const field = fieldForKind(kind);
    const needle = normalizeTarget(match);
    if (!needle) throw new TypeError('forgetMatching 需要非空的 match');
    if (this.layoutVersion === 2) return this.#v2ForgetMatching(id, kind, needle);

    const all = this.#readAll();
    const p = all[String(id)];
    if (!p || !Array.isArray(p[field])) return 0;

    const kept = p[field].filter((entry) => !String(entry).includes(needle));
    const removed = p[field].length - kept.length;
    if (!removed) return 0;

    p[field] = kept;
    this.#writeAll(all);
    return removed;
  }

  #v2ForgetMatching(id, kind, needle) {
    return this.store.transaction((tx) => {
      const snapshot = this.#requireSnapshot(tx.read());
      const key = String(id);
      const matches = snapshot.records.filter((record) => (
        record.subjectId !== null
        && record.subjectId !== undefined
        && String(record.subjectId) === key
        && record.kind === kind
        && record.correction?.status === 'active'
        && String(record.text).includes(needle)
      ));
      if (!matches.length) return 0;
      const at = isoFrom(undefined, this.now());
      const records = [];
      const tombstones = [];
      for (const record of matches) {
        records.push({
          ...record,
          correction: {
            ...record.correction,
            status: 'deleted',
            correctedBy: null,
            tombstone: { at, by: 'user', reason: 'forget-matching' },
          },
        });
        tombstones.push({ id: record.id, at, by: 'user', reason: 'forget-matching' });
      }
      tx.appendBatch({ records, tombstones });
      return matches.length;
    });
  }

  /**
   * 把某类记忆里的 from 精确替换成 to，保持条目原来的位置。
   *
   * - from 不存在时不做任何事（不会凭空插入），返回 0；
   * - to 归一化后为空时抛 TypeError，绝不把空值写进账本；
   * - 同一类别里的重复条目会被合并，替换后仍然满足去重约定。
   *
   * @param {string|number} id
   * @param {{ kind: 'trait'|'fact'|'topic'|'pending', from: string, to: string }} opts
   * @returns {number} 发生替换返回 1，否则 0
   */
  replace(id, { kind, from, to } = {}) {
    const field = fieldForKind(kind);
    const source = normalizeTarget(from);
    const target = normalizeEntry(to);
    if (!source) throw new TypeError('replace 需要非空的 from');
    if (!target) throw new TypeError('replace 需要非空的 to');
    if (source === target) return 0;
    // M-7 / P-7：替换目标同样不得把秘密或祈使注入写进账本；拒绝时保持原条目不变。
    const decision = classifyMemoryWrite(target);
    if (decision.action === 'reject') {
      this.privacyStats.rejectedSecrets += 1;
      return 0;
    }
    if (decision.action === 'quarantine') {
      this.privacyStats.rejectedImperative += 1;
      return 0;
    }
    if (this.layoutVersion === 2) return this.#v2Replace(id, kind, source, target);

    const all = this.#readAll();
    const p = all[String(id)];
    if (!p || !Array.isArray(p[field])) return 0;
    if (!p[field].includes(source)) return 0;

    const next = [];
    for (const entry of p[field]) {
      if (entry === source) {
        if (!next.includes(target)) next.push(target);
      } else if (entry !== target) {
        next.push(entry);
      }
    }

    p[field] = next;
    this.#writeAll(all);
    return 1;
  }

  #v2Replace(id, kind, sourceText, targetText) {
    return this.store.transaction((tx) => {
      const snapshot = this.#requireSnapshot(tx.read());
      const key = String(id);
      const old = snapshot.records.find((record) => (
        record.subjectId !== null
        && record.subjectId !== undefined
        && String(record.subjectId) === key
        && record.kind === kind
        && record.correction?.status === 'active'
        && String(record.text) === sourceText
      ));
      if (!old) return 0;
      const at = isoFrom(undefined, this.now());
      const existingTarget = snapshot.records.find((record) => (
        record.subjectId !== null
        && record.subjectId !== undefined
        && String(record.subjectId) === key
        && record.kind === kind
        && record.correction?.status === 'active'
        && String(record.text) === targetText
      ));

      if (existingTarget) {
        // 目标已存在：旧记录 superseded，目标保留自己的出处，但隐私取两者更严；
        // scope 只在相同/一方为空时合并，private↔group 等不相容范围直接拒绝，
        // 不把旧记录搬到更宽或不同的范围。
        const scopeMerge = this.#v2MergeScope(old.scope, existingTarget.scope);
        if (!scopeMerge.ok) return 0;
        const targetNext = {
          ...existingTarget,
          lastConfirmedAt: at,
          ...(scopeMerge.scope ? { scope: scopeMerge.scope } : {}),
          ...(old.subjectName && !existingTarget.subjectName ? { subjectName: old.subjectName } : {}),
          privacy: this.#v2MergePrivacy(existingTarget.privacy, old.privacy),
        };
        const oldNext = {
          ...old,
          correction: { ...old.correction, status: 'superseded', correctedBy: existingTarget.id, tombstone: null },
        };
        tx.appendBatch({ records: [targetNext, oldNext] });
        return 1;
      }

      const next = this.#v2MakeRecord({
        subjectId: key,
        kind,
        text: targetText,
        layer: old.layer,
        stability: old.stability,
        source: 'user_message',
        confidence: 0.85,
        refs: [{ kind: 'action', line: 'replace:' + kind }],
        observedAt: at,
        scope: old.scope,
        privacy: old.privacy,
        subjectName: old.subjectName,
      });
      next.correction.supersedes = old.id;
      const oldNext = {
        ...old,
        correction: { ...old.correction, status: 'superseded', correctedBy: next.id, tombstone: null },
      };
      // 先写新记录、再写旧记录 superseded；即使进程在两次写之间退出，store 读取时
      // 也会按 supersedes 把旧记录读成 superseded（不会出现两条 active）。
      tx.appendBatch({ records: [next, oldNext] });
      return 1;
    });
  }

  /**
   * 按记录 id 纠正：旧记录 superseded，新记录 active、source='user_message'。
   * 只接受 v2 存储；返回 1 表示发生纠正，0 表示记录不存在/已非 active。
   *
   * @param {string} recordId
   * @param {{ text: string, source?: string, confidence?: number, refs?: object[] }} opts
   * @returns {number}
   */
  correct(recordId, { text, source = 'user_message', confidence, refs } = {}) {
    if (this.layoutVersion !== 2) {
      throw new MemoryStoreError('correct 需要 layoutVersion 2', 'unsupported-layout');
    }
    const targetText = normalizeEntry(text);
    if (!targetText) throw new TypeError('correct 需要非空的 text');
    // M-7 / P-7：纠正后的文本同样要过写入侧隐私裁决；拒绝时不改动任何记录。
    const decision = classifyMemoryWrite(targetText);
    if (decision.action === 'reject') {
      this.privacyStats.rejectedSecrets += 1;
      return 0;
    }
    if (decision.action === 'quarantine') {
      this.privacyStats.rejectedImperative += 1;
      return 0;
    }
    return this.store.transaction((tx) => {
      const snapshot = this.#requireSnapshot(tx.read());
      const id = String(recordId || '');
      const old = snapshot.byId.get(id);
      if (!old || old.correction?.status !== 'active') return 0;
      if (String(old.text) === targetText) return 0;
      const at = isoFrom(undefined, this.now());
      const existingTarget = snapshot.records.find((record) => (
        record.id !== old.id
        && record.subjectId !== null
        && record.subjectId !== undefined
        && String(record.subjectId) === String(old.subjectId)
        && record.kind === old.kind
        && record.correction?.status === 'active'
        && String(record.text) === targetText
      ));

      if (existingTarget) {
        const scopeMerge = this.#v2MergeScope(old.scope, existingTarget.scope);
        if (!scopeMerge.ok) return 0;
        const targetNext = {
          ...existingTarget,
          lastConfirmedAt: at,
          ...(scopeMerge.scope ? { scope: scopeMerge.scope } : {}),
          ...(old.subjectName && !existingTarget.subjectName ? { subjectName: old.subjectName } : {}),
          privacy: this.#v2MergePrivacy(existingTarget.privacy, old.privacy),
        };
        const oldNext = {
          ...old,
          correction: { ...old.correction, status: 'superseded', correctedBy: existingTarget.id, tombstone: null },
        };
        tx.appendBatch({ records: [targetNext, oldNext] });
        return 1;
      }

      const next = this.#v2MakeRecord({
        subjectId: old.subjectId,
        kind: old.kind,
        text: targetText,
        layer: old.layer,
        stability: old.stability,
        source: this.#v2Source({ source }),
        confidence: this.#v2Confidence(source, { confidence }),
        refs: refs || [{ kind: 'action', line: 'correct:' + old.kind }],
        observedAt: at,
        scope: old.scope,
        privacy: old.privacy,
        subjectName: old.subjectName,
      });
      next.correction.supersedes = old.id;
      const oldNext = {
        ...old,
        correction: { ...old.correction, status: 'superseded', correctedBy: next.id, tombstone: null },
      };
      tx.appendBatch({ records: [next, oldNext] });
      return 1;
    });
  }

  /**
   * 按记录 id 删除：写 tombstone + 新版本行，永久不再渲染。幂等。
   * 传 subjectId 时会校验主体，避免跨人删除（§4.5 红线）。
   *
   * @param {string} recordId
   * @param {{ reason?: string, by?: 'user'|'host'|'migration', subjectId?: string|number }} opts
   * @returns {number}
   */
  delete(recordId, { reason = 'user', by = 'user', subjectId } = {}) {
    if (this.layoutVersion !== 2) {
      throw new MemoryStoreError('delete 需要 layoutVersion 2', 'unsupported-layout');
    }
    return this.store.transaction((tx) => {
      const snapshot = this.#requireSnapshot(tx.read());
      const id = String(recordId || '');
      const record = snapshot.byId.get(id);
      if (!record) return 0;
      if (subjectId !== undefined && subjectId !== null && String(record.subjectId) !== String(subjectId)) return 0;
      if (record.correction?.status === 'deleted') return 0;
      const at = isoFrom(undefined, this.now());
      tx.appendBatch({
        records: [{
          ...record,
          correction: {
            ...record.correction,
            status: 'deleted',
            correctedBy: null,
            tombstone: { at, by, reason },
          },
        }],
        tombstones: [{ id, at, by, reason }],
      });
      return 1;
    });
  }

  /** 记一次互动（不加内容，只涨计数） */
  touch(id, { name } = {}) {
    if (this.layoutVersion === 2) {
      this.#requireV2();
      const key = String(id);
      const record = this.#v2MakeRecord({
        subjectId: key,
        kind: 'interaction',
        text: '',
        layer: V2_LAYER_BY_KIND.interaction,
        stability: V2_STABILITY_BY_KIND.interaction,
        source: 'host_verified',
        confidence: 0.95,
        refs: [{ kind: 'action', line: 'touch' }],
        subjectName: this.#safeName(name),
      });
      record.countsAsInteraction = true;
      this.#v2Append(record);
      return;
    }
    const all = this.#readAll();
    const key = String(id);
    if (!all[key]) {
      all[key] = {
        name: name || key,
        traits: [], facts: [], topics: [], pending: [],
        interactions: 0,
        firstSeenAt: Date.now(),
        lastSeenAt: Date.now(),
      };
    }
    all[key].lastSeenAt = Date.now();
    all[key].interactions = (Number(all[key].interactions) || 0) + 1;
    const requestedName = this.#safeName(name);
    if (requestedName) all[key].name = requestedName;
    this.#writeAll(all);
  }

  // ── 共享对话流 ──────────────────────────────────────────────
  /**
   * 记一轮对话。where 用来说明发生在哪（'private' / 'group:123' / 任意标记）
   */
  logTurn({ where, who, userId, text, reply, kind, intent, topic }) {
    if (this.layoutVersion === 2) {
      this.#requireV2();
      const nowMs = this.now();
      // M-7：**先对完整文本扫描**，再决定落盘内容。绝不能先截 300 再扫描：
      // 截断会把规则打断（PEM 只剩 BEGIN 头、长 key 只剩前半段），留下可识别的秘密片段。
      const fullText = String(text || '').replace(/\s+/g, ' ').trim();
      const fullReply = String(reply || '').replace(/\s+/g, ' ').trim();
      if (!fullText && !fullReply) return;
      const secretRules = [...new Set([
        ...scanSecrets(fullText).map((hit) => hit.id),
        ...scanSecrets(fullReply).map((hit) => hit.id),
      ])];
      // 命中秘密：整轮非空字段整体替换为固定占位符（PEM 正文、URL 路径、超长 key 都不会残留），
      // 规则名进 redactions；未命中才按 300 字符上限截断。
      const safeText = secretRules.length
        ? (fullText ? REDACTION_MARKER : '')
        : fullText.slice(0, 300);
      const safeReply = secretRules.length
        ? (fullReply ? REDACTION_MARKER : '')
        : fullReply.slice(0, 300);
      const subjectId = userId !== undefined && userId !== null && String(userId) ? String(userId) : null;
      const whereValue = String(where || '');
      const record = this.#v2MakeRecord({
        subjectId,
        kind: 'turn',
        text: safeText,
        reply: safeReply,
        layer: V2_LAYER_BY_KIND.turn,
        stability: V2_STABILITY_BY_KIND.turn,
        source: 'host_verified',
        confidence: subjectId ? 0.95 : 0.3,
        refs: [{
          kind: 'turn',
          where: whereValue,
          t: new Date(nowMs).toISOString(),
          userId: subjectId,
        }],
        observedAt: nowMs,
        scope: scopeForWhere(whereValue),
      });
      if (typeof kind === 'string' && kind) record.turnKind = kind.slice(0, 32);
      if (typeof intent === 'string' && intent) record.turnIntent = intent.slice(0, 32);
      if (typeof topic === 'string' && topic.trim()) record.turnTopic = topic.trim().slice(0, 120);
      if (secretRules.length) {
        record.redactions = { rules: secretRules, policy: SECRET_REDACTION_POLICY };
        this.privacyStats.redactedTurns += 1;
      }
      this.#v2Append(record);
      return;
    }
    // v1 同样先完整扫描、再截断；命中即整轮占位。
    const fullText = String(text || '').replace(/\s+/g, ' ').trim();
    const fullReply = String(reply || '').replace(/\s+/g, ' ').trim();
    const rawWho = String(who || '').slice(0, 30);
    const whoRules = rawWho ? scanSecrets(rawWho).map((hit) => hit.id) : [];
    const v1Rules = [...new Set([
      ...scanSecrets(fullText).map((hit) => hit.id),
      ...scanSecrets(fullReply).map((hit) => hit.id),
      ...whoRules,
    ])];
    const rec = {
      t: Date.now(),
      where: String(where || ''),
      who: whoRules.length ? REDACTION_MARKER : rawWho,
      text: v1Rules.length ? (fullText ? REDACTION_MARKER : '') : fullText.slice(0, 300),
      reply: v1Rules.length ? (fullReply ? REDACTION_MARKER : '') : fullReply.slice(0, 300),
    };
    if (v1Rules.length) {
      rec.redactions = { rules: v1Rules, policy: SECRET_REDACTION_POLICY };
      this.privacyStats.redactedTurns += 1;
    }
    if (userId !== undefined && userId !== null && String(userId)) rec.userId = String(userId);
    if (typeof kind === 'string' && kind) rec.kind = kind.slice(0, 32);
    if (typeof intent === 'string' && intent) rec.intent = intent.slice(0, 32);
    if (typeof topic === 'string' && topic.trim()) rec.topic = topic.trim().slice(0, 120);
    if (!rec.text && !rec.reply) return;
    try {
      fs.appendFileSync(this.turnsFile, JSON.stringify(rec) + '\n', 'utf8');
      // 太长就裁
      const lines = fs.readFileSync(this.turnsFile, 'utf8').trim().split('\n');
      if (lines.length > this.maxTurns) {
        fs.writeFileSync(this.turnsFile, lines.slice(-this.maxTurns).join('\n') + '\n', 'utf8');
      }
    } catch { /* 写失败不影响主流程 */ }
  }

  /** 取最近 n 轮；指定 userId 时，只返回明确归属该人的新格式记录。 */
  recentTurns(n = 20, { excludeWhere, sinceMs, userId, wherePrefix } = {}) {
    if (this.layoutVersion === 2) {
      const rows = this.#v2TurnRows({ excludeWhere, sinceMs, userId, wherePrefix });
      const limit = Math.max(0, Math.floor(Number(n) || 0));
      return limit ? rows.slice(-limit) : [];
    }
    let rows = [];
    try {
      rows = fs.readFileSync(this.turnsFile, 'utf8').trim().split('\n')
        .map((l) => { try { return JSON.parse(l); } catch { return null; } })
        .filter(Boolean);
    } catch { return []; }
    if (sinceMs) rows = rows.filter((r) => Date.now() - r.t < sinceMs);
    if (excludeWhere) rows = rows.filter((r) => !String(r.where || '').startsWith(excludeWhere));
    if (userId !== undefined && userId !== null) {
      rows = rows.filter((r) => r.userId !== undefined && String(r.userId) === String(userId));
    }
    if (wherePrefix) rows = rows.filter((r) => String(r.where || '').startsWith(wherePrefix));
    return rows.slice(-n);
  }

  #v2TurnRows({ excludeWhere, sinceMs, userId, wherePrefix, whereExact } = {}) {
    const snapshot = this.#refreshV2();
    if (!snapshot.ok) return [];
    const now = this.now();
    const nameCache = new Map();
    const rows = [];
    for (const record of snapshot.records) {
      if (record.kind !== 'turn') continue;
      if (record.correction?.status !== 'active') continue;
      if (record.privacy?.redacted === true || record.privacy?.level === 'restricted') continue;
      const text = typeof record.text === 'string' ? record.text : '';
      const reply = typeof record.reply === 'string' ? record.reply : '';
      if (!text.trim() && !reply.trim()) continue;
      const turnRef = (record.provenance?.refs || []).find((ref) => ref && ref.kind === 'turn') || {};
      const where = String(turnRef.where ?? whereForScope(record.scope) ?? '');
      const rowUserId = record.subjectId === null || record.subjectId === undefined ? null : String(record.subjectId);
      if (userId !== undefined && userId !== null && rowUserId !== String(userId)) continue;
      if (wherePrefix && !where.startsWith(wherePrefix)) continue;
      if (excludeWhere && where.startsWith(excludeWhere)) continue;
      if (whereExact && where !== whereExact) continue;
      const t = Date.parse(record.observedAt);
      if (!Number.isFinite(t) || t <= 0) continue;
      if (sinceMs && now - t >= sinceMs) continue;
      if (!nameCache.has(rowUserId)) {
        nameCache.set(rowUserId, rowUserId ? this.#v2SubjectName(rowUserId, snapshot) : '');
      }
      const row = { t, where, who: nameCache.get(rowUserId) || '', text, reply };
      if (rowUserId) row.userId = rowUserId;
      if (typeof record.turnKind === 'string' && record.turnKind) row.kind = record.turnKind;
      if (typeof record.turnIntent === 'string' && record.turnIntent) row.intent = record.turnIntent;
      if (typeof record.turnTopic === 'string' && record.turnTopic) row.topic = record.turnTopic;
      rows.push(row);
    }
    rows.sort((a, b) => a.t - b.t);
    return rows;
  }

  /** 恢复某个会话最近消息，供 Brain 的单会话 history 使用 */
  recentHistory(where, { maxMessages = 20, maxChars = 9000 } = {}) {
    maxMessages = Math.max(0, Math.floor(Number(maxMessages) || 0));
    maxChars = Math.max(0, Math.floor(Number(maxChars) || 0));
    if (!maxMessages || !maxChars) return [];

    let rows = [];
    if (this.layoutVersion === 2) {
      rows = this.#v2TurnRows({ whereExact: where });
    } else {
      try {
        rows = fs.readFileSync(this.turnsFile, 'utf8').split(/\r?\n/)
          .filter((line) => line.trim())
          .map((line) => {
            try { return JSON.parse(line); } catch { return null; }
          })
          .filter((row) => row && row.where === where);
      } catch { return []; }
    }

    const messages = [];
    for (const row of rows) {
      if (typeof row.text === 'string' && row.text.trim()) messages.push({ isSelf: false, text: row.text });
      if (typeof row.reply === 'string' && row.reply.trim()) messages.push({ isSelf: true, text: row.reply });
    }

    const selected = [];
    let chars = 0;
    for (let i = messages.length - 1; i >= 0 && selected.length < maxMessages && chars < maxChars; i--) {
      const message = messages[i];
      const remaining = maxChars - chars;
      if (message.text.length > remaining) {
        selected.push({ ...message, text: message.text.slice(-remaining) });
        chars += remaining;
        break;
      }
      selected.push(message);
      chars += message.text.length;
    }
    return selected.reverse();
  }

  // ── 给提示词用 ──────────────────────────────────────────────
  #renderPersonRecord(p, id, { filterEntry, filterTopic = filterEntry, includeInteractions = true } = {}) {
    const L = [];
    const traits = (p.traits || []).filter((entry) => typeof filterEntry !== 'function' || !filterEntry(entry));
    const facts = (p.facts || []).filter((entry) => typeof filterEntry !== 'function' || !filterEntry(entry));
    const topics = (p.topics || []).filter((topic) => typeof filterTopic !== 'function' || !filterTopic(topic));
    const pending = (p.pending || []).filter((entry) => typeof filterEntry !== 'function' || !filterEntry(entry));
    if (traits.length) L.push('你了解他：' + traits.slice(-12).join('；'));
    if (facts.length) L.push('他告诉过你：' + facts.slice(-12).join('；'));
    if (topics.length) L.push('你们聊过：' + topics.slice(-8).join('；'));
    if (pending.length) L.push('⚠️ 你心里还记着没说出口的事：' + pending.slice(-4).join('；'));
    if (includeInteractions && p.interactions) L.push('你们互动过 ' + p.interactions + ' 次');
    if (!L.length) return '';
    return '【关于 ' + (p.name || id) + '（' + id + '）的一本账】\n' + L.join('\n') + '\n';
  }

  /** 把某人的账渲染成一段可注入的文字 */
  renderPerson(id, opts = {}) {
    if (this.layoutVersion === 2) {
      const p = this.#v2Person(id);
      if (!p) return '';
      return this.#renderPersonRecord(p, id, opts);
    }
    const p = this.#readAll()[String(id)];
    if (!p) return '';
    return this.#renderPersonRecord(p, id, opts);
  }

  #renderRecentRows(rows) {
    if (!rows.length) return '';
    const lines = rows.map((r) => {
      const when = new Date(r.t).toLocaleTimeString('zh-CN', { hour: '2-digit', minute: '2-digit' });
      const place = String(r.where || '').startsWith('group') ? '群里' : '私聊';
      const parts = [];
      if (r.text) parts.push(r.who + '（' + place + '）：' + r.text);
      if (r.reply) parts.push('你：' + r.reply);
      return '  ' + when + '  ' + parts.join('\n        ');
    });
    return '【最近的真实对话（跨场合合在一起）】\n' + lines.join('\n')
      + '\n（这些是真说过的，别装作不知道，也别生硬复述）\n';
  }

  /** renderRecent / renderRecentWindow 共用的选行：同一份 recentTurns 选择与同一套过滤 */
  #recentRows(n, opts, filterReply, filterTurn) {
    return this.recentTurns(n, opts).filter((row) =>
      (typeof filterTurn !== 'function' || !filterTurn(row))
      && (!row.reply || typeof filterReply !== 'function' || !filterReply(row.reply)));
  }

  /** 把最近对话渲染成一段可注入的文字 */
  renderRecent(n = 20, opts = {}, filterReply, filterTurn) {
    return this.#renderRecentRows(this.#recentRows(n, opts, filterReply, filterTurn));
  }

  /**
   * 一次读取的「最近对话」：完整文本 + 按「整轮」后缀渲染的函数。
   *
   * `text` 与 `renderRecent(n, opts, filterReply, filterTurn)` 逐字节一致（同一份选行、
   * 同一套过滤、同一个 `#renderRecentRows`）；`renderTurns(count)` 只取最新 `count` 个整轮，
   * 不切半轮、不按换行切，`count` 超出范围时收敛到 `[0, turns]`。
   *
   * 供预算裁剪按整轮后缀取舍：调用方先拿 `text` 当 recent 原文（预算内逐字节不变），
   * 需要减量时再按字符上限找最长可容纳的整轮后缀。第三方 Memory 可以不实现本方法，
   * `renderRecent` 仍是唯一兼容出口。
   *
   * @param {number} [n=20] 最多取几轮
   * @param {object} [opts] 透传 `recentTurns` 的过滤参数
   * @param {Function} [filterReply] 逐条回复过滤（与 renderRecent 同义）
   * @param {Function} [filterTurn] 逐轮过滤（与 renderRecent 同义）
   * @returns {{ text: string, turns: number, renderTurns: (count: number) => string }}
   */
  renderRecentWindow(n = 20, opts = {}, filterReply, filterTurn) {
    // 只读一次：后续 renderTurns 全部复用这一批 rows，不再回查记忆库。
    const rows = this.#recentRows(n, opts, filterReply, filterTurn);
    return {
      text: this.#renderRecentRows(rows),
      turns: rows.length,
      renderTurns: (count) => {
        const keep = Math.min(rows.length, Math.max(0, Math.floor(Number(count) || 0)));
        return this.#renderRecentRows(keep ? rows.slice(-keep) : []);
      },
    };
  }

  /**
   * 读取原始 v2 记录（含 deleted / quarantined / superseded 状态），供检索
   * 适配器保留 provenance/status/privacy。v1 返回空数组。
   *
   * @param {{ subjectId?: string|number|null, includeInactive?: boolean, kind?: string }} opts
   * @returns {object[]}
   */
  listRecords({ subjectId, includeInactive = true, kind } = {}) {
    if (this.layoutVersion !== 2) return [];
    const snapshot = this.#refreshV2();
    if (!snapshot.ok) return [];
    return snapshot.records
      .filter((record) => {
        if (subjectId !== undefined && subjectId !== null) {
          if (record.subjectId === null || record.subjectId === undefined) return false;
          if (String(record.subjectId) !== String(subjectId)) return false;
        }
        if (kind !== undefined && kind !== null && record.kind !== kind) return false;
        if (!includeInactive && record.correction?.status !== 'active') return false;
        return true;
      })
      .map(cloneRecord);
  }

  /** 导出（调试/备份用） */
  dump() {
    if (this.layoutVersion === 2) {
      const snapshot = this.#refreshV2();
      const people = {};
      if (snapshot.ok) {
        const subjects = new Set();
        for (const record of snapshot.records) {
          if (record.subjectId !== null && record.subjectId !== undefined) subjects.add(String(record.subjectId));
        }
        for (const subject of [...subjects].sort()) people[subject] = this.#v2Person(subject);
      }
      return {
        layoutVersion: 2,
        degraded: snapshot.degraded,
        people,
        turns: this.recentTurns(1e9),
        records: this.listRecords(),
      };
    }
    return { people: this.#readAll(), turns: this.recentTurns(1e9) };
  }
}

/**
 * M-0：把 MemoryRecord 契约校验暴露到 `memory.js` 入口，供迁移/检索/入口做同一套判断。
 * 只是 re-export，不改变 Memory 的任何现有方法与返回形状。
 */
export {
  RECORD_CONTRACT_VERSION,
  RecordContractError,
  assertRecord,
  validateRecordStrict,
  validateStoredRecord,
} from './memory/record-contract.js';

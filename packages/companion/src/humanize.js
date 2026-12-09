/**
 * 拟人化发送 · 让它打字不像机器
 * ─────────────────────────────────────────────────────────────
 * 一个真人发消息是这样的：
 *   1. 先"正在输入…"一会儿（时间跟字数成正比，但不完全成正比）
 *   2. 短句分几条发，不是一大段
 *   3. 条与条之间有停顿，偶尔停久一点（像在走神/被打断）
 *   4. 深夜和白天的节奏不一样
 *
 * 这个模块只做这件事。它不关心消息内容，只关心"怎么发出去"。
 */

/** 睡觉时段（本地时间），这段时间回复会明显变慢 */
const NIGHT = { from: 2, to: 7 };
/** 打字速度：每字毫秒。中文手打大概 80~140ms/字，这里给个偏快的值 */
const DEFAULT_MS_PER_CHAR = 85;

/**
 * 一条消息的投递状态：
 *   sent      平台确认送达（拿到了消息 id 之类可核对的凭据）
 *   accepted  平台受理了这次发送，但没有可以核对送达的凭据
 *   failed    平台明确说没发出去
 *   unknown   没法判断（异常、超时、返回值看不懂）——留给上层决定是否重试
 *   skipped   因为在前面某条失败/未知而根本没有尝试发送
 */
export const DELIVERY_STATUSES = Object.freeze(['sent', 'accepted', 'failed', 'unknown', 'skipped']);
const DELIVERED_STATUSES = new Set(['sent', 'accepted']);

/** 从各种平台的返回值里尽力找出消息 id；没有就当没有，不猜。 */
function extractMessageId(result) {
  const raw = result?.data?.data?.message_id ?? result?.data?.message_id
    ?? result?.messageId ?? result?.data?.data?.messageId ?? result?.data?.messageId;
  if (raw === undefined || raw === null) return '';
  const id = String(raw).trim();
  if (!id || id === '0' || id === 'undefined' || id === 'null') return '';
  return id;
}

/**
 * 传输层"没有可用回执"的分类前缀：超时/中断/断线/读不到响应。
 * 这些不能当成平台明确拒绝，否则上层会重发已经送达的消息。
 */
const UNKNOWN_OUTCOME_CATEGORY = 'transport-unknown';
const UNKNOWN_OUTCOME_PREFIX = 'transport-';

/** 从失败返回值里读出机器可读分类；没有分类时保持旧的 failed 语义。 */
function deliveryErrorFields(result) {
  const errorCode = typeof result?.errorCode === 'string' ? result.errorCode.trim() : '';
  const category = typeof result?.category === 'string' ? result.category.trim() : '';
  const unknown = category === UNKNOWN_OUTCOME_CATEGORY
    || errorCode.toLowerCase().startsWith(UNKNOWN_OUTCOME_PREFIX);
  return { errorCode, category, unknown };
}

/**
 * 把一次发送的原始返回值折算成可记录的投递回执。
 *
 * 保留现有的 OneBot `ok` 兼容映射：
 *   ok === true  → 已送达（有消息 id 记 sent，没有记 accepted）
 *   ok === false → failed（带平台给的错误文案）
 *   ok === false 且带 transport-* 分类 → unknown（超时/断线/没拿到回执）
 *   其它/缺失    → unknown（不把"没看懂"当成成功）
 *
 * 只有平台明确拒绝才是 failed；没有可用回执时平台可能已经收到消息，
 * 必须记 unknown 交给上层决定，绝不能在这里替它判断失败。
 *
 * @param {any} result 平台返回值
 * @param {any} [thrown] 发送过程抛出的异常（有它就说明结果未知）
 */
export function normalizeDeliveryReceipt(result, thrown = null) {
  if (thrown) {
    // 抛异常时不知道平台到底收没收到，只能记未知，别假装成功也别假装失败。
    return { status: 'unknown', ok: false, accepted: false, messageId: '', error: String(thrown?.message || thrown) };
  }
  if (result === true) return { status: 'accepted', ok: true, accepted: true, messageId: '', error: '' };
  if (result && typeof result === 'object') {
    if (result.ok === false) {
      const { errorCode, category, unknown } = deliveryErrorFields(result);
      const receipt = {
        status: unknown ? 'unknown' : 'failed',
        ok: false,
        accepted: false,
        messageId: '',
        error: String(result.error || result.wording || result.message || '发送失败'),
      };
      // 只在传输层给出分类时才附带，保持既有回执形状不变。
      if (errorCode) receipt.errorCode = errorCode;
      if (category) receipt.category = category;
      return receipt;
    }
    if (result.ok === true) {
      const messageId = extractMessageId(result);
      return { status: messageId ? 'sent' : 'accepted', ok: true, accepted: true, messageId, error: '' };
    }
  }
  return { status: 'unknown', ok: false, accepted: false, messageId: '', error: '发送结果无法识别' };
}

/**
 * 汇总一次 say() 的结果。字段既要有区分（accepted/sent/failed/unknown），
 * 又要保留旧调用方在用的 sent / failed / parts。
 *
 * - sent     = 已送达分段数（sent + accepted），旧字段，语义不变
 * - confirmed= 平台确认送达的分段数
 * - failed   = 未送达分段数（明确失败 + 未知 + 没尝试），旧字段，语义不变
 */
export function summarizeDelivery(parts = [], receipts = []) {
  const counts = { sent: 0, accepted: 0, failed: 0, unknown: 0, skipped: 0 };
  for (const receipt of receipts) {
    const status = String(receipt?.status || 'unknown');
    if (counts[status] === undefined) counts.unknown += 1;
    else counts[status] += 1;
  }
  const total = receipts.length;
  const delivered = counts.sent + counts.accepted;
  const deliveredText = receipts
    .filter((receipt) => DELIVERED_STATUSES.has(receipt?.status))
    .map((receipt) => String(receipt.text ?? ''))
    .join('\n');
  let outcome = 'empty';
  if (total && delivered === total) outcome = counts.accepted ? 'accepted' : 'sent';
  else if (delivered > 0) outcome = 'partial';
  else if (counts.unknown) outcome = 'unknown';
  else if (counts.failed) outcome = 'failed';
  return {
    ok: total > 0 && delivered === total,
    outcome,
    sent: delivered,
    confirmed: counts.sent,
    accepted: counts.accepted,
    failed: total - delivered,
    failedExplicit: counts.failed,
    unknown: counts.unknown,
    skipped: counts.skipped,
    parts,
    receipts,
    deliveredText,
  };
}

export class Humanizer {
  /**
   * @param {object} opts
   * @param {boolean} [opts.enabled=true]      总开关
   * @param {number}  [opts.msPerChar=85]      每字打字时间
   * @param {number}  [opts.minMs=1200]        最短"正在输入"时长
   * @param {number}  [opts.maxMs=6000]        最长"正在输入"时长
   * @param {number}  [opts.jitter=0.2]        抖动比例（±20%）
   * @param {number}  [opts.burstMax=4]        一次最多分几条发
   * @param {[number,number]} [opts.gapRange]  条间停顿范围（毫秒）
   * @param {number}  [opts.longGapChance=0.25] 出现"长停顿"的概率
   * @param {[number,number]} [opts.longGapRange] 长停顿范围
   */
  constructor(opts = {}) {
    this.enabled = opts.enabled !== false;
    this.msPerChar = opts.msPerChar ?? DEFAULT_MS_PER_CHAR;
    this.minMs = opts.minMs ?? 1200;
    this.maxMs = opts.maxMs ?? 6000;
    this.jitter = opts.jitter ?? 0.2;
    this.burstMax = opts.burstMax ?? 4;
    this.gapRange = opts.gapRange ?? [700, 2600];
    this.longGapChance = opts.longGapChance ?? 0.25;
    this.longGapRange = opts.longGapRange ?? [3000, 9000];
  }

  /** 按字数算"正在输入"该持续多久 */
  typingMsFor(text) {
    const n = [...String(text || '')].length;
    let ms = this.minMs + n * this.msPerChar;
    ms = Math.min(this.maxMs, Math.max(this.minMs, ms));
    // 抖动
    ms *= 1 + (Math.random() * 2 - 1) * this.jitter;
    // 深夜慢一点（半睡半醒）
    const h = new Date().getHours();
    if (h >= NIGHT.from && h < NIGHT.to) ms *= 1.6;
    return Math.round(ms);
  }

  /** 条与条之间停多久 */
  gapMs() {
    const [a, b] = this.gapRange;
    let ms = a + Math.random() * Math.max(0, b - a);
    if (Math.random() < this.longGapChance) {
      const [c, d] = this.longGapRange;
      ms += c + Math.random() * Math.max(0, d - c);
    }
    return Math.round(ms);
  }

  /**
   * 把一段长回复切成"像人打出来的"若干条
   * - 已经在换行的地方切开
   * - 太长的一句按标点再切
   * - 切完不超过 burstMax 条（多余的合并回最后一条）
   */
  split(text, max = this.burstMax) {
    const raw = String(text || '').trim();
    if (!raw) return [];
    // 先按换行
    let parts = raw.split(/\n+/).map((s) => s.trim()).filter(Boolean);
    // 再按中文标点切过长的
    const out = [];
    for (const p of parts) {
      if ([...p].length <= 40) { out.push(p); continue; }
      const segs = p.split(/(?<=[。！？!?…~])\s*/).map((s) => s.trim()).filter(Boolean);
      out.push(...(segs.length ? segs : [p]));
    }
    // 合并太短的相邻项
    const merged = [];
    for (const s of out) {
      const last = merged[merged.length - 1];
      if (last && [...last].length < 6 && [...last].length + [...s].length <= 24) merged[merged.length - 1] = last + s;
      else merged.push(s);
    }
    // 超量就合并
    if (merged.length > max) {
      const head = merged.slice(0, max - 1);
      head.push(merged.slice(max - 1).join(' '));
      return head;
    }
    return merged;
  }

  /**
   * 执行一次拟人化发送
   *
   * 会为每一条分段留下回执：哪条发了、哪条没发、哪条说不清。
   * 一条失败或结果未知就停止后续分段——失败不能被后续发送掩盖。
   *
   * @param {string|string[]} text        要说的话（字符串会被自动切分）
   * @param {object} io
   * @param {(on:boolean)=>Promise<void>} [io.setTyping]  切换"正在输入"状态
   * @param {(msg:string)=>Promise<any>}  io.send          真正发一条
   * @param {(ms:number)=>Promise<void>}  [io.sleep]       等待（默认 setTimeout，测试时可注入）
   * @returns {Promise<{ok:boolean, outcome:string, sent:number, confirmed:number, accepted:number,
   *   failed:number, unknown:number, skipped:number, parts:string[], receipts:object[], deliveredText:string}>}
   */
  async say(text, { setTyping, send, sleep } = {}) {
    const wait = sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const parts = Array.isArray(text) ? text.map((s) => String(s)) : this.split(text);
    const receipts = parts.map((part, index) => ({
      index, text: part, status: 'skipped', ok: false, accepted: false, messageId: '', error: '',
    }));
    if (!parts.length) return summarizeDelivery(parts, receipts);
    if (typeof send !== 'function') {
      for (const receipt of receipts) {
        receipt.status = 'unknown';
        receipt.error = '没有可用的发送函数';
      }
      return summarizeDelivery(parts, receipts);
    }

    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      if (this.enabled) {
        // 1) 先"正在输入"
        if (setTyping) { try { await setTyping(true); } catch { /* 有些平台不支持，忽略 */ } }
        await wait(this.typingMsFor(part));
        if (setTyping) { try { await setTyping(false); } catch { /* 同上，平台不支持就算了 */ } }
      }
      // 2) 发出去：失败或结果说不清就停下，不继续猜
      let raw;
      let thrown = null;
      try { raw = await send(part); } catch (error) { thrown = error; }
      const receipt = normalizeDeliveryReceipt(raw, thrown);
      receipts[i] = { index: i, text: part, ...receipt };
      if (!receipt.ok) break;
      // 3) 条间停顿（关掉拟人化时刻意不停顿）
      if (this.enabled && i < parts.length - 1) await wait(this.gapMs());
    }
    return summarizeDelivery(parts, receipts);
  }
}

export default Humanizer;

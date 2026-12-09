const REFERENCE_SHARES = Object.freeze({ recent: 30, memory: 20, situation: 10 });

export function applyLayerQuotas({ parts, maxChars, measure, trim }) {
  const limits = Object.fromEntries(Object.entries(REFERENCE_SHARES)
    .map(([name, share]) => [name, Math.floor(maxChars * share / 100)]));
  const stableChars = measure({});
  const sizeOf = (name, text) => text ? measure({ [name]: text }) - stableChars : 0;
  const result = { ...parts };
  const dropped = [];
  for (const [part, limit] of Object.entries(limits)) {
    const text = parts[part];
    if (sizeOf(part, text) <= limit) continue;
    const reduce = trim[part];
    let kept = '';
    if (reduce) {
      let lo = 0;
      let hi = text.length - 1;
      while (lo <= hi) {
        const mid = Math.floor((lo + hi) / 2);
        const candidate = reduce(text, mid);
        if (sizeOf(part, candidate) <= limit) {
          kept = candidate;
          lo = mid + 1;
        } else {
          hi = mid - 1;
        }
      }
      // Leave trim metadata pointing at the candidate actually selected.
      if (kept) kept = reduce(text, hi);
      else reduce(text, 0);
    }
    result[part] = kept;
    dropped.push({ part, reason: 'layer-quota', before: text.length, after: kept.length });
  }
  return { parts: result, dropped, sizeOf };
}

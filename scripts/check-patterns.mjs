/**
 * 脱敏扫描模式 · 单一事实源
 *
 * 供 scripts/check.mjs 使用，也可被独立测试导入。
 * 设计约束：
 *   - 只返回命中的模式 id/label，不返回匹配到的原文，避免把真实密钥/账号带进日志。
 *   - 不联网、不读文件、不依赖仓库状态。
 *   - Windows 路径只匹配已知根目录，避免把中文“疑”或普通文本误报。
 */

export const CHECK_PATTERNS = Object.freeze([
  Object.freeze({
    id: 'qq-number',
    label: '疑似 QQ 号（10~11 位数字）',
    regex: /(?<![\w.])\d{10,11}(?![\w.])/,
  }),
  Object.freeze({
    id: 'api-key',
    label: '疑似 API key',
    regex: /sk-[a-zA-Z0-9]{20,}/,
  }),
  Object.freeze({
    id: 'windows-path',
    label: '疑似本机绝对路径',
    // 匹配一个或两个反斜杠；只认已知根目录，避免 D:\air 之类的误报。
    regex: /[A-Z]:\\{1,2}(?:(?:Users|platform-tools|qq-bridge|Comfy)(?=$|[\\/])|ai(?=$|[\\/-]))/i,
  }),
  // ── 以下为高置信凭据形状：命中即视为真凭据（severity=block）─────────────
  // 只认带固定前缀 + 固定长度的形状，避免把文档里的占位符、示例片段误判成密钥。
  // 注意：sk- 形状已由上面的 api-key 规则覆盖，这里不重复定义同形状的第二条规则。
  Object.freeze({
    id: 'aws-access-key-id',
    label: '疑似 AWS access key id',
    regex: /AKIA[0-9A-Z]{16}/,
  }),
  Object.freeze({
    id: 'github-token',
    label: '疑似 GitHub token',
    regex: /gh[pousr]_[A-Za-z0-9]{36}/,
  }),
  Object.freeze({
    id: 'slack-token',
    label: '疑似 Slack token',
    regex: /xox[baprs]-[A-Za-z0-9-]{10,}/,
  }),
  Object.freeze({
    id: 'google-api-key',
    label: '疑似 Google API key',
    regex: /AIza[0-9A-Za-z_-]{35}/,
  }),
  Object.freeze({
    id: 'private-key-material',
    label: '疑似私钥内容',
    // 必须"头 + 换行 + 至少 24 位 base64 字符"才算：只有 BEGIN 头（测试里的合成占位）
    // 或把 \n 写成字面量转义的代码片段都不命中。
    regex: /-----BEGIN (?:[A-Z0-9]+ )?PRIVATE KEY-----[\r\n]+[A-Za-z0-9+/=]{24,}/,
  }),
]);

/**
 * 会阻断（exit 非零）的规则：只放"形状足够确定是真凭据"的规则。
 * 其余规则（QQ 号、本机路径）保留为警告——它们在本仓库有已知合法来源。
 * 依据：真实密钥一旦进提交就必须拦；个人路径与账号属于需要审查而非必须阻断。
 */
export const BLOCKING_PATTERN_IDS = Object.freeze([
  'api-key',
  'aws-access-key-id',
  'github-token',
  'slack-token',
  'google-api-key',
  'private-key-material',
]);

/**
 * 某条规则的级别：block 会阻断，warn 只告警。
 * @param {string} id
 * @returns {'block'|'warn'}
 */
export function severityOf(id) {
  return BLOCKING_PATTERN_IDS.includes(id) ? 'block' : 'warn';
}

/**
 * 扫描一段文本，返回命中的模式（不含匹配值）。
 * @param {string} text
 * @returns {Array<{id:string, label:string}>}
 */
export function scanText(text) {
  const source = String(text ?? '');
  const hits = [];
  for (const pattern of CHECK_PATTERNS) {
    pattern.regex.lastIndex = 0;
    if (pattern.regex.test(source)) hits.push({ id: pattern.id, label: pattern.label });
  }
  return hits;
}

export default CHECK_PATTERNS;

/**
 * 扫描一段文本，返回命中详情：规则、级别、首次命中行号、命中次数。
 * **绝不返回匹配到的原文**：报告只给"哪条规则、哪一行、几次"。
 *
 * @param {string} text
 * @returns {Array<{id:string, label:string, severity:'block'|'warn', line:number, count:number}>}
 */
export function scanTextDetailed(text) {
  const source = String(text ?? '');
  const hits = [];
  for (const pattern of CHECK_PATTERNS) {
    const flags = pattern.regex.flags.includes('g') ? pattern.regex.flags : pattern.regex.flags + 'g';
    const probe = new RegExp(pattern.regex.source, flags);
    let count = 0;
    let firstIndex = -1;
    for (const match of source.matchAll(probe)) {
      if (firstIndex < 0) firstIndex = match.index ?? 0;
      count += 1;
    }
    if (!count) continue;
    hits.push({
      id: pattern.id,
      label: pattern.label,
      severity: severityOf(pattern.id),
      line: source.slice(0, firstIndex).split('\n').length,
      count,
    });
  }
  return hits;
}

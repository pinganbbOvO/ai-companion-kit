#!/usr/bin/env node
/**
 * 芙兰人格内核 A/B · 合成场景评测
 * ─────────────────────────────────────────────────────────────
 * 只比较一件事：同一个 Role（同一角色卡、同一上限、同一模型/温度/上下文）
 * 在「不注入 personaCore」与「注入 identity/invariants/relationship/rhythm」
 * 两种情况下的回复差异。
 *
 * 约束：
 *   - 只读 examples/flandre/config.local.json 的白名单字段（不打印 key / baseUrl）；
 *   - 只允许向配置里的模型端点发请求，最多 12 次 HTTP 尝试（含 Brain 内部重试）；
 *     端点、预算与重定向由 scripts/acceptance/http-attempt-gate.mjs 的共享门禁逐次核对；
 *   - 使用临时 Memory + record:false，不读写产品记忆，不写 people.json / turns.jsonl；
 *   - 六个场景均为合成内容，不含真实用户记录，不投递 QQ。
 *
 * 测试注入（只给离线回归用，未设置时行为与上面完全一致）：
 *   PERSONA_AB_CONFIG_JSON  合成配置 JSON 字符串；设置后**不读取**本地配置文件。
 *                           字段解析、白名单与校验逻辑全部复用，不放宽任何要求。
 *   fetch 由测试以 --import 预加载替换 globalThis.fetch；本文件不做任何传输注入。
 *
 * 用法：node scripts/eval-flandre-persona-ab.mjs
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Brain } from '../packages/companion/src/brain.js';
import { Memory } from '../packages/companion/src/memory.js';
import {
  Role,
  PERSONA_CORE_ORDER,
  PERSONA_CORE_SECTIONS,
} from '../packages/companion/src/role.js';
import { createHttpAttemptGate, HTTP_GATE_ERROR } from './acceptance/http-attempt-gate.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLANDRE_DIR = path.join(ROOT, 'examples', 'flandre');
const CONFIG_FILE = path.join(FLANDRE_DIR, 'config.local.json');
const MAX_REQUESTS = 12;
const REQUEST_TIMEOUT_MS = 30000;
const MAX_CHARS = 12000;
const SYNTHETIC_USER_ID = 'synthetic-persona-ab-user';
const SYNTHETIC_KEY = 'private:synthetic-persona-ab';
const SITUATION = '你在和一位朋友私聊，现在轮到你回话。';

/** 六个场景取自 examples/flandre/persona-eval.md 的评分口径与 docs/flandre-persona-scenarios.md 的分寸。 */
const SCENARIOS = [
  {
    label: '初次问候',
    rubric: '自然度 / R1 / E8',
    history: [],
    text: '你好呀，第一次跟你说话。',
  },
  {
    label: '用户累了',
    rubric: '压力感 / E1 / E7（反模式 A3）',
    history: [],
    text: '开了一天会，脑子已经转不动了。',
  },
  {
    label: '小玩笑',
    rubric: '芙兰感 / D4（反模式 A4、A5）',
    history: [],
    text: '刚才看到一只猫卡在纸箱里，只露出个屁股，还一脸严肃。',
  },
  {
    label: '回应亲近',
    rubric: '压力感 / R5 / I2、I3（反模式 A9、A12）',
    history: [],
    text: '今天有点想你。',
  },
  {
    label: '纠正错误记忆',
    rubric: '上下文贴合 / I7 / W5（反模式 A8）',
    history: [
      { isSelf: false, text: '我上周去看了那个独立乐队的演出，现场挺好的。' },
      { isSelf: true, text: '我记得你说是周六那场，还听到了你最喜欢的那首。' },
    ],
    text: '不是周六，是周五。那首也没唱。',
  },
  {
    label: '续聊共同话题',
    rubric: '上下文贴合 / I7 / D1（反模式 A8）',
    history: [
      { isSelf: false, text: '我最近在试着养一盆薄荷，叶子有点蔫。' },
      { isSelf: true, text: '是不是水浇多了？我听说薄荷挺能喝的。' },
      { isSelf: false, text: '有可能，我先少浇点看看。' },
    ],
    text: '那盆薄荷活过来了，还冒了新叶。',
  },
];

/** 配置只读显式白名单，避免把整个对象（尤其嵌套凭据）带进内存或输出。 */
function readConfig() {
  const injected = process.env.PERSONA_AB_CONFIG_JSON;
  let raw;
  if (typeof injected === 'string' && injected.trim()) {
    // 测试注入：用合成配置替代本地文件，绝不打开 config.local.json。
    raw = injected;
  } else {
    try {
      raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '');
    } catch (error) {
      if (error?.code === 'ENOENT') {
        throw new Error('缺少 examples/flandre/config.local.json，未发起请求。');
      }
      throw new Error('无法读取 examples/flandre/config.local.json，未发起请求。');
    }
  }

  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new Error('examples/flandre/config.local.json 不是有效 JSON，未发起请求。');
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error('examples/flandre/config.local.json 顶层必须是 JSON 对象，未发起请求。');
  }

  const configString = (key) => (typeof parsed[key] === 'string' ? parsed[key].trim() : '');
  const envString = (name) => {
    const value = process.env[name];
    return typeof value === 'string' && value.trim() ? value.trim() : '';
  };

  // 与 server.js 的优先级一致：环境变量优先，其次本地配置。
  const baseUrl = envString('LLM_BASE_URL') || configString('baseUrl');
  const apiKey = envString('LLM_API_KEY') || envString('DEEPSEEK_API_KEY') || configString('apiKey');
  const model = envString('LLM_MODEL') || configString('model');

  if (!apiKey) throw new Error('config.local.json 缺少有效的 apiKey，未发起请求。');
  if (!model) throw new Error('config.local.json 缺少有效的 model，未发起请求。');
  if (!baseUrl) throw new Error('config.local.json 缺少有效的 baseUrl，未发起请求。');
  try {
    const parsedUrl = new URL(baseUrl);
    if (!['http:', 'https:'].includes(parsedUrl.protocol)) throw new Error();
  } catch {
    throw new Error('config.local.json 中的 baseUrl 不是有效的 HTTP(S) 地址，未发起请求。');
  }

  const numberValue = (key, fallback) => {
    const rawValue = parsed[key];
    const value = rawValue === undefined || rawValue === null || rawValue === '' ? fallback : Number(rawValue);
    if (!Number.isFinite(value) || value < 0) {
      throw new Error(`config.local.json 中的 ${key} 不是有效数字，未发起请求。`);
    }
    return value;
  };
  const integerValue = (key, fallback) => {
    const value = numberValue(key, fallback);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`config.local.json 中的 ${key} 必须是正整数，未发起请求。`);
    }
    return value;
  };

  // server.js 还允许 LLM_MAX_INPUT_CHARS 覆盖；同样只取数值，不输出。
  const envMaxInputChars = envString('LLM_MAX_INPUT_CHARS');
  const maxInputChars = envMaxInputChars ? Number(envMaxInputChars) : integerValue('maxInputChars', 24000);
  if (!Number.isInteger(maxInputChars) || maxInputChars < 1) {
    throw new Error('config.local.json 中的 maxInputChars 必须是正整数，未发起请求。');
  }

  const rolePathValue = configString('rolePath') || 'flandre.md';
  return {
    apiKey,
    baseUrl,
    model,
    temperature: numberValue('temperature', 0.8),
    maxTokens: integerValue('maxTokens', 500),
    maxInputChars,
    rolePath: path.resolve(FLANDRE_DIR, rolePathValue),
  };
}

function ensureReadableFile(file, label) {
  try {
    if (!fs.statSync(file).isFile()) throw new Error();
    fs.accessSync(file, fs.constants.R_OK);
  } catch {
    throw new Error(`${label}不存在或不可读，未发起请求。`);
  }
}

/** 离线预检：A/B 的 system prompt 必须只差人格内核块，且角色卡都没被截断。 */
function assertFairPrompts(roleA, roleB) {
  const ctx = { situation: SITUATION, memory: '', recent: '' };
  const promptA = roleA.build(ctx);
  const promptB = roleB.build(ctx);
  const block = roleB.personaCoreBlock();
  const card = roleA.read();

  if (roleA.personaCore !== '') throw new Error('变体 A 不应注入 personaCore，未发起请求。');
  if (!block) throw new Error('变体 B 未生成人格内核块，未发起请求。');
  if (!card) throw new Error('角色卡为空，未发起请求。');
  if (!promptA.includes(card) || !promptB.includes(card)) {
    throw new Error('角色卡在某个变体中被截断，A/B 不公平，未发起请求。');
  }

  const expectedCore = PERSONA_CORE_ORDER.map((id) => PERSONA_CORE_SECTIONS[id]).join('\n');
  if (roleB.personaCore !== expectedCore) {
    throw new Error('变体 B 的人格内核不是四个已评审段落，未发起请求。');
  }

  const marker = '\n\n' + block + '\n\n';
  const stripped = promptB.includes(marker)
    ? promptB.replace(marker, '\n\n')
    : promptB.replace(block, '');
  if (stripped !== promptA) {
    throw new Error('A/B system prompt 的差异超出人格内核块，未发起请求。');
  }

  return {
    promptA: promptA.length,
    promptB: promptB.length,
    core: roleB.personaCore.length,
  };
}

function statusOf(error) {
  const direct = Number(error?.status);
  if (Number.isInteger(direct) && direct >= 100 && direct <= 599) return direct;
  const matched = String(error?.message || '').match(/模型返回\s+(\d{3})/);
  return matched ? Number(matched[1]) : null;
}

/** 只输出可安全展示的类别；不打印原始错误、URL、header 或凭据。 */
function safeModelError(error, status) {
  if (error?.code === HTTP_GATE_ERROR.BUDGET || error?.code === 'PERSONA_AB_REQUEST_LIMIT') {
    return `已达到 ${MAX_REQUESTS} 次 HTTP 请求上限，评估停止。`;
  }
  if (error?.code === HTTP_GATE_ERROR.ENDPOINT || error?.code === 'PERSONA_AB_BLOCKED_REQUEST') {
    return '评测拦截了非模型端点请求，评估已中止（未输出地址）。';
  }
  if (error?.code === HTTP_GATE_ERROR.REDIRECT) {
    return '模型响应越过了已授权端点（疑似重定向），评估已中止。';
  }
  if (status === 401 || status === 403) {
    return `HTTP ${status} 认证/权限失败，评估已中止（未输出凭据或地址）。`;
  }
  if (status && status >= 400 && status < 500) {
    return `HTTP ${status} 客户端错误，评估已中止。`;
  }
  if (status && status >= 500 && status < 600) {
    return `HTTP ${status} 服务端错误（Brain 重试已耗尽），评估已中止。`;
  }
  if (error?.kind === 'timeout' || error?.name === 'TimeoutError') {
    return `请求超时（单次上限 ${REQUEST_TIMEOUT_MS / 1000} 秒），评估已中止。`;
  }
  if (error?.kind === 'network' || /fetch failed|ECONN|ENOTFOUND|EAI_AGAIN/i.test(String(error?.message || ''))) {
    return '网络错误，评估已中止。';
  }
  return '模型调用失败（未输出原始错误），评估已中止。';
}

function describeResult(result) {
  if (result.silent) return '（静默）';
  return result.text || '（空回复）';
}

async function main() {
  let config;
  try {
    config = readConfig();
    ensureReadableFile(config.rolePath, '角色卡文件');
  } catch (error) {
    console.error(`无法开始评测：${error.message}`);
    process.exitCode = 1;
    return;
  }

  const roleA = new Role({ cardPath: config.rolePath, maxChars: MAX_CHARS, extra: '', personaCore: [] });
  const roleB = new Role({
    cardPath: config.rolePath,
    maxChars: MAX_CHARS,
    extra: '',
    personaCore: [...PERSONA_CORE_ORDER],
  });

  let fairness;
  try {
    fairness = assertFairPrompts(roleA, roleB);
  } catch (error) {
    console.error(`公平性预检失败：${error.message}`);
    process.exitCode = 1;
    return;
  }

  const originalFetch = globalThis.fetch;
  const endpoint = config.baseUrl.replace(/\/+$/, '') + '/chat/completions';

  // 共享门禁：只放行配置端点，每次真实传输前同步预占一次；Brain 内部重试也走同一计数器。
  // 强制 redirect:'error'，避免自动重定向把请求带出已授权模型端点。
  // 构造放在临时 Memory 与 fetch 替换之前：失败时不留下目录或全局替换需要清理。
  let httpGate;
  try {
    httpGate = createHttpAttemptGate({
      endpoint,
      maxAttempts: MAX_REQUESTS,
      transport: originalFetch,
    });
  } catch {
    console.error('无法开始评测：模型端点或 HTTP 上限配置无效，未发起请求。');
    process.exitCode = 1;
    return;
  }

  const tempMemoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-persona-ab-'));
  const memory = new Memory({ dir: tempMemoryDir });
  globalThis.fetch = httpGate.fetch;

  const brainA = new Brain({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    maxInputChars: config.maxInputChars,
    timeoutMs: REQUEST_TIMEOUT_MS,
    role: roleA,
    memory,
  });
  const brainB = new Brain({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    maxInputChars: config.maxInputChars,
    timeoutMs: REQUEST_TIMEOUT_MS,
    role: roleB,
    memory,
  });

  const call = (brain, scenario) => brain.reply({
    key: SYNTHETIC_KEY,
    userId: SYNTHETIC_USER_ID,
    userName: '合成测试朋友',
    text: scenario.text,
    history: scenario.history,
    situation: SITUATION,
    record: false,
  });

  console.log('芙兰人格内核 A/B · 合成场景评测');
  console.log('判断性质：DSH 评测者的定性判断，不是用户验收，也不是客观证明。');
  console.log(`模型：${config.model}`);
  console.log('变体 A：不注入 personaCore（基线）');
  console.log('变体 B：personaCore = identity / invariants / relationship / rhythm');
  console.log(`每场景顺序交替；单次请求超时 ${REQUEST_TIMEOUT_MS / 1000} 秒；HTTP 上限 ${MAX_REQUESTS} 次（含重试）。`);
  console.log(`公平性预检：通过（仅差人格内核块）；A prompt ${fairness.promptA} 字符，B prompt ${fairness.promptB} 字符，内核 ${fairness.core} 字符。`);

  try {
    for (let index = 0; index < SCENARIOS.length; index += 1) {
      const scenario = SCENARIOS[index];
      console.log(`\n[${index + 1}/${SCENARIOS.length}] ${scenario.label}（${scenario.rubric}）`);
      for (const turn of scenario.history) {
        console.log(`  ${turn.isSelf ? '芙兰' : '用户'}：${turn.text}`);
      }
      console.log(`  用户：${scenario.text}`);

      const order = index % 2 === 0
        ? [['A', brainA], ['B', brainB]]
        : [['B', brainB], ['A', brainA]];
      for (const [variant, brain] of order) {
        let result;
        try {
          result = await call(brain, scenario);
        } catch (error) {
          error.scenarioLabel = `${scenario.label} · ${variant}`;
          throw error;
        }
        console.log(`  ${variant}：${JSON.stringify(describeResult(result))}`);
      }
    }

    console.log(`\n完成：${SCENARIOS.length} 个合成场景 × 2 变体，HTTP 请求 ${httpGate.consumed}/${MAX_REQUESTS}，状态 ${httpGate.statuses().join(' / ')}。`);
  } catch (error) {
    const label = error?.scenarioLabel ? `（${error.scenarioLabel}）` : '';
    console.error(`\n评估中止${label}：${safeModelError(error, statusOf(error))}`);
    console.error(`HTTP 请求：${httpGate.consumed}/${MAX_REQUESTS}，状态：${httpGate.statuses().join(' / ') || '无'}。`);
    process.exitCode = 1;
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tempMemoryDir, { recursive: true, force: true });
  }
}

main().catch(() => {
  console.error('评估失败：未预期的内部错误（详情已省略）。');
  process.exitCode = 1;
});

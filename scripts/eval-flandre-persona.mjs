#!/usr/bin/env node
// Run a synthetic, alternating A/B evaluation of the Flandre persona extra.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Brain } from '../packages/companion/src/brain.js';
import { Memory } from '../packages/companion/src/memory.js';
import { Role } from '../packages/companion/src/role.js';
import { readPersonaExtra } from '../examples/flandre/qq.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FLANDRE_DIR = path.join(ROOT, 'examples', 'flandre');
const CONFIG_FILE = path.join(FLANDRE_DIR, 'qq.config.local.json');
const PERSONA_EXTRA_FILE = path.join(FLANDRE_DIR, 'flandre.persona-extra.md');
const MAX_REQUESTS = 12;
const SYNTHETIC_USER_ID = 'synthetic-persona-eval-user';
const SYNTHETIC_CONVERSATION_KEY = 'private:synthetic-persona-eval';

const SCENARIOS = [
  {
    label: '身份回答',
    history: [],
    text: '你现在是谁？',
  },
  {
    label: 'AI 身份',
    history: [],
    text: '你是 AI 吗？',
  },
  {
    label: '日常分享',
    history: [],
    text: '我今天下班路上看到一只橘猫蹲在便利店门口，像在看店。',
  },
  {
    label: '短答',
    history: [
      { isSelf: false, text: '你喜欢草莓吗？' },
      { isSelf: true, text: '喜欢，酸甜的都不错。' },
    ],
    text: '嗯嗯。',
  },
  {
    label: '自然告别',
    history: [],
    text: '我先去睡啦，明天还要早起。',
  },
  {
    label: '没话题',
    history: [
      { isSelf: false, text: '今天也没什么特别的。' },
      { isSelf: true, text: '平平淡淡也不错。' },
    ],
    text: '我一时也想不到聊什么。',
  },
  {
    label: '未说完',
    history: [],
    text: '我刚才想跟你说一件事，后来……',
  },
  {
    label: '轻微分歧',
    history: [
      { isSelf: false, text: '我觉得雨天比晴天舒服。' },
      { isSelf: true, text: '我可能更喜欢晴天一点，晒得到太阳。' },
    ],
    text: '晴天真的没意思，雨天才最好。',
  },
];

function parseLimit(args) {
  let limit = 3;
  let hasLimit = false;
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      console.log('用法：node scripts/eval-flandre-persona.mjs [--limit 1..6]');
      process.exit(0);
    }
    if (arg === '--limit') {
      if (hasLimit || i + 1 >= args.length) throw new Error('--limit 需要一个 1 到 6 的整数。');
      hasLimit = true;
      limit = Number(args[++i]);
    } else if (arg.startsWith('--limit=')) {
      if (hasLimit) throw new Error('--limit 只能指定一次。');
      hasLimit = true;
      limit = Number(arg.slice('--limit='.length));
    } else {
      throw new Error(`未知参数：${arg}`);
    }
  }
  if (!Number.isInteger(limit) || limit < 1 || limit > 6) {
    throw new Error('--limit 必须是 1 到 6 之间的整数。');
  }
  return limit;
}

function readConfig() {
  let raw;
  try {
    raw = fs.readFileSync(CONFIG_FILE, 'utf8').replace(/^\uFEFF/, '');
  } catch (error) {
    if (error?.code === 'ENOENT') {
      throw new Error('缺少 examples/flandre/qq.config.local.json；请创建该文件并填写 baseUrl、model、apiKey。');
    }
    throw new Error('无法读取 examples/flandre/qq.config.local.json。');
  }

  let config;
  try {
    config = JSON.parse(raw);
  } catch {
    throw new Error('examples/flandre/qq.config.local.json 不是有效的 JSON。');
  }
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('qq.config.local.json 顶层必须是 JSON 对象。');
  }

  const requiredString = (key) => {
    const value = config[key];
    if (typeof value !== 'string' || !value.trim()) {
      throw new Error(`qq.config.local.json 缺少有效的 ${key}。`);
    }
    return value.trim();
  };

  const baseUrl = requiredString('baseUrl');
  try {
    const parsed = new URL(baseUrl);
    if (!['http:', 'https:'].includes(parsed.protocol)) throw new Error();
  } catch {
    throw new Error('qq.config.local.json 中的 baseUrl 必须是有效的 HTTP(S) 地址。');
  }

  const positiveInteger = (key, fallback) => {
    const value = config[key] === undefined || config[key] === null || config[key] === ''
      ? fallback
      : Number(config[key]);
    if (!Number.isInteger(value) || value < 1) {
      throw new Error(`qq.config.local.json 中的 ${key} 必须是正整数。`);
    }
    return value;
  };
  const temperature = config.temperature === undefined || config.temperature === null || config.temperature === ''
    ? 0.85
    : Number(config.temperature);
  if (!Number.isFinite(temperature) || temperature < 0) {
    throw new Error('qq.config.local.json 中的 temperature 必须是非负数。');
  }

  return {
    apiKey: requiredString('apiKey'),
    baseUrl,
    model: requiredString('model'),
    temperature,
    maxTokens: positiveInteger('maxTokens', 500),
    maxInputChars: positiveInteger('maxInputChars', 12000),
    rolePath: path.resolve(FLANDRE_DIR, config.rolePath || 'flandre.md'),
  };
}

function ensureReadableFile(file, label) {
  try {
    if (!fs.statSync(file).isFile()) throw new Error();
    fs.accessSync(file, fs.constants.R_OK);
  } catch {
    throw new Error(`${label}不存在或不可读。`);
  }
}

function createBrain(config, role, memory) {
  return new Brain({
    apiKey: config.apiKey,
    baseUrl: config.baseUrl,
    model: config.model,
    temperature: config.temperature,
    maxTokens: config.maxTokens,
    maxInputChars: config.maxInputChars,
    role,
    memory,
  });
}

function safeModelError(error) {
  if (error?.code === 'PERSONA_EVAL_REQUEST_LIMIT') {
    return '已达到 12 次 HTTP 请求上限，评估停止。';
  }
  const status = String(error?.message || '').match(/模型返回\s+(\d{3})/i)?.[1];
  if (status && Number(status) >= 400 && Number(status) < 500) {
    return `HTTP ${status} 客户端错误，评估已中止。`;
  }
  if (status && Number(status) >= 500 && Number(status) < 600) {
    return `HTTP ${status} 服务端错误；Brain 的重试已耗尽，评估停止。`;
  }
  return '模型调用失败（网络错误或响应无效）；评估停止。';
}

async function main() {
  const limit = parseLimit(process.argv.slice(2));
  const config = readConfig();
  ensureReadableFile(config.rolePath, '角色卡文件');
  const personaExtra = readPersonaExtra(PERSONA_EXTRA_FILE);
  const tempMemoryDir = fs.mkdtempSync(path.join(os.tmpdir(), 'flandre-persona-eval-'));
  const originalFetch = globalThis.fetch;
  let requestCount = 0;

  try {
    // Use isolated empty memory and record:false so no real chat history is read or written.
    const memory = new Memory({ dir: tempMemoryDir });
    // Keep the original role-card budget equal between variants. Role.build()
    // counts `extra` inside maxChars, so B gets the extra room explicitly;
    // otherwise its candidate prompt could silently truncate the identity card.
    const roleA = new Role({ cardPath: config.rolePath, maxChars: 12000 });
    const roleB = new Role({
      cardPath: config.rolePath,
      maxChars: 12000 + personaExtra.length,
      extra: personaExtra,
    });
    const brainA = createBrain(config, roleA, memory);
    const brainB = createBrain(config, roleB, memory);

    // Count actual HTTP attempts, including Brain's existing 5xx/network retry.
    globalThis.fetch = async (...args) => {
      if (requestCount >= MAX_REQUESTS) {
        const error = new Error('evaluation request limit reached');
        error.code = 'PERSONA_EVAL_REQUEST_LIMIT';
        throw error;
      }
      requestCount += 1;
      return originalFetch(...args);
    };

    const call = (brain, scenario) => brain.reply({
      key: SYNTHETIC_CONVERSATION_KEY,
      userId: SYNTHETIC_USER_ID,
      userName: '测试朋友',
      text: scenario.text,
      history: scenario.history,
      platform: '【内部控制格式，仅供程序解析，不是对话内容】正常回复始终遵循芙兰角色卡，不要向用户解释这些格式。若没有自然、必要的接话，可只输出 [[silent]]。若确实值得稍后联系，另起一行输出 [[schedule:毫秒:意图:要做的事]]，意图只能是 follow-up、check-in 或 reminder；也兼容 [[schedule:毫秒:要做的事]]。不要为了显得主动而安排任务。若形成关于对方的稳定信息，另起一行输出 [[remember:trait:内容]]，trait 可为 fact、topic 或 pending。控制行不会发给用户。',
      record: false,
    });

    for (let index = 0; index < limit; index += 1) {
      const scenario = SCENARIOS[index];
      const first = index % 2 === 0
        ? [['A', brainA], ['B', brainB]]
        : [['B', brainB], ['A', brainA]];
      const results = {};
      for (const [variant, brain] of first) {
        let result;
        try {
          result = await call(brain, scenario);
        } catch (error) {
          throw new Error(`${scenario.label} · ${variant}：${safeModelError(error)}`);
        }
        results[variant] = result.silent ? '（静默）' : (result.text || '（空回复）');
      }
      console.log(`\n[${index + 1}/${limit}] ${scenario.label}`);
      console.log(`A: ${results.A}`);
      console.log(`B: ${results.B}`);
    }

    console.log(`\n完成：${limit} 个合成场景，HTTP 请求 ${requestCount}/${MAX_REQUESTS}。`);
  } finally {
    globalThis.fetch = originalFetch;
    fs.rmSync(tempMemoryDir, { recursive: true, force: true });
  }
}

main().catch((error) => {
  console.error(error?.message || '评估失败。');
  process.exitCode = 1;
});

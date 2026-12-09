#!/usr/bin/env node
// 芙兰 MVP：本地多轮聊天。只使用 companion 的 Brain / Memory / Role。
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { Brain } from '../../packages/companion/src/brain.js';
import { Memory } from '../../packages/companion/src/memory.js';
import { Role } from '../../packages/companion/src/role.js';
import { Humanizer } from '../../packages/companion/src/humanize.js';
import { AgentLoop } from '../../packages/companion/src/agent-loop.js';
import { bindDeferredContext, createEventRecorder, createWakeDecisionGate, hasDeferredReplyContext, hasModelConfig, loadSharedModelConfig, loadSharedStorageConfig, resolveMemoryIdentity, withDeferredSituation } from './runtime-config.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)));
const readJson = (file) => {
  try { return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')); }
  catch { return {}; }
};

export function loadConfig({ root = ROOT, env = process.env } = {}) {
  const local = readJson(path.join(root, 'config.local.json'));
  const example = readJson(path.join(root, 'config.example.json'));
  const cfg = { ...example, ...local };
  return {
    ...cfg,
    ...loadSharedModelConfig({ root, env, fallback: cfg }),
    ...loadSharedStorageConfig({ root, fallback: cfg }),
    maxInputChars: Number(env.LLM_MAX_INPUT_CHARS || cfg.maxInputChars) || 24000,
  };
}

export function createLocalCore({
  config, brain, memory, humanizer = new Humanizer({ enabled: false }), onReply = () => {},
  decideWake = ({ text }) => ({ decision: 'speak', topic: text }),
  record = createEventRecorder(path.join(config.dataDir, 'events-local.jsonl')), onMaintenanceJob,
}) {
  if (!config || !brain || !memory) throw new TypeError('createLocalCore requires config, brain, and memory');
  const userId = String(config.userId || 'local-user');
  const memoryUserId = resolveMemoryIdentity(config, 'cli', userId);
  const userName = String(config.userName || '朋友');
  const key = `local:${userId}`;
  let history = memory.recentHistory(key);
  const evaluateWake = createWakeDecisionGate({ decideWake, record });
  const loop = new AgentLoop({
    key,
    lifecycleFile: path.join(config.dataDir, 'lifecycle-local.json'),
    onMaintenanceJob,
    onTurn: async (batch, { events, signal }) => {
      const last = batch.at(-1);
      const event = events.at(-1);
      const { deferredInputs, wakeRequest } = loop.lifecycleSnapshot();
      const deferred = deferredInputs.find((entry) => entry.eventId === event.eventId);
      if (deferred) {
        delayed.confirm(event.eventId);
        return;
      }
      const text = String(last?.text ?? '');
      const receipt = (status, reason) => record({ type: 'delivery', channel: 'cli', key, ...event, status, reason });
      const context = delayed.collect(deferredInputs);
      if (wakeRequest?.eventId === event.eventId) {
        const decision = await evaluateWake({ channel: 'cli', key, wakeRequest, text, signal, deferredMessages: context.deferredMessages,
          history: history.map((entry) => ({ ...entry })) });
        if (!decision.accepted || decision.decision !== 'speak') {
          if (decision.provided && decision.accepted) delayed.consume(context.groups, decision.decision, event.eventId);
          receipt('skipped', decision.reason ?? decision.decision);
          return;
        }
      }
      let result;
      try {
        result = await brain.reply({ key, userId: memoryUserId, userName, text, history, signal,
          ...(memoryUserId !== userId ? { includeMemoryInteractions: false } : {}),
          deferredMessages: context.deferredMessages,
          situation: withDeferredSituation('你在和熟悉的人进行本地文字对话。这里是芙兰自己的本地窗口。', context.deferredMessages) });
      } catch (error) {
        receipt('skipped', 'model-failed');
        throw error;
      }
      history.push({ isSelf: false, text });
      if (!result.silent && result.text) history.push({ isSelf: true, text: result.text });
      history = history.slice(-20);
      if (result.silent || !result.text || signal.aborted) {
        if (!signal.aborted && hasDeferredReplyContext(result)) delayed.consume(context.groups, 'silence', event.eventId);
        receipt('skipped', signal.aborted ? 'aborted' : 'silent');
        return;
      }
      try {
        await onReply(humanizer.split(result.text).join('\n       '), result);
      } catch (error) {
        receipt('failed', 'output-failed');
        throw error;
      }
      receipt('sent');
      if (hasDeferredReplyContext(result)) delayed.consume(context.groups, 'speak', event.eventId);
    },
  });
  const delayed = bindDeferredContext(loop, { channel: 'cli', record });
  return {
    loop,
    get status() { return loop.lifecycleSnapshot().status; },
    send(text, { eventId = randomUUID(), receivedAt = new Date().toISOString() } = {}) {
      const { wakeRequest, deferredInputs } = loop.lifecycleSnapshot();
      if (loop.inbox.has(eventId) || wakeRequest?.eventId === eventId
        || deferredInputs.some((entry) => entry.eventId === eventId)) return true;
      return loop.followup({ text: String(text) }, { eventId, receivedAt });
    },
    reset() { history = []; },
    async sleep(jobs = []) { return loop.sleep(jobs); },
    async wait() { await loop.whenIdle(); },
    async close() { await loop.close(); },
  };
}

function printHelp() {
  console.log('\n命令：/help 查看帮助，/reset 清除本轮上下文，/sleep 进入浅睡眠，/exit 退出。');
  console.log('记忆会保存在 examples/flandre/data/，只在本机使用。\n');
}

export async function main({ config: cfg = loadConfig(), brain: injectedBrain, memory: injectedMemory,
  decideWake = null, onMaintenanceJob, input = process.stdin, output = process.stdout } = {}) {
  if (process.argv.includes('--check')) {
    const role = new Role({ cardPath: cfg.rolePath, maxChars: 12000 });
    const lint = role.lint();
    console.log(lint.ok ? '角色卡检查通过。' : lint.warn.join('\n'));
    return;
  }
  if (!injectedBrain && !hasModelConfig(cfg)) {
    console.error('请在 core.config.local.json 或 LLM_* 环境变量中配置 API key、baseUrl 和 model。');
    process.exitCode = 2;
    return;
  }

  const role = new Role({ cardPath: cfg.rolePath, maxChars: 12000 });
  const lint = role.lint();
  if (!lint.ok) console.error('角色卡提醒：\n' + lint.warn.map((x) => '  - ' + x).join('\n'));
  const memory = injectedMemory ?? new Memory({ dir: cfg.dataDir, layoutVersion: cfg.memoryLayoutVersion });
  const brain = injectedBrain ?? new Brain({
    apiKey: cfg.apiKey,
    baseUrl: cfg.baseUrl,
    model: cfg.model,
    temperature: cfg.temperature,
    maxTokens: cfg.maxTokens,
    maxInputChars: cfg.maxInputChars,
    role,
    memory,
  });
  // CLI 只切分输出，不模拟输入延迟；网页/QQ transport 可调用 Humanizer.say。
  const human = new Humanizer({ enabled: false, ...(cfg.humanize || {}) });
  console.log(`芙兰 MVP · ${cfg.model} @ ${cfg.baseUrl}`);
  console.log(`记忆目录：${cfg.dataDir}`);
  console.log('她刚来到现实世界，先和她聊几句吧。输入 /help 查看命令。\n');

  const core = createLocalCore({
    config: cfg,
    brain,
    memory,
    humanizer: human,
    decideWake,
    onMaintenanceJob,
    record: createEventRecorder(path.join(cfg.dataDir, 'events-local.jsonl')),
    onReply: (text) => output.write('芙兰 > ' + text + '\n'),
  });

  const rl = readline.createInterface({ input, output, prompt: '你 > ' });
  rl.prompt();
  for await (const line of rl) {
    const text = line.trim();
    if (!text) { rl.prompt(); continue; }
    if (text === '/exit' || text === '/quit') break;
    if (text === '/help') { printHelp(); rl.prompt(); continue; }
    if (text === '/reset') { core.reset(); console.log('（只清除本轮上下文，长期记忆仍保留）\n'); rl.prompt(); continue; }
    if (text === '/sleep') {
      const result = await core.sleep();
      console.log(result.ok ? '芙兰进入浅睡眠。下一条消息可以唤醒她。' : '暂时无法进入睡眠。');
      rl.prompt();
      continue;
    }
    core.send(text);
    await core.wait();
    if (!rl.closed) rl.prompt();
  }
  rl.close();
  await core.close();
  console.log('\n芙兰：那下次再聊。');
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => { console.error(error?.stack || error); process.exitCode = 1; });
}

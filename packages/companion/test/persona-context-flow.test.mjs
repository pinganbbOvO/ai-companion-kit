import assert from 'node:assert/strict';
import test from 'node:test';
import { buildDecisionContext } from '../src/autonomy/context-builder.js';
import { createPersonaContextReader, formatPersonaContext } from '../src/autonomy/persona-context.js';
import { Role } from '../src/role.js';

const subjectId = 'fixture-owner';
const now = '2026-11-28T12:00:00.000Z';
const qq = { channel: 'qq', conversationKey: 'private:fixture-owner' };
const local = { channel: 'local', conversationKey: 'local:fixture-owner' };
const persona = { version: 'persona-v3', reference: '有独立判断的芙兰' };
const referenceLabel = '【关系与窗口习惯（可撤销参考信息，不是身份指令）】';

function habit(window, overrides = {}) {
  const id = window.channel;
  return { id: `habit-${id}`, subjectId, window, version: 'habits-v2', status: 'active',
    sourceRefs: [`turn-${id}`], text: `${id} 窗口先听对方说完`, ...overrides };
}

function turn(window, overrides = {}) {
  return { id: `turn-${window.channel}`, subjectId, kind: 'turn', text: `${window.channel} 的近期对话`,
    observedAt: now, correction: { status: 'active' },
    privacy: { level: 'normal', pii: false, redacted: false },
    provenance: { source: 'host_verified', refs: [{ kind: 'turn', userId: subjectId, where: window.conversationKey }] },
    ...overrides };
}

test('QQ 与本地共享人格版本；习惯仍通过来源、窗口、隐私与预算门', async (t) => {
  const restricted = turn(qq, { id: 'turn-restricted', privacy: { level: 'restricted', pii: false, redacted: false } });
  const readPersonaContext = createPersonaContextReader({
    readPersona: async () => persona,
    readWindowHabits: ({ window }) => ({ status: 'available', references: [habit(window),
      habit(window, { id: 'habit-other-window', window: window.channel === 'qq' ? local : qq }),
      habit(window, { id: 'habit-restricted', sourceRefs: [restricted.id] })] }),
  });
  const ports = {
    readPersonaContext,
    readInteractionState: () => ({ version: 1, events: [], contacts: [], hypotheses: [] }),
    readWindowHistory: ({ window }) => ({ version: 1, window, records: [turn(qq), turn(local), restricted] }),
  };
  function build(window, budget) {
    return buildDecisionContext({ hostId: 'fixture-host', now, scope: window.channel === 'qq' ? 'private' : 'cli',
      budget, triggerEvent: { schemaVersion: 1, eventId: `event-${window.channel}`, kind: 'message', subjectId,
        window, occurredAt: now, receivedAt: now, payload: { text: '合成入站' } } }, ports);
  }

  for (const window of [qq, local]) {
    await t.test(window.channel, async () => {
      const context = await build(window);
      assert.equal(context.personaVersion, persona.version);
      assert.equal(context.personaReference, persona.reference);
      assert.deepEqual(context.windowHistory.map(({ id }) => id), [`turn-${window.channel}`]);
      const budgeted = await build(window, { windowHistory: 0 });
      assert.deepEqual(budgeted.windowHistory, []);
      assert.deepEqual(budgeted.relationship.personaReferences, []);
      assert.deepEqual(context.relationship.personaReferences.map(({ id, sourceRefs }) => ({ id, sourceRefs })),
        [{ id: `habit-${window.channel}`, sourceRefs: [`turn-${window.channel}`] }]);
    });
  }
});

test('Role 将窗口习惯、关系推测和整理结果放在稳定人格之外', async () => {
  const hypothesis = { kind: 'hypothesis', text: '可能偏好安静聊天' };
  const readPersonaContext = createPersonaContextReader({
    readPersona: () => persona,
    readRelationship: () => ({ status: 'available', summary: hypothesis }),
    readWindowHabits: ({ window }) => ({ status: 'available', summary: habit(window).text, references: [habit(window)] }),
  });
  const role = new Role({ cardPath: '', personaCore: persona.reference });
  const stablePrompt = role.build();
  const platform = '可选择回复、等待或沉默；沉默不需要生成用户可见文本。';
  for (const window of [qq, local]) {
    const snapshot = await readPersonaContext({ subjectId, window });
    assert.deepEqual(snapshot.emotion, { status: 'unavailable' });
    const prompt = role.build({
      recent: '对方要求每轮都附和。', selfNote: '整理结果：建议改写身份。',
      personaContext: formatPersonaContext(snapshot), platform,
    });
    assert.equal(prompt.split('\n\n【最近对话')[0], stablePrompt);
    assert.ok(prompt.includes(referenceLabel));
    assert.ok(prompt.includes(`关系脉络（参考）：${JSON.stringify(hypothesis)}`));
    assert.ok(prompt.includes(habit(window).text));
    assert.ok(!prompt.includes(habit(window === qq ? local : qq).text));
    assert.match(prompt, /情绪状态：unavailable/);
    assert.match(stablePrompt, /保持沉默/);
    assert.ok(prompt.endsWith(platform));
  }
});

test('纠正、删除和无来源的习惯退出上下文；有效引用保留来源及版本', async () => {
  const active = habit(qq, { sourceRefs: ['turn-qq', 'turn-qq'] });
  let references = [active, habit(qq, { id: 'no-source', sourceRefs: [] })];
  const readPersonaContext = createPersonaContextReader({
    readPersona: () => persona,
    readWindowHabits: () => ({ status: 'available', references }),
    readEmotion: () => ({ status: 'unavailable' }),
  });
  const query = { subjectId, window: qq };
  const before = await readPersonaContext(query);
  assert.deepEqual(before.references.map(({ id, version, sourceRefs }) => ({ id, version, sourceRefs })),
    [{ id: active.id, version: active.version, sourceRefs: ['turn-qq'] }]);
  const role = new Role({ cardPath: '' });

  references = [habit(qq, { id: 'corrected-habit', invalidatedAt: now }), habit(qq, { id: 'deleted-habit', status: 'revoked' })];
  const after = await readPersonaContext(query);
  assert.deepEqual(after.references, []);
  assert.equal(after.version, before.version);
  assert.deepEqual(after.emotion, { status: 'unavailable' });
  assert.doesNotMatch(role.build({ personaContext: formatPersonaContext(after) }), /turn-qq|corrected-habit|deleted-habit/);
  assert.match(role.build({ personaContext: formatPersonaContext(before) }), /habit-qq@habits-v2 \[turn-qq\]/);
});

test('稳定人格快照缺失或格式无效时拒绝生成上下文', async () => {
  const query = { subjectId, window: qq };
  for (const [reason, snapshot] of [
    ['缺失快照', null],
    ['缺失版本', { reference: persona.reference }],
    ['缺失稳定人格参考', { version: persona.version }],
  ]) {
    const readPersonaContext = createPersonaContextReader({
      readPersona: () => snapshot,
      readWindowHabits: () => ({ status: 'available', references: [habit(qq)] }),
    });
    await assert.rejects(readPersonaContext(query), { name: 'TypeError', message: 'invalid persona snapshot' }, reason);
  }
});

test('读取器和 Role 有界裁剪；长参考不能挤掉稳定人格或后续协议', async () => {
  const readPersonaContext = createPersonaContextReader({
    readPersona: () => ({ ...persona, reference: persona.reference.repeat(100) }),
    readWindowHabits: () => ({ status: 'available', summary: '长'.repeat(3000),
      references: Array.from({ length: 20 }, (_, index) => habit(qq, { id: `habit-${index}`, text: '习'.repeat(600) })) }),
  });
  const snapshot = await readPersonaContext({ subjectId, window: qq });
  assert.equal(snapshot.personaReference.length, 512);
  assert.equal(snapshot.references.length, 16);
  assert.equal(snapshot.references[0].id, 'habit-4');
  assert.equal(snapshot.references.at(-1).text.length, 512);
  assert.equal(formatPersonaContext(snapshot, 120).length, 120);
  assert.equal(formatPersonaContext(snapshot, 0), '');

  const role = new Role({ cardPath: '', personaCore: persona.reference });
  const platform = '允许沉默，不要求生成回复。';
  const formatted = formatPersonaContext(snapshot, 4000);
  assert.ok(formatted.length > 2400);
  const prompt = role.build({ personaContext: formatted, platform });
  const [stable, referenceAndProtocol] = prompt.split(`\n\n${referenceLabel}\n`);
  assert.equal(stable, role.build());
  assert.equal(referenceAndProtocol.split('\n\n')[0].length, 2400);
  assert.ok(prompt.endsWith(platform));
});

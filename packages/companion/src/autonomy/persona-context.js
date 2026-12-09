const MAX_REFERENCES = 16;
const MAX_REFERENCE_CHARS = 512;

function activeReference(reference) {
  return reference && typeof reference === 'object'
    && typeof reference.id === 'string' && reference.id.length > 0
    && reference.status === 'active'
    && reference.invalidatedAt == null
    && reference.sourceRefs instanceof Array && reference.sourceRefs.length > 0
    && reference.sourceRefs.every((source) => typeof source === 'string' && source.length > 0);
}

function boundedReferences(references) {
  if (!Array.isArray(references)) return [];
  return references.filter(activeReference).slice(-MAX_REFERENCES).map((item) => ({
    id: item.id,
    subjectId: item.subjectId,
    window: item.window == null ? undefined : {
      channel: item.window.channel,
      conversationKey: item.window.conversationKey,
    },
    status: item.status,
    version: String(item.version ?? '1'),
    text: String(item.text ?? '').slice(0, MAX_REFERENCE_CHARS),
    sourceRefs: [...new Set(item.sourceRefs)],
  })).filter((item) => item.text.trim());
}

export function createPersonaContextReader({ readPersona, readRelationship, readWindowHabits, readEmotion } = {}) {
  return async function readPersonaContext(query) {
    if (typeof readPersona !== 'function') throw new TypeError('readPersona is required');
    const [persona, relationship, habits, emotion] = await Promise.all([
      readPersona(query),
      typeof readRelationship === 'function' ? readRelationship(query) : null,
      typeof readWindowHabits === 'function' ? readWindowHabits(query) : null,
      typeof readEmotion === 'function' ? readEmotion(query) : null,
    ]);
    if (!persona || typeof persona.version !== 'string' || typeof persona.reference !== 'string') {
      throw new TypeError('invalid persona snapshot');
    }
    const references = boundedReferences([...(relationship?.references ?? []), ...(habits?.references ?? [])]);
    const emotionSnapshot = emotion?.status === 'available'
      && typeof emotion.schemaId === 'string' && typeof emotion.version === 'string'
      ? { status: 'available', schemaId: emotion.schemaId, version: emotion.version, state: emotion.state }
      : { status: 'unavailable' };
    const relation = relationship?.status === 'available' ? relationship.summary : null;
    const windowHabits = habits?.status === 'available' ? habits.summary : null;
    const context = {
      version: persona.version,
      personaReference: persona.reference.slice(0, 512),
      references,
      relationship: relation,
      windowHabits,
      emotion: emotionSnapshot,
    };
    return context;
  };
}

export function formatPersonaContext(context, maxChars = 2400) {
  if (!context || typeof context !== 'object' || !Number.isSafeInteger(maxChars) || maxChars < 0) return '';
  const lines = [`人格版本：${String(context.version ?? 'unavailable')}`];
  if (context.relationship != null) lines.push(`关系脉络（参考）：${JSON.stringify(context.relationship)}`);
  if (context.windowHabits != null) lines.push(`当前窗口习惯（参考）：${JSON.stringify(context.windowHabits)}`);
  for (const reference of boundedReferences(context.references)) {
    lines.push(`可撤销习惯引用 ${reference.id}@${reference.version} [${reference.sourceRefs.join(', ')}]：${reference.text}`);
  }
  const emotion = context.emotion?.status === 'available'
    && typeof context.emotion.schemaId === 'string' && typeof context.emotion.version === 'string'
    ? `可用，架构 ${context.emotion.schemaId}，版本 ${context.emotion.version}；状态按原结构提供。`
    : 'unavailable；不模拟或补造情绪状态。';
  lines.push(`情绪状态：${emotion}`);
  return lines.join('\n').slice(0, maxChars);
}

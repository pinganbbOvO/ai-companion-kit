const DECISIONS = new Set(['speak', 'wait', 'silence']);

function asTime(value) {
  if (value == null) return null;
  const parsed = typeof value === 'number' ? value : Date.parse(value);
  return Number.isFinite(parsed) ? parsed : null;
}

function topicKey(value) {
  return String(value ?? '').trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function rejected(reason) {
  return { accepted: false, reason, decision: 'silence' };
}

/**
 * Validate a model-authored proactive decision without generating or delivering it.
 * The caller owns persistence, scheduling, model prompting, and transport effects.
 */
export function validateProactiveDecision(proposal, context = {}) {
  if (!proposal || typeof proposal !== 'object' || Array.isArray(proposal)) {
    return rejected('invalid-proposal');
  }

  const decision = String(proposal.decision ?? '');
  if (!DECISIONS.has(decision)) return rejected('invalid-decision');

  const now = asTime(context.now ?? Date.now());
  if (now == null) return rejected('invalid-clock');

  if (context.userRefused === true || context.userRequestedSilence === true) {
    return rejected('user-refused');
  }

  const generatedAt = asTime(proposal.generatedAt);
  if (proposal.generatedAt != null && generatedAt == null) return rejected('invalid-generated-at');
  if (generatedAt != null && generatedAt > now) return rejected('future-proposal');

  const expiresAt = asTime(proposal.expiresAt);
  if (proposal.expiresAt != null && expiresAt == null) return rejected('invalid-expiry');
  if (expiresAt != null && expiresAt <= now) return rejected('expired');

  const latestUserActivityAt = asTime(context.latestUserActivityAt);
  if (context.latestUserActivityAt != null && latestUserActivityAt == null) {
    return rejected('invalid-user-activity-time');
  }
  if (latestUserActivityAt != null && generatedAt != null && latestUserActivityAt > generatedAt) {
    return rejected('stale-after-user-activity');
  }

  const proposalId = String(proposal.proposalId ?? '').trim();
  const seenProposalIds = new Set((context.seenProposalIds ?? []).map(String));
  if (proposalId && seenProposalIds.has(proposalId)) return rejected('duplicate-proposal');

  const key = topicKey(proposal.topic);
  const seenTopicKeys = new Set((context.seenTopicKeys ?? []).map(topicKey));
  if (decision === 'speak' && !key) return rejected('missing-topic');
  if (decision === 'speak' && key && seenTopicKeys.has(key)) return rejected('duplicate-topic');

  const suggestedAt = asTime(proposal.suggestedAt);
  if (proposal.suggestedAt != null && suggestedAt == null) return rejected('invalid-suggested-at');
  if (suggestedAt != null && suggestedAt < now) return rejected('suggestion-in-past');

  return {
    accepted: true,
    decision,
    proposalId: proposalId || null,
    topic: decision === 'speak' ? String(proposal.topic).trim() : null,
    suggestedAt: suggestedAt == null ? null : new Date(suggestedAt).toISOString(),
    expiresAt: expiresAt == null ? null : new Date(expiresAt).toISOString(),
    generatedAt: generatedAt == null ? null : new Date(generatedAt).toISOString(),
  };
}

export const PROACTIVE_DECISIONS = Object.freeze([...DECISIONS]);

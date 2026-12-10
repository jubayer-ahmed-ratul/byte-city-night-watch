const { getDhakaHour } = require('../utils/time');

const FORBIDDEN_PATH_KEYS = new Set(['__proto__', 'constructor', 'prototype']);

const DECISION_SEVERITY = {
  APPROVE: 1,
  HOLD: 2,
  DECLINE: 3,
};

function getNestedPath(obj, pathStr) {
  if (!obj || typeof obj !== 'object') {
    return null;
  }
  const parts = pathStr.split('.');
  let current = obj;
  for (const part of parts) {
    if (FORBIDDEN_PATH_KEYS.has(part)) {
      return null;
    }
    if (current === null || current === undefined || typeof current !== 'object') {
      return null;
    }
    if (!Object.prototype.hasOwnProperty.call(current, part)) {
      return null;
    }
    current = current[part];
  }
  return current === undefined ? null : current;
}

function getAccountFromSession(session, accountId) {
  if (!session || !session.accounts || !accountId) {
    return null;
  }
  if (session.accounts instanceof Map) {
    return session.accounts.get(accountId) || null;
  }
  if (typeof session.accounts === 'object') {
    return Object.prototype.hasOwnProperty.call(session.accounts, accountId)
      ? session.accounts[accountId]
      : null;
  }
  return null;
}

function resolveFact(factName, context) {
  const { event, session, facts = {}, features = {} } = context;

  if (Object.prototype.hasOwnProperty.call(facts, factName)) {
    const val = facts[factName];
    return val === undefined ? null : val;
  }

  if (factName.startsWith('f.') && Object.prototype.hasOwnProperty.call(features, factName)) {
    const val = features[factName];
    return val === undefined ? null : val;
  }

  if (factName.startsWith('event.')) {
    return getNestedPath(event, factName.slice('event.'.length));
  }

  if (factName === 'account.balance') {
    const acc = getAccountFromSession(session, event && event.account_id);
    return acc && typeof acc.available_balance === 'number' ? acc.available_balance : null;
  }

  if (factName === 'txn.hour') {
    return event && event.ts ? getDhakaHour(event.ts) : null;
  }

  if (factName === 'counterparty.confirmed_fraud') {
    if (!event || event.type !== 'TRANSFER') {
      return null;
    }
    const cpAccountId =
      event.counterparty && typeof event.counterparty.account_id === 'string'
        ? event.counterparty.account_id
        : null;
    if (!cpAccountId) {
      return null;
    }
    const list =
      session && Array.isArray(session.confirmedFraudPayees)
        ? session.confirmedFraudPayees
        : [];
    return list.includes(cpAccountId);
  }

  return null;
}

function evaluateLeaf(leaf, factValues) {
  const { fact, op, value } = leaf;
  const factVal = factValues[fact];

  if (op === 'is_missing') {
    const missing = factVal === null || factVal === undefined;
    return value === false ? !missing : missing;
  }

  // Strict types: missing/null/type-mismatch is false for all operators except is_missing
  if (factVal === null || factVal === undefined) {
    return false;
  }

  switch (op) {
    case 'eq':
      return typeof factVal === typeof value && factVal === value;

    case 'neq':
      return typeof factVal === typeof value && factVal !== value;

    case 'gt':
      return (
        typeof factVal === 'number' &&
        Number.isFinite(factVal) &&
        typeof value === 'number' &&
        factVal > value
      );

    case 'gte':
      return (
        typeof factVal === 'number' &&
        Number.isFinite(factVal) &&
        typeof value === 'number' &&
        factVal >= value
      );

    case 'lt':
      return (
        typeof factVal === 'number' &&
        Number.isFinite(factVal) &&
        typeof value === 'number' &&
        factVal < value
      );

    case 'lte':
      return (
        typeof factVal === 'number' &&
        Number.isFinite(factVal) &&
        typeof value === 'number' &&
        factVal <= value
      );

    case 'in':
      if (!Array.isArray(value) || value.length === 0) {
        return false;
      }
      return value.some((item) => typeof item === typeof factVal && item === factVal);

    case 'not_in':
      if (!Array.isArray(value)) {
        return false;
      }
      if (value.length === 0) {
        return true;
      }
      return value.every((item) => typeof item !== typeof factVal || item !== factVal);

    case 'contains_any': {
      if (!Array.isArray(value) || value.length === 0 || typeof factVal !== 'string') {
        return false;
      }
      const normFact = factVal.normalize('NFC').toLowerCase();
      return value.some(
        (item) => typeof item === 'string' && normFact.includes(item.normalize('NFC').toLowerCase())
      );
    }

    default:
      return false;
  }
}

function evaluateCondition(node, factValues) {
  if (!node || typeof node !== 'object') {
    return false;
  }
  if (Array.isArray(node.all)) {
    return node.all.every((child) => evaluateCondition(child, factValues));
  }
  if (Array.isArray(node.any)) {
    return node.any.some((child) => evaluateCondition(child, factValues));
  }
  if (node.not !== undefined) {
    return !evaluateCondition(node.not, factValues);
  }
  return evaluateLeaf(node, factValues);
}

function collectEnabledFacts(rules) {
  const factSet = new Set();
  for (const rule of rules) {
    if (!rule || rule.enabled === false) {
      continue;
    }
    if (Array.isArray(rule.referencedFacts)) {
      for (const f of rule.referencedFacts) {
        factSet.add(f);
      }
    }
  }
  return Array.from(factSet).sort();
}

/**
 * Evaluate compiled rules against event, session, and computed facts/features.
 */
function evaluateRules(compiledRules, context = {}) {
  const rules = Array.isArray(compiledRules) ? [...compiledRules] : [];

  rules.sort((a, b) => {
    if (a.priority !== b.priority) {
      return a.priority - b.priority;
    }
    if (a.id < b.id) return -1;
    if (a.id > b.id) return 1;
    return 0;
  });

  const enabledFacts = collectEnabledFacts(rules);
  const evalFacts = {};
  const responseFacts = {};
  for (const factName of enabledFacts) {
    const val = resolveFact(factName, context);
    evalFacts[factName] = val;
    if (!factName.startsWith('event.')) {
      responseFacts[factName] = val;
    }
  }

  const matchedRules = [];

  for (const rule of rules) {
    if (!rule || rule.enabled === false) {
      continue;
    }
    const matched = evaluateCondition(rule.condition, evalFacts);
    if (matched) {
      matchedRules.push({
        id: rule.id,
        priority: rule.priority,
        decision: rule.outcome.decision,
        reason: rule.outcome.reason,
        freeze: Boolean(rule.outcome.freeze),
      });
      if (rule.stop) {
        break;
      }
    }
  }

  if (matchedRules.length === 0) {
    const defaultOutcome =
      context.defaultOutcome ||
      (context.session && context.session.defaultDecision) ||
      { decision: 'APPROVE', reason: 'NONE' };

    return {
      decision: defaultOutcome.decision || 'APPROVE',
      reason_codes: [defaultOutcome.reason || 'NONE'],
      matched_rules: [],
      freeze: false,
      facts: responseFacts,
      explanation: `No rules matched; default decision ${defaultOutcome.decision || 'APPROVE'}.`,
    };
  }

  let finalDecision = 'APPROVE';
  let maxSeverity = 0;
  for (const m of matchedRules) {
    const sev = DECISION_SEVERITY[m.decision] || 0;
    if (sev > maxSeverity) {
      maxSeverity = sev;
      finalDecision = m.decision;
    }
  }

  const reasonCodes = [];
  const seenReasons = new Set();
  let freeze = false;

  for (const m of matchedRules) {
    if (m.decision === finalDecision) {
      if (m.reason && !seenReasons.has(m.reason)) {
        seenReasons.add(m.reason);
        reasonCodes.push(m.reason);
      }
      if (finalDecision === 'DECLINE' && m.freeze) {
        freeze = true;
      }
    }
  }

  if (reasonCodes.length === 0) {
    reasonCodes.push('NONE');
  }

  const summaryParts = matchedRules.map(
    (m) => `${m.id} (${m.decision}: ${m.reason}${m.freeze ? ', FREEZE' : ''})`
  );

  return {
    decision: finalDecision,
    reason_codes: reasonCodes,
    matched_rules: matchedRules.map((m) => m.id),
    freeze,
    facts: responseFacts,
    explanation: `Matched rules: ${summaryParts.join('; ')}.`,
  };
}

module.exports = {
  evaluateRules,
  evaluateCondition,
  resolveFact,
};

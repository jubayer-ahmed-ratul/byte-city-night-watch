const { getDhakaHourBucket } = require('../utils/time');
const { computeFeaturesAndFacts } = require('./feature.service');
const { evaluateRules } = require('./rule-evaluator.service');

const MONEY_IN_TYPES = new Set(['SALARY_CREDIT', 'REMITTANCE_IN']);
const MONEY_OUT_TYPES = new Set(['TRANSFER', 'MFS_CASHOUT', 'CARD_TXN', 'BILL_PAY']);

function getAccount(session, accountId) {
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

function saveAccount(session, account) {
  if (session.accounts instanceof Map) {
    session.accounts.set(account.account_id, account);
  }
}

function getHourlyHoldCount(hourlyHoldCounts, bucket) {
  if (!hourlyHoldCounts || !bucket) return 0;
  if (hourlyHoldCounts instanceof Map) {
    return hourlyHoldCounts.get(bucket) || 0;
  }
  if (typeof hourlyHoldCounts === 'object') {
    return hourlyHoldCounts[bucket] || 0;
  }
  return 0;
}

function incrementHourlyHoldCount(session, bucket) {
  if (!session.hourlyHoldCounts) {
    session.hourlyHoldCounts = new Map();
  }
  const current = getHourlyHoldCount(session.hourlyHoldCounts, bucket);
  if (session.hourlyHoldCounts instanceof Map) {
    session.hourlyHoldCounts.set(bucket, current + 1);
  } else {
    session.hourlyHoldCounts[bucket] = current + 1;
  }
}

function collectEnabledFacts(rules) {
  const factSet = new Set();
  if (!Array.isArray(rules)) return [];
  for (const rule of rules) {
    if (!rule || rule.enabled === false) continue;
    if (Array.isArray(rule.referencedFacts)) {
      for (const f of rule.referencedFacts) {
        factSet.add(f);
      }
    }
  }
  return Array.from(factSet).sort();
}

/**
 * Execute the money-event decision pipeline and apply state/ledger updates on session.
 */
function processMoneyEvent(event, session) {
  const account = getAccount(session, event.account_id);

  // 1. Money-in: credit amount regardless of frozen status
  if (MONEY_IN_TYPES.has(event.type)) {
    account.available_balance += event.amount;
    saveAccount(session, account);

    return {
      decision: 'APPROVE',
      reason_codes: ['NONE'],
      matched_rules: [],
      actions: [],
      balance_after: account.available_balance,
      facts: {},
      explanation: `Credited ${event.amount} via ${event.type}.`,
    };
  }

  // 2. Frozen check
  if (account.frozen) {
    return {
      decision: 'DECLINE',
      reason_codes: ['ACCOUNT_FROZEN'],
      matched_rules: [],
      actions: [],
      balance_after: account.available_balance,
      facts: {},
      explanation: `Account ${event.account_id} is frozen.`,
    };
  }

  // 3. Funds check
  if (account.available_balance < event.amount) {
    return {
      decision: 'DECLINE',
      reason_codes: ['INSUFFICIENT_FUNDS'],
      matched_rules: [],
      actions: [],
      balance_after: account.available_balance,
      facts: {},
      explanation: `Insufficient funds on account ${event.account_id}.`,
    };
  }

  // 4. Rule evaluation
  const activeRules = Array.isArray(session.activeRules) ? session.activeRules : [];
  const enabledFacts = collectEnabledFacts(activeRules);
  const { facts, features } = computeFeaturesAndFacts(enabledFacts, event, session);
  const evalResult = evaluateRules(activeRules, { event, session, facts, features });

  let finalDecision = evalResult.decision;
  let reasonCodes = evalResult.reason_codes;
  let explanation = evalResult.explanation;
  const matchedRules = evalResult.matched_rules;

  // 5. Hold capacity check
  const dhakaBucket = getDhakaHourBucket(event.ts);
  if (finalDecision === 'HOLD') {
    const capacity =
      session.config && typeof session.config.hold_capacity_per_hour === 'number'
        ? session.config.hold_capacity_per_hour
        : 0;
    const used = getHourlyHoldCount(session.hourlyHoldCounts, dhakaBucket);
    if (used >= capacity) {
      finalDecision = 'APPROVE';
      reasonCodes = ['HOLD_CAPACITY_EXCEEDED'];
      explanation = `${explanation} Hold capacity exhausted for ${dhakaBucket}; downgraded to APPROVE.`;
    }
  }

  // 6. Freeze on decline
  const actions = [];
  if (finalDecision === 'DECLINE' && evalResult.freeze) {
    account.frozen = true;
    saveAccount(session, account);
    actions.push({ type: 'FREEZE', account_id: event.account_id });
  }

  // 7. Ledger updates
  if (finalDecision === 'APPROVE') {
    account.available_balance -= event.amount;
    saveAccount(session, account);

    if (
      event.type === 'TRANSFER' &&
      event.rail === 'INTERNAL' &&
      event.counterparty &&
      event.counterparty.account_id
    ) {
      const recipient = getAccount(session, event.counterparty.account_id);
      if (recipient) {
        recipient.available_balance += event.amount;
        saveAccount(session, recipient);
      }
    }
  } else if (finalDecision === 'HOLD') {
    account.available_balance -= event.amount;
    account.held_balance = (account.held_balance || 0) + event.amount;
    saveAccount(session, account);
    incrementHourlyHoldCount(session, dhakaBucket);
  }

  return {
    decision: finalDecision,
    reason_codes: reasonCodes,
    matched_rules: matchedRules,
    actions,
    balance_after: account.available_balance,
    facts: evalResult.facts,
    explanation,
  };
}

module.exports = {
  MONEY_IN_TYPES,
  MONEY_OUT_TYPES,
  processMoneyEvent,
};

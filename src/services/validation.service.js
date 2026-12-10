const { isValidIsoTimestamp } = require('../utils/time');

const ENVELOPE_REQUIRED_FIELDS = ['session_id', 'seq', 'type', 'ts', 'received_at'];

const SUPPORTED_EVENT_TYPES = new Set([
  'SESSION_START',
  'SESSION_END',
  'RULES_UPDATE',
  'LOGIN',
  'DEVICE_CHANGE',
  'SIM_SWAP',
  'PASSWORD_RESET',
  'BENEFICIARY_ADD',
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
  'SALARY_CREDIT',
  'REMITTANCE_IN',
  'ANALYST_VERDICT',
]);

const MONEY_EVENT_TYPES = new Set([
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
  'SALARY_CREDIT',
  'REMITTANCE_IN',
]);

const EVENT_REQUIRED_FIELDS = {
  SESSION_START: ['config'],
  SESSION_END: [],
  RULES_UPDATE: ['rules'],
  LOGIN: ['customer', 'device_id', 'geo', 'success'],
  DEVICE_CHANGE: ['customer', 'old_device_id', 'new_device_id'],
  SIM_SWAP: ['customer'],
  PASSWORD_RESET: ['customer', 'device_id', 'method'],
  BENEFICIARY_ADD: ['customer', 'beneficiary'],
  TRANSFER: ['customer', 'account_id', 'amount', 'rail', 'device_id', 'geo', 'counterparty'],
  MFS_CASHOUT: ['customer', 'account_id', 'amount', 'agent_id', 'geo'],
  CARD_TXN: ['customer', 'account_id', 'amount', 'card_id', 'merchant', 'entry_mode'],
  BILL_PAY: ['customer', 'account_id', 'amount', 'biller_category'],
  SALARY_CREDIT: ['customer', 'account_id', 'amount', 'source'],
  REMITTANCE_IN: ['customer', 'account_id', 'amount', 'source_country'],
  ANALYST_VERDICT: ['ref_seq', 'verdict'],
};

const VALID_RAILS = new Set(['NPSB', 'BEFTN', 'RTGS', 'INTERNAL']);
const VALID_ENTRY_MODES = new Set(['ONLINE', 'POS']);
const VALID_VERDICTS = new Set(['FRAUD', 'LEGIT']);
const VALID_DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function isNonEmptyString(value) {
  return typeof value === 'string' && value.trim().length > 0;
}

function isPositiveInt(value) {
  return Number.isInteger(value) && value > 0;
}

function isNonNegativeInt(value) {
  return Number.isInteger(value) && value >= 0;
}

function isValidCustomer(value) {
  return isNonEmptyString(value) || isPlainObject(value);
}

function fail(error) {
  return { valid: false, status: 400, error };
}

function hasMissingField(obj, fields) {
  for (const field of fields) {
    if (obj[field] === undefined || obj[field] === null) {
      return true;
    }
  }
  return false;
}

function validateRulesetObject(ruleset) {
  if (!isPlainObject(ruleset)) {
    return fail('INVALID_FIELD');
  }

  if (hasMissingField(ruleset, ['version', 'default', 'rules'])) {
    return fail('MISSING_FIELD');
  }

  if (
    !isNonEmptyString(ruleset.version) ||
    !isPlainObject(ruleset.default) ||
    !Array.isArray(ruleset.rules)
  ) {
    return fail('INVALID_FIELD');
  }

  if (hasMissingField(ruleset.default, ['decision', 'reason'])) {
    return fail('MISSING_FIELD');
  }

  if (
    !isNonEmptyString(ruleset.default.decision) ||
    !VALID_DECISIONS.has(ruleset.default.decision) ||
    !isNonEmptyString(ruleset.default.reason)
  ) {
    return fail('INVALID_FIELD');
  }

  for (const rule of ruleset.rules) {
    if (!isPlainObject(rule)) {
      return fail('INVALID_FIELD');
    }
    if (hasMissingField(rule, ['id', 'priority'])) {
      return fail('MISSING_FIELD');
    }
    if (!isNonEmptyString(rule.id) || !Number.isInteger(rule.priority)) {
      return fail('INVALID_FIELD');
    }
    if (rule.enabled !== undefined && typeof rule.enabled !== 'boolean') {
      return fail('INVALID_FIELD');
    }
    const hasRuleBody =
      isNonEmptyString(rule.text) ||
      isNonEmptyString(rule.rule) ||
      isNonEmptyString(rule.statement) ||
      isPlainObject(rule.condition) ||
      isNonEmptyString(rule.condition) ||
      isPlainObject(rule.when) ||
      isNonEmptyString(rule.when);
    if (!hasRuleBody) {
      return fail('INVALID_FIELD');
    }
  }

  return { valid: true };
}

function validateSessionStartConfig(config) {
  if (!isPlainObject(config)) {
    return fail('INVALID_FIELD');
  }

  const requiredConfigFields = [
    'night_start',
    'night_end',
    'hold_capacity_per_hour',
    'gap_timeout_ms',
    'accounts',
    'rules',
  ];
  if (hasMissingField(config, requiredConfigFields)) {
    return fail('MISSING_FIELD');
  }

  if (
    !isValidIsoTimestamp(config.night_start) ||
    !isValidIsoTimestamp(config.night_end) ||
    !isNonNegativeInt(config.hold_capacity_per_hour) ||
    !isNonNegativeInt(config.gap_timeout_ms) ||
    !Array.isArray(config.accounts)
  ) {
    return fail('INVALID_FIELD');
  }

  for (const acc of config.accounts) {
    if (!isPlainObject(acc) || !isNonEmptyString(acc.account_id)) {
      return fail('INVALID_FIELD');
    }
  }

  return validateRulesetObject(config.rules);
}

function validateEventSpecificFields(body) {
  switch (body.type) {
    case 'SESSION_START':
      return validateSessionStartConfig(body.config);

    case 'SESSION_END':
      return { valid: true };

    case 'RULES_UPDATE':
      return validateRulesetObject(body.rules);

    case 'LOGIN':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.device_id) ||
        !isNonEmptyString(body.geo) ||
        typeof body.success !== 'boolean'
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'DEVICE_CHANGE':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.old_device_id) ||
        !isNonEmptyString(body.new_device_id)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'SIM_SWAP':
      return isValidCustomer(body.customer) ? { valid: true } : fail('INVALID_FIELD');

    case 'PASSWORD_RESET':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.device_id) ||
        !isNonEmptyString(body.method)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'BENEFICIARY_ADD':
      if (!isValidCustomer(body.customer) || !isPlainObject(body.beneficiary)) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'TRANSFER':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.account_id) ||
        !isPositiveInt(body.amount) ||
        !isNonEmptyString(body.rail) ||
        !VALID_RAILS.has(body.rail) ||
        !isNonEmptyString(body.device_id) ||
        !isNonEmptyString(body.geo) ||
        !isPlainObject(body.counterparty)
      ) {
        return fail('INVALID_FIELD');
      }
      if (body.memo !== undefined && body.memo !== null && typeof body.memo !== 'string') {
        return fail('INVALID_FIELD');
      }
      if (body.rail === 'INTERNAL') {
        if (body.counterparty.account_id === undefined || body.counterparty.account_id === null) {
          return fail('MISSING_FIELD');
        }
        if (!isNonEmptyString(body.counterparty.account_id)) {
          return fail('INVALID_FIELD');
        }
      }
      return { valid: true };

    case 'MFS_CASHOUT':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.account_id) ||
        !isPositiveInt(body.amount) ||
        !isNonEmptyString(body.agent_id) ||
        !isNonEmptyString(body.geo)
      ) {
        return fail('INVALID_FIELD');
      }
      if (body.memo !== undefined && body.memo !== null && typeof body.memo !== 'string') {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'CARD_TXN':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.account_id) ||
        !isPositiveInt(body.amount) ||
        !isNonEmptyString(body.card_id) ||
        !isPlainObject(body.merchant) ||
        !isNonEmptyString(body.entry_mode) ||
        !VALID_ENTRY_MODES.has(body.entry_mode)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'BILL_PAY':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.account_id) ||
        !isPositiveInt(body.amount) ||
        !isNonEmptyString(body.biller_category)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'SALARY_CREDIT':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.account_id) ||
        !isPositiveInt(body.amount) ||
        !isNonEmptyString(body.source)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'REMITTANCE_IN':
      if (
        !isValidCustomer(body.customer) ||
        !isNonEmptyString(body.account_id) ||
        !isPositiveInt(body.amount) ||
        !isNonEmptyString(body.source_country)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    case 'ANALYST_VERDICT':
      if (
        !isPositiveInt(body.ref_seq) ||
        !isNonEmptyString(body.verdict) ||
        !VALID_VERDICTS.has(body.verdict)
      ) {
        return fail('INVALID_FIELD');
      }
      return { valid: true };

    default:
      return fail('UNKNOWN_TYPE');
  }
}

/**
 * Validate incoming POST /decide request body.
 */
function validateEvent(body) {
  if (!isPlainObject(body)) {
    return fail('MALFORMED_JSON');
  }

  if (hasMissingField(body, ENVELOPE_REQUIRED_FIELDS)) {
    return fail('MISSING_FIELD');
  }

  if (typeof body.type !== 'string') {
    return fail('INVALID_FIELD');
  }

  if (!SUPPORTED_EVENT_TYPES.has(body.type)) {
    return fail('UNKNOWN_TYPE');
  }

  if (
    !isNonEmptyString(body.session_id) ||
    !isPositiveInt(body.seq) ||
    !isValidIsoTimestamp(body.ts) ||
    !isValidIsoTimestamp(body.received_at)
  ) {
    return fail('INVALID_FIELD');
  }

  const requiredFields = EVENT_REQUIRED_FIELDS[body.type];
  if (hasMissingField(body, requiredFields)) {
    return fail('MISSING_FIELD');
  }

  return validateEventSpecificFields(body);
}

function hasAccount(accounts, accountId) {
  if (!accounts || !isNonEmptyString(accountId)) {
    return false;
  }
  if (accounts instanceof Map) {
    return accounts.has(accountId);
  }
  if (Array.isArray(accounts)) {
    return accounts.some((acc) => acc && acc.account_id === accountId);
  }
  if (typeof accounts === 'object') {
    return Object.prototype.hasOwnProperty.call(accounts, accountId);
  }
  return false;
}

/**
 * Validate that session exists (for non-SESSION_START events) and referenced
 * accounts exist in session.accounts.
 */
function validateSessionAndAccounts(event, session) {
  if (event.type !== 'SESSION_START' && !session) {
    return fail('UNKNOWN_SESSION');
  }

  if (MONEY_EVENT_TYPES.has(event.type)) {
    const accounts = session && session.accounts;
    if (!hasAccount(accounts, event.account_id)) {
      return fail('UNKNOWN_ACCOUNT');
    }

    if (
      event.type === 'TRANSFER' &&
      event.rail === 'INTERNAL' &&
      !hasAccount(accounts, event.counterparty && event.counterparty.account_id)
    ) {
      return fail('UNKNOWN_ACCOUNT');
    }
  }

  return { valid: true };
}

module.exports = {
  SUPPORTED_EVENT_TYPES,
  MONEY_EVENT_TYPES,
  validateEvent,
  validateSessionAndAccounts,
};

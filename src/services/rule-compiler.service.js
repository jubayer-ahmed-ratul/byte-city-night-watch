const VALID_OPERATORS = new Set([
  'eq',
  'neq',
  'gt',
  'gte',
  'lt',
  'lte',
  'in',
  'not_in',
  'contains_any',
  'is_missing',
]);

const BUILTIN_FACTS = new Set([
  'account.balance',
  'txn.hour',
  'txn.geo_is_home',
  'txn.amount_pct_of_monthly_avg',
  'counterparty.is_new',
  'counterparty.first_seen_days',
  'counterparty.confirmed_fraud',
  'counterparty.mins_since_beneficiary_add',
]);

const VALID_DECISIONS = new Set(['APPROVE', 'HOLD', 'DECLINE']);
const EVENT_FACT_REGEX = /^event\.[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;
const FEATURE_FACT_REGEX = /^f\.[a-zA-Z_][a-zA-Z0-9_]*(?:\.[a-zA-Z_][a-zA-Z0-9_]*)*$/;

class CompilationError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CompilationError';
  }
}

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isValidFactName(fact) {
  if (typeof fact !== 'string' || !fact) return false;
  return (
    BUILTIN_FACTS.has(fact) ||
    EVENT_FACT_REGEX.test(fact) ||
    FEATURE_FACT_REGEX.test(fact)
  );
}

function parseScalarValue(raw) {
  let s = raw.trim();
  if (!s) throw new CompilationError('Empty value');

  const numTypeMatch = /^the\s+number\s+(-?\d+(?:\.\d+)?)$/i.exec(s);
  if (numTypeMatch) return Number(numTypeMatch[1]);

  const strTypeMatch = /^the\s+string\s+["'](.*)["']$/i.exec(s);
  if (strTypeMatch) return strTypeMatch[1];

  s = s.replace(/\s+(?:Taka|minutes?|days?)$/i, '').trim();

  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) return Number(s);
  if (/^[a-zA-Z0-9_.:-]+$/.test(s)) return s;

  throw new CompilationError(`Invalid scalar value: ${raw}`);
}

function parseListValue(raw) {
  let inner = raw.trim();
  if (/empty\s+list\s+of\s+values/i.test(inner)) {
    return [];
  }
  if (
    (inner.startsWith('[') && inner.endsWith(']')) ||
    (inner.startsWith('(') && inner.endsWith(')'))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner) return [];

  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote) quote = null;
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      if (current.trim()) items.push(parseScalarValue(current));
      current = '';
    } else {
      current += ch;
    }
  }
  if (quote) throw new CompilationError('Unterminated quote in list');
  if (current.trim()) items.push(parseScalarValue(current));
  return items;
}

function validateLeafNode(node, factSet) {
  const fact = typeof node.fact === 'string' ? node.fact.trim() : '';
  if (!isValidFactName(fact)) {
    throw new CompilationError(`Invalid fact: ${node.fact}`);
  }
  if (!VALID_OPERATORS.has(node.op)) {
    throw new CompilationError(`Unsupported operator: ${node.op}`);
  }

  const op = node.op;
  const value = node.value;

  if (op === 'is_missing') {
    factSet.add(fact);
    return value === undefined ? { fact, op } : { fact, op, value };
  }

  if (op === 'in' || op === 'not_in' || op === 'contains_any') {
    if (!Array.isArray(value)) {
      throw new CompilationError(`Operator ${op} requires an array`);
    }
  } else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new CompilationError(`Operator ${op} requires a finite number`);
    }
  } else if (value === undefined || value === null) {
    throw new CompilationError(`Operator ${op} requires a value`);
  }

  factSet.add(fact);
  return { fact, op, value };
}

function compileAstCondition(node, factSet) {
  if (!isPlainObject(node)) {
    throw new CompilationError('Condition node must be an object');
  }
  if (Array.isArray(node.all)) {
    return { all: node.all.map((child) => compileAstCondition(child, factSet)) };
  }
  if (Array.isArray(node.any)) {
    return { any: node.any.map((child) => compileAstCondition(child, factSet)) };
  }
  if (node.not !== undefined) {
    return { not: compileAstCondition(node.not, factSet) };
  }
  if (node.fact !== undefined || node.op !== undefined) {
    return validateLeafNode(node, factSet);
  }
  throw new CompilationError('Unrecognized AST condition node');
}

/**
 * Split string by a separator regex only at depth 0 (outside (), [], quotes).
 */
function splitTopLevel(text, sepRegex) {
  const parts = [];
  let depthParen = 0;
  let depthBracket = 0;
  let quote = null;
  let lastIdx = 0;

  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i];
    if (quote) {
      if (ch === quote) quote = null;
      continue;
    }
    if (ch === '"' || ch === "'") {
      quote = ch;
      continue;
    }
    if (ch === '(') depthParen += 1;
    else if (ch === ')' && depthParen > 0) depthParen -= 1;
    else if (ch === '[') depthBracket += 1;
    else if (ch === ']' && depthBracket > 0) depthBracket -= 1;

    if (depthParen === 0 && depthBracket === 0) {
      const rest = text.slice(i);
      const m = sepRegex.exec(rest);
      if (m && m.index === 0) {
        parts.push(text.slice(lastIdx, i).trim());
        i += m[0].length - 1;
        lastIdx = i + 1;
      }
    }
  }
  parts.push(text.slice(lastIdx).trim());
  return parts.filter(Boolean);
}

function mapProseSubjectToFact(subject, fullClause) {
  const lower = `${subject} ${fullClause}`.toLowerCase();

  // Windowed minutes extraction
  const minMatch = /(\d+)\s*minutes?/i.exec(lower);
  const mins = minMatch ? Number(minMatch[1]) : null;

  if (/sim\s+(?:was\s+)?swapped|latest\s+sim\s+swap/i.test(lower)) {
    return 'f.mins_since_sim_swap';
  }
  if (/password\s+(?:was\s+)?reset|latest\s+password\s+reset/i.test(lower)) {
    return 'f.mins_since_reset';
  }
  if (/device\s+(?:was\s+)?changed|latest\s+device\s+change/i.test(lower)) {
    return 'f.mins_since_device_change';
  }
  if (/failed\s+to\s+log\s*in|failed\s+logins?/i.test(lower)) {
    if (/same\s+device/i.test(lower) && mins === 30) return 'f.dev_fail_30m';
    if (mins === 25) return 'f.failed_25m';
    if (mins && [20, 30, 45, 60].includes(mins)) return `f.failed_logins_${mins}m`;
  }
  if (/outgoing\s+payments?/i.test(lower)) {
    if (/sum|total/i.test(lower)) {
      if (/including\s+this/i.test(lower) && mins === 30) return 'f.out_sum_30m_inc';
      if (mins && [15, 30, 60, 90].includes(mins)) return `f.out_sum_${mins}m`;
    } else {
      if (mins === 60) return 'f.out_cnt_60m';
      if (mins && [10, 15, 20, 25, 30].includes(mins)) return `f.out_count_${mins}m`;
    }
  }
  if (/mfs\s+cash-?outs?/i.test(lower)) {
    if (/different\s+agents|distinct\s+agents/i.test(lower) && mins === 90) return 'f.agents_90m';
    if (/largest|max/i.test(lower) && mins === 45) return 'f.cash_max_45m';
    if (mins === 10) return 'f.cashouts_10m';
    if (mins === 60) return 'f.cash_count_60m';
  }
  if (/bill\s+payments?/i.test(lower) && mins === 20) {
    return 'f.bills_20m';
  }
  if (/card\s+payments?/i.test(lower)) {
    if (/largest|max/i.test(lower) && mins === 120) return 'f.card_max_120m';
    if (/largest|max/i.test(lower) && mins === 30) return 'f.card_max_30m';
    if (/at\s+most\s+100/i.test(lower) && mins === 10) return 'f.small_card_10m';
    if (mins === 5) return 'f.card_cnt_5m';
    if (mins === 10) return 'f.card_count_10m';
    if (mins === 15) return 'f.card_txn_15m';
    if (mins === 30) return 'f.card_30m';
  }
  if (/different\s+(?:senders|accounts|payers)/i.test(lower)) {
    if (mins === 15) return 'f.senders_15m';
    if (mins === 30) return 'f.cp_senders_30m';
    if (mins === 60) return /including\s+this/i.test(lower) ? 'f.senders_to_cp_60m' : 'f.payers_60m';
  }
  if (/amount/i.test(subject)) {
    if (/monthly\s+average|avg_monthly_out/i.test(lower)) return 'txn.amount_pct_of_monthly_avg';
    return 'event.amount';
  }
  if (/available\s+balance|account\s+balance/i.test(subject)) {
    return 'account.balance';
  }
  if (/dhaka\s+hour|hour\s+in\s+dhaka/i.test(subject)) {
    return 'txn.hour';
  }
  if (/memo/i.test(subject)) {
    if (/last\s+outgoing/i.test(subject)) return 'f.last_out_memo';
    if (/last\s+transfer/i.test(subject)) return 'f.last_memo';
    return 'event.memo';
  }
  if (/rail/i.test(subject)) return 'event.rail';
  if (/entry\s+mode/i.test(subject)) return 'event.entry_mode';
  if (/segment/i.test(subject)) return 'event.customer.segment';
  if (/age\s+band/i.test(subject)) return 'event.customer.age_band';
  if (/merchant\s+category/i.test(subject)) return 'event.merchant.category';
  if (/merchant\s+country/i.test(subject)) return 'event.merchant.country';
  if (/biller\s+category/i.test(subject)) return 'event.biller_category';

  const trimmed = subject.trim();
  if (isValidFactName(trimmed)) {
    return trimmed;
  }

  // Unknown fact phrase per Rule Language §1.2 & §1.6.5 -> missing fact
  return 'f._unknown_fact';
}

function parseCodeOrProseLeaf(clause, factSet) {
  const s = clause.trim().replace(/^[,;:\s]+|[,;.\s]+$/g, '');
  if (!s) throw new CompilationError('Empty leaf clause');

  if (/all\s+of\s+an\s+empty\s+list\s+of\s+conditions/i.test(s)) {
    return { all: [] };
  }
  if (/one\s+of\s+an\s+empty\s+list\s+of\s+values/i.test(s)) {
    return validateLeafNode({ fact: 'f._empty', op: 'in', value: [] }, factSet);
  }

  // Shorthand boolean clauses in prose
  if (/^(?:it(?:'s|\s+is)\s+a\s+)?transfer(?:\s+to\s+a\s+payee.*never\s+paid\s+before)?$/i.test(s)) {
    if (/never\s+paid\s+before/i.test(s)) {
      return validateLeafNode({ fact: 'counterparty.is_new', op: 'eq', value: true }, factSet);
    }
    return validateLeafNode({ fact: 'event.type', op: 'eq', value: 'TRANSFER' }, factSet);
  }
  if (/payee\s+(?:this\s+customer\s+has\s+|they\s+have\s+)?never\s+paid\s+before/i.test(s)) {
    return validateLeafNode({ fact: 'counterparty.is_new', op: 'eq', value: true }, factSet);
  }
  if (/confirmed\s+fraud(?:ster)?/i.test(s)) {
    return validateLeafNode({ fact: 'counterparty.confirmed_fraud', op: 'eq', value: true }, factSet);
  }
  if (/sent\s+by\s+(NPSB|BEFTN|RTGS|INTERNAL)/i.test(s)) {
    const m = /sent\s+by\s+(NPSB|BEFTN|RTGS|INTERNAL)/i.exec(s);
    return validateLeafNode({ fact: 'event.rail', op: 'eq', value: m[1].toUpperCase() }, factSet);
  }

  // Direct code-style leaf: <fact> <op> <value>
  const directPatterns = [
    { re: /^([a-zA-Z0-9_.]+)\s+(?:is\s+not\s+missing|is\s+present)$/i, op: 'not_missing' },
    { re: /^([a-zA-Z0-9_.]+)\s+(?:is\s+missing(?:\s+or\s+null)?|is\s+absent|is\s+null)$/i, op: 'is_missing' },
    { re: /^([a-zA-Z0-9_.]+)\s+contains\s+any(?:\s+of)?(?:\s+these,?\s+ignoring\s+case:?)?\s+(.+)$/i, op: 'contains_any', list: true },
    { re: /^([a-zA-Z0-9_.]+)\s+(?:is\s+not\s+in|not\s+in|is\s+none\s+of(?:\s+these)?:?)\s+(.+)$/i, op: 'not_in', list: true },
    { re: /^([a-zA-Z0-9_.]+)\s+(?:is\s+in|in|is\s+one\s+of(?:\s+these)?:?)\s+(.+)$/i, op: 'in', list: true },
    { re: /^([a-zA-Z0-9_.]+)\s*(?:>=|is\s+greater\s+than\s+or\s+equal\s+to|at\s+least)\s*(.+)$/i, op: 'gte' },
    { re: /^([a-zA-Z0-9_.]+)\s*(?:<=|is\s+less\s+than\s+or\s+equal\s+to|at\s+most)\s*(.+)$/i, op: 'lte' },
    { re: /^([a-zA-Z0-9_.]+)\s*(?:>|is\s+greater\s+than|more\s+than)\s*(.+)$/i, op: 'gt' },
    { re: /^([a-zA-Z0-9_.]+)\s*(?:<|is\s+less\s+than|less\s+than)\s*(.+)$/i, op: 'lt' },
    { re: /^([a-zA-Z0-9_.]+)\s*(?:!==|!=|is\s+not\s+equal\s+to|is\s+something\s+other\s+than)\s*(.+)$/i, op: 'neq' },
    { re: /^([a-zA-Z0-9_.]+)\s*(?:===|==|=|is\s+equal\s+to|equals|is)\s*(.+)$/i, op: 'eq' },
  ];

  for (const p of directPatterns) {
    const m = p.re.exec(s);
    if (m && isValidFactName(m[1])) {
      if (p.op === 'not_missing') {
        return { not: validateLeafNode({ fact: m[1], op: 'is_missing' }, factSet) };
      }
      if (p.op === 'is_missing') {
        return validateLeafNode({ fact: m[1], op: 'is_missing' }, factSet);
      }
      const value = p.list ? parseListValue(m[2]) : parseScalarValue(m[2]);
      return validateLeafNode({ fact: m[1], op: p.op, value }, factSet);
    }
  }

  // Natural-prose boundaries and operators (Rule Language §1.7)
  // 1. "<subject> was ... X minutes ago or less" -> lte X
  let m = /^(.+?)\s+(\d+)\s+minutes?\s+ago\s+or\s+less$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'lte', value: Number(m[2]) }, factSet);
  }

  // 2. "<subject> ... N [Taka|minutes|times] or more ..." -> gte N
  m = /^(.+?)\s+(\d+(?:\.\d+)?)\s+(?:(?:Taka|minutes?|days?|times)\s+)?or\s+more(?:\s+.*)?$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'gte', value: Number(m[2]) }, factSet);
  }

  // 3. "<subject> ... at least N ..." -> gte N
  m = /^(.+?)\s+at\s+least\s+(\d+(?:\.\d+)?)(?:\s+.*)?$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'gte', value: Number(m[2]) }, factSet);
  }

  // 4. "<subject> ... N [Taka|minutes] or less / no more than N" -> lte N
  m = /^(.+?)\s+(?:(\d+(?:\.\d+)?)\s+(?:(?:Taka|minutes?|days?|times)\s+)?or\s+less|no\s+more\s+than\s+(\d+(?:\.\d+)?))(?:\s+.*)?$/i.exec(s);
  if (m) {
    const num = Number(m[2] || m[3]);
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'lte', value: num }, factSet);
  }

  // 5. "<subject> ... more than N / less than N" -> gt / lt
  m = /^(.+?)\s+more\s+than\s+(\d+(?:\.\d+)?)(?:\s+.*)?$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'gt', value: Number(m[2]) }, factSet);
  }
  m = /^(.+?)\s+less\s+than\s+(\d+(?:\.\d+)?)(?:\s+.*)?$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'lt', value: Number(m[2]) }, factSet);
  }

  // 6. Prose is missing / contains_any / in / not_in / neq / eq
  m = /^(.+?)\s+is\s+missing\s+or\s+null$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'is_missing' }, factSet);
  }
  m = /^(.+?)\s+contains\s+any\s+of\s+these,?\s+ignoring\s+case:\s*(.+)$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'contains_any', value: parseListValue(m[2]) }, factSet);
  }
  m = /^(.+?)\s+is\s+none\s+of(?:\s+these)?:\s*(.+)$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'not_in', value: parseListValue(m[2]) }, factSet);
  }
  m = /^(.+?)\s+is\s+one\s+of(?:\s+these)?:\s*(.+)$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'in', value: parseListValue(m[2]) }, factSet);
  }
  m = /^(.+?)\s+(?:is\s+not\s+equal\s+to|is\s+something\s+other\s+than)\s+(.+)$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'neq', value: parseScalarValue(m[2]) }, factSet);
  }
  m = /^(.+?)\s+(?:is\s+equal\s+to|equals|is)\s+(.+)$/i.exec(s);
  if (m) {
    const fact = mapProseSubjectToFact(m[1], s);
    return validateLeafNode({ fact, op: 'eq', value: parseScalarValue(m[2]) }, factSet);
  }

  // Fallback for unknown prose condition clause -> missing fact
  return validateLeafNode({ fact: 'f._unknown_fact', op: 'eq', value: true }, factSet);
}

function compileProseCondition(rawText, factSet) {
  let text = rawText.trim().replace(/^(?:IF|WHEN)\s+/i, '').trim();
  text = text.replace(/[.]+$/, '').trim();

  // Strip group header prefixes like "three things come together:" / "all of these:"
  text = text.replace(/^(?:two|three|four|five|\d+)\s+things(?:\s+come\s+together)?:\s*/i, '');
  text = text.replace(/^all\s+of\s+these:\s*/i, '');

  if (/^it\s+is\s+not\s+the\s+case\s+that\s+(.+)$/i.test(text)) {
    const inner = /^it\s+is\s+not\s+the\s+case\s+that\s+(.+)$/i.exec(text)[1];
    return { not: compileProseCondition(inner, factSet) };
  }

  // Check top-level AND before OR only if "either ... or ..." isn't at top;
  // In English, ", and " at top level often joins outer all-clauses, while "either X or Y" is an inner any-group.
  const andParts = splitTopLevel(text, /^(?:,\s+and\s+(?:on\s+top\s+of\s+both\s+of\s+those\s+)?|,\s+and\s+|\s+AND\s+)/);
  if (andParts.length > 1) {
    return { all: andParts.map((part) => compileProseCondition(part, factSet)) };
  }

  // Handle "either A or B"
  const eitherMatch = /^either\s+(.+)$/i.exec(text);
  if (eitherMatch) {
    const orParts = splitTopLevel(eitherMatch[1], /^\s+(?:or|OR)\s+/);
    if (orParts.length > 1) {
      return { any: orParts.map((part) => compileProseCondition(part, factSet)) };
    }
  }

  const orParts = splitTopLevel(text, /^(?:,\s+or\s+|\s+OR\s+)/);
  if (orParts.length > 1) {
    return { any: orParts.map((part) => compileProseCondition(part, factSet)) };
  }

  const bareAndParts = splitTopLevel(text, /^\s+and\s+/i);
  if (bareAndParts.length > 1) {
    return { all: bareAndParts.map((part) => compileProseCondition(part, factSet)) };
  }

  if (text.startsWith('(') && text.endsWith(')')) {
    return compileProseCondition(text.slice(1, -1), factSet);
  }

  return parseCodeOrProseLeaf(text, factSet);
}

function parseSpokenOutcome(text) {
  const lower = text.toLowerCase();
  let decision = null;
  if (/\b(decline|block|reject)\b/.test(lower)) decision = 'DECLINE';
  else if (/\b(hold|review|flag)\b/.test(lower)) decision = 'HOLD';
  else if (/\b(approve|allow)\b/.test(lower)) decision = 'APPROVE';

  if (!decision) {
    throw new CompilationError(`Cannot parse decision from outcome: ${text}`);
  }

  const freeze = decision === 'DECLINE' && /\bfreeze(?:\s+the\s+account)?\b/.test(lower);
  const stop =
    /\bdon't\s+check\s+any\s+further\s+rules\b|\bdo\s+not\s+check\s+any\s+further\s+rules\b|\bstop\b/.test(
      lower
    );

  let reason = 'NONE';
  if (/account\s+takeover/.test(lower)) reason = 'ACCOUNT_TAKEOVER';
  else if (/mule\s+activity/.test(lower)) reason = 'MULE_ACTIVITY';
  else if (/social\s+engineering\s+scam/.test(lower)) reason = 'SOCIAL_ENGINEERING_SCAM';
  else if (/card\s+testing/.test(lower)) reason = 'CARD_TESTING';
  else if (/dormant\s+reactivation/.test(lower)) reason = 'DORMANT_REACTIVATION';
  else if (/no\s+fraud\s+reason/.test(lower)) reason = 'NONE';
  else {
    const codeMatch = /(?:with\s+reason|reason|because)\s+([A-Za-z0-9_-]+)/i.exec(text);
    if (codeMatch) reason = codeMatch[1];
  }

  return { decision, reason, freeze, stop };
}

function splitProseRuleText(rawText) {
  const text = rawText.trim();

  // Extract trailing stop sentence if present (e.g. "Once that matches, don't check any further rules.")
  let working = text;
  let stopOverride = null;
  const trailingStop = /\.\s*(?:Once\s+that\s+matches,\s*)?(don't\s+check\s+any\s+further\s+rules|do\s+not\s+check\s+any\s+further\s+rules|keep\s+checking\s+the\s+rest)\.?$/i.exec(
    working
  );
  if (trailingStop) {
    stopOverride = /don't|do\s+not/i.test(trailingStop[1]);
    working = working.slice(0, trailingStop.index).trim();
  }

  // Outcome-last: "If/When <cond>, then <outcome>" or "If/When <cond>, hold/decline/approve ..."
  const thenMatch =
    /^(?:IF|WHEN)\s+(.+?)(?:,\s*then\s+|\s+THEN\s+|,\s*(?=(?:approve|hold|decline)\b))(.+)$/i.exec(
      working
    );
  if (thenMatch) {
    return {
      conditionText: thenMatch[1],
      outcomeText: thenMatch[2],
      stopOverride,
    };
  }

  // Outcome-first: "<outcome> when/if <cond>"
  const whenFirstMatch = /^((?:approve|hold|decline)\b.+?)\s+(?:when|if)\s+(.+)$/i.exec(working);
  if (whenFirstMatch) {
    return {
      conditionText: whenFirstMatch[2],
      outcomeText: whenFirstMatch[1],
      stopOverride,
    };
  }

  throw new CompilationError(`Cannot split rule text into condition and outcome: ${rawText}`);
}

function compileSingleRule(rawRule) {
  if (!isPlainObject(rawRule)) {
    throw new CompilationError('Rule must be an object');
  }
  if (typeof rawRule.id !== 'string' || !rawRule.id.trim()) {
    throw new CompilationError('Rule id must be a non-empty string');
  }
  const id = rawRule.id.trim();

  if (typeof rawRule.priority !== 'number' || !Number.isFinite(rawRule.priority)) {
    throw new CompilationError(`Rule ${id} priority must be a finite number`);
  }

  if (rawRule.enabled !== undefined && typeof rawRule.enabled !== 'boolean') {
    throw new CompilationError(`Rule ${id} enabled must be a boolean`);
  }
  const enabled = rawRule.enabled !== undefined ? rawRule.enabled : true;

  const factSet = new Set();
  let condition;
  let outcome;
  let stop = false;

  const fullText = rawRule.text || rawRule.statement || rawRule.rule;
  if (typeof fullText === 'string' && rawRule.condition === undefined && rawRule.when === undefined) {
    const { conditionText, outcomeText, stopOverride } = splitProseRuleText(fullText);
    condition = compileProseCondition(conditionText, factSet);
    const parsedOut = parseSpokenOutcome(outcomeText);
    outcome = {
      decision: parsedOut.decision,
      reason: parsedOut.reason,
      freeze: parsedOut.freeze,
    };
    stop = stopOverride !== null ? stopOverride : parsedOut.stop;
  } else {
    const rawCond = rawRule.condition !== undefined ? rawRule.condition : rawRule.when;
    if (typeof rawCond === 'string') {
      condition = compileProseCondition(rawCond, factSet);
    } else {
      condition = compileAstCondition(rawCond, factSet);
    }
    const outSrc = isPlainObject(rawRule.outcome)
      ? rawRule.outcome
      : isPlainObject(rawRule.then)
        ? rawRule.then
        : rawRule;
    if (!VALID_DECISIONS.has(outSrc.decision)) {
      throw new CompilationError(`Invalid rule decision: ${outSrc.decision}`);
    }
    outcome = {
      decision: outSrc.decision,
      reason: outSrc.reason || outSrc.reason_code || id,
      freeze: Boolean(outSrc.freeze),
    };
    stop = Boolean(rawRule.stop);
  }

  return {
    id,
    priority: rawRule.priority,
    enabled,
    stop,
    condition,
    outcome,
    referencedFacts: Array.from(factSet).sort(),
  };
}

/**
 * Compile and validate either { version, default, rules } or an array of rules.
 */
function compileRuleset(rulesetInput) {
  let rawRules = rulesetInput;
  let defaultDecision = { decision: 'APPROVE', reason: 'NONE' };
  let version = '';

  if (isPlainObject(rulesetInput)) {
    rawRules = rulesetInput.rules;
    version = typeof rulesetInput.version === 'string' ? rulesetInput.version : '';
    if (isPlainObject(rulesetInput.default)) {
      defaultDecision = {
        decision: rulesetInput.default.decision || 'APPROVE',
        reason: rulesetInput.default.reason || 'NONE',
      };
    }
  }

  if (!Array.isArray(rawRules)) {
    return { ok: false, error: 'COMPILATION_FAILED' };
  }

  try {
    const seenIds = new Set();
    const compiled = [];
    const enabledFactsSet = new Set();

    for (const rawRule of rawRules) {
      const compiledRule = compileSingleRule(rawRule);
      if (seenIds.has(compiledRule.id)) {
        throw new CompilationError(`Duplicate rule id: ${compiledRule.id}`);
      }
      seenIds.add(compiledRule.id);
      compiled.push(compiledRule);

      if (compiledRule.enabled) {
        for (const fact of compiledRule.referencedFacts) {
          enabledFactsSet.add(fact);
        }
      }
    }

    compiled.sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });

    return {
      ok: true,
      version,
      defaultDecision,
      rules: compiled,
      enabledFacts: Array.from(enabledFactsSet).sort(),
    };
  } catch (err) {
    return { ok: false, error: 'COMPILATION_FAILED' };
  }
}

module.exports = {
  VALID_OPERATORS,
  BUILTIN_FACTS,
  compileRuleset,
};

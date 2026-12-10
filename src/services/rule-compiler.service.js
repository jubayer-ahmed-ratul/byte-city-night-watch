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

const SPOKEN_FACT_ALIASES = {
  'account balance': 'account.balance',
  'txn hour': 'txn.hour',
  'transaction hour': 'txn.hour',
  'geo is home': 'txn.geo_is_home',
  'txn geo is home': 'txn.geo_is_home',
  'amount pct of monthly avg': 'txn.amount_pct_of_monthly_avg',
  'txn amount pct of monthly avg': 'txn.amount_pct_of_monthly_avg',
  'counterparty is new': 'counterparty.is_new',
  'counterparty first seen days': 'counterparty.first_seen_days',
  'counterparty confirmed fraud': 'counterparty.confirmed_fraud',
  'counterparty mins since beneficiary add': 'counterparty.mins_since_beneficiary_add',
};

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
  if (typeof fact !== 'string' || !fact) {
    return false;
  }
  if (BUILTIN_FACTS.has(fact)) {
    return true;
  }
  if (EVENT_FACT_REGEX.test(fact) || FEATURE_FACT_REGEX.test(fact)) {
    return true;
  }
  return false;
}

function normalizeFactName(raw) {
  if (typeof raw !== 'string') {
    throw new CompilationError('Fact name must be a string');
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase().replace(/\s+/g, ' ');
  if (SPOKEN_FACT_ALIASES[lower]) {
    return SPOKEN_FACT_ALIASES[lower];
  }
  if (isValidFactName(trimmed)) {
    return trimmed;
  }
  throw new CompilationError(`Unsupported fact: ${raw}`);
}

function parseScalarValue(raw) {
  const s = raw.trim();
  if (!s) {
    throw new CompilationError('Empty value');
  }
  if (
    (s.startsWith('"') && s.endsWith('"') && s.length >= 2) ||
    (s.startsWith("'") && s.endsWith("'") && s.length >= 2)
  ) {
    return s.slice(1, -1);
  }
  if (s === 'true') return true;
  if (s === 'false') return false;
  if (/^-?\d+(?:\.\d+)?$/.test(s)) {
    return Number(s);
  }
  if (/^[a-zA-Z0-9_.:-]+$/.test(s)) {
    return s;
  }
  throw new CompilationError(`Invalid value literal: ${raw}`);
}

function parseListValue(raw) {
  let inner = raw.trim();
  if (
    (inner.startsWith('[') && inner.endsWith(']')) ||
    (inner.startsWith('(') && inner.endsWith(')'))
  ) {
    inner = inner.slice(1, -1).trim();
  }
  if (!inner) {
    throw new CompilationError('Empty list value');
  }

  const items = [];
  let current = '';
  let quote = null;
  for (let i = 0; i < inner.length; i += 1) {
    const ch = inner[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      }
      current += ch;
    } else if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
    } else if (ch === ',') {
      items.push(parseScalarValue(current));
      current = '';
    } else {
      current += ch;
    }
  }
  if (quote) {
    throw new CompilationError('Unterminated quote in list');
  }
  if (current.trim()) {
    items.push(parseScalarValue(current));
  }
  if (items.length === 0) {
    throw new CompilationError('Empty list value');
  }
  return items;
}

function validateLeafNode(node, factSet) {
  const fact = normalizeFactName(node.fact);
  if (!VALID_OPERATORS.has(node.op)) {
    throw new CompilationError(`Unsupported operator: ${node.op}`);
  }

  const op = node.op;
  const value = node.value;

  if (op === 'is_missing') {
    if (value !== undefined && typeof value !== 'boolean') {
      throw new CompilationError('is_missing value must be boolean if provided');
    }
    factSet.add(fact);
    return value === undefined ? { fact, op } : { fact, op, value };
  }

  if (value === undefined || value === null) {
    throw new CompilationError(`Operator ${op} requires a non-null value`);
  }

  if (op === 'in' || op === 'not_in' || op === 'contains_any') {
    if (!Array.isArray(value) || value.length === 0) {
      throw new CompilationError(`Operator ${op} requires a non-empty array`);
    }
    for (const item of value) {
      if (typeof item !== 'string' && typeof item !== 'number' && typeof item !== 'boolean') {
        throw new CompilationError(`Invalid array item for operator ${op}`);
      }
      if (op === 'contains_any' && typeof item !== 'string') {
        throw new CompilationError('contains_any items must be strings');
      }
    }
  } else if (op === 'gt' || op === 'gte' || op === 'lt' || op === 'lte') {
    if (typeof value !== 'number' || !Number.isFinite(value)) {
      throw new CompilationError(`Operator ${op} requires a finite number`);
    }
  } else if (op === 'eq' || op === 'neq') {
    if (typeof value !== 'string' && typeof value !== 'number' && typeof value !== 'boolean') {
      throw new CompilationError(`Operator ${op} requires a primitive value`);
    }
  }

  factSet.add(fact);
  return { fact, op, value };
}

function compileAstCondition(node, factSet) {
  if (!isPlainObject(node)) {
    throw new CompilationError('Condition node must be an object');
  }

  if (Array.isArray(node.all)) {
    if (node.all.length === 0) {
      throw new CompilationError('all combinator cannot be empty');
    }
    return { all: node.all.map((child) => compileCondition(child, factSet)) };
  }

  if (Array.isArray(node.any)) {
    if (node.any.length === 0) {
      throw new CompilationError('any combinator cannot be empty');
    }
    return { any: node.any.map((child) => compileCondition(child, factSet)) };
  }

  if (node.not !== undefined) {
    return { not: compileCondition(node.not, factSet) };
  }

  if (node.fact !== undefined || node.op !== undefined) {
    return validateLeafNode(node, factSet);
  }

  throw new CompilationError('Unrecognized condition node');
}

function tokenizeSpokenCondition(text) {
  const tokens = [];
  let i = 0;
  while (i < text.length) {
    const ch = text[i];
    if (/\s/.test(ch)) {
      i += 1;
      continue;
    }
    if (ch === '(' || ch === ')') {
      tokens.push({ type: ch, value: ch });
      i += 1;
      continue;
    }
    // Capture bracketed list [...] as a single word token
    if (ch === '[') {
      const end = text.indexOf(']', i);
      if (end === -1) {
        throw new CompilationError('Unclosed bracket list');
      }
      tokens.push({ type: 'WORD', value: text.slice(i, end + 1) });
      i = end + 1;
      continue;
    }
    if (ch === '"' || ch === "'") {
      let j = i + 1;
      while (j < text.length && text[j] !== ch) {
        j += 1;
      }
      if (j >= text.length) {
        throw new CompilationError('Unterminated string literal');
      }
      tokens.push({ type: 'WORD', value: text.slice(i, j + 1) });
      i = j + 1;
      continue;
    }

    let j = i;
    while (j < text.length && !/[\s()[\]"']/.test(text[j])) {
      j += 1;
    }
    const word = text.slice(i, j);
    const upper = word.toUpperCase();
    if (upper === 'AND' || upper === 'OR' || upper === 'NOT') {
      tokens.push({ type: upper, value: upper });
    } else {
      tokens.push({ type: 'WORD', value: word });
    }
    i = j;
  }
  return tokens;
}

function parseSpokenLeafPhrase(phrase, factSet) {
  const s = phrase.trim();
  if (!s) {
    throw new CompilationError('Empty condition clause');
  }

  // is not missing / is present
  let match = /^(.+?)\s+(?:is\s+not\s+missing|is\s+present)$/i.exec(s);
  if (match) {
    const leaf = validateLeafNode({ fact: match[1], op: 'is_missing' }, factSet);
    return { not: leaf };
  }

  // is missing / is absent / is null
  match = /^(.+?)\s+(?:is\s+missing|is\s+absent|is\s+null)$/i.exec(s);
  if (match) {
    return validateLeafNode({ fact: match[1], op: 'is_missing' }, factSet);
  }

  const patterns = [
    { re: /^(.+?)\s+contains\s+any(?:\s+of)?\s+(.+)$/i, op: 'contains_any', list: true },
    { re: /^(.+?)\s+(?:is\s+not\s+in|not\s+in)\s+(.+)$/i, op: 'not_in', list: true },
    { re: /^(.+?)\s+(?:is\s+in|in)\s+(.+)$/i, op: 'in', list: true },
    {
      re: /^(.+?)\s+(?:>=|is\s+greater\s+than\s+or\s+equal\s+to|at\s+least)\s+(.+)$/i,
      op: 'gte',
    },
    {
      re: /^(.+?)\s+(?:<=|is\s+less\s+than\s+or\s+equal\s+to|at\s+most)\s+(.+)$/i,
      op: 'lte',
    },
    {
      re: /^(.+?)\s+(?:>|is\s+greater\s+than|exceeds|above|more\s+than)\s+(.+)$/i,
      op: 'gt',
    },
    {
      re: /^(.+?)\s+(?:<|is\s+less\s+than|below|under)\s+(.+)$/i,
      op: 'lt',
    },
    {
      re: /^(.+?)\s+(?:!==|!=|is\s+not\s+equal\s+to|is\s+not)\s+(.+)$/i,
      op: 'neq',
    },
    {
      re: /^(.+?)\s+(?:===|==|=|is\s+equal\s+to|equals|is)\s+(.+)$/i,
      op: 'eq',
    },
  ];

  for (const p of patterns) {
    const m = p.re.exec(s);
    if (m) {
      const value = p.list ? parseListValue(m[2]) : parseScalarValue(m[2]);
      return validateLeafNode({ fact: m[1], op: p.op, value }, factSet);
    }
  }

  throw new CompilationError(`Cannot parse spoken condition: ${s}`);
}

function compileSpokenCondition(rawText, factSet) {
  const cleaned = rawText.trim().replace(/^(?:IF|WHEN)\s+/i, '');
  const tokens = tokenizeSpokenCondition(cleaned);
  let pos = 0;

  function peek() {
    return tokens[pos] || null;
  }

  function consume() {
    const tok = tokens[pos];
    pos += 1;
    return tok;
  }

  function parseOr() {
    const left = parseAnd();
    const items = [left];
    while (peek() && peek().type === 'OR') {
      consume();
      items.push(parseAnd());
    }
    return items.length === 1 ? items[0] : { any: items };
  }

  function parseAnd() {
    const left = parseNot();
    const items = [left];
    while (peek() && peek().type === 'AND') {
      consume();
      items.push(parseNot());
    }
    return items.length === 1 ? items[0] : { all: items };
  }

  function parseNot() {
    if (peek() && peek().type === 'NOT') {
      consume();
      return { not: parseNot() };
    }
    return parsePrimary();
  }

  function parsePrimary() {
    const tok = peek();
    if (!tok) {
      throw new CompilationError('Unexpected end of condition');
    }
    if (tok.type === '(') {
      consume();
      const expr = parseOr();
      const closing = consume();
      if (!closing || closing.type !== ')') {
        throw new CompilationError('Missing closing parenthesis');
      }
      return expr;
    }

    const words = [];
    while (
      peek() &&
      peek().type === 'WORD'
    ) {
      words.push(consume().value);
    }
    if (words.length === 0) {
      throw new CompilationError(`Unexpected token: ${tok.value}`);
    }
    return parseSpokenLeafPhrase(words.join(' '), factSet);
  }

  const ast = parseOr();
  if (pos !== tokens.length) {
    throw new CompilationError('Unexpected trailing tokens in condition');
  }
  return ast;
}

function compileCondition(condition, factSet) {
  if (typeof condition === 'string') {
    return compileSpokenCondition(condition, factSet);
  }
  return compileAstCondition(condition, factSet);
}

function parseSpokenOutcome(text) {
  const upper = text.toUpperCase();
  let decision = null;
  if (/\b(DECLINE|BLOCK|REJECT)\b/.test(upper)) {
    decision = 'DECLINE';
  } else if (/\b(HOLD|REVIEW|FLAG)\b/.test(upper)) {
    decision = 'HOLD';
  } else if (/\b(APPROVE|ALLOW)\b/.test(upper)) {
    decision = 'APPROVE';
  }

  if (!decision) {
    throw new CompilationError(`Cannot parse decision from outcome: ${text}`);
  }

  const freeze = /\bFREEZE\b/.test(upper);
  const stop = /\bSTOP\b/.test(upper);
  const reasonMatch = /(?:WITH\s+REASON|REASON|BECAUSE)\s+([A-Za-z0-9_-]+)/i.exec(text);
  const reason = reasonMatch ? reasonMatch[1] : null;

  return { decision, freeze, stop, reason };
}

function normalizeOutcome(rule) {
  const source = isPlainObject(rule.outcome) ? rule.outcome : rule;
  let decision = source.decision;
  let reason = source.reason || source.reason_code || source.reasonCode;
  let freeze = source.freeze;
  let spokenStop = false;

  if (!decision && typeof rule.then === 'string') {
    const parsed = parseSpokenOutcome(rule.then);
    decision = parsed.decision;
    freeze = freeze !== undefined ? freeze : parsed.freeze;
    reason = reason || parsed.reason;
    spokenStop = parsed.stop;
  }

  if (typeof decision !== 'string' || !VALID_DECISIONS.has(decision)) {
    throw new CompilationError(`Invalid rule decision: ${decision}`);
  }

  if (freeze !== undefined && typeof freeze !== 'boolean') {
    throw new CompilationError('Rule freeze must be a boolean');
  }

  if (reason !== undefined && (typeof reason !== 'string' || !reason.trim())) {
    throw new CompilationError('Rule reason must be a non-empty string');
  }

  return {
    outcome: {
      decision,
      reason: reason ? reason.trim() : rule.id,
      freeze: Boolean(freeze),
    },
    spokenStop,
  };
}

function compileSingleRule(rawRule) {
  if (!isPlainObject(rawRule)) {
    throw new CompilationError('Each rule must be an object');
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

  if (rawRule.stop !== undefined && typeof rawRule.stop !== 'boolean') {
    throw new CompilationError(`Rule ${id} stop must be a boolean`);
  }

  const factSet = new Set();
  let rawCondition = rawRule.condition !== undefined ? rawRule.condition : rawRule.when;
  let outcomeSource = rawRule;

  // Support full spoken-English rule string ("IF ... THEN ...") in rule.text / rule.statement / rule.rule
  const fullText = rawRule.text || rawRule.statement || rawRule.rule;
  if (rawCondition === undefined && typeof fullText === 'string') {
    const splitMatch = /^(?:IF|WHEN)\s+(.+?)\s+THEN\s+(.+)$/i.exec(fullText.trim());
    if (!splitMatch) {
      throw new CompilationError(`Rule ${id} text must follow IF <cond> THEN <outcome>`);
    }
    rawCondition = splitMatch[1];
    outcomeSource = { ...rawRule, then: splitMatch[2] };
  }

  if (rawCondition === undefined) {
    throw new CompilationError(`Rule ${id} is missing a condition`);
  }

  const condition = compileCondition(rawCondition, factSet);
  const { outcome, spokenStop } = normalizeOutcome(outcomeSource);
  const stop = rawRule.stop !== undefined ? rawRule.stop : spokenStop;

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
 * Compile and validate an array of rules.
 * Returns { ok: true, rules, enabledFacts } or { ok: false, error: 'COMPILATION_FAILED' }.
 */
function compileRuleset(rules) {
  if (!Array.isArray(rules)) {
    return { ok: false, error: 'COMPILATION_FAILED' };
  }

  try {
    const seenIds = new Set();
    const compiled = [];
    const enabledFactsSet = new Set();

    for (const rawRule of rules) {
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
      if (a.priority !== b.priority) {
        return a.priority - b.priority;
      }
      if (a.id < b.id) return -1;
      if (a.id > b.id) return 1;
      return 0;
    });

    return {
      ok: true,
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

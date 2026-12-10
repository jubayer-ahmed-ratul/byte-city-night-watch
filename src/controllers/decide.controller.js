const crypto = require('crypto');
const { connectDB } = require('../config/db');
const Session = require('../models/session.model');
const { validateEvent, validateSessionAndAccounts } = require('../services/validation.service');
const { compileRuleset } = require('../services/rule-compiler.service');
const { MONEY_IN_TYPES, MONEY_OUT_TYPES, processMoneyEvent } = require('../services/decision.service');

const ACK_RESPONSE = {
  decision: 'ACK',
  reason_codes: ['NONE'],
  matched_rules: [],
  actions: [],
};

function canonicalize(value) {
  if (value === null || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map(canonicalize);
  }
  const sorted = {};
  for (const key of Object.keys(value).sort()) {
    sorted[key] = canonicalize(value[key]);
  }
  return sorted;
}

function computePayloadHash(payload) {
  const canonical = JSON.stringify(canonicalize(payload));
  return crypto.createHash('sha256').update(canonical).digest('hex');
}

function buildAccountsMap(rawAccounts) {
  const map = new Map();
  for (const acc of rawAccounts) {
    const openingBalance =
      typeof acc.opening_balance === 'number'
        ? acc.opening_balance
        : typeof acc.balance === 'number'
          ? acc.balance
          : typeof acc.initial_balance === 'number'
            ? acc.initial_balance
            : 0;

    map.set(acc.account_id, {
      account_id: acc.account_id,
      customer_id: acc.customer_id || acc.customer || '',
      opening_balance: openingBalance,
      available_balance: openingBalance,
      held_balance: 0,
      frozen: Boolean(acc.frozen),
    });
  }
  return map;
}

function handleIdempotentReplay(session, seqKey, payloadHash, res) {
  if (!session || !session.processedSeqs || !session.processedSeqs.has(seqKey)) {
    return false;
  }
  const record = session.processedSeqs.get(seqKey);
  if (record.payloadHash === payloadHash) {
    res.status(record.statusCode).json(record.responseBody);
    return true;
  }
  res.status(409).json({ error: 'PAYLOAD_MISMATCH' });
  return true;
}

function applyAnalystVerdict(event, session) {
  const refEvent = session.events.find((e) => e && e.seq === event.ref_seq);
  if (!refEvent) {
    return;
  }

  const payload = refEvent.payload || {};

  if (refEvent.holdOpen) {
    const amount = typeof payload.amount === 'number' ? payload.amount : 0;
    const account = session.accounts.get(payload.account_id);

    if (account && amount > 0) {
      if (event.verdict === 'FRAUD') {
        account.held_balance = Math.max(0, (account.held_balance || 0) - amount);
        account.available_balance += amount;
        session.accounts.set(account.account_id, account);
      } else if (event.verdict === 'LEGIT') {
        account.held_balance = Math.max(0, (account.held_balance || 0) - amount);
        session.accounts.set(account.account_id, account);

        if (
          refEvent.type === 'TRANSFER' &&
          payload.rail === 'INTERNAL' &&
          payload.counterparty &&
          payload.counterparty.account_id
        ) {
          const recipient = session.accounts.get(payload.counterparty.account_id);
          if (recipient) {
            recipient.available_balance += amount;
            session.accounts.set(recipient.account_id, recipient);
          }
        }
      }
    }
    refEvent.holdOpen = false;
    session.markModified('events');
  }

  if (
    event.verdict === 'FRAUD' &&
    refEvent.type === 'TRANSFER' &&
    payload.counterparty &&
    typeof payload.counterparty.account_id === 'string'
  ) {
    const cpId = payload.counterparty.account_id;
    if (!session.confirmedFraudPayees.includes(cpId)) {
      session.confirmedFraudPayees.push(cpId);
    }
  }
}

async function decide(req, res, next) {
  try {
    const validation = validateEvent(req.body);
    if (!validation.valid) {
      return res.status(validation.status).json({ error: validation.error });
    }

    await connectDB();

    const event = req.body;
    const seqKey = String(event.seq);
    const payloadHash = computePayloadHash(event);

    let session = await Session.findOne({ session_id: event.session_id });

    if (handleIdempotentReplay(session, seqKey, payloadHash, res)) {
      return undefined;
    }

    if (event.type === 'SESSION_START') {
      if (session) {
        if (event.seq <= session.highestProcessedSeq) {
          return res.status(409).json({ error: 'STALE_SEQ' });
        }
        return res.status(409).json({ error: 'PAYLOAD_MISMATCH' });
      }

      const compiled = compileRuleset(event.config.rules);
      const statusCode = compiled.ok ? 200 : 422;
      const responseBody = compiled.ok
        ? { ...ACK_RESPONSE }
        : { error: 'COMPILATION_FAILED' };

      const newSession = new Session({
        session_id: event.session_id,
        config: {
          night_start: event.config.night_start,
          night_end: event.config.night_end,
          hold_capacity_per_hour: event.config.hold_capacity_per_hour,
          gap_timeout_ms: event.config.gap_timeout_ms,
        },
        accounts: buildAccountsMap(event.config.accounts),
        activeRules: compiled.ok ? compiled.rules : [],
        rulesetVersion: compiled.ok ? 1 : 0,
        confirmedFraudPayees: [],
        hourlyHoldCounts: new Map(),
        events: [
          {
            seq: event.seq,
            ts: event.ts,
            type: event.type,
            payload: event,
            decision: compiled.ok ? 'ACK' : null,
            holdOpen: false,
          },
        ],
        processedSeqs: new Map([
          [seqKey, { payloadHash, statusCode, responseBody }],
        ]),
        highestProcessedSeq: event.seq,
        ended: false,
      });

      try {
        await newSession.save();
      } catch (err) {
        if (err && err.code === 11000) {
          const existing = await Session.findOne({ session_id: event.session_id });
          if (handleIdempotentReplay(existing, seqKey, payloadHash, res)) {
            return undefined;
          }
        }
        throw err;
      }

      return res.status(statusCode).json(responseBody);
    }

    // Non-SESSION_START events
    if (!session) {
      return res.status(400).json({ error: 'UNKNOWN_SESSION' });
    }

    if (event.seq <= session.highestProcessedSeq) {
      return res.status(409).json({ error: 'STALE_SEQ' });
    }

    const accountCheck = validateSessionAndAccounts(event, session);
    if (!accountCheck.valid) {
      return res.status(accountCheck.status).json({ error: accountCheck.error });
    }

    let statusCode = 200;
    let responseBody = { ...ACK_RESPONSE };
    let recordedDecision = 'ACK';
    let holdOpen = false;

    if (event.type === 'RULES_UPDATE') {
      const compiled = compileRuleset(event.rules);
      if (!compiled.ok) {
        statusCode = 422;
        responseBody = { error: 'COMPILATION_FAILED' };
        recordedDecision = null;
      } else {
        session.activeRules = compiled.rules;
        session.rulesetVersion = (session.rulesetVersion || 0) + 1;
      }
    } else if (event.type === 'ANALYST_VERDICT') {
      applyAnalystVerdict(event, session);
    } else if (event.type === 'SESSION_END') {
      session.ended = true;
    } else if (MONEY_IN_TYPES.has(event.type) || MONEY_OUT_TYPES.has(event.type)) {
      responseBody = processMoneyEvent(event, session);
      recordedDecision = responseBody.decision;
      holdOpen = responseBody.decision === 'HOLD';
    }

    session.events.push({
      seq: event.seq,
      ts: event.ts,
      type: event.type,
      payload: event,
      decision: recordedDecision,
      holdOpen,
    });

    session.processedSeqs.set(seqKey, {
      payloadHash,
      statusCode,
      responseBody,
    });

    if (event.seq > session.highestProcessedSeq) {
      session.highestProcessedSeq = event.seq;
    }

    await session.save();

    return res.status(statusCode).json(responseBody);
  } catch (err) {
    return next(err);
  }
}

module.exports = {
  decide,
};

const assert = require('node:assert/strict');
const http = require('node:http');
const path = require('node:path');

const RUN_LIVE_DB = process.env.RUN_LIVE_DB === '1';

function setupInMemoryDbMock() {
  const store = new Map();

  class MockSession {
    constructor(data) {
      this.session_id = data.session_id;
      this.config = data.config;
      this.accounts =
        data.accounts instanceof Map
          ? data.accounts
          : new Map(Object.entries(data.accounts || {}));
      this.activeRules = data.activeRules || [];
      this.rulesetName = data.rulesetName || '';
      this.rulesetVersion = data.rulesetVersion ?? 0;
      this.defaultDecision = data.defaultDecision || { decision: 'APPROVE', reason: 'NONE' };
      this.confirmedFraudPayees = data.confirmedFraudPayees || [];
      this.hourlyHoldCounts =
        data.hourlyHoldCounts instanceof Map
          ? data.hourlyHoldCounts
          : new Map(Object.entries(data.hourlyHoldCounts || {}));
      this.events = data.events || [];
      this.processedSeqs =
        data.processedSeqs instanceof Map
          ? data.processedSeqs
          : new Map(Object.entries(data.processedSeqs || {}));
      this.pendingSeqs =
        data.pendingSeqs instanceof Map
          ? data.pendingSeqs
          : new Map(Object.entries(data.pendingSeqs || {}));
      this.highestProcessedSeq = data.highestProcessedSeq ?? 0;
      this.revision = data.revision ?? 0;
      this.ended = Boolean(data.ended);
      this._isNew = true;
    }

    markModified() {}

    async save() {
      if (this._isNew && store.has(this.session_id)) {
        const err = new Error('Duplicate key');
        err.code = 11000;
        throw err;
      }
      this._isNew = false;
      store.set(this.session_id, this);
      return this;
    }

    static async findOne({ session_id }) {
      const s = store.get(session_id);
      if (!s) return null;
      // Return a shallow clone of top-level scalar props & cloned Maps/arrays so concurrent retries work realistically
      const clone = new MockSession({
        session_id: s.session_id,
        config: { ...s.config },
        accounts: new Map(
          Array.from(s.accounts.entries()).map(([k, v]) => [k, { ...v }])
        ),
        activeRules: [...s.activeRules],
        rulesetName: s.rulesetName,
        rulesetVersion: s.rulesetVersion,
        defaultDecision: { ...s.defaultDecision },
        confirmedFraudPayees: [...s.confirmedFraudPayees],
        hourlyHoldCounts: new Map(s.hourlyHoldCounts),
        events: s.events.map((e) => ({ ...e })),
        processedSeqs: new Map(s.processedSeqs),
        pendingSeqs: new Map(s.pendingSeqs),
        highestProcessedSeq: s.highestProcessedSeq,
        revision: s.revision,
        ended: s.ended,
      });
      clone._isNew = false;
      return clone;
    }

    static async findOneAndUpdate(filter, update) {
      const existing = store.get(filter.session_id);
      if (!existing) return null;

      if (filter.revision !== undefined && existing.revision !== filter.revision) {
        return null;
      }

      if (update.$set) {
        for (const [key, val] of Object.entries(update.$set)) {
          if (key.startsWith('pendingSeqs.')) {
            const seqKey = key.slice('pendingSeqs.'.length);
            if (!existing.pendingSeqs.has(seqKey)) {
              existing.pendingSeqs.set(seqKey, val);
            }
          } else {
            existing[key] = val;
          }
        }
      }
      return existing;
    }

    static async deleteOne({ session_id }) {
      store.delete(session_id);
    }
  }

  const dbPath = require.resolve(path.join(__dirname, '../src/config/db.js'));
  const modelPath = require.resolve(path.join(__dirname, '../src/models/session.model.js'));

  require.cache[dbPath] = {
    id: dbPath,
    filename: dbPath,
    loaded: true,
    exports: { connectDB: async () => ({}) },
  };

  require.cache[modelPath] = {
    id: modelPath,
    filename: modelPath,
    loaded: true,
    exports: MockSession,
  };

  return { MockSession };
}

function makeCustomer(id = 'C-1') {
  return {
    id,
    segment: 'SALARIED',
    age_band: '26-35',
    account_age_days: 1000,
    last_active_days: 1,
    avg_monthly_out: 30000,
    home_geo: 'Rajshahi',
  };
}

async function runTests() {
  if (RUN_LIVE_DB) {
    require('dotenv/config');
  } else {
    setupInMemoryDbMock();
  }

  const app = require('../src/app');
  const Session = require('../src/models/session.model');
  const mongoose = require('mongoose');

  const server = http.createServer(app);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  const sessionId = `smoke-${Date.now()}`;

  async function postDecide(body, rawBody) {
    const res = await fetch(`${baseUrl}/decide`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: rawBody !== undefined ? rawBody : JSON.stringify(body),
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  try {
    // 1. GET /health
    {
      const res = await fetch(`${baseUrl}/health`);
      assert.equal(res.status, 200);
      assert.deepEqual(await res.json(), { status: 'ok' });
    }

    // 2. Validation errors (400) before session exists
    {
      const r1 = await postDecide(null, '{bad json');
      assert.equal(r1.status, 400);
      assert.equal(r1.json.error, 'MALFORMED_JSON');

      const r1b = await postDecide([1, 2, 3]);
      assert.equal(r1b.status, 400);
      assert.equal(r1b.json.error, 'MALFORMED_JSON');

      const r2 = await postDecide({ session_id: sessionId });
      assert.equal(r2.status, 400);
      assert.equal(r2.json.error, 'MISSING_FIELD');

      const r3 = await postDecide({
        session_id: sessionId,
        seq: 1,
        type: 'NOT_A_REAL_EVENT',
        ts: '2026-12-10T18:00:00+06:00',
        received_at: '2026-12-10T18:00:00+06:00',
      });
      assert.equal(r3.status, 400);
      assert.equal(r3.json.error, 'UNKNOWN_TYPE');

      const r4 = await postDecide({
        session_id: sessionId,
        seq: 0,
        type: 'SESSION_END',
        ts: '2026-12-10T18:00:00+06:00',
        received_at: '2026-12-10T18:00:00+06:00',
      });
      assert.equal(r4.status, 400);
      assert.equal(r4.json.error, 'INVALID_FIELD');

      const r5 = await postDecide({
        session_id: sessionId,
        seq: 2,
        type: 'SESSION_END',
        ts: '2026-12-10T18:00:00+06:00',
        received_at: '2026-12-10T18:00:00+06:00',
      });
      assert.equal(r5.status, 400);
      assert.equal(r5.json.error, 'UNKNOWN_SESSION');
    }

    // 3. SESSION_START (seq 1) with { version, default, rules } & prose rules
    const startEvent = {
      session_id: sessionId,
      seq: 1,
      type: 'SESSION_START',
      ts: '2026-12-10T18:00:00+06:00',
      received_at: '2026-12-10T18:00:01+06:00',
      config: {
        night_start: '2026-12-10T18:00:00+06:00',
        night_end: '2026-12-11T06:00:00+06:00',
        hold_capacity_per_hour: 1,
        gap_timeout_ms: 400,
        accounts: [
          { account_id: 'A-1', customer_id: 'C-1', balance: 50000 },
          { account_id: 'A-2', customer_id: 'C-2', balance: 20000 },
        ],
        rules: {
          version: 'R-1',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [
            {
              id: 'R_HOLD_HIGH',
              priority: 10,
              enabled: true,
              text: "If the amount is 20000 Taka or more, then hold it for the analysts as an account takeover, and keep checking the rest.",
            },
            {
              id: 'R_FRAUD_FREEZE',
              priority: 5,
              enabled: true,
              text: "Decline it as mule activity and freeze the account when the payee is confirmed fraudster. Once that matches, don't check any further rules.",
            },
          ],
        },
      },
    };
    const startRes = await postDecide(startEvent);
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.decision, 'ACK');

    // 4. UNKNOWN_ACCOUNT & invalid CARD_TXN entry_mode (400, must not consume seq 2)
    {
      const badAcc = await postDecide({
        session_id: sessionId,
        seq: 2,
        type: 'BILL_PAY',
        ts: '2026-12-10T18:05:00+06:00',
        received_at: '2026-12-10T18:05:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-UNKNOWN',
        amount: 500,
        biller_category: 'UTILITY',
      });
      assert.equal(badAcc.status, 400);
      assert.equal(badAcc.json.error, 'UNKNOWN_ACCOUNT');

      const badEntry = await postDecide({
        session_id: sessionId,
        seq: 2,
        type: 'CARD_TXN',
        ts: '2026-12-10T18:05:00+06:00',
        received_at: '2026-12-10T18:05:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 500,
        card_id: 'CARD-1',
        merchant: { id: 'M-1', category: 'GROCERY', country: 'BD' },
        entry_mode: 'CHIP',
      });
      assert.equal(badEntry.status, 400);
      assert.equal(badEntry.json.error, 'INVALID_FIELD');
    }

    // 5. RULES_UPDATE invalid -> 422 COMPILATION_FAILED (consumes seq 2, preserves prior rules)
    {
      const badRules = await postDecide({
        session_id: sessionId,
        seq: 2,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T18:06:00+06:00',
        received_at: '2026-12-10T18:06:00+06:00',
        rules: {
          version: 'R-BAD',
          default: { decision: 'APPROVE', reason: 'NONE' },
          rules: [{ id: 'BAD', priority: 1, enabled: true, text: 'gibberish without outcome' }],
        },
      });
      assert.equal(badRules.status, 422);
      assert.equal(badRules.json.error, 'COMPILATION_FAILED');
    }

    // 6. Out-of-order wave: send seq 4 (SIM_SWAP) and seq 3 (LOGIN) concurrently with stagger!
    {
      const p4 = postDecide({
        session_id: sessionId,
        seq: 4,
        type: 'SIM_SWAP',
        ts: '2026-12-10T18:08:00+06:00',
        received_at: '2026-12-10T18:08:02+06:00',
        customer: makeCustomer('C-1'),
      });
      await new Promise((r) => setTimeout(r, 80));
      const p3 = postDecide({
        session_id: sessionId,
        seq: 3,
        type: 'LOGIN',
        ts: '2026-12-10T18:07:00+06:00',
        received_at: '2026-12-10T18:08:05+06:00',
        customer: makeCustomer('C-1'),
        device_id: 'D-1',
        geo: 'Dhaka',
        success: false,
      });
      const [r3, r4] = await Promise.all([p3, p4]);
      assert.equal(r3.status, 200);
      assert.equal(r3.json.decision, 'ACK');
      assert.equal(r4.status, 200);
      assert.equal(r4.json.decision, 'ACK');
    }

    // 7. HOLD on seq 5 (A-1: 50000 -> 30000 available; facts must NOT echo event.amount)
    const holdTransfer = {
      session_id: sessionId,
      seq: 5,
      type: 'TRANSFER',
      ts: '2026-12-10T18:10:00+06:00',
      received_at: '2026-12-10T18:10:01+06:00',
      customer: makeCustomer('C-1'),
      account_id: 'A-1',
      amount: 20000,
      rail: 'INTERNAL',
      device_id: 'D-1',
      geo: 'Dhaka',
      counterparty: { account_id: 'A-2', bank: 'Byte City', name: 'Bob', first_seen: null },
    };
    const holdRes = await postDecide(holdTransfer);
    assert.equal(holdRes.status, 200);
    assert.equal(holdRes.json.decision, 'HOLD');
    assert.deepEqual(holdRes.json.reason_codes, ['ACCOUNT_TAKEOVER']);
    assert.equal(holdRes.json.balance_after, 30000);
    assert.deepEqual(holdRes.json.matched_rules, ['R_HOLD_HIGH']);
    assert.equal(holdRes.json.facts['event.amount'], undefined);

    // 8. Idempotency replay & PAYLOAD_MISMATCH on seq 5
    {
      const replay = await postDecide(holdTransfer);
      assert.equal(replay.status, 200);
      assert.deepEqual(replay.json, holdRes.json);

      const mismatch = await postDecide({ ...holdTransfer, amount: 21000 });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.json.error, 'PAYLOAD_MISMATCH');
    }

    // 9. Dhaka-hour HOLD_CAPACITY_EXCEEDED on seq 6 (keeps matched_rules)
    {
      const capRes = await postDecide({
        session_id: sessionId,
        seq: 6,
        type: 'TRANSFER',
        ts: '2026-12-10T18:20:00+06:00',
        received_at: '2026-12-10T18:20:01+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 20000,
        rail: 'NPSB',
        device_id: 'D-1',
        geo: 'Dhaka',
        counterparty: { account_id: 'X-1', bank: 'Other', name: 'Ext', first_seen: null },
      });
      assert.equal(capRes.status, 200);
      assert.equal(capRes.json.decision, 'APPROVE');
      assert.deepEqual(capRes.json.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
      assert.deepEqual(capRes.json.matched_rules, ['R_HOLD_HIGH']);
      assert.equal(capRes.json.balance_after, 10000);
    }

    // 10. ANALYST_VERDICT FRAUD on seq 5 (releases 20000 -> 30000 available, marks A-2 confirmed_fraud)
    {
      const verdictRes = await postDecide({
        session_id: sessionId,
        seq: 7,
        type: 'ANALYST_VERDICT',
        ts: '2026-12-10T18:25:00+06:00',
        received_at: '2026-12-10T18:25:00+06:00',
        ref_seq: 5,
        verdict: 'FRAUD',
      });
      assert.equal(verdictRes.status, 200);
      assert.equal(verdictRes.json.decision, 'ACK');
    }

    // 11. Gap timeout -> skip seq 8, process seq 9 (DECLINE + FREEZE), then late seq 8 -> 409 STALE_SEQ
    {
      const freezeRes = await postDecide({
        session_id: sessionId,
        seq: 9,
        type: 'TRANSFER',
        ts: '2026-12-10T18:30:00+06:00',
        received_at: '2026-12-10T18:30:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 1000,
        rail: 'INTERNAL',
        device_id: 'D-1',
        geo: 'Dhaka',
        counterparty: { account_id: 'A-2', bank: 'Byte City', name: 'Bob', first_seen: null },
      });
      assert.equal(freezeRes.status, 200);
      assert.equal(freezeRes.json.decision, 'DECLINE');
      assert.deepEqual(freezeRes.json.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);

      const staleRes = await postDecide({
        session_id: sessionId,
        seq: 8,
        type: 'BILL_PAY',
        ts: '2026-12-10T18:28:00+06:00',
        received_at: '2026-12-10T18:31:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 500,
        biller_category: 'UTILITY',
      });
      assert.equal(staleRes.status, 409);
      assert.equal(staleRes.json.error, 'STALE_SEQ');
    }

    // 12. Frozen check & SALARY_CREDIT on frozen account
    {
      const frozenRes = await postDecide({
        session_id: sessionId,
        seq: 10,
        type: 'BILL_PAY',
        ts: '2026-12-10T18:32:00+06:00',
        received_at: '2026-12-10T18:32:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 500,
        biller_category: 'UTILITY',
      });
      assert.equal(frozenRes.status, 200);
      assert.equal(frozenRes.json.decision, 'DECLINE');
      assert.deepEqual(frozenRes.json.reason_codes, ['ACCOUNT_FROZEN']);

      const salaryRes = await postDecide({
        session_id: sessionId,
        seq: 11,
        type: 'SALARY_CREDIT',
        ts: '2026-12-10T18:35:00+06:00',
        received_at: '2026-12-10T18:35:00+06:00',
        customer: makeCustomer('C-1'),
        account_id: 'A-1',
        amount: 5000,
        source: 'ACME_CORP',
      });
      assert.equal(salaryRes.status, 200);
      assert.equal(salaryRes.json.decision, 'APPROVE');
      assert.equal(salaryRes.json.balance_after, 35000);
    }

    // 13. RULES_UPDATE with Night 0 prose rule + default fallback when no rule matches
    {
      const updRes = await postDecide({
        session_id: sessionId,
        seq: 12,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T19:00:00+06:00',
        received_at: '2026-12-10T19:00:00+06:00',
        rules: {
          version: 'R-2',
          default: { decision: 'HOLD', reason: 'CARD_TESTING' },
          rules: [
            {
              id: 'R-ATO-03',
              priority: 20,
              enabled: true,
              text: 'If the customer has failed to log in 2 or more times in the 45 minutes before this event, and their SIM was swapped 60 minutes ago or less, hold it for the analysts as an account takeover, and keep checking the rest.',
            },
          ],
        },
      });
      assert.equal(updRes.status, 200);

      // No rule matches for C-2 -> uses ruleset.default (HOLD / CARD_TESTING)
      const defRes = await postDecide({
        session_id: sessionId,
        seq: 13,
        type: 'CARD_TXN',
        ts: '2026-12-10T19:05:00+06:00',
        received_at: '2026-12-10T19:05:00+06:00',
        customer: makeCustomer('C-2'),
        account_id: 'A-2',
        amount: 500,
        card_id: 'CARD-2',
        merchant: { id: 'M-2', category: 'GROCERY', country: 'BD' },
        entry_mode: 'ONLINE',
      });
      assert.equal(defRes.status, 200);
      assert.equal(defRes.json.decision, 'HOLD');
      assert.deepEqual(defRes.json.reason_codes, ['CARD_TESTING']);
      assert.deepEqual(defRes.json.matched_rules, []);
      assert.equal(defRes.json.facts['f.failed_logins_45m'], 0);
      assert.equal(defRes.json.facts['f.mins_since_sim_swap'], null);
    }

    // 14. SESSION_END
    {
      const endRes = await postDecide({
        session_id: sessionId,
        seq: 14,
        type: 'SESSION_END',
        ts: '2026-12-10T19:20:00+06:00',
        received_at: '2026-12-10T19:20:00+06:00',
      });
      assert.equal(endRes.status, 200);
      assert.equal(endRes.json.decision, 'ACK');
    }

    console.log(
      `All Night Watch smoke tests passed! (${RUN_LIVE_DB ? 'LIVE_DB' : 'IN_MEMORY_MOCK'})`
    );
  } finally {
    await Session.deleteOne({ session_id: sessionId }).catch(() => {});
    await new Promise((resolve) => server.close(resolve));
    if (RUN_LIVE_DB && mongoose.connection.readyState !== 0) {
      await mongoose.disconnect();
    }
  }
}

runTests().catch((err) => {
  console.error(err);
  process.exit(1);
});

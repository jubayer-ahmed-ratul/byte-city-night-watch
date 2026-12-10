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
      this.accounts = data.accounts instanceof Map ? data.accounts : new Map(Object.entries(data.accounts || {}));
      this.activeRules = data.activeRules || [];
      this.rulesetVersion = data.rulesetVersion ?? 0;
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
      this.highestProcessedSeq = data.highestProcessedSeq ?? 0;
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
      return store.get(session_id) || null;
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

    // 3. SESSION_START (seq 1)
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
        gap_timeout_ms: 1500,
        accounts: [
          { account_id: 'A-1', customer_id: 'C-1', opening_balance: 50000 },
          { account_id: 'A-2', customer_id: 'C-2', opening_balance: 10000 },
        ],
        rules: [
          {
            id: 'R_HOLD_HIGH',
            priority: 10,
            text: 'IF event.amount >= 20000 THEN HOLD WITH REASON HIGH_AMOUNT',
          },
          {
            id: 'R_FRAUD_FREEZE',
            priority: 5,
            stop: true,
            condition: { fact: 'counterparty.confirmed_fraud', op: 'eq', value: true },
            outcome: { decision: 'DECLINE', reason: 'CONFIRMED_FRAUD_PAYEE', freeze: true },
          },
        ],
      },
    };
    const startRes = await postDecide(startEvent);
    assert.equal(startRes.status, 200);
    assert.equal(startRes.json.decision, 'ACK');

    // 4. UNKNOWN_ACCOUNT (400, must not consume seq 2)
    {
      const badAcc = await postDecide({
        session_id: sessionId,
        seq: 2,
        type: 'BILL_PAY',
        ts: '2026-12-10T18:05:00+06:00',
        received_at: '2026-12-10T18:05:00+06:00',
        customer: 'C-1',
        account_id: 'A-UNKNOWN',
        amount: 500,
        biller_category: 'UTILITY',
      });
      assert.equal(badAcc.status, 400);
      assert.equal(badAcc.json.error, 'UNKNOWN_ACCOUNT');
    }

    // 5. RULES_UPDATE invalid -> 422 COMPILATION_FAILED (consumes seq 2, preserves prior rules)
    {
      const badRules = await postDecide({
        session_id: sessionId,
        seq: 2,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T18:06:00+06:00',
        received_at: '2026-12-10T18:06:00+06:00',
        rules: [{ id: 'BAD', priority: 1, text: 'not a valid rule' }],
      });
      assert.equal(badRules.status, 422);
      assert.equal(badRules.json.error, 'COMPILATION_FAILED');
    }

    // 6. HOLD on seq 3 (A-1: 50000 -> 30000 available, 20000 held)
    const holdTransfer = {
      session_id: sessionId,
      seq: 3,
      type: 'TRANSFER',
      ts: '2026-12-10T18:10:00+06:00',
      received_at: '2026-12-10T18:10:01+06:00',
      customer: 'C-1',
      account_id: 'A-1',
      amount: 20000,
      rail: 'INTERNAL',
      device_id: 'D-1',
      geo: { country: 'BD' },
      counterparty: { account_id: 'A-2' },
    };
    const holdRes = await postDecide(holdTransfer);
    assert.equal(holdRes.status, 200);
    assert.equal(holdRes.json.decision, 'HOLD');
    assert.equal(holdRes.json.balance_after, 30000);
    assert.deepEqual(holdRes.json.matched_rules, ['R_HOLD_HIGH']);

    // 7. Idempotency replay on seq 3 & PAYLOAD_MISMATCH on seq 3
    {
      const replay = await postDecide(holdTransfer);
      assert.equal(replay.status, 200);
      assert.deepEqual(replay.json, holdRes.json);

      const mismatch = await postDecide({ ...holdTransfer, amount: 21000 });
      assert.equal(mismatch.status, 409);
      assert.equal(mismatch.json.error, 'PAYLOAD_MISMATCH');
    }

    // 8. Dhaka-hour HOLD_CAPACITY_EXCEEDED on seq 4 (keeps matched_rules)
    {
      const capRes = await postDecide({
        session_id: sessionId,
        seq: 4,
        type: 'TRANSFER',
        ts: '2026-12-10T18:20:00+06:00',
        received_at: '2026-12-10T18:20:01+06:00',
        customer: 'C-1',
        account_id: 'A-1',
        amount: 20000,
        rail: 'NPSB',
        device_id: 'D-1',
        geo: { country: 'BD' },
        counterparty: { account_id: 'EXT-1' },
      });
      assert.equal(capRes.status, 200);
      assert.equal(capRes.json.decision, 'APPROVE');
      assert.deepEqual(capRes.json.reason_codes, ['HOLD_CAPACITY_EXCEEDED']);
      assert.deepEqual(capRes.json.matched_rules, ['R_HOLD_HIGH']);
      assert.equal(capRes.json.balance_after, 10000);
    }

    // 9. ANALYST_VERDICT FRAUD on seq 3 (releases 20000 held -> 30000 available, marks A-2 confirmed_fraud)
    {
      const verdictRes = await postDecide({
        session_id: sessionId,
        seq: 5,
        type: 'ANALYST_VERDICT',
        ts: '2026-12-10T18:25:00+06:00',
        received_at: '2026-12-10T18:25:00+06:00',
        ref_seq: 3,
        verdict: 'FRAUD',
      });
      assert.equal(verdictRes.status, 200);
      assert.equal(verdictRes.json.decision, 'ACK');
    }

    // 10. STALE_SEQ on seq 4 (Wait: seq 4 was already processed, so test seq 4 with different payload -> PAYLOAD_MISMATCH; test gap STALE_SEQ by skipping seq 6 and sending seq 7 then seq 6)
    // Send seq 7 (TRANSFER to confirmed_fraud A-2 -> DECLINE + FREEZE)
    {
      const freezeRes = await postDecide({
        session_id: sessionId,
        seq: 7,
        type: 'TRANSFER',
        ts: '2026-12-10T18:30:00+06:00',
        received_at: '2026-12-10T18:30:00+06:00',
        customer: 'C-1',
        account_id: 'A-1',
        amount: 1000,
        rail: 'INTERNAL',
        device_id: 'D-1',
        geo: { country: 'BD' },
        counterparty: { account_id: 'A-2' },
      });
      assert.equal(freezeRes.status, 200);
      assert.equal(freezeRes.json.decision, 'DECLINE');
      assert.deepEqual(freezeRes.json.actions, [{ type: 'FREEZE', account_id: 'A-1' }]);
      assert.equal(freezeRes.json.balance_after, 30000);
    }

    // Late seq 6 -> 409 STALE_SEQ
    {
      const staleRes = await postDecide({
        session_id: sessionId,
        seq: 6,
        type: 'BILL_PAY',
        ts: '2026-12-10T18:28:00+06:00',
        received_at: '2026-12-10T18:31:00+06:00',
        customer: 'C-1',
        account_id: 'A-1',
        amount: 500,
        biller_category: 'UTILITY',
      });
      assert.equal(staleRes.status, 409);
      assert.equal(staleRes.json.error, 'STALE_SEQ');
    }

    // 11. Subsequent money-out on frozen account -> ACCOUNT_FROZEN
    {
      const frozenRes = await postDecide({
        session_id: sessionId,
        seq: 8,
        type: 'BILL_PAY',
        ts: '2026-12-10T18:32:00+06:00',
        received_at: '2026-12-10T18:32:00+06:00',
        customer: 'C-1',
        account_id: 'A-1',
        amount: 500,
        biller_category: 'UTILITY',
      });
      assert.equal(frozenRes.status, 200);
      assert.equal(frozenRes.json.decision, 'DECLINE');
      assert.deepEqual(frozenRes.json.reason_codes, ['ACCOUNT_FROZEN']);
      assert.equal(frozenRes.json.balance_after, 30000);
    }

    // 12. SALARY_CREDIT on frozen account still credits
    {
      const salaryRes = await postDecide({
        session_id: sessionId,
        seq: 9,
        type: 'SALARY_CREDIT',
        ts: '2026-12-10T18:35:00+06:00',
        received_at: '2026-12-10T18:35:00+06:00',
        customer: 'C-1',
        account_id: 'A-1',
        amount: 5000,
        source: 'ACME_CORP',
      });
      assert.equal(salaryRes.status, 200);
      assert.equal(salaryRes.json.decision, 'APPROVE');
      assert.equal(salaryRes.json.balance_after, 35000);
    }

    // 13. HOLD + ANALYST_VERDICT LEGIT on INTERNAL transfer (credits A-2)
    {
      const holdLegit = await postDecide({
        session_id: sessionId,
        seq: 10,
        type: 'TRANSFER',
        ts: '2026-12-10T19:05:00+06:00',
        received_at: '2026-12-10T19:05:00+06:00',
        customer: 'C-2',
        account_id: 'A-2',
        amount: 2000,
        rail: 'INTERNAL',
        device_id: 'D-2',
        geo: { country: 'BD' },
        counterparty: { account_id: 'A-1' },
      });
      // A-2 has 10000 and amount < 20000 and A-1 is not confirmed_fraud -> APPROVE immediately
      assert.equal(holdLegit.status, 200);
      assert.equal(holdLegit.json.decision, 'APPROVE');
      assert.equal(holdLegit.json.balance_after, 8000);

      // Now update rules to HOLD >= 1000 so seq 11 holds, then LEGIT captures & credits A-1
      const updRes = await postDecide({
        session_id: sessionId,
        seq: 11,
        type: 'RULES_UPDATE',
        ts: '2026-12-10T19:06:00+06:00',
        received_at: '2026-12-10T19:06:00+06:00',
        rules: [
          {
            id: 'R_HOLD_1K',
            priority: 1,
            text: 'IF event.amount >= 1000 THEN HOLD WITH REASON REVIEW_1K',
          },
        ],
      });
      assert.equal(updRes.status, 200);

      const heldInt = await postDecide({
        session_id: sessionId,
        seq: 12,
        type: 'TRANSFER',
        ts: '2026-12-10T19:10:00+06:00',
        received_at: '2026-12-10T19:10:00+06:00',
        customer: 'C-2',
        account_id: 'A-2',
        amount: 1000,
        rail: 'INTERNAL',
        device_id: 'D-2',
        geo: { country: 'BD' },
        counterparty: { account_id: 'A-1' },
      });
      assert.equal(heldInt.status, 200);
      assert.equal(heldInt.json.decision, 'HOLD');
      assert.equal(heldInt.json.balance_after, 7000);

      const legitRes = await postDecide({
        session_id: sessionId,
        seq: 13,
        type: 'ANALYST_VERDICT',
        ts: '2026-12-10T19:12:00+06:00',
        received_at: '2026-12-10T19:12:00+06:00',
        ref_seq: 12,
        verdict: 'LEGIT',
      });
      assert.equal(legitRes.status, 200);
      assert.equal(legitRes.json.decision, 'ACK');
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

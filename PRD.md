# Product Requirements Document (PRD) — Night Watch (Byte City AI Hackathon)

## 1. Overview
Build an HTTP backend service for Byte City Bank's **Night Watch** real-time fraud rule engine during Mission 01 (Online Preliminary). The grader streams simulated banking nights (`session_id`) with events (`seq = 1..N`) to the service and evaluates responses synchronously against exact specifications.

## 2. Endpoints & Contract
- `GET /health`: Returns HTTP `200` with `{"status": "ok"}` (must respond within 90s of first call; fast response is critical).
- `POST /decide`: Accepts one JSON event per request and returns HTTP `200` with the exact decision payload, or HTTP `400` / `409` / `422` with `{"error": "<CODE>"}` where required.
- Every `/decide` call must complete well within the **8-second** timeout.

## 3. Session Lifecycle, Ordering & Idempotency
- Each `session_id` represents one isolated simulated night (`seq = 1` is `SESSION_START`, `seq = N` is `SESSION_END`). State never leaks across sessions.
- Duplicate deliveries (same `seq` and same payload) must return the **exact same response** given the first time, even if rules change later.
- Same `seq` with a different payload returns `409` `PAYLOAD_MISMATCH`.
- Events may arrive out of order (`ts` defines event time; `received_at` is network arrival time and never drives rule/feature logic).
- Gap timeout (`config.gap_timeout_ms`, e.g. 1500ms) governs waiting/ordering behavior; late events arriving after the night has already moved past their `seq` return `409` `STALE_SEQ`.

## 4. Event Types & Validation (`400` Errors)
Supported `type` values:
`SESSION_START`, `SESSION_END`, `RULES_UPDATE`, `LOGIN`, `DEVICE_CHANGE`, `SIM_SWAP`, `PASSWORD_RESET`, `BENEFICIARY_ADD`, `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`, `SALARY_CREDIT`, `REMITTANCE_IN`, `ANALYST_VERDICT`.

Validation error codes (`400` + `{"error": "<code>"}`):
- `MALFORMED_JSON`: Invalid JSON or non-object body.
- `MISSING_FIELD`: Required field missing or `null` (except optional `memo` on `TRANSFER`/`MFS_CASHOUT`).
- `INVALID_FIELD`: Wrong type or invalid value (e.g., non-integer or `<= 0` `amount`, unknown `rail` or `verdict` or `entry_mode`, bad timestamp, etc.).
- `UNKNOWN_TYPE`: Unrecognized `type`.
- `UNKNOWN_SESSION`: `session_id` has no prior valid `SESSION_START`.
- `UNKNOWN_ACCOUNT`: Money event's `account_id` or `INTERNAL` transfer's `counterparty.account_id` is not in `config.accounts`.

Note: A `400` response must **not** mutate state or consume `seq`.

## 5. Spoken English Rule Language & `422`
- Rules arrive in spoken English in `SESSION_START` (`config.rules`) and as a full replacement in `RULES_UPDATE` (`rules`).
- Compile rules into exact conditions (`all`, `any`, `not`, leaf `{fact, op, value}`), outcomes (`decision`, `reason`, `freeze`), and `stop` flag using the keyword table and conventions:
  - Operators: `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any`, `is_missing` (strict types; missing/null/type-mismatch is `false` for all operators except `is_missing`).
  - Facts: `event.<path>`, built-ins (`account.balance`, `txn.hour`, `txn.geo_is_home`, `txn.amount_pct_of_monthly_avg`, `counterparty.is_new`, `counterparty.first_seen_days`, `counterparty.confirmed_fraud`, `counterparty.mins_since_beneficiary_add`), and features (`f.*`).
  - Priority: lower `priority` first; ties broken by `id` ascending (code-point order); `enabled: false` skipped; `stop: true` halts further rule evaluation after a match.
- If a ruleset cannot be compiled, return HTTP `422` with `{"error": "COMPILATION_FAILED"}` (consumes `seq`; failed `RULES_UPDATE` keeps previous ruleset; failed `SESSION_START` keeps session/accounts with no rules so `default` applies).

## 6. Bank Mechanics & Decision Pipeline
Money-in events: `SALARY_CREDIT`, `REMITTANCE_IN`.
Money-out events: `TRANSFER`, `MFS_CASHOUT`, `CARD_TXN`, `BILL_PAY`.
Non-money events: return `{"decision":"ACK","reason_codes":["NONE"],"matched_rules":[],"actions":[]}` (after applying side effects such as ruleset update, login/SIM/device/reset/beneficiary history, or analyst verdict).

Decision pipeline for valid, new money events:
1. **Money-in**: Credit `amount`, respond `APPROVE` with `reason_codes: ["NONE"]`, no rules.
2. **Frozen check**: If `account_id` is frozen, `DECLINE` with `reason_codes: ["ACCOUNT_FROZEN"]`.
3. **Funds check**: If available balance `< amount`, `DECLINE` with `reason_codes: ["INSUFFICIENT_FUNDS"]`.
4. **Rule engine**: Evaluate active compiled rules; compute `facts` only for facts/features read by **enabled** rules (`null` when missing/not applicable; omit unused/unknown facts).
5. **Hold capacity**: If final-so-far decision is `HOLD` and Dhaka-hour capacity (`hold_capacity_per_hour`) is exhausted, decision becomes `APPROVE` and `reason_codes` becomes `["HOLD_CAPACITY_EXCEEDED"]` (`matched_rules` unchanged).
6. **Freeze**: If final decision is `DECLINE` and any matched `DECLINE` rule has `freeze: true`, freeze `account_id` for the rest of the night and set `actions: [{"type":"FREEZE","account_id": account_id}]`; else `actions: []`.
7. **Apply & store**: Apply debit/hold reservation/credit, set `balance_after` (available balance after event), store response by `seq`.

## 7. Analyst Verdicts (`ANALYST_VERDICT`)
- Targets earlier event `ref_seq` in the same session.
- If `ref_seq` was a still-open `HOLD`:
  - `FRAUD`: release reserved funds back to available balance.
  - `LEGIT`: capture/finalize debit; if `INTERNAL` transfer, credit receiving `A-` account.
- If `ref_seq` is a `TRANSFER` and `verdict === "FRAUD"`, mark `counterparty.account_id` as `confirmed_fraud = true` for subsequent transfers regardless of prior decision.
- Repeated or non-applicable verdicts have no extra money effect.

## 8. Scoring Alignment
Optimize accuracy across: Facts & features (18), Rule engine (14), Concurrency (12), Out-of-order handling (12), Consequences / Taka saved (12), Ledger (10), Idempotency (9), Validation (7), Isolation (6)[cite: 26, 27]. Avoid false-positive holds/declines (1.5x penalty in Taka saved) and never invent extra fraud rules[cite: 27, 36].

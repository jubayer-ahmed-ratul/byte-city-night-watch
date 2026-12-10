# API & Rule Specification — Night Watch

## 1. Endpoints
- `GET /health` -> HTTP `200` `{"status": "ok"}`
- `POST /decide` -> HTTP `200` decision payload, or `400` / `409` / `422` `{"error": "<CODE>"}`

## 2. Idempotency & Sequence Rules
- Each `session_id` is isolated (`seq = 1` `SESSION_START` to `seq = N` `SESSION_END`).
- Duplicate `(session_id, seq)` with identical payload returns the exact first response and status (even if rules changed later).
- Duplicate `(session_id, seq)` with a different payload returns `409` `{"error": "PAYLOAD_MISMATCH"}`.
- Late event arriving after the session moved past its `seq` returns `409` `{"error": "STALE_SEQ"}`.
- `ts` determines chronological order; `received_at` is ignored by rules and features.

## 3. Request Validation (`400` Errors — No State Mutation, Does Not Consume `seq`)
- `MALFORMED_JSON`: Invalid JSON or non-object payload.
- `MISSING_FIELD`: Required field absent or `null` (except optional `memo` on `TRANSFER`/`MFS_CASHOUT`).
- `INVALID_FIELD`: Wrong type or invalid value (non-integer or `<= 0` `amount`, unknown `rail`/`entry_mode`/`verdict`, invalid timestamp, etc.).
- `UNKNOWN_TYPE`: Unrecognized `type`.
- `UNKNOWN_SESSION`: No prior valid `SESSION_START` for `session_id`.
- `UNKNOWN_ACCOUNT`: `account_id` or `INTERNAL` `counterparty.account_id` not in `config.accounts`.

## 4. Event Types & Required Fields (Beyond Envelope `session_id, seq, type, ts, received_at`)
- `SESSION_START`: `config` (`night_start`, `night_end`, `hold_capacity_per_hour`, `gap_timeout_ms`, `accounts`, `rules`)
- `SESSION_END`: (envelope only)
- `RULES_UPDATE`: `rules`
- `LOGIN`: `customer`, `device_id`, `geo`, `success`
- `DEVICE_CHANGE`: `customer`, `old_device_id`, `new_device_id`
- `SIM_SWAP`: `customer`
- `PASSWORD_RESET`: `customer`, `device_id`, `method`
- `BENEFICIARY_ADD`: `customer`, `beneficiary`
- `TRANSFER`: `customer`, `account_id`, `amount`, `rail`, `device_id`, `geo`, `counterparty`, `memo?`
- `MFS_CASHOUT`: `customer`, `account_id`, `amount`, `agent_id`, `geo`, `memo?`
- `CARD_TXN`: `customer`, `account_id`, `amount`, `card_id`, `merchant`, `entry_mode`
- `BILL_PAY`: `customer`, `account_id`, `amount`, `biller_category`
- `SALARY_CREDIT`: `customer`, `account_id`, `amount`, `source`
- `REMITTANCE_IN`: `customer`, `account_id`, `amount`, `source_country`
- `ANALYST_VERDICT`: `ref_seq`, `verdict`

## 5. Decision Pipeline (Money Events)
1. **Money-In** (`SALARY_CREDIT`, `REMITTANCE_IN`): Credit amount -> `APPROVE`, `reason_codes: ["NONE"]` (even if frozen).
2. **Frozen Check**: If `account_id` is frozen -> `DECLINE`, `reason_codes: ["ACCOUNT_FROZEN"]`.
3. **Funds Check**: If available balance `< amount` -> `DECLINE`, `reason_codes: ["INSUFFICIENT_FUNDS"]`.
4. **Rule Engine**: Sort enabled rules by `priority` asc, tie-break `id` asc; evaluate conditions (`all`, `any`, `not`, `eq`, `neq`, `gt`, `gte`, `lt`, `lte`, `in`, `not_in`, `contains_any`, `is_missing`); stop if `stop: true` on match.
5. **Hold Capacity**: If `HOLD` and Dhaka-hour `hold_capacity_per_hour` is exhausted -> `APPROVE`, `reason_codes: ["HOLD_CAPACITY_EXCEEDED"]` (keep `matched_rules`).
6. **Freeze**: If `DECLINE` and any matched `DECLINE` rule has `freeze: true` -> freeze account permanently for the night and set `actions: [{"type":"FREEZE","account_id": account_id}]`.
7. **Ledger & Response**: Debit on `APPROVE`, reserve on `HOLD`, no change on `DECLINE`; set `balance_after`, `facts` (only facts/features read by enabled rules, `null` if missing), and `explanation`.

## 6. Rule Compilation Failure (`422`)
- Uncompilable `SESSION_START` or `RULES_UPDATE` returns `422` `{"error": "COMPILATION_FAILED"}`, consumes `seq`, keeps prior ruleset (or empty ruleset on `SESSION_START`).

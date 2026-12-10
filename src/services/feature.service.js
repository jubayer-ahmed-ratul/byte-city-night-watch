const {
  parseTimestampMs,
  diffDays,
  diffMinutes,
} = require('../utils/time');

const MONEY_OUT_TYPES = new Set([
  'TRANSFER',
  'MFS_CASHOUT',
  'CARD_TXN',
  'BILL_PAY',
]);

function getCustomerId(customer) {
  if (!customer) return null;
  if (typeof customer === 'string') return customer;
  if (typeof customer === 'object') {
    return customer.id || customer.customer_id || null;
  }
  return null;
}

/**
 * History is every valid, non-duplicate event already processed in this night,
 * in seq/ts order, whatever decision it got. Never uses received_at.
 */
function getPriorChronologicalEvents(session, currentEvent) {
  const currentMs = parseTimestampMs(currentEvent && currentEvent.ts);
  if (currentMs === null || !session || !Array.isArray(session.events)) {
    return [];
  }

  return session.events
    .filter((e) => {
      if (!e || e.seq === currentEvent.seq) return false;
      const ms = parseTimestampMs(e.ts);
      return ms !== null && ms <= currentMs;
    })
    .sort((a, b) => {
      const diff = parseTimestampMs(a.ts) - parseTimestampMs(b.ts);
      return diff !== 0 ? diff : a.seq - b.seq;
    });
}

function getWindowEvents(priorEvents, currentMs, minutes, includeCurrent, currentEvent) {
  const cutoffMs = currentMs - minutes * 60 * 1000;
  const list = priorEvents.filter((prior) => {
    const ms = parseTimestampMs(prior.ts);
    return ms !== null && ms >= cutoffMs && ms <= currentMs;
  });
  if (includeCurrent && currentEvent) {
    list.push({
      seq: currentEvent.seq,
      ts: currentEvent.ts,
      type: currentEvent.type,
      payload: currentEvent,
    });
  }
  return list;
}

function getPayload(e) {
  return e && e.payload ? e.payload : e;
}

function computeBuiltinFacts(enabledFacts, event, session, priorEvents) {
  const facts = {};
  const need = new Set(enabledFacts);
  const customerId = getCustomerId(event.customer);
  const isMoneyOut = MONEY_OUT_TYPES.has(event.type);
  const isTransfer = event.type === 'TRANSFER';

  if (need.has('txn.geo_is_home')) {
    const homeGeo =
      event.customer && typeof event.customer === 'object' ? event.customer.home_geo : null;
    if (isMoneyOut && typeof event.geo === 'string' && typeof homeGeo === 'string') {
      facts['txn.geo_is_home'] = event.geo === homeGeo;
    } else {
      facts['txn.geo_is_home'] = null;
    }
  }

  if (need.has('txn.amount_pct_of_monthly_avg')) {
    const avgMonthlyOut =
      event.customer &&
      typeof event.customer === 'object' &&
      typeof event.customer.avg_monthly_out === 'number'
        ? event.customer.avg_monthly_out
        : null;
    if (isMoneyOut && typeof event.amount === 'number' && avgMonthlyOut !== null) {
      facts['txn.amount_pct_of_monthly_avg'] = Math.floor(
        (event.amount * 100) / Math.max(1, avgMonthlyOut)
      );
    } else {
      facts['txn.amount_pct_of_monthly_avg'] = null;
    }
  }

  if (need.has('counterparty.is_new')) {
    if (!isTransfer || !event.counterparty || typeof event.counterparty !== 'object') {
      facts['counterparty.is_new'] = null;
    } else {
      facts['counterparty.is_new'] = event.counterparty.first_seen === null;
    }
  }

  if (need.has('counterparty.first_seen_days')) {
    const firstSeen =
      isTransfer && event.counterparty && typeof event.counterparty.first_seen === 'string'
        ? event.counterparty.first_seen
        : null;
    if (!firstSeen) {
      facts['counterparty.first_seen_days'] = null;
    } else {
      const firstSeenTs = firstSeen.includes('T') ? firstSeen : `${firstSeen}T00:00:00+06:00`;
      facts['counterparty.first_seen_days'] = diffDays(firstSeenTs, event.ts);
    }
  }

  if (need.has('counterparty.mins_since_beneficiary_add')) {
    const cpAccountId =
      isTransfer && event.counterparty && typeof event.counterparty.account_id === 'string'
        ? event.counterparty.account_id
        : null;
    if (!cpAccountId) {
      facts['counterparty.mins_since_beneficiary_add'] = null;
    } else {
      let lastAddTs = null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const prior = priorEvents[i];
        if (prior.type !== 'BENEFICIARY_ADD') continue;
        const p = getPayload(prior);
        if (customerId && getCustomerId(p.customer) !== customerId) continue;
        if (p.beneficiary && p.beneficiary.account_id === cpAccountId) {
          lastAddTs = prior.ts;
          break;
        }
      }
      facts['counterparty.mins_since_beneficiary_add'] =
        lastAddTs !== null ? diffMinutes(lastAddTs, event.ts) : null;
    }
  }

  return facts;
}

function distinctCount(events, keyExtractor) {
  const seen = new Set();
  for (const e of events) {
    const val = keyExtractor(e);
    if (val !== undefined && val !== null) {
      seen.add(`${typeof val}:${String(val)}`);
    }
  }
  return seen.size;
}

function maxAmount(events) {
  let maxVal = null;
  for (const e of events) {
    const amt = getPayload(e).amount;
    if (typeof amt === 'number' && (maxVal === null || amt > maxVal)) {
      maxVal = amt;
    }
  }
  return maxVal;
}

function sumAmount(events) {
  let sum = 0;
  for (const e of events) {
    const amt = getPayload(e).amount;
    if (typeof amt === 'number') {
      sum += amt;
    }
  }
  return sum;
}

function computeSingleFeature(featureName, event, priorEvents) {
  const name = featureName.slice(2);
  const customerId = getCustomerId(event.customer);
  const accountId = event.account_id || null;
  const cardId = event.card_id || null;
  const deviceId = event.device_id || null;
  const cpAccountId =
    event.counterparty && typeof event.counterparty.account_id === 'string'
      ? event.counterparty.account_id
      : null;
  const currentMs = parseTimestampMs(event.ts);
  if (currentMs === null) return null;

  // Dynamic windowed features
  let match = /^failed_logins_(20|30|45|60)m$/.exec(name);
  if (match) {
    if (!customerId) return null;
    const win = getWindowEvents(priorEvents, currentMs, Number(match[1]), false);
    return win.filter((e) => {
      const p = getPayload(e);
      return e.type === 'LOGIN' && p.success === false && getCustomerId(p.customer) === customerId;
    }).length;
  }

  match = /^out_count_(10|15|20|25|30)m$/.exec(name);
  if (match) {
    if (!accountId) return null;
    const win = getWindowEvents(priorEvents, currentMs, Number(match[1]), false);
    return win.filter((e) => MONEY_OUT_TYPES.has(e.type) && getPayload(e).account_id === accountId).length;
  }

  match = /^out_sum_(15|30|60|90)m$/.exec(name);
  if (match) {
    if (!accountId) return null;
    const win = getWindowEvents(priorEvents, currentMs, Number(match[1]), false);
    return sumAmount(
      win.filter((e) => MONEY_OUT_TYPES.has(e.type) && getPayload(e).account_id === accountId)
    );
  }

  switch (name) {
    case 'agents_90m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 90, true, event);
      return distinctCount(
        win.filter((e) => e.type === 'MFS_CASHOUT' && getPayload(e).account_id === accountId),
        (e) => getPayload(e).agent_id
      );
    }

    case 'bills_20m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 20, false);
      return win.filter((e) => e.type === 'BILL_PAY' && getPayload(e).account_id === accountId).length;
    }

    case 'card_30m':
    case 'card_cnt_5m':
    case 'card_count_10m':
    case 'card_txn_15m': {
      if (!cardId) return null;
      const mins =
        name === 'card_30m' ? 30 : name === 'card_cnt_5m' ? 5 : name === 'card_count_10m' ? 10 : 15;
      const win = getWindowEvents(priorEvents, currentMs, mins, false);
      return win.filter((e) => e.type === 'CARD_TXN' && getPayload(e).card_id === cardId).length;
    }

    case 'card_max_120m': {
      if (!cardId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 120, true, event);
      return maxAmount(win.filter((e) => e.type === 'CARD_TXN' && getPayload(e).card_id === cardId));
    }

    case 'card_max_30m': {
      if (!cardId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 30, false);
      return maxAmount(win.filter((e) => e.type === 'CARD_TXN' && getPayload(e).card_id === cardId));
    }

    case 'cash_count_60m': {
      if (!customerId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return win.filter(
        (e) => e.type === 'MFS_CASHOUT' && getCustomerId(getPayload(e).customer) === customerId
      ).length;
    }

    case 'cash_max_45m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 45, false);
      return maxAmount(win.filter((e) => e.type === 'MFS_CASHOUT' && getPayload(e).account_id === accountId));
    }

    case 'cashouts_10m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 10, false);
      return win.filter((e) => e.type === 'MFS_CASHOUT' && getPayload(e).account_id === accountId).length;
    }

    case 'cp_senders_30m':
    case 'senders_15m':
    case 'senders_to_cp_60m':
    case 'payers_60m': {
      if (!cpAccountId) return null;
      const includeCurrent = name !== 'payers_60m';
      const mins = name === 'cp_senders_30m' ? 30 : name === 'senders_15m' ? 15 : 60;
      const win = getWindowEvents(priorEvents, currentMs, mins, includeCurrent, event);
      return distinctCount(
        win.filter(
          (e) =>
            e.type === 'TRANSFER' &&
            getPayload(e).counterparty &&
            getPayload(e).counterparty.account_id === cpAccountId
        ),
        (e) => getPayload(e).account_id
      );
    }

    case 'cust_amt_60m': {
      if (!customerId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return sumAmount(
        win.filter(
          (e) =>
            (e.type === 'TRANSFER' || e.type === 'LOGIN') &&
            getCustomerId(getPayload(e).customer) === customerId
        )
      );
    }

    case 'dev_big_60m': {
      if (!deviceId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return win.filter((e) => {
        const p = getPayload(e);
        return (
          (e.type === 'TRANSFER' || e.type === 'MFS_CASHOUT') &&
          p.device_id === deviceId &&
          typeof p.amount === 'number' &&
          p.amount >= 10000
        );
      }).length;
    }

    case 'dev_fail_30m': {
      if (!deviceId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 30, false);
      return win.filter((e) => {
        const p = getPayload(e);
        return e.type === 'LOGIN' && p.device_id === deviceId && p.success === false;
      }).length;
    }

    case 'dev_people_60m': {
      if (!deviceId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return distinctCount(
        win.filter(
          (e) => (e.type === 'LOGIN' || e.type === 'TRANSFER') && getPayload(e).device_id === deviceId
        ),
        (e) => getCustomerId(getPayload(e).customer)
      );
    }

    case 'devices_60m': {
      if (!customerId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return distinctCount(
        win.filter((e) => e.type === 'LOGIN' && getCustomerId(getPayload(e).customer) === customerId),
        (e) => getPayload(e).device_id
      );
    }

    case 'failed_25m': {
      if (!customerId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 25, false);
      return win.filter((e) => {
        const p = getPayload(e);
        return e.type === 'LOGIN' && p.success === false && getCustomerId(p.customer) === customerId;
      }).length;
    }

    case 'last_memo': {
      if (!accountId) return null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        const p = getPayload(e);
        if (e.type === 'TRANSFER' && p.account_id === accountId) {
          return p.memo !== undefined && p.memo !== null ? p.memo : null;
        }
      }
      return null;
    }

    case 'last_out_memo': {
      if (!accountId) return null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        const p = getPayload(e);
        if ((e.type === 'TRANSFER' || e.type === 'MFS_CASHOUT') && p.account_id === accountId) {
          return p.memo !== undefined && p.memo !== null ? p.memo : null;
        }
      }
      return null;
    }

    case 'last_reset_method': {
      if (!customerId) return null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        const p = getPayload(e);
        if (e.type === 'PASSWORD_RESET' && getCustomerId(p.customer) === customerId) {
          return p.method !== undefined && p.method !== null ? p.method : null;
        }
      }
      return null;
    }

    case 'mins_since_device_change':
    case 'mins_since_reset':
    case 'mins_since_sim_swap': {
      if (!customerId) return null;
      const targetType =
        name === 'mins_since_device_change'
          ? 'DEVICE_CHANGE'
          : name === 'mins_since_reset'
            ? 'PASSWORD_RESET'
            : 'SIM_SWAP';
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        if (e.type === targetType && getCustomerId(getPayload(e).customer) === customerId) {
          return diffMinutes(e.ts, event.ts);
        }
      }
      return null;
    }

    case 'mins_since_fail':
    case 'mins_since_login': {
      if (!customerId) return null;
      const targetSuccess = name === 'mins_since_login';
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        const p = getPayload(e);
        if (
          e.type === 'LOGIN' &&
          p.success === targetSuccess &&
          getCustomerId(p.customer) === customerId
        ) {
          return diffMinutes(e.ts, event.ts);
        }
      }
      return null;
    }

    case 'mins_since_out': {
      if (!accountId) return null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        if (MONEY_OUT_TYPES.has(e.type) && getPayload(e).account_id === accountId) {
          return diffMinutes(e.ts, event.ts);
        }
      }
      return null;
    }

    case 'new_device': {
      if (!customerId) return null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const e = priorEvents[i];
        const p = getPayload(e);
        if (e.type === 'DEVICE_CHANGE' && getCustomerId(p.customer) === customerId) {
          return p.new_device_id !== undefined && p.new_device_id !== null
            ? p.new_device_id
            : null;
        }
      }
      return null;
    }

    case 'out_cnt_60m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return win.filter((e) => MONEY_OUT_TYPES.has(e.type) && getPayload(e).account_id === accountId).length;
    }

    case 'out_new_sum_90m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 90, false);
      return sumAmount(
        win.filter((e) => {
          const p = getPayload(e);
          return (
            e.type === 'TRANSFER' &&
            p.account_id === accountId &&
            (!p.counterparty || p.counterparty.first_seen === null || p.counterparty.first_seen === undefined)
          );
        })
      );
    }

    case 'out_sum_30m_inc': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 30, true, event);
      return sumAmount(
        win.filter((e) => MONEY_OUT_TYPES.has(e.type) && getPayload(e).account_id === accountId)
      );
    }

    case 'small_card_10m': {
      if (!cardId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 10, false);
      return win.filter((e) => {
        const p = getPayload(e);
        return (
          e.type === 'CARD_TXN' &&
          p.card_id === cardId &&
          typeof p.amount === 'number' &&
          p.amount <= 100
        );
      }).length;
    }

    case 'tr_max_60m': {
      if (!accountId) return null;
      const win = getWindowEvents(priorEvents, currentMs, 60, false);
      return maxAmount(win.filter((e) => e.type === 'TRANSFER' && getPayload(e).account_id === accountId));
    }

    default:
      return null;
  }
}

function computeFeatures(requestedFeatures, event, session) {
  const features = {};
  if (!Array.isArray(requestedFeatures) || requestedFeatures.length === 0) {
    return features;
  }

  const priorEvents = getPriorChronologicalEvents(session, event);
  for (const featureName of requestedFeatures) {
    if (typeof featureName !== 'string' || !featureName.startsWith('f.')) {
      continue;
    }
    const val = computeSingleFeature(featureName, event, priorEvents);
    features[featureName] = val === undefined ? null : val;
  }
  return features;
}

function computeFeaturesAndFacts(enabledFacts, event, session) {
  const list = Array.isArray(enabledFacts) ? enabledFacts : [];
  const priorEvents = getPriorChronologicalEvents(session, event);

  const facts = computeBuiltinFacts(list, event, session, priorEvents);
  const features = {};

  for (const name of list) {
    if (typeof name === 'string' && name.startsWith('f.')) {
      const val = computeSingleFeature(name, event, priorEvents);
      features[name] = val === undefined ? null : val;
    }
  }

  return { facts, features };
}

module.exports = {
  computeFeatures,
  computeFeaturesAndFacts,
};

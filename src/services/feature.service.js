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
    return customer.customer_id || customer.id || null;
  }
  return null;
}

function getAccount(session, accountId) {
  if (!session || !session.accounts || !accountId) return null;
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

function parseWindowMs(suffix) {
  const m = /^(\d+)([mhd])$/i.exec(suffix);
  if (!m) return null;
  const n = Number(m[1]);
  const unit = m[2].toLowerCase();
  if (unit === 'm') return n * 60 * 1000;
  if (unit === 'h') return n * 60 * 60 * 1000;
  if (unit === 'd') return n * 24 * 60 * 60 * 1000;
  return null;
}

function getCounterpartyKey(obj) {
  if (!obj || typeof obj !== 'object') return null;
  return obj.account_id || obj.id || obj.iban || obj.phone || null;
}

function computeBuiltinFacts(enabledFacts, event, session, priorEvents) {
  const facts = {};
  const need = new Set(enabledFacts);
  const account = getAccount(session, event.account_id);
  const customerId = getCustomerId(event.customer);
  const cpKey = getCounterpartyKey(event.counterparty);

  if (need.has('txn.geo_is_home')) {
    const homeCountry =
      (account && account.home_geo && account.home_geo.country) ||
      (account && account.home_country) ||
      (event.customer && typeof event.customer === 'object' && event.customer.home_country) ||
      null;
    const txnCountry = event.geo && event.geo.country ? event.geo.country : null;
    facts['txn.geo_is_home'] =
      homeCountry && txnCountry ? homeCountry === txnCountry : null;
  }

  if (need.has('txn.amount_pct_of_monthly_avg')) {
    const monthlyAvg =
      (account && typeof account.monthly_avg === 'number' ? account.monthly_avg : null) ??
      (event.customer &&
      typeof event.customer === 'object' &&
      typeof event.customer.monthly_avg === 'number'
        ? event.customer.monthly_avg
        : null);
    if (monthlyAvg && monthlyAvg > 0 && typeof event.amount === 'number') {
      facts['txn.amount_pct_of_monthly_avg'] = (event.amount / monthlyAvg) * 100;
    } else {
      facts['txn.amount_pct_of_monthly_avg'] = null;
    }
  }

  if (need.has('counterparty.is_new') || need.has('counterparty.first_seen_days')) {
    if (!cpKey) {
      if (need.has('counterparty.is_new')) facts['counterparty.is_new'] = null;
      if (need.has('counterparty.first_seen_days')) facts['counterparty.first_seen_days'] = null;
    } else {
      let firstSeenTs = null;
      for (const prior of priorEvents) {
        const p = prior.payload || prior;
        if (customerId && getCustomerId(p.customer) !== customerId) continue;
        const pCpKey =
          getCounterpartyKey(p.counterparty) || getCounterpartyKey(p.beneficiary);
        if (pCpKey === cpKey) {
          firstSeenTs = prior.ts;
          break;
        }
      }
      if (need.has('counterparty.is_new')) {
        facts['counterparty.is_new'] = firstSeenTs === null;
      }
      if (need.has('counterparty.first_seen_days')) {
        facts['counterparty.first_seen_days'] =
          firstSeenTs !== null ? diffDays(firstSeenTs, event.ts) : null;
      }
    }
  }

  if (need.has('counterparty.mins_since_beneficiary_add')) {
    if (!cpKey) {
      facts['counterparty.mins_since_beneficiary_add'] = null;
    } else {
      let lastAddTs = null;
      for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
        const prior = priorEvents[i];
        if (prior.type !== 'BENEFICIARY_ADD') continue;
        const p = prior.payload || prior;
        if (customerId && getCustomerId(p.customer) !== customerId) continue;
        if (getCounterpartyKey(p.beneficiary) === cpKey) {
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

function computeSingleFeature(featureName, event, priorEvents) {
  const name = featureName.slice(2); // strip "f."
  const customerId = getCustomerId(event.customer);
  const currentMs = parseTimestampMs(event.ts);

  // Recency features: mins_since_<event_type>
  if (name === 'mins_since_sim_swap' || name === 'mins_since_password_reset' ||
      name === 'mins_since_device_change' || name === 'mins_since_login') {
    const targetType = name.replace('mins_since_', '').toUpperCase();
    for (let i = priorEvents.length - 1; i >= 0; i -= 1) {
      const prior = priorEvents[i];
      if (prior.type !== targetType) continue;
      const p = prior.payload || prior;
      if (customerId && getCustomerId(p.customer) !== customerId) continue;
      return diffMinutes(prior.ts, event.ts);
    }
    return null;
  }

  if (name === 'device_is_new' || name === 'is_new_device') {
    if (!event.device_id) return null;
    for (const prior of priorEvents) {
      const p = prior.payload || prior;
      if (customerId && getCustomerId(p.customer) !== customerId) continue;
      if (p.device_id === event.device_id || p.new_device_id === event.device_id || p.old_device_id === event.device_id) {
        return false;
      }
    }
    return true;
  }

  // Windowed aggregation features: <metric>_<N><m|h|d>
  const winMatch = /^(txns|txn_count|transfers|cashouts|amount_sum|spend|failed_logins|distinct_payees|distinct_devices)_(\d+[mhd])$/i.exec(name);
  if (winMatch && currentMs !== null) {
    const metric = winMatch[1].toLowerCase();
    const windowMs = parseWindowMs(winMatch[2]);
    if (windowMs === null) return null;
    const cutoffMs = currentMs - windowMs;

    const inWindow = priorEvents.filter((prior) => {
      const ms = parseTimestampMs(prior.ts);
      return ms !== null && ms >= cutoffMs && ms <= currentMs;
    });

    if (metric === 'txns' || metric === 'txn_count') {
      return inWindow.filter((e) => {
        const p = e.payload || e;
        return MONEY_OUT_TYPES.has(e.type) && p.account_id === event.account_id;
      }).length;
    }

    if (metric === 'transfers') {
      return inWindow.filter((e) => {
        const p = e.payload || e;
        return e.type === 'TRANSFER' && p.account_id === event.account_id;
      }).length;
    }

    if (metric === 'cashouts') {
      return inWindow.filter((e) => {
        const p = e.payload || e;
        return e.type === 'MFS_CASHOUT' && p.account_id === event.account_id;
      }).length;
    }

    if (metric === 'amount_sum' || metric === 'spend') {
      return inWindow.reduce((sum, e) => {
        const p = e.payload || e;
        if (MONEY_OUT_TYPES.has(e.type) && p.account_id === event.account_id && typeof p.amount === 'number') {
          return sum + p.amount;
        }
        return sum;
      }, 0);
    }

    if (metric === 'failed_logins') {
      return inWindow.filter((e) => {
        const p = e.payload || e;
        if (e.type !== 'LOGIN' || p.success !== false) return false;
        return !customerId || getCustomerId(p.customer) === customerId;
      }).length;
    }

    if (metric === 'distinct_payees') {
      const payees = new Set();
      for (const e of inWindow) {
        const p = e.payload || e;
        if (e.type === 'TRANSFER' && p.account_id === event.account_id) {
          const key = getCounterpartyKey(p.counterparty);
          if (key) payees.add(key);
        }
      }
      return payees.size;
    }

    if (metric === 'distinct_devices') {
      const devices = new Set();
      for (const e of inWindow) {
        const p = e.payload || e;
        if (customerId && getCustomerId(p.customer) !== customerId) continue;
        if (p.device_id) devices.add(p.device_id);
        if (p.new_device_id) devices.add(p.new_device_id);
      }
      return devices.size;
    }
  }

  return null;
}

/**
 * Compute requested f.* features from session history and current event (using ts order).
 */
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

/**
 * Compute both derived built-in facts and f.* features for enabled rules.
 */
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

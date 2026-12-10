const DHAKA_OFFSET_MS = 6 * 60 * 60 * 1000;
const MS_PER_MINUTE = 60 * 1000;
const MS_PER_DAY = 24 * 60 * 60 * 1000;

const ISO_TIMESTAMP_REGEX =
  /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2}):(\d{2})(?:\.\d+)?(?:Z|[+-]\d{2}:\d{2})$/;

/**
 * Validate that a value is a strict ISO-8601 timestamp string with timezone
 * and represents a real calendar date/time.
 */
function isValidIsoTimestamp(value) {
  if (typeof value !== 'string') {
    return false;
  }

  const match = ISO_TIMESTAMP_REGEX.exec(value);
  if (!match) {
    return false;
  }

  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  const second = Number(match[6]);

  if (
    month < 1 ||
    month > 12 ||
    day < 1 ||
    day > 31 ||
    hour > 23 ||
    minute > 59 ||
    second > 59
  ) {
    return false;
  }

  // Verify calendar date did not roll over (e.g., Feb 30 -> Mar 2)
  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    return false;
  }

  const ms = Date.parse(value);
  return Number.isFinite(ms);
}

/**
 * Parse an ISO-8601 timestamp to epoch milliseconds, or return null if invalid.
 */
function parseTimestampMs(ts) {
  if (!isValidIsoTimestamp(ts)) {
    return null;
  }
  return Date.parse(ts);
}

/**
 * Return a Date shifted into Asia/Dhaka (+06:00) so UTC getters yield Dhaka wall-clock fields.
 */
function toDhakaShiftedDate(ts) {
  const ms = parseTimestampMs(ts);
  if (ms === null) {
    return null;
  }
  return new Date(ms + DHAKA_OFFSET_MS);
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

/**
 * Extract Asia/Dhaka (+06:00) hour (0..23), or null if invalid timestamp.
 */
function getDhakaHour(ts) {
  const d = toDhakaShiftedDate(ts);
  if (!d) {
    return null;
  }
  return d.getUTCHours();
}

/**
 * Extract Asia/Dhaka (+06:00) hour bucket key "YYYY-MM-DDTHH", or null if invalid.
 */
function getDhakaHourBucket(ts) {
  const d = toDhakaShiftedDate(ts);
  if (!d) {
    return null;
  }
  const yyyy = d.getUTCFullYear();
  const mm = pad2(d.getUTCMonth() + 1);
  const dd = pad2(d.getUTCDate());
  const hh = pad2(d.getUTCHours());
  return `${yyyy}-${mm}-${dd}T${hh}`;
}

/**
 * Compute whole calendar days difference (toTs - fromTs) in Asia/Dhaka (+06:00).
 */
function diffDays(fromTs, toTs) {
  const fromDhaka = toDhakaShiftedDate(fromTs);
  const toDhaka = toDhakaShiftedDate(toTs);
  if (!fromDhaka || !toDhaka) {
    return null;
  }

  const fromDayMs = Date.UTC(
    fromDhaka.getUTCFullYear(),
    fromDhaka.getUTCMonth(),
    fromDhaka.getUTCDate()
  );
  const toDayMs = Date.UTC(
    toDhaka.getUTCFullYear(),
    toDhaka.getUTCMonth(),
    toDhaka.getUTCDate()
  );

  return Math.round((toDayMs - fromDayMs) / MS_PER_DAY);
}

/**
 * Compute whole minutes difference (toTs - fromTs) between two timestamps.
 */
function diffMinutes(fromTs, toTs) {
  const fromMs = parseTimestampMs(fromTs);
  const toMs = parseTimestampMs(toTs);
  if (fromMs === null || toMs === null) {
    return null;
  }
  return Math.floor((toMs - fromMs) / MS_PER_MINUTE);
}

module.exports = {
  isValidIsoTimestamp,
  parseTimestampMs,
  getDhakaHour,
  getDhakaHourBucket,
  diffDays,
  diffMinutes,
};

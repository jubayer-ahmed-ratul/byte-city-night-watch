const mongoose = require('mongoose');

const accountSchema = new mongoose.Schema(
  {
    account_id: { type: String, required: true },
    customer_id: { type: String, required: true },
    opening_balance: { type: Number, required: true },
    available_balance: { type: Number, required: true },
    held_balance: { type: Number, required: true, default: 0 },
    frozen: { type: Boolean, required: true, default: false },
  },
  { _id: false }
);

const processedEventSchema = new mongoose.Schema(
  {
    seq: { type: Number, required: true },
    ts: { type: String, required: true },
    type: { type: String, required: true },
    payload: { type: mongoose.Schema.Types.Mixed, required: true },
    decision: { type: String, default: null },
    holdOpen: { type: Boolean, default: false },
  },
  { _id: false }
);

const processedSeqRecordSchema = new mongoose.Schema(
  {
    payloadHash: { type: String, required: true },
    statusCode: { type: Number, required: true },
    responseBody: { type: mongoose.Schema.Types.Mixed, required: true },
  },
  { _id: false }
);

const sessionSchema = new mongoose.Schema(
  {
    session_id: {
      type: String,
      required: true,
      unique: true,
      index: true,
    },
    config: {
      night_start: { type: String, required: true },
      night_end: { type: String, required: true },
      hold_capacity_per_hour: { type: Number, required: true },
      gap_timeout_ms: { type: Number, required: true },
    },
    accounts: {
      type: Map,
      of: accountSchema,
      default: () => new Map(),
    },
    activeRules: {
      type: [mongoose.Schema.Types.Mixed],
      default: [],
    },
    rulesetName: {
      type: String,
      default: '',
    },
    rulesetVersion: {
      type: Number,
      required: true,
      default: 0,
    },
    defaultDecision: {
      decision: { type: String, default: 'APPROVE' },
      reason: { type: String, default: 'NONE' },
    },
    confirmedFraudPayees: {
      type: [String],
      default: [],
    },
    hourlyHoldCounts: {
      type: Map,
      of: Number,
      default: () => new Map(),
    },
    events: {
      type: [processedEventSchema],
      default: [],
    },
    processedSeqs: {
      type: Map,
      of: processedSeqRecordSchema,
      default: () => new Map(),
    },
    pendingSeqs: {
      type: Map,
      of: Number,
      default: () => new Map(),
    },
    highestProcessedSeq: {
      type: Number,
      required: true,
      default: 0,
    },
    revision: {
      type: Number,
      required: true,
      default: 0,
    },
    ended: {
      type: Boolean,
      required: true,
      default: false,
    },
  },
  {
    timestamps: true,
  }
);

const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);

module.exports = Session;

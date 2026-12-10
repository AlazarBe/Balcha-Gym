import mongoose from 'mongoose';

const { Schema } = mongoose;

const rateLimitCounterSchema = new Schema({
  _id: {
    type: String,
    required: true,
    match: /^[a-f0-9]{64}$/,
  },
  count: {
    type: Number,
    required: true,
    min: 1,
    validate: Number.isSafeInteger,
  },
  windowStartedAt: {
    type: Date,
    required: true,
  },
  windowEndsAt: {
    type: Date,
    required: true,
  },
  retryAfterSeconds: {
    type: Number,
    min: 1,
    validate: Number.isSafeInteger,
  },
  cleanupAt: {
    type: Date,
    required: true,
  },
}, {
  strict: 'throw',
  versionKey: false,
});

rateLimitCounterSchema.index(
  { cleanupAt: 1 },
  { expireAfterSeconds: 0, name: 'rate_limit_cleanup_ttl' },
);

export const RateLimitCounter = mongoose.models.RateLimitCounter
  || mongoose.model('RateLimitCounter', rateLimitCounterSchema);

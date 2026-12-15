import mongoose from 'mongoose';

const { Schema } = mongoose;

const lockerAnomalyReviewSchema = new Schema({
  _id: {
    type: String,
    required: true,
  },
  anomalyType: {
    type: String,
    required: true,
    enum: [
      'malformed-locker-layout',
      'unresolved-member-assignment',
    ],
  },
  lockerId: {
    type: Schema.Types.ObjectId,
    ref: 'Locker',
    required: true,
    immutable: true,
  },
  anomalyIdentity: {
    type: String,
    required: true,
    immutable: true,
  },
  sourceRecord: {
    type: Schema.Types.Mixed,
    required: true,
    immutable: true,
  },
  reason: {
    type: String,
    required: true,
    immutable: true,
  },
  detectedAt: {
    type: Date,
    required: true,
    default: Date.now,
    immutable: true,
  },
  status: {
    type: String,
    required: true,
    enum: ['pending', 'reviewed', 'resolved'],
    default: 'pending',
  },
  memberId: {
    type: Schema.Types.ObjectId,
    ref: 'Member',
    default: null,
    immutable: true,
  },
  unresolvedReference: {
    type: Schema.Types.Mixed,
    default: null,
    immutable: true,
  },
}, {
  strict: 'throw',
  versionKey: false,
});

lockerAnomalyReviewSchema.index(
  { lockerId: 1, anomalyType: 1, anomalyIdentity: 1, detectedAt: -1 },
  { name: 'locker_anomaly_reviews_by_source' },
);

export const LockerAnomalyReview = mongoose.models.LockerAnomalyReview
  || mongoose.model('LockerAnomalyReview', lockerAnomalyReviewSchema);
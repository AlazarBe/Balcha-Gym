import mongoose from 'mongoose';

const { Schema } = mongoose;

const securityAuditEventSchema = new Schema({
  requestId: {
    type: String,
    maxlength: 128,
    default: null,
  },
  actorStaffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    default: null,
  },
  targetStaffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    default: null,
  },
  action: {
    type: String,
    required: true,
    maxlength: 80,
  },
  result: {
    type: String,
    enum: ['success', 'failure'],
    required: true,
  },
  metadata: {
    type: Schema.Types.Mixed,
    default: null,
  },
  occurredAt: {
    type: Date,
    required: true,
  },
}, {
  strict: 'throw',
  versionKey: false,
});

securityAuditEventSchema.index({ occurredAt: -1 }, { name: 'security_events_by_time' });
securityAuditEventSchema.index(
  { actorStaffId: 1, occurredAt: -1 },
  { name: 'security_events_by_actor' },
);
securityAuditEventSchema.index(
  { targetStaffId: 1, occurredAt: -1 },
  { name: 'security_events_by_target' },
);

export const SecurityAuditEvent = mongoose.models.SecurityAuditEvent
  || mongoose.model('SecurityAuditEvent', securityAuditEventSchema);

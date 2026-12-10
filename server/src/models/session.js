import mongoose from 'mongoose';

const { Schema } = mongoose;

const sessionSchema = new Schema({
  staffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    required: true,
  },
  tokenHash: {
    type: String,
    required: true,
    match: /^[a-f0-9]{64}$/,
  },
  authVersion: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  authorizationFence: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  },
  csrfKeyId: {
    type: String,
    match: /^[A-Za-z0-9._-]{1,32}$/,
    default: null,
  },
  createdAt: {
    type: Date,
    required: true,
  },
  lastActivityAt: {
    type: Date,
    required: true,
  },
  idleExpiresAt: {
    type: Date,
    required: true,
  },
  absoluteExpiresAt: {
    type: Date,
    required: true,
  },
  cleanupAt: {
    type: Date,
    required: true,
  },
  revokedAt: {
    type: Date,
    default: null,
  },
  revocationReason: {
    type: String,
    enum: ['logout', 'logout_all', 'password_change', 'password_reset', 'role_change', 'deactivation', null],
    default: null,
  },
}, {
  strict: 'throw',
  versionKey: false,
});

sessionSchema.pre('validate', function validateSessionTimes() {
  if (this.idleExpiresAt > this.absoluteExpiresAt) {
    this.invalidate('idleExpiresAt', 'Idle expiry cannot exceed absolute expiry.');
  }
  if (this.cleanupAt > this.absoluteExpiresAt) {
    this.invalidate('cleanupAt', 'Cleanup time cannot exceed absolute expiry.');
  }
});

sessionSchema.index({ tokenHash: 1 }, { unique: true, name: 'uniq_session_token_hash' });
sessionSchema.index({ staffId: 1, revokedAt: 1 }, { name: 'sessions_by_staff_revocation' });
sessionSchema.index({ cleanupAt: 1 }, { expireAfterSeconds: 0, name: 'sessions_cleanup_ttl' });

export const Session = mongoose.models.Session || mongoose.model('Session', sessionSchema);

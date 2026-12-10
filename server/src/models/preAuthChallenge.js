import mongoose from 'mongoose';

const { Schema } = mongoose;

const preAuthChallengeSchema = new Schema({
  challengeHash: {
    type: String,
    required: true,
    match: /^[a-f0-9]{64}$/,
  },
  flow: {
    type: String,
    enum: ['enrollment', 'password_reset'],
    required: true,
  },
  invitationTokenHash: {
    type: String,
    required: true,
    match: /^[a-f0-9]{64}$/,
  },
  csrfKeyId: {
    type: String,
    required: true,
    match: /^[A-Za-z0-9._-]{1,32}$/,
  },
  status: {
    type: String,
    enum: ['pending', 'consumed', 'revoked'],
    required: true,
    default: 'pending',
  },
  createdAt: { type: Date, required: true },
  expiresAt: { type: Date, required: true },
  cleanupAt: { type: Date, required: true },
  consumedAt: { type: Date, default: null },
  revokedAt: { type: Date, default: null },
}, {
  strict: 'throw',
  versionKey: false,
});

preAuthChallengeSchema.index(
  { challengeHash: 1 },
  { unique: true, name: 'uniq_preauth_challenge_hash' },
);
preAuthChallengeSchema.index(
  { invitationTokenHash: 1, status: 1 },
  { name: 'preauth_by_invitation_status' },
);
preAuthChallengeSchema.index(
  { cleanupAt: 1 },
  { expireAfterSeconds: 0, name: 'preauth_challenge_cleanup_ttl' },
);

export const PreAuthChallenge = mongoose.models.PreAuthChallenge
  || mongoose.model('PreAuthChallenge', preAuthChallengeSchema);

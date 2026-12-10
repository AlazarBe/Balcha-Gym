import mongoose from 'mongoose';

const { Schema } = mongoose;

const passwordResetInvitationSchema = new Schema({
  staffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    required: true,
  },
  issuedByStaffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    required: true,
  },
  tokenHash: {
    type: String,
    required: true,
    match: /^[a-f0-9]{64}$/,
  },
  status: {
    type: String,
    enum: ['pending', 'consumed', 'revoked', 'expired'],
    required: true,
    default: 'pending',
  },
  expiresAt: {
    type: Date,
    required: true,
  },
  cleanupAt: {
    type: Date,
    required: true,
  },
  consumedAt: {
    type: Date,
    default: null,
  },
  revokedAt: {
    type: Date,
    default: null,
  },
}, {
  timestamps: true,
  strict: 'throw',
  versionKey: false,
});

passwordResetInvitationSchema.index(
  { tokenHash: 1 },
  { unique: true, name: 'uniq_password_reset_invitation_token_hash' },
);
passwordResetInvitationSchema.index(
  { staffId: 1, status: 1, expiresAt: 1 },
  { name: 'password_reset_invitations_by_staff_status' },
);
passwordResetInvitationSchema.index(
  { cleanupAt: 1 },
  { expireAfterSeconds: 0, name: 'password_reset_invitations_cleanup_ttl' },
);

export const PasswordResetInvitation = mongoose.models.PasswordResetInvitation
  || mongoose.model('PasswordResetInvitation', passwordResetInvitationSchema);

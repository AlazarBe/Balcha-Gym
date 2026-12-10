import mongoose from 'mongoose';

const { Schema } = mongoose;

const enrollmentInvitationSchema = new Schema({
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

enrollmentInvitationSchema.index(
  { tokenHash: 1 },
  { unique: true, name: 'uniq_enrollment_invitation_token_hash' },
);
enrollmentInvitationSchema.index(
  { staffId: 1, status: 1, expiresAt: 1 },
  { name: 'enrollment_invitations_by_staff_status' },
);
enrollmentInvitationSchema.index(
  { cleanupAt: 1 },
  { expireAfterSeconds: 0, name: 'enrollment_invitations_cleanup_ttl' },
);

export const EnrollmentInvitation = mongoose.models.EnrollmentInvitation
  || mongoose.model('EnrollmentInvitation', enrollmentInvitationSchema);

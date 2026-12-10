import mongoose from 'mongoose';

const { Schema } = mongoose;

const authControlSchema = new Schema({
  key: {
    type: String,
    required: true,
    enum: ['primary'],
    default: 'primary',
  },
  bootstrapCompletedAt: {
    type: Date,
    default: null,
  },
  bootstrapOwnerId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    default: null,
  },
  activeOwnerCount: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  },
  ownerRosterVersion: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  },
}, {
  timestamps: true,
  strict: 'throw',
  versionKey: false,
});

authControlSchema.index({ key: 1 }, { unique: true, name: 'uniq_auth_control_key' });

export const AuthControl = mongoose.models.AuthControl
  || mongoose.model('AuthControl', authControlSchema);

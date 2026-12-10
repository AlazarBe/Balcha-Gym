import mongoose from 'mongoose';

const { Schema } = mongoose;

const staffSchema = new Schema({
  name: {
    type: String,
    required: true,
    trim: true,
    maxlength: 120,
  },
  normalizedName: {
    type: String,
    required: true,
    trim: true,
    maxlength: 120,
  },
  username: {
    type: String,
    trim: true,
    maxlength: 64,
  },
  normalizedUsername: {
    type: String,
    trim: true,
    maxlength: 64,
  },
  phone: {
    type: String,
    required: true,
    match: /^0[79]\d{8}$/,
  },
  normalizedPhone: {
    type: String,
    required: true,
    match: /^0[79]\d{8}$/,
  },
  role: {
    type: String,
    enum: ['owner', 'receptionist'],
    required: true,
  },
  status: {
    type: String,
    enum: ['pending', 'active', 'deactivated'],
    required: true,
    default: 'pending',
  },
  passwordHash: {
    type: String,
    select: false,
    validate: {
      validator(value) {
        return value === undefined || /^\$argon2id\$v=19\$/.test(value);
      },
      message: 'passwordHash must use Argon2id.',
    },
  },
  authVersion: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  },
  authFence: {
    type: Number,
    required: true,
    default: 0,
    min: 0,
    validate: Number.isSafeInteger,
  },
}, {
  timestamps: true,
  strict: 'throw',
  toJSON: { transform: stripPrivateStaffFields },
  toObject: { transform: stripPrivateStaffFields },
});

function stripPrivateStaffFields(_document, value) {
  delete value.passwordHash;
  delete value.authVersion;
  delete value.authFence;
  delete value.normalizedName;
  delete value.normalizedPhone;
  return value;
}

staffSchema.pre('validate', function validateCredentialState() {
  if (this.status !== 'pending' && !this.passwordHash) {
    this.invalidate('passwordHash', 'Active or deactivated staff must have a password hash.');
  }
  if (this.username) {
    const normalizedUsername = this.username.normalize('NFKC').trim().toLocaleLowerCase('en');
    if (this.normalizedUsername && this.normalizedUsername !== normalizedUsername) {
      this.invalidate('normalizedUsername', 'normalizedUsername must match username.');
    } else {
      this.normalizedUsername = normalizedUsername;
    }
  } else if (this.normalizedUsername) {
    this.invalidate('normalizedUsername', 'normalizedUsername requires a username.');
  }
});

staffSchema.index({ normalizedPhone: 1 }, { unique: true, name: 'uniq_staff_normalized_phone' });
staffSchema.index(
  { normalizedUsername: 1 },
  {
    unique: true,
    name: 'uniq_staff_normalized_username',
    partialFilterExpression: { normalizedUsername: { $type: 'string' } },
  },
);
staffSchema.index({ normalizedName: 1 }, { name: 'staff_normalized_name' });
staffSchema.index(
  { role: 1, status: 1 },
  { name: 'staff_role_status' },
);

export const Staff = mongoose.models.Staff || mongoose.model('Staff', staffSchema);

export function toPublicStaff(staff) {
  const value = typeof staff?.toObject === 'function' ? staff.toObject() : staff;
  return {
    id: String(value._id ?? value.id),
    name: value.name,
    phone: value.phone,
    role: value.role,
    status: value.status,
    createdAt: value.createdAt,
    updatedAt: value.updatedAt,
  };
}

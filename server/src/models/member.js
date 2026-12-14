import mongoose from 'mongoose';

const { Schema } = mongoose;

const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !DATE_ONLY_REGEX.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function normalizeEthiopianPhone(value) {
  if (typeof value !== 'string') return '';
  if (!/^[0-9+\s().-]+$/.test(value)) return '';
  let digits = value.trim().replace(/\D/g, '');
  if (digits.startsWith('00251')) digits = digits.slice(5);
  else if (digits.startsWith('251')) digits = digits.slice(3);
  if (digits.length === 9 && /^[79]/.test(digits)) digits = `0${digits}`;
  return digits;
}

function castJavaScriptNumber(value) {
  if (typeof value !== 'number') {
    throw new TypeError('Value must be a JavaScript number.');
  }
  return value;
}

const actorSnapshotSchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  role: { type: String, required: true, enum: ['owner', 'receptionist'] },
}, { _id: false, strict: 'throw' });

const freezeStateSchema = new Schema({
  frozenAt: { type: Date, required: true },
  frozenDateKey: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'frozenDateKey must be a valid YYYY-MM-DD date.',
    },
  },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  frozenBy: { type: actorSnapshotSchema, required: true },
  originalExpiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'originalExpiryDate must be a valid YYYY-MM-DD date.',
    },
  },
}, { _id: false, strict: 'throw' });

const freezeHistorySchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  frozenAt: { type: Date, default: null },
  frozenDateKey: {
    type: String,
    default: null,
    validate: {
      validator(value) {
        return value === null || isValidDateOnly(value);
      },
      message: 'frozenDateKey must be a valid YYYY-MM-DD date or null.',
    },
  },
  frozenBy: { type: actorSnapshotSchema, default: null },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  unfrozenAt: { type: Date, default: null },
  unfrozenDateKey: {
    type: String,
    default: null,
    validate: {
      validator(value) {
        return value === null || isValidDateOnly(value);
      },
      message: 'unfrozenDateKey must be a valid YYYY-MM-DD date or null.',
    },
  },
  unfrozenBy: { type: actorSnapshotSchema, default: null },
  daysExtended: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  previousExpiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'previousExpiryDate must be a valid YYYY-MM-DD date.',
    },
  },
  newExpiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'newExpiryDate must be a valid YYYY-MM-DD date.',
    },
  },
  closedOnArchive: { type: Boolean, default: false },
  recoveredFromMalformedState: { type: Boolean, default: false },
  requiresFreezeReview: { type: Boolean, default: false },
  preservedLegacyFreezeState: { type: Schema.Types.Mixed, default: null },
  preservedLegacyFreezeHistory: { type: Schema.Types.Mixed },
  preservedLegacyFreezeHistoryPresent: { type: Boolean },
  preservedLegacyIsFrozen: { type: Schema.Types.Mixed },
  preservedLegacyIsFrozenPresent: { type: Boolean },
  recoveryNote: { type: String, trim: true, maxlength: 500, default: null },
}, { _id: false, strict: 'throw' });

const archiveHistorySchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  action: { type: String, required: true, enum: ['archived', 'restored'] },
  at: { type: Date, required: true },
  dateKey: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'dateKey must be a valid YYYY-MM-DD date.',
    },
  },
  by: { type: actorSnapshotSchema, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
}, { _id: false, strict: 'throw' });

const historicalDebtSchema = new Schema({
  previousPlan: { type: String, required: true, enum: ['monthly', 'quarterly', 'yearly'] },
  unpaidAmountCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  previousExpiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'previousExpiryDate must be a valid YYYY-MM-DD date.',
    },
  },
  recordedAt: { type: Date, required: true },
  note: { type: String, trim: true, maxlength: 500, default: null },
}, { _id: false, strict: 'throw' });

historicalDebtSchema.path('unpaidAmountCents').castFunction(castJavaScriptNumber);

const memberSchema = new Schema({
  memberSequence: {
    type: Number,
    required: true,
    immutable: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  memberId: {
    type: String,
    required: true,
    trim: true,
    match: /^GYM-\d{4,}$/,
  },
  fullName: { type: String, required: true, trim: true, maxlength: 120 },
  phone: {
    type: String,
    required: true,
    trim: true,
    validate: {
      validator(value) {
        return /^0[79]\d{8}$/.test(normalizeEthiopianPhone(value));
      },
      message: 'phone must be a valid Ethiopian mobile number.',
    },
  },
  normalizedPhone: {
    type: String,
    required: true,
    trim: true,
    match: /^0[79]\d{8}$/,
  },
  photoUrl: {
    type: String,
    default: null,
    trim: true,
    maxlength: 2048,
    validate: {
      validator(value) {
        if (value === null || value === '') return true;
        if (/^data:/i.test(value)) return false;
        try {
          const url = new URL(value);
          return ['https:', 'http:'].includes(url.protocol);
        } catch {
          return false;
        }
      },
      message: 'photoUrl must be an HTTP(S) URL and must not contain base64 data.',
    },
  },
  address: { type: String, trim: true, maxlength: 500, default: '' },
  emergencyContact: { type: String, trim: true, maxlength: 500, default: '' },
  plan: { type: String, required: true, enum: ['monthly', 'quarterly', 'yearly'] },
  joinDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'joinDate must be a valid YYYY-MM-DD date.',
    },
  },
  expiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'expiryDate must be a valid YYYY-MM-DD date.',
    },
  },
  balanceDueCents: { type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger },
  attendanceFence: { type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger },
  balanceVersion: { type: Number, required: true, default: 1, enum: [1], validate: Number.isSafeInteger },
  historicalUnpaidDebtCents: { type: Number, required: true, default: 0, min: 0, validate: Number.isSafeInteger },
  historicalUnpaidDebts: { type: [historicalDebtSchema], default: [] },
  needsFinancialReview: { type: Boolean, required: true, default: false },
  financialReviewReason: { type: String, trim: true, maxlength: 500, default: null },
  financialReviewResolvedAt: { type: Date, default: null },
  freezeState: { type: freezeStateSchema, default: null },
  freezeHistory: { type: [freezeHistorySchema], default: [] },
  needsFreezeHistoryReview: { type: Boolean, required: true, default: false },
  freezeHistoryReviewReason: { type: String, trim: true, maxlength: 500, default: null },
  isArchived: { type: Boolean, required: true, default: false },
  archivedAt: { type: Date, default: null },
  archiveDateKey: {
    type: String,
    default: null,
    validate: {
      validator(value) {
        return value === null || isValidDateOnly(value);
      },
      message: 'archiveDateKey must be a valid YYYY-MM-DD date or null.',
    },
  },
  archiveReason: { type: String, trim: true, maxlength: 500, default: null },
  archivedBy: { type: actorSnapshotSchema, default: null },
  archiveHistory: { type: [archiveHistorySchema], default: [] },
}, {
  timestamps: true,
  strict: 'throw',
  versionKey: '__v',
  optimisticConcurrency: true,
});

memberSchema.path('memberSequence').castFunction(castJavaScriptNumber);
memberSchema.path('balanceDueCents').castFunction(castJavaScriptNumber);
memberSchema.path('historicalUnpaidDebtCents').castFunction(castJavaScriptNumber);

async function preserveMemberSequenceOnReplacement() {
  const replacement = this.getUpdate();
  if (!replacement || Array.isArray(replacement)) {
    throw new mongoose.Error('Member replacement must preserve memberSequence.');
  }

  const query = this.model
    .find(this.getFilter())
    .select('memberSequence');
  if (this.getOptions().session) {
    query.session(this.getOptions().session);
  }
  if (this.getOptions().collation) {
    query.collation(this.getOptions().collation);
  }
  const existingMembers = await query.lean();

  if (this.getOptions().upsert) {
    throw new mongoose.Error(
      'Member replacement upsert is not supported; create Members through Member.create().',
    );
  }
  if (existingMembers.length === 0) {
    this.setQuery({
      $and: [
        this.getFilter(),
        { _id: { $in: [] } },
      ],
    });
    return;
  }

  const existingSequences = new Set(existingMembers.map((member) => member.memberSequence));
  if (
    existingSequences.size !== 1
    || !Object.prototype.hasOwnProperty.call(replacement, 'memberSequence')
    || replacement.memberSequence !== existingMembers[0].memberSequence
  ) {
    throw new mongoose.Error('Member replacement cannot change or omit memberSequence.');
  }

  this.setQuery({
    $and: [
      this.getFilter(),
      { memberSequence: existingMembers[0].memberSequence },
    ],
  });
}

memberSchema.pre('replaceOne', preserveMemberSequenceOnReplacement);
memberSchema.pre('findOneAndReplace', preserveMemberSequenceOnReplacement);

memberSchema.pre('validate', function normalizeMemberFields() {
  const normalizedPhone = normalizeEthiopianPhone(this.phone);
  if (this.normalizedPhone && this.normalizedPhone !== normalizedPhone) {
    this.invalidate('normalizedPhone', 'normalizedPhone must match phone.');
  } else {
    this.phone = normalizedPhone;
    this.normalizedPhone = normalizedPhone;
  }

  const historicalDebtTotal = this.historicalUnpaidDebts.reduce(
    (total, debt) => total + debt.unpaidAmountCents,
    0,
  );
  if (
    (!Number.isSafeInteger(historicalDebtTotal) || this.historicalUnpaidDebtCents !== historicalDebtTotal)
    && !this.needsFinancialReview
  ) {
    this.invalidate(
      'needsFinancialReview',
      'Inconsistent historical debt totals require financial review.',
    );
  }

  if (this.needsFinancialReview && !this.financialReviewReason) {
    this.invalidate('financialReviewReason', 'A financial review reason is required when financial review is needed.');
  }

  if (this.isArchived) {
    if (!this.archivedAt) this.invalidate('archivedAt', 'archivedAt is required for an archived member.');
    if (!this.archiveDateKey) this.invalidate('archiveDateKey', 'archiveDateKey is required for an archived member.');
    if (!this.archiveReason) this.invalidate('archiveReason', 'archiveReason is required for an archived member.');
    if (!this.archivedBy) this.invalidate('archivedBy', 'archivedBy is required for an archived member.');
  } else if (this.archivedAt || this.archiveDateKey || this.archiveReason || this.archivedBy) {
    this.invalidate('isArchived', 'Archive metadata requires isArchived to be true.');
  }
});

memberSchema.index({ memberId: 1 }, { unique: true, name: 'uniq_member_id' });
memberSchema.index({ memberSequence: 1 }, { unique: true, name: 'uniq_member_sequence' });
memberSchema.index(
  { isArchived: 1, memberSequence: 1 },
  { name: 'members_by_archive_sequence' },
);
memberSchema.index(
  { plan: 1, memberSequence: 1 },
  { name: 'members_by_plan_sequence' },
);
memberSchema.index(
  { isArchived: 1, plan: 1, memberSequence: 1 },
  { name: 'members_by_archive_plan_sequence' },
);
memberSchema.index({ normalizedPhone: 1 }, { unique: true, name: 'uniq_member_normalized_phone' });
memberSchema.index({ plan: 1, isArchived: 1 }, { name: 'members_plan_archive' });
memberSchema.index({ expiryDate: 1, isArchived: 1 }, { name: 'members_expiry_archive' });
memberSchema.index({ 'freezeState.frozenDateKey': 1 }, { name: 'members_freeze_date', sparse: true });

export const Member = mongoose.models.Member || mongoose.model('Member', memberSchema);

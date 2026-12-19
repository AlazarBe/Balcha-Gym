import mongoose from 'mongoose';

const { Schema } = mongoose;
const dateGetTime = Date.prototype.getTime;

const HASH_REGEX = /^[a-f\d]{64}$/;
const MEMBER_ID_REGEX = /^GYM-\d{4,}$/;
const OBJECT_ID_REGEX = /^[a-f\d]{24}$/i;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;

function isValidDateOnly(value) {
  if (typeof value !== 'string' || !DATE_ONLY_REGEX.test(value)) return false;
  const [year, month, day] = value.split('-').map(Number);
  const date = new Date(0);
  date.setUTCHours(0, 0, 0, 0);
  date.setUTCFullYear(year, month - 1, day);
  return date.getUTCFullYear() === year
    && date.getUTCMonth() === month - 1
    && date.getUTCDate() === day;
}

function castJavaScriptNumber(value) {
  if (typeof value !== 'number') {
    throw new TypeError('Value must be a JavaScript number.');
  }
  return value;
}

function castJavaScriptString(value) {
  if (typeof value !== 'string') {
    throw new TypeError('Value must be a JavaScript string.');
  }
  return value;
}

function castNullableJavaScriptString(value) {
  if (value !== null && typeof value !== 'string') {
    throw new TypeError('Value must be a JavaScript string or null.');
  }
  return value;
}

function castJavaScriptBoolean(value) {
  if (typeof value !== 'boolean') {
    throw new TypeError('Value must be a JavaScript boolean.');
  }
  return value;
}

function castJavaScriptDate(value) {
  let timestamp;
  try {
    timestamp = dateGetTime.call(value);
  } catch {
    throw new TypeError('Value must be a valid JavaScript Date.');
  }
  if (!Number.isFinite(timestamp)) {
    throw new TypeError('Value must be a valid JavaScript Date.');
  }
  return new Date(timestamp);
}

const freezeActorResponseSchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  role: { type: String, required: true, enum: ['owner', 'receptionist'] },
}, { _id: false, strict: 'throw' });
for (const path of ['id', 'name', 'role']) {
  freezeActorResponseSchema.path(path).castFunction(castJavaScriptString);
}

const freezeStateResponseSchema = new Schema({
  frozenAt: { type: Date, default: null },
  frozenDateKey: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
  reason: { type: String, default: null, maxlength: 500 },
  frozenBy: { type: freezeActorResponseSchema, default: null },
  originalExpiryDate: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
}, { _id: false, strict: 'throw' });
for (const path of ['frozenDateKey', 'reason', 'originalExpiryDate']) {
  freezeStateResponseSchema.path(path).castFunction(castNullableJavaScriptString);
}

const freezeHistoryResponseSchema = new Schema({
  id: { type: String, default: null, maxlength: 128 },
  frozenAt: { type: Date, default: null },
  frozenDateKey: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
  frozenBy: { type: freezeActorResponseSchema, default: null },
  reason: { type: String, default: null, maxlength: 500 },
  unfrozenAt: { type: Date, default: null },
  unfrozenDateKey: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
  unfrozenBy: { type: freezeActorResponseSchema, default: null },
  daysExtended: {
    type: Number,
    default: null,
    min: 0,
    validate: (value) => value === null || Number.isSafeInteger(value),
  },
  previousExpiryDate: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
  newExpiryDate: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
  closedOnArchive: { type: Boolean, required: true, default: false },
  recoveredFromMalformedState: { type: Boolean, required: true, default: false },
  requiresFreezeReview: { type: Boolean, required: true, default: false },
  recoveryNote: { type: String, default: null, maxlength: 500 },
}, { _id: false, strict: 'throw' });
for (const path of [
  'id',
  'frozenDateKey',
  'reason',
  'unfrozenDateKey',
  'previousExpiryDate',
  'newExpiryDate',
  'recoveryNote',
]) {
  freezeHistoryResponseSchema.path(path).castFunction(castNullableJavaScriptString);
}

const archiveHistoryResponseSchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  action: { type: String, required: true, enum: ['archived', 'restored'] },
  at: { type: Date, required: true },
  dateKey: {
    type: String,
    required: true,
    validate: (value) => isValidDateOnly(value),
  },
  by: { type: freezeActorResponseSchema, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
}, { _id: false, strict: 'throw' });
for (const path of ['id', 'action', 'dateKey', 'reason']) {
  archiveHistoryResponseSchema.path(path).castFunction(castJavaScriptString);
}

const memberResponseSchema = new Schema({
  memberId: {
    type: String,
    required: true,
    trim: true,
    match: MEMBER_ID_REGEX,
  },
  memberVersion: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  fullName: { type: String, required: true, trim: true, maxlength: 120 },
  phone: { type: String, required: true, match: /^0[79]\d{8}$/ },
  photoUrl: {
    type: String,
    required: true,
    trim: true,
    maxlength: 2048,
    validate: {
      validator(value) {
        if (value === null || value === '') return true;
        if (typeof value !== 'string' || /^data:/i.test(value)) return false;
        try {
          return ['https:', 'http:'].includes(new URL(value).protocol);
        } catch {
          return false;
        }
      },
    },
  },
  address: { type: String, required: true, trim: true, maxlength: 500 },
  emergencyContact: { type: String, required: true, trim: true, maxlength: 500 },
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
  balanceDueCents: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  historicalUnpaidDebtCents: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  isArchived: { type: Boolean, required: true },
  archivedAt: { type: Date, default: null },
  archiveDateKey: {
    type: String,
    default: null,
    validate: (value) => value === null || isValidDateOnly(value),
  },
  archiveReason: { type: String, default: null, maxlength: 500 },
  archivedBy: { type: freezeActorResponseSchema, default: null },
  archiveHistory: { type: [archiveHistoryResponseSchema], default: [] },
  isFrozen: { type: Boolean, required: true, default: false },
  freezeState: { type: freezeStateResponseSchema, default: null },
  freezeHistory: { type: [freezeHistoryResponseSchema], default: [] },
  hasMalformedFreeze: { type: Boolean, required: true, default: false },
  malformedFreezeReason: { type: String, default: null, maxlength: 500 },
  needsFreezeHistoryReview: { type: Boolean, required: true, default: false },
  freezeHistoryReviewReason: { type: String, default: null, maxlength: 500 },
}, {
  _id: false,
  strict: 'throw',
});

for (const path of [
  'memberVersion',
  'balanceDueCents',
  'historicalUnpaidDebtCents',
]) {
  memberResponseSchema.path(path).castFunction(castJavaScriptNumber);
}
for (const path of [
  'memberId',
  'fullName',
  'phone',
  'address',
  'emergencyContact',
  'plan',
  'joinDate',
  'expiryDate',
]) {
  memberResponseSchema.path(path).castFunction(castJavaScriptString);
}
memberResponseSchema.path('photoUrl').castFunction(castNullableJavaScriptString);
memberResponseSchema.path('isArchived').castFunction(castJavaScriptBoolean);
memberResponseSchema.path('archiveDateKey').castFunction(castNullableJavaScriptString);
memberResponseSchema.path('archiveReason').castFunction(castNullableJavaScriptString);
for (const path of [
  'isFrozen',
  'hasMalformedFreeze',
  'needsFreezeHistoryReview',
]) {
  memberResponseSchema.path(path).castFunction(castJavaScriptBoolean);
}
for (const path of ['malformedFreezeReason', 'freezeHistoryReviewReason']) {
  memberResponseSchema.path(path).castFunction(castNullableJavaScriptString);
}
for (const path of ['address', 'emergencyContact']) {
  memberResponseSchema.path(path).checkRequired = (value) => typeof value === 'string';
}
memberResponseSchema.path('photoUrl').checkRequired = (value) => (
  value === null || typeof value === 'string'
);

const paymentResponseSchema = new Schema({
  id: {
    type: String,
    required: true,
    match: OBJECT_ID_REGEX,
  },
  amountCents: {
    type: Number,
    required: true,
    min: 1,
    validate: Number.isSafeInteger,
  },
  method: { type: String, required: true, enum: ['cash', 'mobile_money', 'other'] },
  coversUntil: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'coversUntil must be a valid YYYY-MM-DD date.',
    },
  },
  isPartial: { type: Boolean, required: true },
  isInstallment: { type: Boolean, required: true },
  balanceDueCents: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  priorUnpaidPreservedCents: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  createdAt: { type: Date, required: true },
}, {
  _id: false,
  strict: 'throw',
});

for (const path of [
  'amountCents',
  'balanceDueCents',
  'priorUnpaidPreservedCents',
]) {
  paymentResponseSchema.path(path).castFunction(castJavaScriptNumber);
}
for (const path of ['id', 'method', 'coversUntil']) {
  paymentResponseSchema.path(path).castFunction(castJavaScriptString);
}
for (const path of ['isPartial', 'isInstallment']) {
  paymentResponseSchema.path(path).castFunction(castJavaScriptBoolean);
}
paymentResponseSchema.path('createdAt').castFunction(castJavaScriptDate);

const responseSnapshotSchema = new Schema({
  businessDate: {
    type: String,
    validate: {
      validator: isValidDateOnly,
      message: 'businessDate must be a valid YYYY-MM-DD date.',
    },
  },
  member: { type: memberResponseSchema, required: true },
  payment: { type: paymentResponseSchema, required: true },
}, {
  _id: false,
  strict: 'throw',
});
responseSnapshotSchema.path('businessDate').castFunction(castJavaScriptString);

const memberIdempotencySchema = new Schema({
  operation: {
    type: String,
    required: true,
    enum: ['member.register', 'member.renew'],
  },
  actorStaffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    required: true,
  },
  keyHash: {
    type: String,
    required: true,
    match: HASH_REGEX,
  },
  requestFingerprint: {
    type: String,
    required: true,
    match: HASH_REGEX,
  },
  state: {
    type: String,
    required: true,
    enum: ['completed'],
  },
  responseVersion: {
    type: Number,
    required: true,
    enum: [1],
    validate: Number.isSafeInteger,
  },
  auditEventId: {
    type: Schema.Types.ObjectId,
    ref: 'MemberAuditEvent',
    required: true,
  },
  responseSnapshot: {
    type: responseSnapshotSchema,
    required: true,
  },
  createdAt: {
    type: Date,
    required: true,
    default: Date.now,
    immutable: true,
    validate: {
      validator() {
        return !this.isNew || this.$isDefault('createdAt');
      },
      message: 'createdAt must be generated by the server.',
    },
  },
  completedAt: {
    type: Date,
    required: true,
    default: Date.now,
    immutable: true,
    validate: {
      validator() {
        return !this.isNew || this.$isDefault('completedAt');
      },
      message: 'completedAt must be generated by the server.',
    },
  },
}, {
  strict: 'throw',
  versionKey: false,
});

const immutableRecordError = () => {
  throw new mongoose.Error('MemberIdempotency records are append-only.');
};

for (const operation of [
  'update',
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findOneAndRemove',
]) {
  memberIdempotencySchema.pre(operation, immutableRecordError);
}
memberIdempotencySchema.pre(
  'deleteOne',
  { document: true, query: false },
  immutableRecordError,
);
memberIdempotencySchema.pre('bulkWrite', immutableRecordError);
memberIdempotencySchema.pre('save', function rejectExistingRecordSave() {
  if (!this.isNew) {
    immutableRecordError();
  }
  if (this.$__.saveOptions?.validateBeforeSave === false) {
    throw new mongoose.Error('MemberIdempotency creation requires validation.');
  }
});

const mongooseInsertMany = mongoose.Model.insertMany;
memberIdempotencySchema.static('insertMany', async function insertManyWithValidation(docs, options) {
  if (
    options?.lean
    || options?.middleware === false
    || options?.middleware?.pre === false
  ) {
    throw new mongoose.Error('MemberIdempotency insertMany requires validation.');
  }
  return mongooseInsertMany.call(this, docs, options);
});

memberIdempotencySchema.static('insertOne', function rejectInsertOne() {
  throw new mongoose.Error(
    'MemberIdempotency.insertOne is disabled; use create() or validated insertMany().',
  );
});

for (const operation of [
  'update',
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'findByIdAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
  'findByIdAndDelete',
  'bulkWrite',
]) {
  memberIdempotencySchema.static(operation, immutableRecordError);
}

memberIdempotencySchema.method('save', function saveAppendOnly(options) {
  if (!this.isNew) {
    return Promise.reject(new mongoose.Error('MemberIdempotency records are append-only.'));
  }
  if (
    options?.validateBeforeSave === false
    || options?.middleware === false
    || options?.middleware?.pre === false
  ) {
    return Promise.reject(new mongoose.Error('MemberIdempotency creation requires validation.'));
  }
  return mongoose.Model.prototype.save.call(this, options);
}, { suppressWarning: true });
memberIdempotencySchema.method('updateOne', immutableRecordError);
memberIdempotencySchema.method('deleteOne', immutableRecordError);

for (const path of ['keyHash', 'requestFingerprint']) {
  memberIdempotencySchema.path(path).castFunction(castJavaScriptString);
}
memberIdempotencySchema.path('responseVersion').castFunction(castJavaScriptNumber);

memberIdempotencySchema.pre('validate', function validateCompletion() {
  if (this.isNew) {
    for (const field of ['createdAt', 'completedAt']) {
      if (!this.$isDefault(field)) {
        this.invalidate(field, `${field} must be generated by the server.`);
      }
    }
  }

  if (
    this.operation === 'member.renew'
    && !isValidDateOnly(this.responseSnapshot?.businessDate)
  ) {
    this.invalidate(
      'responseSnapshot.businessDate',
      'Renewal businessDate must be a valid YYYY-MM-DD date.',
    );
  }

  if (this.completedAt < this.createdAt) {
    this.invalidate('completedAt', 'completedAt must not precede createdAt.');
  }
});

memberIdempotencySchema.index(
  { operation: 1, actorStaffId: 1, keyHash: 1 },
  { unique: true, name: 'uniq_member_idempotency_scope' },
);
memberIdempotencySchema.index(
  { actorStaffId: 1, createdAt: -1 },
  { name: 'member_idempotency_by_actor_time' },
);
memberIdempotencySchema.index(
  { createdAt: 1 },
  { name: 'member_idempotency_by_creation' },
);

export const MemberIdempotency = mongoose.models.MemberIdempotency
  || mongoose.model('MemberIdempotency', memberIdempotencySchema);

for (const operation of [
  'update',
  'updateOne',
  'updateMany',
  'findOneAndUpdate',
  'replaceOne',
  'findOneAndReplace',
  'deleteOne',
  'deleteMany',
  'findOneAndDelete',
]) {
  MemberIdempotency.Query.prototype[operation] = immutableRecordError;
}

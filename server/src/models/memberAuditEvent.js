import mongoose from 'mongoose';

const { Schema } = mongoose;
const dateGetTime = Date.prototype.getTime;

const MEMBER_ID_REGEX = /^GYM-\d{4,}$/;
const DATE_ONLY_REGEX = /^\d{4}-\d{2}-\d{2}$/;
const MEMBER_AUDIT_ACTIONS = [
  'member.registered',
  'member.contact_updated',
  'member.renewed',
  'member.archived',
  'member.restored',
  'member.frozen',
  'member.unfrozen',
  'member.freeze_recovered',
];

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

function castJavaScriptNumber(value) {
  if (typeof value !== 'number') {
    throw new TypeError('Value must be a JavaScript number.');
  }
  return value;
}

function castNullableJavaScriptNumber(value) {
  if (value !== null && typeof value !== 'number') {
    throw new TypeError('Value must be a JavaScript number or null.');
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

function castObjectId(value) {
  if (!(value instanceof mongoose.Types.ObjectId)) {
    throw new TypeError('Value must be a MongoDB ObjectId.');
  }
  return value;
}

function castOptionalObjectId(value) {
  if (value !== null && !(value instanceof mongoose.Types.ObjectId)) {
    throw new TypeError('Value must be a MongoDB ObjectId or null.');
  }
  return value;
}

function isSafeNonnegativeInteger(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

const actorSnapshotSchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  role: { type: String, required: true, enum: ['owner', 'receptionist'] },
}, {
  _id: false,
  strict: 'throw',
});

for (const path of ['id', 'name', 'role']) {
  actorSnapshotSchema.path(path).castFunction(castJavaScriptString);
}

const contactSnapshotSchema = new Schema({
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
}, {
  _id: false,
  strict: 'throw',
});

for (const path of ['fullName', 'phone', 'address', 'emergencyContact']) {
  contactSnapshotSchema.path(path).castFunction(castJavaScriptString);
}
contactSnapshotSchema.path('photoUrl').castFunction(castNullableJavaScriptString);
for (const path of ['address', 'emergencyContact']) {
  contactSnapshotSchema.path(path).checkRequired = (value) => typeof value === 'string';
}
contactSnapshotSchema.path('photoUrl').checkRequired = (value) => (
  value === null || typeof value === 'string'
);

const membershipSnapshotSchema = new Schema({
  plan: { type: String, required: true, enum: ['monthly', 'quarterly', 'yearly'] },
  expiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'expiryDate must be a valid YYYY-MM-DD date.',
    },
  },
  balanceDueCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  historicalUnpaidDebtCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  isArchived: { type: Boolean, required: true },
}, {
  _id: false,
  strict: 'throw',
});

membershipSnapshotSchema.path('plan').castFunction(castJavaScriptString);
membershipSnapshotSchema.path('expiryDate').castFunction(castJavaScriptString);
for (const path of ['balanceDueCents', 'historicalUnpaidDebtCents']) {
  membershipSnapshotSchema.path(path).castFunction(castJavaScriptNumber);
}
membershipSnapshotSchema.path('isArchived').castFunction(castJavaScriptBoolean);

function capturedStatusSchema() {
  return {
    type: String,
    required: true,
    enum: ['value', 'null', 'missing', 'invalid'],
  };
}

function validateCapturedValue(document) {
  if (!document.isNew) return;
  const status = document.status;
  const hasValue = Object.prototype.hasOwnProperty.call(document.toObject(), 'value');
  if (status === 'value') {
    if (!hasValue || document.value === null || document.value === undefined) {
      document.invalidate('value', 'value capture requires a valid non-null value.');
    }
  } else if (hasValue) {
    document.invalidate('value', `${status} capture must not contain value.`);
  }
}

function addCapturedSchemaValidation(schema) {
  schema.pre('validate', function validateCaptured() {
    validateCapturedValue(this);
  });
}

const capturedStringSchema = new Schema({
  status: capturedStatusSchema(),
  value: { type: String, trim: true, maxlength: 500 },
}, { _id: false, strict: 'throw' });
capturedStringSchema.path('value').castFunction(castJavaScriptString);
addCapturedSchemaValidation(capturedStringSchema);

const capturedDateOnlySchema = new Schema({
  status: capturedStatusSchema(),
  value: {
    type: String,
    validate: {
      validator: isValidDateOnly,
      message: 'Captured date-only value must use a valid YYYY-MM-DD date.',
    },
  },
}, { _id: false, strict: 'throw' });
capturedDateOnlySchema.path('value').castFunction(castJavaScriptString);
addCapturedSchemaValidation(capturedDateOnlySchema);

const capturedNumberSchema = new Schema({
  status: capturedStatusSchema(),
  value: {
    type: Number,
    validate: isSafeNonnegativeInteger,
  },
}, { _id: false, strict: 'throw' });
capturedNumberSchema.path('value').castFunction(castJavaScriptNumber);
addCapturedSchemaValidation(capturedNumberSchema);

const capturedBooleanSchema = new Schema({
  status: capturedStatusSchema(),
  value: { type: Boolean },
}, { _id: false, strict: 'throw' });
capturedBooleanSchema.path('value').castFunction(castJavaScriptBoolean);
addCapturedSchemaValidation(capturedBooleanSchema);

const capturedDateSchema = new Schema({
  status: capturedStatusSchema(),
  value: { type: Date },
}, { _id: false, strict: 'throw' });
capturedDateSchema.path('value').castFunction(castJavaScriptDate);
addCapturedSchemaValidation(capturedDateSchema);

const capturedActorSchema = new Schema({
  status: capturedStatusSchema(),
  value: { type: actorSnapshotSchema },
}, { _id: false, strict: 'throw' });
addCapturedSchemaValidation(capturedActorSchema);

const freezeStateFieldsSchema = new Schema({
  frozenAt: { type: capturedDateSchema, required: true },
  frozenDateKey: { type: capturedDateOnlySchema, required: true },
  originalExpiryDate: { type: capturedDateOnlySchema, required: true },
  reason: { type: capturedStringSchema, required: true },
  frozenBy: { type: capturedActorSchema, required: true },
  unknownFieldsPresent: { type: Boolean, required: true },
}, { _id: false, strict: 'throw' });
freezeStateFieldsSchema.path('unknownFieldsPresent').castFunction(castJavaScriptBoolean);

const freezeStateSnapshotSchema = new Schema({
  status: {
    type: String,
    required: true,
    enum: ['absent', 'valid', 'malformed', 'unavailable'],
  },
  source: {
    type: String,
    required: true,
    enum: ['object', 'null', 'missing', 'invalid', 'unavailable'],
  },
  fields: { type: freezeStateFieldsSchema, default: null },
}, { _id: false, strict: 'throw' });

freezeStateSnapshotSchema.pre('validate', function validateFreezeState() {
  const fieldsPresent = this.fields !== null && this.fields !== undefined;
  const captures = fieldsPresent
    ? [
        this.fields.frozenAt,
        this.fields.frozenDateKey,
        this.fields.originalExpiryDate,
        this.fields.reason,
        this.fields.frozenBy,
      ]
    : [];
  const hasMalformedEvidence = fieldsPresent && (
    captures.some((capture) => capture?.status !== 'value')
    || this.fields.unknownFieldsPresent === true
  );

  if (this.status === 'valid') {
    if (this.source !== 'object') {
      this.invalidate('source', 'Valid freeze state requires an object source.');
    }
    if (!fieldsPresent) {
      this.invalidate('fields', 'Valid freeze state requires fields.');
    } else {
      if (captures.some((capture) => capture?.status !== 'value')) {
        this.invalidate('fields', 'Valid freeze state requires complete value captures.');
      }
      if (this.fields.unknownFieldsPresent === true) {
        this.invalidate('fields.unknownFieldsPresent', 'Valid freeze state cannot contain unknown fields.');
      }
    }
  } else if (this.status === 'absent') {
    if (this.source !== 'missing') {
      this.invalidate('source', 'Absent freeze state requires a missing source.');
    }
    if (fieldsPresent) {
      this.invalidate('fields', 'Absent freeze state must have null fields.');
    }
  } else if (this.status === 'malformed') {
    if (!['object', 'null', 'missing', 'invalid'].includes(this.source)) {
      this.invalidate('source', 'Malformed freeze state requires object, null, missing, or invalid source.');
    }
    if (!fieldsPresent) {
      this.invalidate('fields', 'Malformed freeze state requires malformed evidence or unknown fields.');
    } else if (!hasMalformedEvidence) {
      this.invalidate('fields', 'Malformed freeze state requires malformed evidence or unknown fields.');
    }
  } else if (this.status === 'unavailable') {
    if (this.source !== 'unavailable') {
      this.invalidate('source', 'Unavailable freeze state requires unavailable source.');
    }
    if (fieldsPresent) {
      this.invalidate('fields', 'Unavailable freeze state must not contain fields.');
    }
  }

  if (this.source === 'object' && !fieldsPresent) {
    this.invalidate('fields', 'Freeze state source object requires fields.');
  }
  if (
    this.source !== 'object'
    && fieldsPresent
    && !(this.status === 'malformed' && hasMalformedEvidence)
  ) {
    this.invalidate('fields', 'Freeze state fields are allowed only for object source.');
  }
});

const freezeTransitionStateSchema = new Schema({
  status: {
    type: String,
    required: true,
    enum: ['absent', 'valid', 'malformed'],
  },
  source: {
    type: String,
    required: true,
    enum: ['object', 'null', 'missing', 'invalid'],
  },
  fields: { type: freezeStateFieldsSchema, default: null },
}, { _id: false, strict: 'throw' });

freezeTransitionStateSchema.pre('validate', function validateFreezeTransitionState() {
  const fieldsPresent = this.fields !== null && this.fields !== undefined;
  const captures = fieldsPresent
    ? [
        this.fields.frozenAt,
        this.fields.frozenDateKey,
        this.fields.originalExpiryDate,
        this.fields.reason,
        this.fields.frozenBy,
      ]
    : [];
  const validFields = fieldsPresent
    && captures.every((capture) => capture?.status === 'value')
    && this.fields.unknownFieldsPresent === false;

  if (this.status === 'valid' && (this.source !== 'object' || !validFields)) {
    this.invalidate('fields', 'Valid freeze transition state requires complete canonical freeze fields.');
  } else if (this.status === 'absent') {
    if (!['null', 'missing'].includes(this.source) || fieldsPresent) {
      this.invalidate('source', 'Absent freeze transition state must be null or missing.');
    }
  } else if (this.status === 'malformed') {
    if (this.source === 'object') {
      if (!fieldsPresent || validFields) {
        this.invalidate('fields', 'Malformed object freeze state requires malformed fields.');
      }
    } else if (fieldsPresent) {
      this.invalidate('fields', 'Non-object malformed freeze state must not contain fields.');
    }
  }
});

const freezeTransitionSnapshotSchema = new Schema({
  state: { type: freezeTransitionStateSchema, required: true },
  legacyIsFrozen: { type: capturedBooleanSchema, required: true },
  historySource: {
    type: String,
    required: true,
    enum: ['array', 'missing', 'null', 'invalid'],
  },
  historyCount: { type: capturedNumberSchema, required: true },
  latestHistoryEntryId: { type: capturedStringSchema, required: true },
  reviewRequired: { type: capturedBooleanSchema, required: true },
  reviewReason: { type: capturedStringSchema, required: true },
}, { _id: false, strict: 'throw' });

const freezeTransitionDetailsSchema = new Schema({
  dateKey: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'Freeze transition dateKey must be a valid YYYY-MM-DD date.',
    },
  },
  historyEntryId: { type: String, default: null, trim: true, maxlength: 128 },
  daysExtended: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  previousExpiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'Previous expiry must be a valid YYYY-MM-DD date.',
    },
  },
  newExpiryDate: {
    type: String,
    required: true,
    validate: {
      validator: isValidDateOnly,
      message: 'New expiry must be a valid YYYY-MM-DD date.',
    },
  },
}, { _id: false, strict: 'throw' });

freezeTransitionDetailsSchema.path('dateKey').castFunction(castJavaScriptString);
freezeTransitionDetailsSchema.path('historyEntryId').castFunction(castNullableJavaScriptString);
freezeTransitionDetailsSchema.path('daysExtended').castFunction(castJavaScriptNumber);
for (const path of ['previousExpiryDate', 'newExpiryDate']) {
  freezeTransitionDetailsSchema.path(path).castFunction(castJavaScriptString);
}

function addCalendarDays(value, days) {
  const [year, month, day] = value.split('-').map(Number);
  const result = new Date(0);
  result.setUTCHours(0, 0, 0, 0);
  result.setUTCFullYear(year, month - 1, day + days);
  return [
    String(result.getUTCFullYear()).padStart(4, '0'),
    String(result.getUTCMonth() + 1).padStart(2, '0'),
    String(result.getUTCDate()).padStart(2, '0'),
  ].join('-');
}

function calendarDaysBetween(later, earlier) {
  const toMilliseconds = (value) => {
    const [year, month, day] = value.split('-').map(Number);
    const date = new Date(0);
    date.setUTCHours(0, 0, 0, 0);
    date.setUTCFullYear(year, month - 1, day);
    return date.getTime();
  };
  return (toMilliseconds(later) - toMilliseconds(earlier)) / 86_400_000;
}

function capturedValue(capture) {
  return capture?.status === 'value' ? capture.value : undefined;
}

function capturedCount(capture) {
  if (capture?.status === 'value') return capture.value;
  if (capture?.status === 'missing') return 0;
  return null;
}

function freezeTransitionSnapshotValid(snapshot) {
  return snapshot?.freeze
    && snapshot.freeze.state
    && snapshot.freeze.legacyIsFrozen
    && snapshot.freeze.historySource
    && snapshot.freeze.historyCount
    && snapshot.freeze.latestHistoryEntryId
    && snapshot.freeze.reviewRequired
    && snapshot.freeze.reviewReason;
}

function validateFreezeTransitionEvent(event) {
  const details = event.freezeTransition;
  if (!details) {
    event.invalidate('freezeTransition', 'Freeze transition details are required.');
    return;
  }
  for (const [field, snapshot] of [['before', event.before], ['after', event.after]]) {
    if (
      !snapshot?.membership
      || snapshot.contact
      || snapshot.archive
      || !freezeTransitionSnapshotValid(snapshot)
    ) {
      event.invalidate(field, 'Freeze events require membership and freeze snapshots only.');
    }
  }
  if (event.memberVersionAfter !== event.memberVersionBefore + 1) {
    event.invalidate('memberVersionAfter', 'Freeze transitions must increment Member version exactly once.');
  }
  if (!event.reason || !event.reason.trim()) {
    event.invalidate('reason', 'Freeze transitions require a reason or recovery note.');
  }
  if (!isValidDateOnly(details.dateKey)) {
    event.invalidate('freezeTransition.dateKey', 'Freeze transition date key is invalid.');
    return;
  }

  const before = event.before;
  const after = event.after;
  const beforeFreeze = before?.freeze;
  const afterFreeze = after?.freeze;
  const beforeFields = beforeFreeze?.state?.fields;
  const afterFields = afterFreeze?.state?.fields;
  const beforeFrozenDate = capturedValue(beforeFields?.frozenDateKey);
  const beforeOriginalExpiry = capturedValue(beforeFields?.originalExpiryDate);
  const afterFrozenDate = capturedValue(afterFields?.frozenDateKey);
  const afterOriginalExpiry = capturedValue(afterFields?.originalExpiryDate);
  const beforeLegacyFrozen = capturedValue(beforeFreeze?.legacyIsFrozen);
  const afterLegacyFrozen = capturedValue(afterFreeze?.legacyIsFrozen);
  const beforeCount = capturedCount(beforeFreeze?.historyCount);
  const afterCount = capturedCount(afterFreeze?.historyCount);
  const afterEntryId = capturedValue(afterFreeze?.latestHistoryEntryId);

  if (event.action === 'member.frozen') {
    if (
      beforeFreeze?.state?.status !== 'absent'
      || beforeLegacyFrozen === true
      || afterFreeze?.state?.status !== 'valid'
      || afterFrozenDate !== details.dateKey
      || afterOriginalExpiry !== before.membership?.expiryDate
      || before.membership?.expiryDate !== after.membership?.expiryDate
      || details.previousExpiryDate !== before.membership?.expiryDate
      || details.newExpiryDate !== before.membership?.expiryDate
      || details.daysExtended !== 0
      || details.historyEntryId !== null
      || capturedValue(afterFields?.reason) !== event.reason
      || capturedValue(afterFields?.frozenBy)?.id !== event.actorSnapshot?.id
      || beforeCount !== afterCount
    ) {
      event.invalidate('freezeTransition', 'Freeze event snapshots do not describe an unchanged-expiry freeze.');
    }
    return;
  }

  if (event.action === 'member.unfrozen') {
    const expectedDays = beforeFrozenDate
      ? calendarDaysBetween(details.dateKey, beforeFrozenDate)
      : Number.NaN;
    if (
      beforeFreeze?.state?.status !== 'valid'
      || afterFreeze?.state?.status !== 'absent'
      || afterLegacyFrozen === true
      || !details.historyEntryId
      || !Number.isSafeInteger(expectedDays)
      || expectedDays < 0
      || details.daysExtended !== expectedDays
      || details.previousExpiryDate !== beforeOriginalExpiry
      || details.previousExpiryDate !== before.membership?.expiryDate
      || details.newExpiryDate !== addCalendarDays(details.previousExpiryDate, expectedDays)
      || details.newExpiryDate !== after.membership?.expiryDate
      || details.dateKey < beforeFrozenDate
      || beforeCount === null
      || afterCount !== beforeCount + 1
      || afterFreeze?.historySource !== 'array'
      || afterEntryId !== details.historyEntryId
      || event.reason !== capturedValue(beforeFields?.reason)
    ) {
      event.invalidate('freezeTransition', 'Unfreeze event does not match the exact completed period and extension.');
    }
    return;
  }

  const malformedBefore = beforeFreeze?.state?.status === 'malformed'
    || beforeLegacyFrozen === true;
  const validBefore = beforeFreeze?.state?.status === 'valid';
  if (
    !malformedBefore
    || validBefore
    || afterFreeze?.state?.status !== 'absent'
    || afterLegacyFrozen === true
    || afterFreeze?.reviewRequired?.status !== 'value'
    || afterFreeze.reviewRequired.value !== true
    || !details.historyEntryId
    || details.daysExtended !== 0
    || details.previousExpiryDate !== details.newExpiryDate
    || details.previousExpiryDate !== before.membership?.expiryDate
    || details.newExpiryDate !== after.membership?.expiryDate
    || afterFreeze?.historySource !== 'array'
    || afterEntryId !== details.historyEntryId
    || (afterCount !== 1 && (beforeCount === null || afterCount !== beforeCount + 1))
  ) {
    event.invalidate('freezeTransition', 'Recovery event must preserve expiry and record an explicit reviewed recovery.');
  }
}

const freezeCloseoutEntrySchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  frozenAt: { type: Date, required: true },
  frozenDateKey: {
    type: String,
    required: true,
    validate: { validator: isValidDateOnly, message: 'frozenDateKey must be a valid YYYY-MM-DD date.' },
  },
  frozenBy: { type: actorSnapshotSchema, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
  unfrozenAt: { type: Date, required: true },
  unfrozenDateKey: {
    type: String,
    required: true,
    validate: { validator: isValidDateOnly, message: 'unfrozenDateKey must be a valid YYYY-MM-DD date.' },
  },
  unfrozenBy: { type: actorSnapshotSchema, required: true },
  daysExtended: { type: Number, required: true, min: 0, validate: isSafeNonnegativeInteger },
  previousExpiryDate: {
    type: String,
    required: true,
    validate: { validator: isValidDateOnly, message: 'previousExpiryDate must be a valid YYYY-MM-DD date.' },
  },
  newExpiryDate: {
    type: String,
    required: true,
    validate: { validator: isValidDateOnly, message: 'newExpiryDate must be a valid YYYY-MM-DD date.' },
  },
  closedOnArchive: { type: Boolean, required: true, enum: [true] },
}, { _id: false, strict: 'throw' });
for (const path of ['id', 'frozenDateKey', 'reason', 'unfrozenDateKey', 'previousExpiryDate', 'newExpiryDate']) {
  freezeCloseoutEntrySchema.path(path).castFunction(castJavaScriptString);
}
for (const path of ['frozenAt', 'unfrozenAt']) {
  freezeCloseoutEntrySchema.path(path).castFunction(castJavaScriptDate);
}
freezeCloseoutEntrySchema.path('daysExtended').castFunction(castJavaScriptNumber);
freezeCloseoutEntrySchema.path('closedOnArchive').castFunction(castJavaScriptBoolean);

freezeCloseoutEntrySchema.pre('validate', function validateFreezeCloseout() {
  if (this.daysExtended !== 0) {
    this.invalidate('daysExtended', 'Archive freeze closeout must preserve zero days extended.');
  }
  if (this.closedOnArchive !== true) {
    this.invalidate('closedOnArchive', 'Archive freeze closeout must have closedOnArchive true.');
  }
  if (this.previousExpiryDate !== this.newExpiryDate) {
    this.invalidate('newExpiryDate', 'Archive freeze closeout must not change expiry.');
  }
});

const freezeCloseoutSnapshotSchema = new Schema({
  outcome: {
    type: String,
    required: true,
    enum: ['pending', 'closed', 'not-required', 'preserved-for-review', 'unavailable'],
  },
  entry: { type: freezeCloseoutEntrySchema, default: null },
}, { _id: false, strict: 'throw' });

freezeCloseoutSnapshotSchema.pre('validate', function validateFreezeCloseoutSnapshot() {
  const entryPresent = this.entry !== null && this.entry !== undefined;
  if (this.outcome === 'pending' && entryPresent) {
    this.invalidate('entry', 'pending freeze closeout must not contain an entry.');
  }
  if (this.outcome === 'closed' && !entryPresent) {
    this.invalidate('entry', 'closed freeze closeout requires an exact persisted entry.');
  }
  if (this.outcome !== 'closed' && entryPresent) {
    this.invalidate('entry', 'Only a closed freeze closeout may contain an entry.');
  }
});

const freezeHistorySnapshotSchema = new Schema({
  source: {
    type: String,
    required: true,
    enum: ['array', 'missing', 'null', 'invalid', 'unavailable'],
  },
  status: {
    type: String,
    required: true,
    enum: ['present-valid', 'present-malformed', 'missing', 'invalid-container', 'unavailable'],
  },
  entryCount: { type: capturedNumberSchema, required: true },
  closeout: { type: freezeCloseoutSnapshotSchema, required: true },
}, { _id: false, strict: 'throw' });

freezeHistorySnapshotSchema.pre('validate', function validateFreezeHistorySnapshot() {
  const matrix = {
    array: ['present-valid', 'present-malformed'],
    missing: ['missing'],
    null: ['invalid-container'],
    invalid: ['invalid-container'],
    unavailable: ['unavailable'],
  };
  if (!matrix[this.source]?.includes(this.status)) {
    this.invalidate('status', 'Freeze history source/status combination is invalid.');
  }

  const countStatus = this.entryCount?.status;
  if (this.source === 'array') {
    if (countStatus !== 'value') {
      this.invalidate('entryCount', 'Freeze history arrays require a successfully inspected entry count.');
    }
  } else if (this.source === 'missing' && countStatus !== 'missing') {
    this.invalidate('entryCount', 'Missing freeze history requires a missing entry count.');
  } else if (this.source === 'null' && countStatus !== 'null') {
    this.invalidate('entryCount', 'Null freeze history requires a null entry count.');
  } else if (this.source === 'invalid' && countStatus !== 'invalid') {
    this.invalidate('entryCount', 'Invalid freeze history requires an invalid entry count.');
  } else if (
    this.source === 'unavailable'
    && countStatus !== 'missing'
    && countStatus !== 'invalid'
  ) {
    this.invalidate('entryCount', 'Unavailable freeze history requires missing or invalid entry count.');
  }
});

const freezeReviewSnapshotSchema = new Schema({
  required: { type: capturedBooleanSchema, required: true },
  reason: { type: capturedStringSchema, required: true },
}, { _id: false, strict: 'throw' });

const freezeArchiveSnapshotSchema = new Schema({
  state: { type: freezeStateSnapshotSchema, required: true },
  legacyIsFrozen: { type: capturedBooleanSchema, required: true },
  history: { type: freezeHistorySnapshotSchema, required: true },
  review: { type: freezeReviewSnapshotSchema, required: true },
}, { _id: false, strict: 'throw' });

const archiveTransitionSchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  action: { type: String, required: true, enum: ['archived'] },
  at: { type: Date, required: true },
  dateKey: {
    type: String,
    required: true,
    validate: { validator: isValidDateOnly, message: 'archive transition dateKey must be a valid YYYY-MM-DD date.' },
  },
  by: { type: actorSnapshotSchema, required: true },
  reason: { type: String, required: true, trim: true, maxlength: 500 },
}, { _id: false, strict: 'throw' });
archiveTransitionSchema.path('id').castFunction(castJavaScriptString);
archiveTransitionSchema.path('action').castFunction(castJavaScriptString);
archiveTransitionSchema.path('at').castFunction(castJavaScriptDate);
archiveTransitionSchema.path('dateKey').castFunction(castJavaScriptString);
archiveTransitionSchema.path('reason').castFunction(castJavaScriptString);

const archiveSnapshotSchema = new Schema({
  status: {
    type: String,
    required: true,
    enum: ['active', 'archived', 'inconsistent'],
  },
  archivedAt: { type: capturedDateSchema, required: true },
  archiveDateKey: { type: capturedDateOnlySchema, required: true },
  archiveReason: { type: capturedStringSchema, required: true },
  archivedBy: { type: capturedActorSchema, required: true },
  transition: { type: archiveTransitionSchema, default: null },
  freeze: { type: freezeArchiveSnapshotSchema, required: true },
}, { _id: false, strict: 'throw' });

const memberStateSnapshotSchema = new Schema({
  contact: { type: contactSnapshotSchema },
  membership: { type: membershipSnapshotSchema },
  archive: { type: archiveSnapshotSchema },
  freeze: { type: freezeTransitionSnapshotSchema },
}, {
  _id: false,
  strict: 'throw',
});

const paymentDetailsSchema = new Schema({
  paymentId: {
    type: Schema.Types.ObjectId,
    ref: 'Payment',
    required: true,
  },
  amountCents: { type: Number, required: true, min: 1, validate: Number.isSafeInteger },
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
  balanceDueCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
  priorUnpaidPreservedCents: { type: Number, required: true, min: 0, validate: Number.isSafeInteger },
}, {
  _id: false,
  strict: 'throw',
});

paymentDetailsSchema.path('paymentId').castFunction(castObjectId);
for (const path of ['amountCents', 'balanceDueCents', 'priorUnpaidPreservedCents']) {
  paymentDetailsSchema.path(path).castFunction(castJavaScriptNumber);
}
for (const path of ['method', 'coversUntil']) {
  paymentDetailsSchema.path(path).castFunction(castJavaScriptString);
}
for (const path of ['isPartial', 'isInstallment']) {
  paymentDetailsSchema.path(path).castFunction(castJavaScriptBoolean);
}

const memberAuditEventSchema = new Schema({
  member: {
    type: Schema.Types.ObjectId,
    ref: 'Member',
    required: true,
  },
  memberIdSnapshot: {
    type: String,
    required: true,
    immutable: true,
    trim: true,
    match: MEMBER_ID_REGEX,
  },
  actorStaffId: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    required: true,
  },
  actorSnapshot: {
    type: actorSnapshotSchema,
    required: true,
  },
  action: {
    type: String,
    required: true,
    enum: MEMBER_AUDIT_ACTIONS,
  },
  occurredAt: {
    type: Date,
    required: true,
    default: () => new Date(),
    immutable: true,
    validate: {
      validator() {
        return !this.isNew || this.$isDefault('occurredAt');
      },
      message: 'occurredAt must be generated by the server.',
    },
  },
  requestId: { type: String, trim: true, maxlength: 128 },
  memberVersionBefore: {
    type: Number,
    validate: {
      validator(value) {
        return value === null || isSafeNonnegativeInteger(value);
      },
      message: 'memberVersionBefore must be null or a nonnegative safe integer.',
    },
  },
  memberVersionAfter: {
    type: Number,
    required: true,
    min: 0,
    validate: Number.isSafeInteger,
  },
  before: { type: memberStateSnapshotSchema, default: undefined },
  after: { type: memberStateSnapshotSchema, required: true },
  freezeTransition: { type: freezeTransitionDetailsSchema },
  paymentDetails: { type: paymentDetailsSchema },
  idempotencyRecordId: {
    type: Schema.Types.ObjectId,
    ref: 'MemberIdempotency',
  },
  reason: { type: String, trim: true, maxlength: 500 },
}, {
  strict: 'throw',
  versionKey: false,
});

memberAuditEventSchema.path('member').castFunction(castObjectId);
memberAuditEventSchema.path('memberIdSnapshot').castFunction(castJavaScriptString);
memberAuditEventSchema.path('actorStaffId').castFunction(castObjectId);
memberAuditEventSchema.path('action').castFunction(castJavaScriptString);
memberAuditEventSchema.path('occurredAt').castFunction(castJavaScriptDate);
memberAuditEventSchema.path('requestId').castFunction(castJavaScriptString);
memberAuditEventSchema.path('memberVersionBefore').castFunction(castNullableJavaScriptNumber);
memberAuditEventSchema.path('memberVersionAfter').castFunction(castJavaScriptNumber);
memberAuditEventSchema.path('idempotencyRecordId').castFunction(castOptionalObjectId);
memberAuditEventSchema.path('reason').castFunction(castJavaScriptString);

function rejectAuditMutation() {
  throw new mongoose.Error('MemberAuditEvent records are append-only.');
}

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
  memberAuditEventSchema.pre(operation, rejectAuditMutation);
}
memberAuditEventSchema.pre(
  'deleteOne',
  { document: true, query: false },
  rejectAuditMutation,
);
memberAuditEventSchema.pre('bulkWrite', rejectAuditMutation);
memberAuditEventSchema.pre('save', function rejectExistingAuditSave() {
  if (!this.isNew) rejectAuditMutation();
  if (this.$__.saveOptions?.validateBeforeSave === false) {
    throw new mongoose.Error('MemberAuditEvent creation requires validation.');
  }
});

const mongooseInsertMany = mongoose.Model.insertMany;
memberAuditEventSchema.static('insertMany', async function insertManyWithValidation(docs, options) {
  if (
    options?.lean
    || options?.middleware === false
    || options?.middleware?.pre === false
  ) {
    throw new mongoose.Error('MemberAuditEvent insertMany requires validation.');
  }
  return mongooseInsertMany.call(this, docs, options);
});

memberAuditEventSchema.static('insertOne', function rejectInsertOne() {
  throw new mongoose.Error(
    'MemberAuditEvent.insertOne is disabled; use create() or validated insertMany().',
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
  memberAuditEventSchema.static(operation, rejectAuditMutation);
}

memberAuditEventSchema.method('save', function saveAppendOnly(options) {
  if (!this.isNew) {
    return Promise.reject(new mongoose.Error('MemberAuditEvent records are append-only.'));
  }
  if (
    options?.validateBeforeSave === false
    || options?.middleware === false
    || options?.middleware?.pre === false
  ) {
    return Promise.reject(new mongoose.Error('MemberAuditEvent creation requires validation.'));
  }
  return mongoose.Model.prototype.save.call(this, options);
}, { suppressWarning: true });
memberAuditEventSchema.method('updateOne', rejectAuditMutation);
memberAuditEventSchema.method('deleteOne', rejectAuditMutation);

memberAuditEventSchema.pre('validate', function validateAuditEvent() {
  const isFreezeEvent = [
    'member.frozen',
    'member.unfrozen',
    'member.freeze_recovered',
  ].includes(this.action);
  if (!isFreezeEvent && this.freezeTransition) {
    this.invalidate('freezeTransition', 'Freeze transition details are allowed only for freeze events.');
  }

  if (this.isNew && !this.$isDefault('occurredAt')) {
    this.invalidate('occurredAt', 'occurredAt must be generated by the server.');
  }
  if (this.before === undefined) {
    this.invalidate('before', 'before is required; use null for registration.');
  }
  if (this.memberVersionBefore === undefined) {
    this.invalidate('memberVersionBefore', 'memberVersionBefore is required.');
  }

  if (this.action === 'member.registered') {
    if (this.before !== null || this.memberVersionBefore !== null) {
      this.invalidate('before', 'Registration must have null before state and version.');
    }
    if (!this.after?.contact || !this.after?.membership) {
      this.invalidate('after', 'Registration requires contact and membership snapshots.');
    }
    if (this.after?.archive || this.after?.freeze) {
      this.invalidate('after', 'Archive and freeze snapshots are not allowed for registration.');
    }
    return;
  }

  if (this.before === null || this.memberVersionBefore === null) {
    this.invalidate('before', 'Non-registration events require a before snapshot and version.');
  }

  if (isFreezeEvent) {
    validateFreezeTransitionEvent(this);
    return;
  }

  if (this.action === 'member.contact_updated') {
    for (const [field, snapshot] of [['before', this.before], ['after', this.after]]) {
      if (!snapshot?.contact || snapshot.membership) {
        this.invalidate(field, 'Contact updates require contact-only snapshots.');
      }
      if (snapshot?.archive || snapshot?.freeze) {
        this.invalidate(field, 'Archive and freeze snapshots are not allowed for contact updates.');
      }
    }
    return;
  }

  if (this.action === 'member.archived') {
    for (const [field, snapshot] of [['before', this.before], ['after', this.after]]) {
      if (!snapshot?.membership || snapshot.contact || !snapshot.archive || snapshot.freeze) {
        this.invalidate(field, 'Archived events require membership and archive snapshots.');
      }
    }
    if (this.before?.membership?.isArchived !== false) {
      this.invalidate('before.membership.isArchived', 'Before archive state must be false.');
    }
    if (this.before?.archive?.transition !== null) {
      this.invalidate('before.archive.transition', 'Before archive transition must be null.');
    }
    if (!['active', 'inconsistent'].includes(this.before?.archive?.status)) {
      this.invalidate('before.archive.status', 'Before archive status must be active or inconsistent.');
    }
    if (this.after?.membership?.isArchived !== true) {
      this.invalidate('after.membership.isArchived', 'After archive state must be true.');
    }
    if (this.after?.archive?.status !== 'archived' || this.after?.archive?.transition === null) {
      this.invalidate('after.archive', 'After archive requires archived status and an exact transition.');
    }

    const afterArchive = this.after?.archive;
    const transition = afterArchive?.transition;
    if (transition) {
      if (
        afterArchive.archivedAt?.status !== 'value'
        || afterArchive.archivedAt.value?.getTime?.() !== transition.at?.getTime?.()
        || afterArchive.archiveDateKey?.status !== 'value'
        || afterArchive.archiveDateKey.value !== transition.dateKey
        || afterArchive.archiveReason?.status !== 'value'
        || afterArchive.archiveReason.value !== transition.reason
        || afterArchive.archivedBy?.status !== 'value'
        || String(afterArchive.archivedBy.value?.id) !== String(transition.by?.id)
        || afterArchive.archivedBy.value?.name !== transition.by?.name
        || afterArchive.archivedBy.value?.role !== transition.by?.role
      ) {
        this.invalidate('after.archive', 'Archive transition must match persisted archive metadata.');
      }
    }

    for (const [field, snapshot] of [['before', this.before], ['after', this.after]]) {
      const closeout = snapshot?.archive?.freeze?.history?.closeout;
      if (!closeout) continue;
      if (field === 'before' && closeout.outcome === 'pending') {
        const freeze = snapshot.archive.freeze;
        const state = freeze.state;
        const history = snapshot.archive.freeze.history;
        const fields = state.fields;
        const validCaptures = fields && [
          fields.frozenAt,
          fields.frozenDateKey,
          fields.originalExpiryDate,
          fields.reason,
          fields.frozenBy,
        ].every((capture) => capture?.status === 'value');

        if (
          state.status !== 'valid'
          || state.source !== 'object'
          || !validCaptures
          || fields.unknownFieldsPresent !== false
          || history.source !== 'array'
          || history.status !== 'present-valid'
          || history.entryCount?.status !== 'value'
          || !Number.isSafeInteger(history.entryCount.value)
          || history.entryCount.value < 0
        ) {
          this.invalidate('before.archive.freeze', 'Pending closeout requires a valid active freeze and valid freeze history.');
        }
        if (closeout.entry !== null) {
          this.invalidate('before.archive.freeze.history.closeout.entry', 'Pending closeout must not contain an entry.');
        }
      }
      if (field === 'after' && closeout.outcome === 'pending') {
        this.invalidate('after.archive.freeze.history.closeout', 'Pending closeout is allowed only in the before snapshot.');
      }
      if (field === 'before' && closeout.outcome === 'closed') {
        this.invalidate('before.archive.freeze.history.closeout', 'Before snapshot cannot contain a persisted closeout.');
      }
      if (field === 'after' && closeout.outcome === 'closed') {
        if (!closeout.entry) {
          this.invalidate('after.archive.freeze.history.closeout.entry', 'Closed closeout requires an exact persisted entry.');
        }
        const afterFreezeState = snapshot.archive.freeze.state;
        if (
          afterFreezeState.status !== 'absent'
          || afterFreezeState.source !== 'missing'
          || afterFreezeState.fields !== null
        ) {
          this.invalidate('after.archive.freeze.state', 'Closed closeout requires persisted freeze state absent.');
        }
        const afterLegacyIsFrozen = snapshot.archive.freeze.legacyIsFrozen;
        if (
          afterLegacyIsFrozen.status === 'value'
          && afterLegacyIsFrozen.value === true
        ) {
          this.invalidate('after.archive.freeze.legacyIsFrozen', 'Closed closeout conflicts with active legacy freeze state.');
        }
        if (afterLegacyIsFrozen.status === 'invalid') {
          this.invalidate('after.archive.freeze.legacyIsFrozen', 'Closed closeout requires legacy absence to be established.');
        }
        const beforeFreeze = this.before?.archive?.freeze;
        const beforeCloseout = beforeFreeze?.history?.closeout;
        const beforeFields = beforeFreeze?.state?.fields;
        if (beforeCloseout?.outcome !== 'pending') {
          this.invalidate('before.archive.freeze.history.closeout', 'Closed closeout requires a pending closeout in the before snapshot.');
        } else if (closeout.entry && beforeFields) {
          const entry = closeout.entry;
          const beforeFrozenAt = beforeFields.frozenAt;
          const beforeFrozenDateKey = beforeFields.frozenDateKey;
          const beforeOriginalExpiry = beforeFields.originalExpiryDate;
          const beforeReason = beforeFields.reason;
          const beforeFrozenBy = beforeFields.frozenBy;
          const archivedAt = this.after?.archive?.archivedAt;
          const archiveDateKey = this.after?.archive?.archiveDateKey;
          const archivedBy = this.after?.archive?.archivedBy;
          const corresponds =
            beforeFrozenAt.status === 'value'
            && beforeFrozenAt.value?.getTime?.() === entry.frozenAt?.getTime?.()
            && beforeFrozenDateKey.status === 'value'
            && beforeFrozenDateKey.value === entry.frozenDateKey
            && beforeOriginalExpiry.status === 'value'
            && beforeOriginalExpiry.value === entry.previousExpiryDate
            && beforeReason.status === 'value'
            && beforeReason.value === entry.reason
            && beforeFrozenBy.status === 'value'
            && beforeFrozenBy.value?.id === entry.frozenBy?.id
            && beforeFrozenBy.value?.name === entry.frozenBy?.name
            && beforeFrozenBy.value?.role === entry.frozenBy?.role
            && entry.daysExtended === 0
            && entry.closedOnArchive === true
            && entry.previousExpiryDate === entry.newExpiryDate
            && entry.previousExpiryDate === this.before?.membership?.expiryDate
            && entry.unfrozenAt?.getTime?.() === archivedAt?.value?.getTime?.()
            && entry.unfrozenDateKey === archiveDateKey?.value
            && entry.unfrozenBy?.id === archivedBy?.value?.id
            && entry.unfrozenBy?.name === archivedBy?.value?.name
            && entry.unfrozenBy?.role === archivedBy?.value?.role;
          if (!corresponds) {
            this.invalidate('after.archive.freeze.history.closeout.entry', 'Closed closeout does not correspond to the active freeze.');
          }
        }
      }
      if (closeout.outcome === 'preserved-for-review' && field === 'after') {
        if (
          snapshot.archive.freeze.review.required?.status !== 'value'
          || snapshot.archive.freeze.review.required.value !== true
        ) {
          this.invalidate('after.archive.freeze.review.required', 'After preserved-for-review requires persisted review true.');
        }
        if (
          snapshot.archive.freeze.review.reason.status === 'value'
          && snapshot.archive.freeze.review.reason.value === null
        ) {
          this.invalidate('after.archive.freeze.review.reason', 'Persisted review reason capture is invalid.');
        }
      }
      if (closeout.outcome === 'preserved-for-review') {
        const freeze = snapshot.archive.freeze;
        const state = freeze.state;
        const history = freeze.history;
        const stateRequiresReview =
          state.status === 'malformed'
          || state.status === 'unavailable';
        const historyRequiresReview =
          history.status === 'present-malformed'
          || history.status === 'invalid-container'
          || history.status === 'unavailable';
        if (!stateRequiresReview && !historyRequiresReview) {
          this.invalidate(`${field}.archive.freeze.history.closeout`, 'preserved-for-review requires malformed or unavailable freeze state/history.');
        }
        if (closeout.entry !== null) {
          this.invalidate(`${field}.archive.freeze.history.closeout.entry`, 'preserved-for-review closeout must not contain an entry.');
        }
      }
      if (closeout.outcome === 'not-required') {
        const freeze = snapshot?.archive?.freeze;
        const state = freeze?.state;
        const history = freeze?.history;
        const activeFreeze =
          state?.status === 'valid'
          && state?.source === 'object';
        const malformedOrUnavailable =
          state?.status === 'malformed'
          || state?.status === 'unavailable'
          || history?.status === 'present-malformed'
          || history?.status === 'invalid-container'
          || history?.status === 'unavailable';
        if (activeFreeze || malformedOrUnavailable) {
          this.invalidate(`${field}.archive.freeze.history.closeout`, 'not-required cannot accompany active, malformed, or unavailable freeze data.');
        }
      }
      if (closeout.outcome === 'unavailable') {
        const freeze = snapshot?.archive?.freeze;
        const state = freeze?.state;
        const history = freeze?.history;
        const unavailableData =
          (state?.status === 'unavailable' && state?.source === 'unavailable')
          || (history?.status === 'unavailable' && history?.source === 'unavailable');
        if (!unavailableData) {
          this.invalidate(`${field}.archive.freeze.history.closeout`, 'unavailable requires genuinely unavailable freeze state or history.');
        }
      }
      if (closeout.entry !== null && closeout.entry !== undefined
        && closeout.outcome !== 'closed') {
        this.invalidate(`${field}.archive.freeze.history.closeout.entry`, 'Only closed closeout may contain an entry.');
      }
    }
    return;
  }

  if (this.action && MEMBER_AUDIT_ACTIONS.includes(this.action)) {
    for (const [field, snapshot] of [['before', this.before], ['after', this.after]]) {
      if (!snapshot?.membership || snapshot.contact || snapshot.archive || snapshot.freeze) {
        this.invalidate(field, 'Membership events require membership-only snapshots.');
      }
    }
  }
});

memberAuditEventSchema.index(
  { member: 1, occurredAt: -1 },
  { name: 'member_audit_by_member_time' },
);
memberAuditEventSchema.index(
  { actorStaffId: 1, occurredAt: -1 },
  { name: 'member_audit_by_actor_time' },
);
memberAuditEventSchema.index(
  { occurredAt: 1 },
  { name: 'member_audit_by_creation' },
);
memberAuditEventSchema.index(
  { idempotencyRecordId: 1 },
  {
    unique: true,
    name: 'uniq_member_audit_idempotency_record',
    partialFilterExpression: { idempotencyRecordId: { $type: 'objectId' } },
  },
);

export const MemberAuditEvent = mongoose.models.MemberAuditEvent
  || mongoose.model('MemberAuditEvent', memberAuditEventSchema);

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
  MemberAuditEvent.Query.prototype[operation] = rejectAuditMutation;
}

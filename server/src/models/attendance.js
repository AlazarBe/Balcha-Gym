import mongoose from 'mongoose';
import { isValidDateOnly, toAddisDateKey } from '../utils/addisDate.js';

const { Schema } = mongoose;
const CHECKOUT_TRANSITION = Symbol('attendanceCheckoutTransition');

function immutableAttendanceError() {
  const error = new Error('Attendance visits may only be changed by closing an open visit.');
  error.code = 'ATTENDANCE_IMMUTABLE';
  return error;
}

function rejectAttendanceMutation() {
  throw immutableAttendanceError();
}

function validActorSnapshot(actor, staffId) {
  return actor
    && typeof actor.id === 'string'
    && actor.id === String(staffId)
    && typeof actor.name === 'string'
    && actor.name.trim().length > 0
    && actor.name.length <= 120
    && ['owner', 'receptionist'].includes(actor.role);
}

function checkoutValidationError(message) {
  const error = new Error(message);
  error.code = 'ATTENDANCE_VALIDATION_FAILED';
  return error;
}

const actorSnapshotSchema = new Schema({
  id: { type: String, required: true, trim: true, maxlength: 128 },
  name: { type: String, required: true, trim: true, maxlength: 120 },
  role: { type: String, required: true, enum: ['owner', 'receptionist'] },
}, { _id: false, strict: 'throw' });

const attendanceSchema = new Schema({
  member: {
    type: Schema.Types.ObjectId,
    ref: 'Member',
    required: true,
    immutable: true,
  },
  visitDate: {
    type: String,
    required: true,
    immutable: true,
    validate: {
      validator: isValidDateOnly,
      message: 'visitDate must be a valid YYYY-MM-DD date.',
    },
  },
  checkInAt: {
    type: Date,
    required: true,
    immutable: true,
  },
  checkInActorStaff: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    required: true,
    immutable: true,
  },
  checkInActorSnapshot: {
    type: actorSnapshotSchema,
    required: true,
    immutable: true,
  },
  checkOutAt: {
    type: Date,
    default: null,
  },
  checkOutActorStaff: {
    type: Schema.Types.ObjectId,
    ref: 'Staff',
    default: null,
  },
  checkOutActorSnapshot: {
    type: actorSnapshotSchema,
    default: null,
  },
}, {
  timestamps: true,
  strict: 'throw',
  versionKey: false,
});

attendanceSchema.pre('validate', function validateAttendance() {
  if (
    this.checkInAt instanceof Date
    && Number.isFinite(this.checkInAt.getTime())
    && isValidDateOnly(this.visitDate)
    && toAddisDateKey(this.checkInAt) !== this.visitDate
  ) {
    this.invalidate('checkInAt', 'checkInAt must be on visitDate in Africa/Addis_Ababa.');
  }

  if (
    this.checkInActorStaff
    && this.checkInActorSnapshot?.id !== String(this.checkInActorStaff)
  ) {
    this.invalidate('checkInActorSnapshot', 'Check-in actor snapshot must match its Staff reference.');
  }

  const isCheckedOut = this.checkOutAt !== null && this.checkOutAt !== undefined;
  if (isCheckedOut) {
    if (!(this.checkOutAt instanceof Date) || !Number.isFinite(this.checkOutAt.getTime())) {
      this.invalidate('checkOutAt', 'checkOutAt must be a valid timestamp or null.');
    } else {
      if (isValidDateOnly(this.visitDate) && toAddisDateKey(this.checkOutAt) !== this.visitDate) {
        this.invalidate('checkOutAt', 'checkOutAt must be on visitDate in Africa/Addis_Ababa.');
      }
      if (this.checkInAt instanceof Date && this.checkOutAt < this.checkInAt) {
        this.invalidate('checkOutAt', 'checkOutAt cannot precede checkInAt.');
      }
    }
    if (!this.checkOutActorStaff || !this.checkOutActorSnapshot) {
      this.invalidate('checkOutActorStaff', 'Checkout actor attribution is required for a completed visit.');
    } else if (this.checkOutActorSnapshot.id !== String(this.checkOutActorStaff)) {
      this.invalidate('checkOutActorSnapshot', 'Checkout actor snapshot must match its Staff reference.');
    }
  } else if (this.checkOutActorStaff || this.checkOutActorSnapshot) {
    this.invalidate('checkOutActorStaff', 'Checkout actor attribution requires checkOutAt.');
  }
});

attendanceSchema.pre('save', function preventAttendanceDocumentUpdates() {
  if (!this.isNew) throw immutableAttendanceError();
});

async function validateCheckoutUpdate() {
  if (!this[CHECKOUT_TRANSITION]) throw immutableAttendanceError();

  const filter = this.getFilter();
  const update = this.getUpdate();
  const options = this.getOptions();
  const updateKeys = Object.keys(update || {});
  const set = update?.$set;
  const allowedFields = new Set([
    'checkOutAt',
    'checkOutActorStaff',
    'checkOutActorSnapshot',
    'updatedAt',
  ]);
  if (
    updateKeys.length !== 1
    || updateKeys[0] !== '$set'
    || !set
    || Object.keys(set).some((field) => !allowedFields.has(field))
    || !Object.hasOwn(set, 'checkOutAt')
    || !Object.hasOwn(set, 'checkOutActorStaff')
    || !Object.hasOwn(set, 'checkOutActorSnapshot')
    || Object.keys(filter).length !== 2
    || !Object.hasOwn(filter, '_id')
    || filter.checkOutAt !== null
    || options.upsert
    || options.overwrite
  ) {
    throw immutableAttendanceError();
  }

  const { checkOutAt, checkOutActorStaff, checkOutActorSnapshot } = set;
  if (
    !(checkOutAt instanceof Date)
    || !Number.isFinite(checkOutAt.getTime())
    || !mongoose.isValidObjectId(checkOutActorStaff)
    || !validActorSnapshot(checkOutActorSnapshot, checkOutActorStaff)
  ) {
    throw checkoutValidationError('Checkout timestamp and actor attribution are invalid.');
  }

  const queryOptions = options.session ? { session: options.session } : {};
  const current = await this.model.collection.findOne(
    { _id: filter._id, checkOutAt: null },
    queryOptions,
  );
  if (!current) return;
  if (
    !isValidDateOnly(current.visitDate)
    || !(current.checkInAt instanceof Date)
    || !Number.isFinite(current.checkInAt.getTime())
    || toAddisDateKey(checkOutAt) !== current.visitDate
    || checkOutAt < current.checkInAt
  ) {
    throw checkoutValidationError(
      'Checkout timestamp must be on the visit date and cannot precede check-in.',
    );
  }
}

for (const operation of ['update', 'updateOne', 'updateMany', 'replaceOne', 'findOneAndReplace']) {
  attendanceSchema.pre(operation, rejectAttendanceMutation);
}
attendanceSchema.pre('findOneAndUpdate', validateCheckoutUpdate);
for (const operation of ['deleteOne', 'deleteMany', 'findOneAndDelete']) {
  attendanceSchema.pre(operation, rejectAttendanceMutation);
}
attendanceSchema.pre(
  'deleteOne',
  { document: true, query: false },
  rejectAttendanceMutation,
);
attendanceSchema.pre('bulkWrite', rejectAttendanceMutation);

attendanceSchema.static(
  'closeOpenVisit',
  function closeOpenVisit({
    attendanceId,
    checkOutAt,
    checkOutActorStaff,
    checkOutActorSnapshot,
    session,
  }) {
    if (!mongoose.isValidObjectId(attendanceId)) {
      throw new mongoose.Error.CastError('ObjectId', attendanceId, 'attendanceId');
    }

    const query = this.findOneAndUpdate(
      { _id: attendanceId, checkOutAt: null },
      {
        $set: {
          checkOutAt,
          checkOutActorStaff,
          checkOutActorSnapshot,
        },
      },
      {
        session,
        returnDocument: 'after',
        runValidators: true,
      },
    );
    query[CHECKOUT_TRANSITION] = true;
    return query.lean().exec();
  },
);

attendanceSchema.index(
  { member: 1 },
  {
    unique: true,
    partialFilterExpression: { checkOutAt: { $type: 'null' } },
    name: 'uniq_attendance_open_member',
  },
);
attendanceSchema.index(
  { member: 1, visitDate: -1, checkInAt: -1 },
  { name: 'attendance_member_history' },
);
attendanceSchema.index(
  { visitDate: 1, checkInAt: 1 },
  { name: 'attendance_by_visit_date' },
);

export const Attendance = mongoose.models.Attendance
  || mongoose.model('Attendance', attendanceSchema);

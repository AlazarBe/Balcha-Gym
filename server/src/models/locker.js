import mongoose from 'mongoose';

const { Schema } = mongoose;
const LOCKER_CAPACITY = 4;

/*
 * Assignment and archive services must transact and increment the same Member.__v
 * on both paths. Archival must clear every matching slot and write release events
 * in that transaction. Legacy imports must preserve malformed records and
 * unresolved assignments in a durable review path rather than dropping them.
 */

function createEmptySlots() {
  return Array.from({ length: LOCKER_CAPACITY }, (_, index) => ({
    slotNumber: index + 1,
    member: null,
  }));
}

function hasValidSlotLayout(slots) {
  if (!Array.isArray(slots) || slots.length !== LOCKER_CAPACITY) return false;

  const slotNumbers = new Set();
  const assignedMembers = new Set();
  for (const slot of slots) {
    const slotNumber = slot?.slotNumber;
    if (
      !Number.isSafeInteger(slotNumber)
      || slotNumber < 1
      || slotNumber > LOCKER_CAPACITY
      || slotNumbers.has(slotNumber)
    ) {
      return false;
    }
    slotNumbers.add(slotNumber);

    const member = slot.member;
    if (member === null || member === undefined) continue;
    if (!(member instanceof mongoose.Types.ObjectId)) return false;

    const memberId = member.toHexString();
    if (assignedMembers.has(memberId)) return false;
    assignedMembers.add(memberId);
  }

  return slotNumbers.size === LOCKER_CAPACITY;
}

const lockerSlotSchema = new Schema({
  slotNumber: {
    type: Number,
    required: true,
    min: 1,
    max: LOCKER_CAPACITY,
    validate: Number.isSafeInteger,
  },
  member: {
    type: Schema.Types.ObjectId,
    ref: 'Member',
    default: null,
  },
}, {
  _id: false,
  strict: 'throw',
});

const lockerSchema = new Schema({
  number: {
    type: Number,
    required: true,
    min: 1,
    validate: Number.isSafeInteger,
  },
  capacity: {
    type: Number,
    required: true,
    default: LOCKER_CAPACITY,
    enum: [LOCKER_CAPACITY],
    validate: Number.isSafeInteger,
  },
  slots: {
    type: [lockerSlotSchema],
    required: true,
    default: createEmptySlots,
    validate: {
      validator: hasValidSlotLayout,
      message: `A locker must contain exactly ${LOCKER_CAPACITY} uniquely numbered slots without duplicate member assignments.`,
    },
  },
}, {
  timestamps: true,
  strict: 'throw',
});

lockerSchema.index(
  { number: 1 },
  { unique: true, name: 'uniq_locker_number' },
);
lockerSchema.index(
  { 'slots.member': 1 },
  {
    unique: true,
    name: 'uniq_locker_member_across_lockers',
    partialFilterExpression: { 'slots.member': { $type: 'objectId' } },
  },
);

export const Locker = mongoose.models.Locker
  || mongoose.model('Locker', lockerSchema);

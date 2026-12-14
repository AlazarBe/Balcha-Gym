import test from 'node:test';
import assert from 'node:assert/strict';
import mongoose from 'mongoose';
import { MongoMemoryReplSet } from 'mongodb-memory-server';
import { MemberAuditEvent } from '../../src/models/memberAuditEvent.js';

let replicaSet;

test.before(async () => {
  replicaSet = await MongoMemoryReplSet.create({
    replSet: { count: 1, storageEngine: 'wiredTiger' },
  });
  await mongoose.connect(replicaSet.getUri(), {
    dbName: 'balcha_gym_member_audit_event_model_test',
  });
  await MemberAuditEvent.init();
});

test.after(async () => {
  await mongoose.disconnect();
  await replicaSet?.stop();
});

test.beforeEach(async () => {
  await MemberAuditEvent.collection.deleteMany({});
});

const ACTIONS = [
  'member.registered',
  'member.contact_updated',
  'member.renewed',
  'member.archived',
  'member.restored',
  'member.frozen',
  'member.unfrozen',
  'member.freeze_recovered',
];

function contactSnapshot() {
  return {
    fullName: 'Abel Tesfaye',
    phone: '0911111111',
    photoUrl: null,
    address: '',
    emergencyContact: '',
  };
}

function membershipSnapshot() {
  return {
    plan: 'monthly',
    expiryDate: '2026-07-01',
    balanceDueCents: 0,
    historicalUnpaidDebtCents: 0,
    isArchived: false,
  };
}

function paymentDetails() {
  return {
    paymentId: new mongoose.Types.ObjectId(),
    amountCents: 80_000,
    method: 'cash',
    coversUntil: '2026-07-01',
    isPartial: false,
    isInstallment: false,
    balanceDueCents: 0,
    priorUnpaidPreservedCents: 0,
  };
}

function capturedValue(value) {
  return { status: 'value', value };
}

function emptyFreezeSnapshot({ historyCount = 0, latestHistoryEntryId = null, review = false } = {}) {
  return {
    state: { status: 'absent', source: 'null', fields: null },
    legacyIsFrozen: { status: 'missing' },
    historySource: 'array',
    historyCount: capturedValue(historyCount),
    latestHistoryEntryId: latestHistoryEntryId === null
      ? { status: 'null' }
      : capturedValue(latestHistoryEntryId),
    reviewRequired: capturedValue(review),
    reviewReason: { status: 'null' },
  };
}

function activeFreezeSnapshot({
  frozenDateKey = '2026-06-01',
  frozenAt = new Date('2026-06-01T10:00:00.000Z'),
  originalExpiryDate = '2026-07-01',
  reason = 'Test freeze',
  frozenBy = archiveActor(),
  historyCount = 0,
} = {}) {
  return {
    state: {
      status: 'valid',
      source: 'object',
      fields: {
        frozenAt: capturedValue(frozenAt),
        frozenDateKey: capturedValue(frozenDateKey),
        originalExpiryDate: capturedValue(originalExpiryDate),
        reason: capturedValue(reason),
        frozenBy: capturedValue(frozenBy),
        unknownFieldsPresent: false,
      },
    },
    legacyIsFrozen: { status: 'missing' },
    historySource: 'array',
    historyCount: capturedValue(historyCount),
    latestHistoryEntryId: { status: 'null' },
    reviewRequired: capturedValue(false),
    reviewReason: { status: 'null' },
  };
}

function archiveActor() {
  return { id: 'staff-1', name: 'Owner One', role: 'owner' };
}

function archiveTransition() {
  return {
    id: 'arch-1',
    action: 'archived',
    at: new Date('2026-12-12T08:00:00.000Z'),
    dateKey: '2026-12-12',
    by: archiveActor(),
    reason: 'Membership cancelled.',
  };
}

function noFreezeArchiveSnapshot({ isArchived = false, reviewRequired = false, reviewReason = null } = {}) {
  return {
    status: isArchived ? 'archived' : 'active',
    ...(isArchived
      ? {
          archivedAt: capturedValue(new Date('2026-12-12T08:00:00.000Z')),
          archiveDateKey: capturedValue('2026-12-12'),
          archiveReason: capturedValue('Membership cancelled.'),
          archivedBy: capturedValue(archiveActor()),
          transition: archiveTransition(),
        }
      : {
          archivedAt: { status: 'null' },
          archiveDateKey: { status: 'null' },
          archiveReason: { status: 'null' },
          archivedBy: { status: 'null' },
          transition: null,
        }),
    freeze: {
      state: { status: 'absent', source: 'missing', fields: null },
      legacyIsFrozen: { status: 'missing' },
      history: {
        source: 'array',
        status: 'present-valid',
        entryCount: capturedValue(isArchived ? 1 : 0),
        closeout: { outcome: 'not-required', entry: null },
      },
      review: {
        required: capturedValue(reviewRequired),
        reason: reviewReason === null
          ? { status: 'null' }
          : capturedValue(reviewReason),
      },
    },
  };
}

function validEvent(action = 'member.contact_updated', overrides = {}) {
  const member = new mongoose.Types.ObjectId();
  const actorStaffId = new mongoose.Types.ObjectId();
  const actorSnapshot = { id: actorStaffId.toHexString(), name: 'Owner One', role: 'owner' };
  let before;
  let after;
  let memberVersionBefore = 4;
  let memberVersionAfter = 5;
  let freezeTransition;

  if (action === 'member.registered') {
    before = null;
    after = { contact: contactSnapshot(), membership: membershipSnapshot() };
    memberVersionBefore = null;
    memberVersionAfter = 0;
  } else if (action === 'member.contact_updated') {
    before = { contact: contactSnapshot() };
    after = { contact: { ...contactSnapshot(), fullName: 'Updated Name' } };
  } else if (action === 'member.archived') {
    before = {
      membership: { ...membershipSnapshot(), isArchived: false },
      archive: noFreezeArchiveSnapshot({ isArchived: false }),
    };
    after = {
      membership: { ...membershipSnapshot(), isArchived: true },
      archive: noFreezeArchiveSnapshot({ isArchived: true }),
    };
  } else if (action === 'member.frozen') {
    before = {
      membership: membershipSnapshot(),
      freeze: emptyFreezeSnapshot(),
    };
    after = {
      membership: membershipSnapshot(),
      freeze: activeFreezeSnapshot({ frozenBy: actorSnapshot }),
    };
    freezeTransition = {
      dateKey: '2026-06-01',
      historyEntryId: null,
      daysExtended: 0,
      previousExpiryDate: '2026-07-01',
      newExpiryDate: '2026-07-01',
    };
  } else if (action === 'member.unfrozen') {
    before = {
      membership: membershipSnapshot(),
      freeze: activeFreezeSnapshot(),
    };
    after = {
      membership: { ...membershipSnapshot(), expiryDate: '2026-07-08' },
      freeze: emptyFreezeSnapshot({ historyCount: 1, latestHistoryEntryId: 'frz-test-1' }),
    };
    freezeTransition = {
      dateKey: '2026-06-08',
      historyEntryId: 'frz-test-1',
      daysExtended: 7,
      previousExpiryDate: '2026-07-01',
      newExpiryDate: '2026-07-08',
    };
  } else if (action === 'member.freeze_recovered') {
    before = {
      membership: membershipSnapshot(),
      freeze: {
        ...emptyFreezeSnapshot(),
        legacyIsFrozen: capturedValue(true),
        historySource: 'invalid',
        historyCount: { status: 'invalid' },
        latestHistoryEntryId: { status: 'invalid' },
      },
    };
    after = {
      membership: membershipSnapshot(),
      freeze: {
        ...emptyFreezeSnapshot({ historyCount: 1, latestHistoryEntryId: 'frz-rec-test-1', review: true }),
      },
    };
    freezeTransition = {
      dateKey: '2026-06-08',
      historyEntryId: 'frz-rec-test-1',
      daysExtended: 0,
      previousExpiryDate: '2026-07-01',
      newExpiryDate: '2026-07-01',
    };
  } else {
    before = { membership: membershipSnapshot() };
    after = { membership: { ...membershipSnapshot(), isArchived: action === 'member.archived' } };
  }

  return {
    member,
    memberIdSnapshot: 'GYM-0001',
    actorStaffId,
    actorSnapshot,
    action,
    memberVersionBefore,
    memberVersionAfter,
    before,
    after,
    ...(freezeTransition ? { freezeTransition } : {}),
    ...(['member.frozen', 'member.unfrozen'].includes(action) ? { reason: 'Test freeze' } : {}),
    ...(action === 'member.freeze_recovered' ? { reason: 'Verified legacy state.' } : {}),
    ...(action === 'member.renewed' ? { paymentDetails: paymentDetails() } : {}),
    ...overrides,
  };
}

async function assertInvalidEvent(event, pattern) {
  await assert.rejects(
    async () => new MemberAuditEvent(event).validate(),
    pattern,
  );
}

async function assertStoredUnchanged(id, original) {
  const current = await MemberAuditEvent.findById(id).lean();
  assert.ok(current, 'event must remain persisted');
  assert.equal(JSON.stringify(current), JSON.stringify(original));
}

test('creates valid events for every approved action', async () => {
  for (const action of ACTIONS) {
    const event = await MemberAuditEvent.create(validEvent(action));
    const persisted = await MemberAuditEvent.findById(event._id).lean();
    assert.equal(persisted.action, action);
    assert.equal(persisted.memberIdSnapshot, 'GYM-0001');
    assert.ok(persisted.occurredAt instanceof Date);
    assert.equal(persisted.versionKey, undefined);
  }

  assert.equal(await MemberAuditEvent.countDocuments(), ACTIONS.length);
  assert.equal(MemberAuditEvent.schema.options.versionKey, false);
  assert.equal(MemberAuditEvent.schema.options.strict, 'throw');
});

test('cross-validates freeze, unfreeze, and malformed recovery audit transitions', async () => {
  const wrongExtension = validEvent('member.unfrozen');
  wrongExtension.freezeTransition.daysExtended = 6;
  await assertInvalidEvent(wrongExtension, /exact completed period and extension/i);

  const wrongHistoryLink = validEvent('member.unfrozen');
  wrongHistoryLink.freezeTransition.historyEntryId = 'different-entry';
  await assertInvalidEvent(wrongHistoryLink, /exact completed period and extension/i);

  const changedExpiryDuringFreeze = validEvent('member.frozen');
  changedExpiryDuringFreeze.after.membership.expiryDate = '2026-07-02';
  await assertInvalidEvent(changedExpiryDuringFreeze, /unchanged-expiry freeze/i);

  const recoveryWithExtension = validEvent('member.freeze_recovered');
  recoveryWithExtension.freezeTransition.newExpiryDate = '2026-07-02';
  await assertInvalidEvent(recoveryWithExtension, /preserve expiry/i);

  const validRecoveryWithoutLegacyFlag = validEvent('member.freeze_recovered');
  validRecoveryWithoutLegacyFlag.before.freeze.state = {
    status: 'malformed',
    source: 'object',
    fields: {
      frozenAt: { status: 'missing' },
      frozenDateKey: { status: 'invalid' },
      originalExpiryDate: { status: 'missing' },
      reason: { status: 'missing' },
      frozenBy: { status: 'missing' },
      unknownFieldsPresent: true,
    },
  };
  validRecoveryWithoutLegacyFlag.before.freeze.legacyIsFrozen = { status: 'missing' };
  await assert.doesNotReject(() => new MemberAuditEvent(validRecoveryWithoutLegacyFlag).validate());
});

test('requires all attribution, version, and before/after fields', async () => {
  for (const field of ['member', 'memberIdSnapshot', 'actorStaffId', 'actorSnapshot', 'action', 'memberVersionAfter', 'after']) {
    const event = validEvent();
    delete event[field];
    await assertInvalidEvent(event, new RegExp(field, 'i'));
  }

  const missingBefore = validEvent();
  delete missingBefore.before;
  await assertInvalidEvent(missingBefore, /before is required/i);

  const missingBeforeVersion = validEvent();
  delete missingBeforeVersion.memberVersionBefore;
  await assertInvalidEvent(missingBeforeVersion, /memberVersionBefore is required/i);

  const missingRegisteredBefore = validEvent('member.registered');
  delete missingRegisteredBefore.before;
  await assertInvalidEvent(missingRegisteredBefore, /before is required/i);

  const missingRegisteredBeforeVersion = validEvent('member.registered');
  delete missingRegisteredBeforeVersion.memberVersionBefore;
  await assertInvalidEvent(missingRegisteredBeforeVersion, /memberVersionBefore is required/i);
});

test('accepts only approved actions and valid ObjectId references', async () => {
  await assertInvalidEvent(validEvent('member.deleted'), /action.*enum|enum/i);

  for (const field of ['member', 'actorStaffId']) {
    await assertInvalidEvent(
      validEvent('member.contact_updated', { [field]: 'not-an-object-id' }),
      new RegExp(`${field}|ObjectId`, 'i'),
    );
    await assertInvalidEvent(
      validEvent('member.contact_updated', { [field]: new mongoose.Types.ObjectId().toHexString() }),
      new RegExp(`${field}|ObjectId`, 'i'),
    );
  }

  await assertInvalidEvent(
    validEvent('member.renewed', {
      paymentDetails: { ...paymentDetails(), paymentId: 'not-an-object-id' },
    }),
    /paymentId|ObjectId/i,
  );
  await assertInvalidEvent(
    validEvent('member.contact_updated', { idempotencyRecordId: 'not-an-object-id' }),
    /idempotencyRecordId|ObjectId/i,
  );
});

test('validates actor snapshot fields and roles', async () => {
  for (const field of ['id', 'name', 'role']) {
    const event = validEvent();
    delete event.actorSnapshot[field];
    await assertInvalidEvent(event, new RegExp(field, 'i'));
  }

  await assertInvalidEvent(
    validEvent('member.contact_updated', {
      actorSnapshot: { id: 12, name: 'Owner One', role: 'owner' },
    }),
    /actorSnapshot.*id|JavaScript string/i,
  );
  await assertInvalidEvent(
    validEvent('member.contact_updated', {
      actorSnapshot: { id: 'staff-1', name: 'Owner One', role: 'manager' },
    }),
    /role.*enum|enum/i,
  );
});

test('uses strict root and nested allowlists', async () => {
  assert.equal(MemberAuditEvent.schema.path('actorSnapshot').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('before').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('after').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('paymentDetails').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('before').schema.path('contact').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('before').schema.path('membership').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('before').schema.path('archive').schema.options.strict, 'throw');
  assert.equal(MemberAuditEvent.schema.path('before').schema.path('freeze').schema.options.strict, 'throw');

  const unknownRoot = validEvent();
  unknownRoot.unexpected = true;
  await assertInvalidEvent(unknownRoot, /strictmodeerror|strict mode/i);

  for (const [action, mutate] of [
    ['member.contact_updated', (event) => { event.after.contact.passwordHash = 'secret'; }],
    ['member.archived', (event) => { event.after.membership.sessionToken = 'secret'; }],
    ['member.renewed', (event) => { event.paymentDetails.rawIdempotencyKey = 'secret'; }],
    ['member.contact_updated', (event) => { event.actorSnapshot.sessionToken = 'secret'; }],
  ]) {
    const event = validEvent(action);
    mutate(event);
    await assertInvalidEvent(event, /strictmodeerror|strict mode/i);
  }

  const saved = await MemberAuditEvent.create(validEvent('member.renewed'));
  const serialized = JSON.stringify(saved.toObject());
  assert.doesNotMatch(serialized, /password|sessionToken|enrollmentToken|resetToken|idempotencyKey|requestFingerprint/i);
});

test('rejects malformed scalar types, versions, and monetary values', async () => {
  const cases = [
    ['memberIdSnapshot', (event) => { event.memberIdSnapshot = 123; }],
    ['requestId', (event) => { event.requestId = false; }],
    ['actorSnapshot.name', (event) => { event.actorSnapshot.name = 5; }],
    ['before.contact.fullName', (event) => { event.before.contact.fullName = 6; }],
    ['before.contact.address', (event) => { event.before.contact.address = 6; }],
    ['before.contact.emergencyContact', (event) => { event.before.contact.emergencyContact = false; }],
    ['after.contact.photoUrl', (event) => { event.after.contact.photoUrl = 1; }],
    ['before.membership.plan', (event) => { event.before.membership.plan = 1; }],
    ['before.membership.expiryDate', (event) => { event.before.membership.expiryDate = new Date(); }],
    ['before.membership.isArchived', (event) => { event.before.membership.isArchived = 'false'; }],
    ['before.membership.balanceDueCents', (event) => { event.before.membership.balanceDueCents = '0'; }],
    ['paymentDetails.amountCents', (event) => { event.paymentDetails.amountCents = '80000'; }],
    ['paymentDetails.method', (event) => { event.paymentDetails.method = 1; }],
    ['paymentDetails.isPartial', (event) => { event.paymentDetails.isPartial = 'false'; }],
    ['paymentDetails.priorUnpaidPreservedCents', (event) => {
      event.paymentDetails.priorUnpaidPreservedCents = '0';
    }],
    ['reason', (event) => { event.reason = {}; }],
  ];

  for (const [path, corrupt] of cases) {
    const action = path.startsWith('paymentDetails')
      ? 'member.renewed'
      : path.includes('.contact.')
        ? 'member.contact_updated'
        : 'member.archived';
    const event = validEvent(action, {
      requestId: 'req-1',
      reason: 'test',
    });
    corrupt(event);
    await assertInvalidEvent(event, /ValidationError|Cast to|JavaScript (string|number|boolean)/i);
  }

  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '5']) {
    await assertInvalidEvent(
      validEvent('member.contact_updated', { memberVersionAfter: value }),
      /memberVersionAfter|safe integer|JavaScript number/i,
    );
  }

  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '4']) {
    await assertInvalidEvent(
      validEvent('member.contact_updated', { memberVersionBefore: value }),
      /memberVersionBefore|safe integer|JavaScript number/i,
    );
  }

  for (const value of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '80000']) {
    await assertInvalidEvent(
      validEvent('member.renewed', {
        paymentDetails: { ...paymentDetails(), amountCents: value },
      }),
      /amountCents|safe integer|JavaScript number/i,
    );
  }

  await assertInvalidEvent(
    validEvent('member.archived', {
      before: {
        membership: { ...membershipSnapshot(), balanceDueCents: 1.25 },
        archive: noFreezeArchiveSnapshot({ isArchived: false }),
      },
    }),
    /balanceDueCents|safe integer/i,
  );
});

test('requires action-appropriate before and after snapshot shapes', async () => {
  await assertInvalidEvent(
    validEvent('member.registered', { memberVersionBefore: 0 }),
    /registration.*null|before/i,
  );
  await assertInvalidEvent(
    validEvent('member.contact_updated', { before: null }),
    /before.*snapshot|before/i,
  );
  await assertInvalidEvent(
    validEvent('member.contact_updated', {
      after: { contact: contactSnapshot(), membership: membershipSnapshot() },
    }),
    /contact-only/i,
  );
  await assertInvalidEvent(
    validEvent('member.restored', {
      after: { contact: contactSnapshot(), membership: membershipSnapshot() },
    }),
    /membership-only/i,
  );
});

test('creates valid archive snapshots and rejects fabricated archive transitions or closeouts', async () => {
  const event = validEvent('member.archived');
  const saved = await MemberAuditEvent.create(event);
  assert.equal(saved.action, 'member.archived');
  assert.equal(saved.before.membership.isArchived, false);
  assert.equal(saved.after.membership.isArchived, true);
  assert.equal(saved.before.archive.transition, null);
  assert.equal(saved.after.archive.transition.action, 'archived');

  const inventedTransition = validEvent('member.archived');
  inventedTransition.after.archive.transition = {
    id: 'not-persisted',
    action: 'archived',
    at: new Date('2026-12-12T08:00:00.000Z'),
    dateKey: '2026-12-12',
    by: archiveActor(),
    reason: 'Not persisted.',
  };
  await assertInvalidEvent(inventedTransition, /transition must match|archive metadata/i);

  const inventedCloseout = validEvent('member.archived');
  inventedCloseout.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: null,
  };
  await assertInvalidEvent(inventedCloseout, /closed freeze closeout|exact persisted entry/i);

  const falseBeforeMembership = validEvent('member.archived');
  falseBeforeMembership.before.membership.isArchived = true;
  await assertInvalidEvent(falseBeforeMembership, /Before archive state|isArchived/i);

  const falseAfterMembership = validEvent('member.archived');
  falseAfterMembership.after.membership.isArchived = false;
  await assertInvalidEvent(falseAfterMembership, /After archive state|isArchived/i);
});

test('validates pending closeout only in the before snapshot', async () => {
  const event = validEvent('member.archived');
  event.before.membership.expiryDate = '2027-01-01';
  event.after.membership.expiryDate = '2027-01-01';
  event.before.archive.freeze.state = {
    status: 'valid',
    source: 'object',
    fields: {
      frozenAt: capturedValue(new Date('2026-11-01T08:00:00.000Z')),
      frozenDateKey: capturedValue('2026-11-01'),
      originalExpiryDate: capturedValue('2027-01-01'),
      reason: capturedValue('Travel'),
      frozenBy: capturedValue(archiveActor()),
      unknownFieldsPresent: false,
    },
  };
  event.before.archive.freeze.history.source = 'array';
  event.before.archive.freeze.history.status = 'present-valid';
  event.before.archive.freeze.history.entryCount = capturedValue(0);
  event.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  await assert.doesNotReject(() => new MemberAuditEvent(event).validate());

  event.before.archive.freeze.legacyIsFrozen = capturedValue(false);
  await assert.doesNotReject(() => new MemberAuditEvent(event).validate());

  event.before.archive.freeze.legacyIsFrozen = { status: 'missing' };
  await assert.doesNotReject(() => new MemberAuditEvent(event).validate());

  for (const legacy of [
    capturedValue(true),
    { status: 'null' },
    { status: 'invalid' },
  ]) {
    event.before.archive.freeze.legacyIsFrozen = legacy;
    await assert.doesNotReject(() => new MemberAuditEvent(event).validate());
  }

  event.before.archive.freeze.state = {
    status: 'absent',
    source: 'missing',
    fields: null,
  };
  event.before.archive.freeze.legacyIsFrozen = capturedValue(true);
  await assertInvalidEvent(event, /pending|valid active freeze|legacy freeze/i);

  const pendingAfter = validEvent('member.archived');
  pendingAfter.after.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  await assertInvalidEvent(pendingAfter, /Pending closeout|before snapshot/i);

  const pendingWithoutFreeze = validEvent('member.archived');
  pendingWithoutFreeze.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  await assertInvalidEvent(pendingWithoutFreeze, /valid active freeze|Pending/i);

  const pendingWithEntry = validEvent('member.archived');
  pendingWithEntry.before.archive.freeze.state = {
    status: 'valid',
    source: 'object',
    fields: {
      frozenAt: capturedValue(new Date('2026-11-01T08:00:00.000Z')),
      frozenDateKey: capturedValue('2026-11-01'),
      originalExpiryDate: capturedValue('2027-01-01'),
      reason: capturedValue('Travel'),
      frozenBy: capturedValue(archiveActor()),
      unknownFieldsPresent: false,
    },
  };
  pendingWithEntry.before.archive.freeze.history.source = 'array';
  pendingWithEntry.before.archive.freeze.history.status = 'present-valid';
  pendingWithEntry.before.archive.freeze.history.entryCount = capturedValue(0);
  pendingWithEntry.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: {
      id: 'not-pending',
      frozenAt: new Date('2026-11-01T08:00:00.000Z'),
      frozenDateKey: '2026-11-01',
      frozenBy: archiveActor(),
      reason: 'Travel',
      unfrozenAt: new Date('2026-12-12T08:00:00.000Z'),
      unfrozenDateKey: '2026-12-12',
      unfrozenBy: archiveActor(),
      daysExtended: 0,
      previousExpiryDate: '2027-01-01',
      newExpiryDate: '2027-01-01',
      closedOnArchive: true,
    },
  };
  await assertInvalidEvent(pendingWithEntry, /pending.*entry|must not contain an entry/i);
});

test('rejects numeric, string, invalid, NaN, and forged captured and closeout dates', async () => {
  for (const badDate of [
    1760000000000,
    '2026-12-12T08:00:00.000Z',
    new Date(Number.NaN),
  ]) {
    const capturedEvent = validEvent('member.archived');
    capturedEvent.after.archive.archivedAt = capturedValue(badDate);
    await assertInvalidEvent(capturedEvent, /Date|valid non-null|JavaScript Date/i);

    const closeoutEvent = validEvent('member.archived');
    closeoutEvent.after.archive.freeze.history.closeout = {
      outcome: 'closed',
      entry: {
        id: 'frz-1',
        frozenAt: badDate,
        frozenDateKey: '2026-11-01',
        frozenBy: archiveActor(),
        reason: 'Travel',
        unfrozenAt: new Date('2026-12-12T08:00:00.000Z'),
        unfrozenDateKey: '2026-12-12',
        unfrozenBy: archiveActor(),
        daysExtended: 0,
        previousExpiryDate: '2027-01-01',
        newExpiryDate: '2027-01-01',
        closedOnArchive: true,
      },
    };
    await assertInvalidEvent(closeoutEvent, /Date|JavaScript Date|closed closeout|correspond/i);
  }

  const forgedCaptured = Object.create(Date.prototype);
  forgedCaptured.getTime = () => Date.parse('2026-12-12T08:00:00.000Z');
  const capturedEvent = validEvent('member.archived');
  capturedEvent.after.archive.archivedAt = capturedValue(forgedCaptured);
  await assertInvalidEvent(capturedEvent, /Date|JavaScript Date/i);

  const forgedCloseout = Object.create(Date.prototype);
  forgedCloseout.getTime = () => Date.parse('2026-11-01T08:00:00.000Z');
  const closeoutEvent = validEvent('member.archived');
  closeoutEvent.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: {
      id: 'frz-1',
      frozenAt: forgedCloseout,
      frozenDateKey: '2026-11-01',
      frozenBy: archiveActor(),
      reason: 'Travel',
      unfrozenAt: new Date('2026-12-12T08:00:00.000Z'),
      unfrozenDateKey: '2026-12-12',
      unfrozenBy: archiveActor(),
      daysExtended: 0,
      previousExpiryDate: '2027-01-01',
      newExpiryDate: '2027-01-01',
      closedOnArchive: true,
    },
  };
  await assertInvalidEvent(closeoutEvent, /Date|JavaScript Date|correspond/i);
});

test('validates capture states and rejects invalid capture shapes', async () => {
  for (const status of ['value', 'null', 'missing', 'invalid']) {
    const event = validEvent('member.archived');
    event.before.archive.freeze.review.required =
      status === 'value'
        ? capturedValue(false)
        : { status };
    await assert.doesNotReject(
      () => new MemberAuditEvent(event).validate(),
      `capture status ${status}`,
    );
  }

  for (const badValue of [null, undefined]) {
    const event = validEvent('member.archived');
    event.before.archive.archivedAt = { status: 'value', value: badValue };
    await assertInvalidEvent(event, /valid non-null|Date|required/i);
  }

  for (const status of ['value', 'null']) {
    const event = validEvent('member.archived');
    event.after.archive.freeze.review.required =
      status === 'value'
        ? capturedValue(true)
        : { status };
    if (status === 'null') {
      await assert.doesNotReject(
        () => new MemberAuditEvent(event).validate(),
      );
    }
  }

  const nullReason = validEvent('member.archived');
  nullReason.before.archive.freeze.review.reason = { status: 'null' };
  await assert.doesNotReject(() => new MemberAuditEvent(nullReason).validate());

  const missingReason = validEvent('member.archived');
  missingReason.before.archive.freeze.review.reason = { status: 'missing' };
  await assert.doesNotReject(() => new MemberAuditEvent(missingReason).validate());

  const invalidReason = validEvent('member.archived');
  invalidReason.before.archive.freeze.review.reason = { status: 'invalid' };
  await assert.doesNotReject(() => new MemberAuditEvent(invalidReason).validate());

  const nullInsideValue = validEvent('member.archived');
  nullInsideValue.after.archive.archiveReason = capturedValue(null);
  await assertInvalidEvent(nullInsideValue, /valid non-null|string|required/i);

  const extraCaptureValue = validEvent('member.archived');
  extraCaptureValue.before.archive.freeze.review.required = {
    status: 'null',
    value: false,
  };
  await assertInvalidEvent(extraCaptureValue, /must not contain value/i);
});

test('validates freeze state, history, closeout, and review enums', async () => {
  const validFields = {
    frozenAt: capturedValue(new Date('2026-11-01T08:00:00.000Z')),
    frozenDateKey: capturedValue('2026-11-01'),
    originalExpiryDate: capturedValue('2027-01-01'),
    reason: capturedValue('Travel'),
    frozenBy: capturedValue(archiveActor()),
    unknownFieldsPresent: false,
  };

  const validCombinations = [
    { status: 'valid', source: 'object', fields: validFields },
    { status: 'absent', source: 'missing', fields: null },
    { status: 'malformed', source: 'object', fields: {
      ...validFields,
      unknownFieldsPresent: true,
    } },
    { status: 'malformed', source: 'object', fields: {
      ...validFields,
      frozenAt: { status: 'invalid' },
      unknownFieldsPresent: false,
    } },
    { status: 'malformed', source: 'null', fields: {
      ...validFields,
      unknownFieldsPresent: true,
    } },
    { status: 'malformed', source: 'invalid', fields: {
      ...validFields,
      unknownFieldsPresent: true,
    } },
    { status: 'malformed', source: 'missing', fields: {
      ...validFields,
      unknownFieldsPresent: true,
    } },
    { status: 'unavailable', source: 'unavailable', fields: null },
  ];
  for (const state of validCombinations) {
    const event = validEvent('member.archived');
    event.before.archive.freeze.state = state;
    if (state.status === 'valid') {
      event.before.archive.freeze.history.source = 'array';
      event.before.archive.freeze.history.status = 'present-valid';
      event.before.archive.freeze.history.entryCount = capturedValue(0);
      event.before.archive.freeze.history.closeout = { outcome: 'pending', entry: null };
    } else if (state.status === 'absent') {
      event.before.archive.freeze.history.closeout = { outcome: 'not-required', entry: null };
    } else if (state.status === 'malformed') {
      event.before.archive.freeze.history.status = 'present-malformed';
      event.before.archive.freeze.history.closeout = { outcome: 'preserved-for-review', entry: null };
      event.before.archive.freeze.review.required = capturedValue(false);
      event.before.archive.freeze.review.reason = { status: 'missing' };
    } else if (state.status === 'unavailable') {
      event.before.archive.freeze.history.status = 'unavailable';
      event.before.archive.freeze.history.source = 'unavailable';
      event.before.archive.freeze.history.entryCount = { status: 'missing' };
      event.before.archive.freeze.history.closeout = { outcome: 'unavailable', entry: null };
    }
    await assert.doesNotReject(() => new MemberAuditEvent(event).validate());
  }

  const invalidCombinations = [
    { status: 'valid', source: 'null', fields: null },
    { status: 'absent', source: 'object', fields: validFields },
    { status: 'absent', source: 'null', fields: null },
    { status: 'absent', source: 'invalid', fields: null },
    { status: 'absent', source: 'unavailable', fields: null },
    { status: 'unavailable', source: 'object', fields: validFields },
    { status: 'valid', source: 'object', fields: null },
    { status: 'absent', source: 'null', fields: validFields },
    { status: 'malformed', source: 'null', fields: null },
    { status: 'malformed', source: 'missing', fields: null },
    { status: 'malformed', source: 'invalid', fields: null },
    { status: 'malformed', source: 'null', fields: validFields },
    { status: 'malformed', source: 'missing', fields: validFields },
    { status: 'malformed', source: 'invalid', fields: validFields },
  ];
  for (const state of invalidCombinations) {
    const event = validEvent('member.archived');
    event.before.archive.freeze.state = state;
    if (state.status === 'malformed') {
      event.before.archive.freeze.history.status = 'present-malformed';
      event.before.archive.freeze.history.closeout = {
        outcome: 'preserved-for-review',
        entry: null,
      };
      event.before.archive.freeze.review.required = capturedValue(false);
      event.before.archive.freeze.review.reason = { status: 'missing' };
    }
    await assertInvalidEvent(event, /Freeze state|Valid freeze|Malformed|Unavailable|source|fields/i);
  }

  const malformedWithoutEvidence = validEvent('member.archived');
  malformedWithoutEvidence.before.archive.freeze.history.status = 'present-malformed';
  malformedWithoutEvidence.before.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  malformedWithoutEvidence.before.archive.freeze.review.required = capturedValue(false);
  malformedWithoutEvidence.before.archive.freeze.review.reason = { status: 'missing' };
  malformedWithoutEvidence.before.archive.freeze.state = {
    status: 'malformed',
    source: 'object',
    fields: {
      ...validFields,
      unknownFieldsPresent: false,
    },
  };
  await assertInvalidEvent(malformedWithoutEvidence, /Malformed freeze state requires malformed evidence/i);

  const invalidState = validEvent('member.archived');
  invalidState.before.archive.freeze.state.status = 'closed';
  await assertInvalidEvent(invalidState, /enum|status/i);

  const invalidSource = validEvent('member.archived');
  invalidSource.before.archive.freeze.state.source = 'document';
  await assertInvalidEvent(invalidSource, /enum|source/i);

  const validHistoryRows = [
    ['array', 'present-valid', capturedValue(0)],
    ['array', 'present-malformed', capturedValue(1)],
    ['missing', 'missing', { status: 'missing' }],
    ['null', 'invalid-container', { status: 'null' }],
    ['invalid', 'invalid-container', { status: 'invalid' }],
    ['unavailable', 'unavailable', { status: 'missing' }],
  ];
  for (const [source, status, entryCount] of validHistoryRows) {
    const event = validEvent('member.archived');
    event.before.archive.freeze.history.source = source;
    event.before.archive.freeze.history.status = status;
    event.before.archive.freeze.history.entryCount = entryCount;
    if (status === 'present-malformed' || status === 'invalid-container') {
      event.before.archive.freeze.history.closeout = {
        outcome: 'preserved-for-review',
        entry: null,
      };
      event.before.archive.freeze.review.required = capturedValue(false);
    } else if (status === 'unavailable') {
      event.before.archive.freeze.history.closeout = {
        outcome: 'unavailable',
        entry: null,
      };
    } else {
      event.before.archive.freeze.history.closeout = {
        outcome: 'not-required',
        entry: null,
      };
    }
    await assert.doesNotReject(() => new MemberAuditEvent(event).validate());
  }

  const invalidHistoryRows = [
    ['array', 'missing'],
    ['missing', 'present-valid'],
    ['invalid', 'present-valid'],
    ['unavailable', 'present-malformed'],
    ['null', 'missing'],
  ];
  for (const [source, status] of invalidHistoryRows) {
    const event = validEvent('member.archived');
    event.before.archive.freeze.history.source = source;
    event.before.archive.freeze.history.status = status;
    await assertInvalidEvent(event, /Freeze history source\/status|invalid freeze history/i);
  }

  for (const count of [-1, 1.5, Number.MAX_SAFE_INTEGER + 1, '1']) {
    const event = validEvent('member.archived');
    event.before.archive.freeze.history.entryCount = capturedValue(count);
    await assertInvalidEvent(event, /entryCount|safe integer|JavaScript number/i);
  }

  const invalidHistorySource = validEvent('member.archived');
  invalidHistorySource.before.archive.freeze.history.source = 'document';
  await assertInvalidEvent(invalidHistorySource, /enum|source/i);

  const invalidHistoryStatus = validEvent('member.archived');
  invalidHistoryStatus.before.archive.freeze.history.status = 'closed';
  await assertInvalidEvent(invalidHistoryStatus, /enum|status/i);
});

test('validates freeze closeouts and archive preserved-review transitions', async () => {
  const validCloseout = {
    id: 'frz-1',
    frozenAt: new Date('2026-11-01T08:00:00.000Z'),
    frozenDateKey: '2026-11-01',
    frozenBy: archiveActor(),
    reason: 'Travel',
    unfrozenAt: new Date('2026-12-12T08:00:00.000Z'),
    unfrozenDateKey: '2026-12-12',
    unfrozenBy: archiveActor(),
    daysExtended: 0,
    previousExpiryDate: '2027-01-01',
    newExpiryDate: '2027-01-01',
    closedOnArchive: true,
  };

  const setActiveFreezeBefore = (event) => {
    event.before.membership.expiryDate = '2027-01-01';
    event.after.membership.expiryDate = '2027-01-01';
    event.before.archive.freeze.state = {
      status: 'valid',
      source: 'object',
      fields: {
        frozenAt: capturedValue(new Date('2026-11-01T08:00:00.000Z')),
        frozenDateKey: capturedValue('2026-11-01'),
        originalExpiryDate: capturedValue('2027-01-01'),
        reason: capturedValue('Travel'),
        frozenBy: capturedValue(archiveActor()),
        unknownFieldsPresent: false,
      },
    };
    event.before.archive.freeze.history.source = 'array';
    event.before.archive.freeze.history.status = 'present-valid';
    event.before.archive.freeze.history.entryCount = capturedValue(0);
  };

  for (const outcome of ['pending', 'closed', 'not-required']) {
    const event = validEvent('member.archived');
    const closeoutTarget = outcome === 'closed'
      ? event.after.archive.freeze.history
      : event.before.archive.freeze.history;
    if (outcome === 'closed') {
      setActiveFreezeBefore(event);
      event.before.archive.freeze.history.closeout = {
        outcome: 'pending',
        entry: null,
      };
    } else if (outcome === 'pending') {
      setActiveFreezeBefore(event);
    }
    closeoutTarget.closeout = {
      outcome,
      entry: outcome === 'closed' ? validCloseout : null,
    };
    if (outcome === 'preserved-for-review') {
      event.before.archive.freeze.review.required = capturedValue(false);
      event.before.archive.freeze.review.reason = { status: 'null' };
      await assert.doesNotReject(() => new MemberAuditEvent(event).validate());
    } else if (outcome === 'closed') {
      await assert.doesNotReject(() => new MemberAuditEvent(event).validate());
    } else {
      await assert.doesNotReject(() => new MemberAuditEvent(event).validate());
    }
  }

  const changedExpiry = validEvent('member.archived');
  changedExpiry.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: { ...validCloseout, newExpiryDate: '2027-02-01' },
  };
  await assertInvalidEvent(changedExpiry, /expiry|newExpiryDate/i);

  const invalidDays = validEvent('member.archived');
  invalidDays.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: { ...validCloseout, daysExtended: 1 },
  };
  await assertInvalidEvent(invalidDays, /daysExtended|zero/i);

  const mismatchCases = [
    ['frozen timestamp', { frozenAt: new Date('2026-11-02T08:00:00.000Z') }],
    ['frozen date key', { frozenDateKey: '2026-11-02' }],
    ['original expiry', { previousExpiryDate: '2027-02-01', newExpiryDate: '2027-02-01' }],
    ['freeze reason', { reason: 'Different reason' }],
    ['frozen actor', { frozenBy: { id: 'other', name: 'Other', role: 'receptionist' } }],
  ];
  for (const [, overrides] of mismatchCases) {
    const mismatched = validEvent('member.archived');
    setActiveFreezeBefore(mismatched);
    mismatched.before.archive.freeze.history.closeout = {
      outcome: 'pending',
      entry: null,
    };
    mismatched.after.archive.freeze.state = {
      status: 'absent',
      source: 'missing',
      fields: null,
    };
    mismatched.after.archive.freeze.history.closeout = {
      outcome: 'closed',
      entry: { ...validCloseout, ...overrides },
    };
    await assertInvalidEvent(mismatched, /does not correspond|Closeout|active freeze/i);
  }

  for (const legacy of [
    capturedValue(false),
    { status: 'null' },
    { status: 'missing' },
  ]) {
    const closedLegacy = validEvent('member.archived');
    setActiveFreezeBefore(closedLegacy);
    closedLegacy.before.archive.freeze.history.closeout = {
      outcome: 'pending',
      entry: null,
    };
    closedLegacy.after.archive.freeze.state = {
      status: 'absent',
      source: 'missing',
      fields: null,
    };
    closedLegacy.after.archive.freeze.legacyIsFrozen = legacy;
    closedLegacy.after.archive.freeze.history.closeout = {
      outcome: 'closed',
      entry: validCloseout,
    };
    await assert.doesNotReject(() => new MemberAuditEvent(closedLegacy).validate());
  }

  for (const legacy of [
    capturedValue(true),
    { status: 'invalid' },
  ]) {
    const closedLegacy = validEvent('member.archived');
    setActiveFreezeBefore(closedLegacy);
    closedLegacy.before.archive.freeze.history.closeout = {
      outcome: 'pending',
      entry: null,
    };
    closedLegacy.after.archive.freeze.state = {
      status: 'absent',
      source: 'missing',
      fields: null,
    };
    closedLegacy.after.archive.freeze.legacyIsFrozen = legacy;
    closedLegacy.after.archive.freeze.history.closeout = {
      outcome: 'closed',
      entry: validCloseout,
    };
    await assertInvalidEvent(closedLegacy, /legacy freeze|legacy absence/i);
  }

  const mismatchedUnfrozenDate = validEvent('member.archived');
  setActiveFreezeBefore(mismatchedUnfrozenDate);
  mismatchedUnfrozenDate.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  mismatchedUnfrozenDate.after.archive.freeze.state = {
    status: 'absent',
    source: 'missing',
    fields: null,
  };
  mismatchedUnfrozenDate.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: { ...validCloseout, unfrozenDateKey: '2026-12-13' },
  };
  await assertInvalidEvent(mismatchedUnfrozenDate, /does not correspond|unfrozenDateKey/i);

  const mismatchedUnfrozenActor = validEvent('member.archived');
  setActiveFreezeBefore(mismatchedUnfrozenActor);
  mismatchedUnfrozenActor.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  mismatchedUnfrozenActor.after.archive.freeze.state = {
    status: 'absent',
    source: 'missing',
    fields: null,
  };
  mismatchedUnfrozenActor.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: {
      ...validCloseout,
      unfrozenBy: { id: 'other', name: 'Other', role: 'receptionist' },
    },
  };
  await assertInvalidEvent(mismatchedUnfrozenActor, /does not correspond|unfrozenBy/i);

  const mismatchedUnfrozenAt = validEvent('member.archived');
  setActiveFreezeBefore(mismatchedUnfrozenAt);
  mismatchedUnfrozenAt.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  mismatchedUnfrozenAt.after.archive.freeze.state = {
    status: 'absent',
    source: 'missing',
    fields: null,
  };
  mismatchedUnfrozenAt.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: {
      ...validCloseout,
      unfrozenAt: new Date('2026-12-13T08:00:00.000Z'),
    },
  };
  await assertInvalidEvent(mismatchedUnfrozenAt, /does not correspond|unfrozenAt/i);

  const incoherentAfterState = validEvent('member.archived');
  setActiveFreezeBefore(incoherentAfterState);
  incoherentAfterState.before.archive.freeze.history.closeout = {
    outcome: 'pending',
    entry: null,
  };
  incoherentAfterState.after.archive.freeze.state = {
    status: 'absent',
    source: 'object',
    fields: null,
  };
  incoherentAfterState.after.archive.freeze.history.closeout = {
    outcome: 'closed',
    entry: validCloseout,
  };
  await assertInvalidEvent(incoherentAfterState, /persisted freeze state absent|source|null/i);

  const preservedBefore = validEvent('member.archived');
  preservedBefore.before.archive.freeze.history.status = 'present-malformed';
  preservedBefore.before.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  preservedBefore.before.archive.freeze.review.required = capturedValue(false);
  preservedBefore.before.archive.freeze.review.reason = { status: 'missing' };
  await assert.doesNotReject(() => new MemberAuditEvent(preservedBefore).validate());

  const exactTransition = archiveTransition();
  const preservedAfter = validEvent('member.archived');
  preservedAfter.after.archive.freeze.history.status = 'present-malformed';
  preservedAfter.after.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  preservedAfter.after.archive.freeze.review.required = capturedValue(true);
  preservedAfter.after.archive.freeze.review.reason = capturedValue('Freeze history requires review.');
  await assert.doesNotReject(() => new MemberAuditEvent(preservedAfter).validate());

  const falseAfterReview = validEvent('member.archived');
  falseAfterReview.after.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  falseAfterReview.after.archive.freeze.review.required = capturedValue(false);
  await assertInvalidEvent(falseAfterReview, /preserved-for-review|review true/i);

  const missingAfterReview = validEvent('member.archived');
  missingAfterReview.after.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  missingAfterReview.after.archive.freeze.review.required = { status: 'missing' };
  await assertInvalidEvent(missingAfterReview, /preserved-for-review|review true/i);

  for (const reasonCapture of [
    capturedValue('Freeze history requires review.'),
    { status: 'null' },
    { status: 'missing' },
    { status: 'invalid' },
  ]) {
    const reasonEvent = validEvent('member.archived');
    reasonEvent.after.archive.freeze.history.status = 'present-malformed';
    reasonEvent.after.archive.freeze.history.closeout = {
      outcome: 'preserved-for-review',
      entry: null,
    };
    reasonEvent.after.archive.freeze.review.required = capturedValue(true);
    reasonEvent.after.archive.freeze.review.reason = reasonCapture;
    await assert.doesNotReject(() => new MemberAuditEvent(reasonEvent).validate());
  }

  const malformedHistoryTransition = validEvent('member.archived');
  malformedHistoryTransition.before.archive.freeze.history.status = 'present-malformed';
  malformedHistoryTransition.before.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  malformedHistoryTransition.before.archive.freeze.review.required = capturedValue(false);
  malformedHistoryTransition.before.archive.freeze.review.reason = { status: 'null' };
  malformedHistoryTransition.after.archive.freeze.history.status = 'present-malformed';
  malformedHistoryTransition.after.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  malformedHistoryTransition.after.archive.freeze.review.required = capturedValue(true);
  malformedHistoryTransition.after.archive.freeze.review.reason =
    capturedValue('Freeze history requires review.');
  await assert.doesNotReject(() => new MemberAuditEvent(malformedHistoryTransition).validate());
  void exactTransition;
});

test('cross-validates not-required, unavailable, preserved-review, and archive status outcomes', async () => {
  const activeBefore = validEvent('member.archived');
  activeBefore.before.archive.freeze.state = {
    status: 'valid',
    source: 'object',
    fields: {
      frozenAt: capturedValue(new Date('2026-11-01T08:00:00.000Z')),
      frozenDateKey: capturedValue('2026-11-01'),
      originalExpiryDate: capturedValue('2027-01-01'),
      reason: capturedValue('Travel'),
      frozenBy: capturedValue(archiveActor()),
      unknownFieldsPresent: false,
    },
  };
  activeBefore.before.archive.freeze.history.closeout = {
    outcome: 'not-required',
    entry: null,
  };
  await assertInvalidEvent(activeBefore, /not-required|active freeze/i);

  const malformedPreserved = validEvent('member.archived');
  malformedPreserved.before.archive.freeze.state = {
    status: 'malformed',
    source: 'object',
    fields: {
      frozenAt: { status: 'invalid' },
      frozenDateKey: { status: 'missing' },
      originalExpiryDate: { status: 'missing' },
      reason: { status: 'missing' },
      frozenBy: { status: 'missing' },
      unknownFieldsPresent: true,
    },
  };
  malformedPreserved.before.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  malformedPreserved.before.archive.freeze.review.required = capturedValue(false);
  malformedPreserved.before.archive.freeze.review.reason = { status: 'null' };
  await assert.doesNotReject(() => new MemberAuditEvent(malformedPreserved).validate());

  const validPreservedBefore = validEvent('member.archived');
  validPreservedBefore.before.archive.freeze.state = {
    status: 'valid',
    source: 'object',
    fields: {
      frozenAt: capturedValue(new Date('2026-11-01T08:00:00.000Z')),
      frozenDateKey: capturedValue('2026-11-01'),
      originalExpiryDate: capturedValue('2027-01-01'),
      reason: capturedValue('Travel'),
      frozenBy: capturedValue(archiveActor()),
      unknownFieldsPresent: false,
    },
  };
  validPreservedBefore.before.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  await assertInvalidEvent(validPreservedBefore, /preserved-for-review|malformed|unavailable/i);

  const noFreezePreserved = validEvent('member.archived');
  noFreezePreserved.before.archive.freeze.history.closeout = {
    outcome: 'preserved-for-review',
    entry: null,
  };
  await assertInvalidEvent(noFreezePreserved, /preserved-for-review|malformed|unavailable/i);

  const unavailableEvent = validEvent('member.archived');
  unavailableEvent.before.archive.freeze.state = {
    status: 'unavailable',
    source: 'unavailable',
    fields: null,
  };
  unavailableEvent.before.archive.freeze.history.status = 'unavailable';
  unavailableEvent.before.archive.freeze.history.source = 'unavailable';
  unavailableEvent.before.archive.freeze.history.entryCount = { status: 'missing' };
  unavailableEvent.before.archive.freeze.history.closeout = {
    outcome: 'unavailable',
    entry: null,
  };
  await assert.doesNotReject(() => new MemberAuditEvent(unavailableEvent).validate());

  const unavailableKnownValid = validEvent('member.archived');
  unavailableKnownValid.before.archive.freeze.history.closeout = {
    outcome: 'unavailable',
    entry: null,
  };
  await assertInvalidEvent(unavailableKnownValid, /unavailable requires|genuinely unavailable/i);

  const beforeArchived = validEvent('member.archived');
  beforeArchived.before.archive.status = 'archived';
  await assertInvalidEvent(beforeArchived, /Before archive status|active or inconsistent/i);

  const afterStatusWrong = validEvent('member.archived');
  afterStatusWrong.after.archive.status = 'active';
  await assertInvalidEvent(afterStatusWrong, /after archive|archived status/i);
});

test('rejects archive fields on non-archive actions and unknown archive nested fields', async () => {
  for (const action of ['member.registered', 'member.contact_updated', 'member.renewed', 'member.restored']) {
    const event = validEvent(action);
    if (action === 'member.registered') {
      event.after.archive = noFreezeArchiveSnapshot({ isArchived: false });
    } else if (action === 'member.contact_updated') {
      event.after.archive = noFreezeArchiveSnapshot({ isArchived: false });
    } else {
      event.after.archive = noFreezeArchiveSnapshot({ isArchived: false });
    }
    await assertInvalidEvent(event, /strictmodeerror|archive|membership-only|registration/i);
  }

  const unknownFreezeField = validEvent('member.archived');
  unknownFreezeField.after.archive.freeze.extra = true;
  await assertInvalidEvent(unknownFreezeField, /strictmodeerror|strict mode/i);

  const unknownTransitionField = validEvent('member.frozen');
  unknownTransitionField.after.freeze.unexpected = true;
  await assertInvalidEvent(unknownTransitionField, /strictmodeerror|strict mode/i);

  const unknownFieldsObject = validEvent('member.archived');
  unknownFieldsObject.after.archive.freeze.state.fields = {
    frozenAt: { status: 'missing' },
    frozenDateKey: { status: 'missing' },
    originalExpiryDate: { status: 'missing' },
    reason: { status: 'missing' },
    frozenBy: { status: 'missing' },
    unknownFieldsPresent: true,
    legacyIsFrozen: capturedValue(true),
  };
  unknownFieldsObject.after.archive.freeze.state.source = 'object';
  await assertInvalidEvent(unknownFieldsObject, /legacyIsFrozen|strictmodeerror|strict mode/i);

  const unknownHistoryField = validEvent('member.archived');
  unknownHistoryField.after.archive.freeze.history.extra = true;
  await assertInvalidEvent(unknownHistoryField, /strictmodeerror|strict mode/i);
});

test('generates occurredAt, rejects supplied timestamps, and validates real Dates', async () => {
  const start = new Date();
  const saved = await MemberAuditEvent.create(validEvent());
  const end = new Date();
  const persisted = await MemberAuditEvent.findById(saved._id).lean();
  assert.ok(persisted.occurredAt instanceof Date);
  assert.ok(persisted.occurredAt >= start && persisted.occurredAt <= end);

  for (const occurredAt of [
    new Date('2000-01-01T00:00:00.000Z'),
    '2000-01-01T00:00:00.000Z',
    new Date(Number.NaN),
  ]) {
    await assertInvalidEvent(
      validEvent('member.contact_updated', { occurredAt }),
      /occurredAt|Date/i,
    );
  }

  const forgedDate = Object.create(Date.prototype);
  forgedDate.getTime = () => Date.parse('2026-06-01T10:00:00.000Z');
  await assertInvalidEvent(
    validEvent('member.contact_updated', { occurredAt: forgedDate }),
    /occurredAt|Date/i,
  );
});

test('archive and freeze nested fields remain unchanged under append-only mutation attempts', async () => {
  const created = await MemberAuditEvent.create(validEvent('member.archived'));
  const id = created._id;
  const original = await MemberAuditEvent.findById(id).lean();

  await assert.rejects(
    async () => MemberAuditEvent.updateOne(
      { _id: id },
      { $set: { 'after.archive.freeze.review.required': { status: 'value', value: true } } },
      { middleware: false },
    ),
    /append-only/i,
  );
  const current = await MemberAuditEvent.findById(id).lean();
  assert.equal(JSON.stringify(current), JSON.stringify(original));

  await assert.rejects(
    async () => MemberAuditEvent.findOneAndUpdate(
      { _id: id },
      { $set: { 'after.archive.transition.reason': 'Changed' } },
      { middleware: false },
    ),
    /append-only/i,
  );
  const afterTransitionAttempt = await MemberAuditEvent.findById(id).lean();
  assert.equal(JSON.stringify(afterTransitionAttempt), JSON.stringify(original));

  const mutable = await MemberAuditEvent.findById(id);
  mutable.after.archive.freeze.review.required = capturedValue(true);
  await assert.rejects(
    mutable.save({ middleware: false }),
    /append-only/i,
  );
  const afterSaveAttempt = await MemberAuditEvent.findById(id).lean();
  assert.equal(JSON.stringify(afterSaveAttempt), JSON.stringify(original));
});

test('blocks update, replacement, bulk, save, insertOne, and delete APIs without changing records', async () => {
  const created = await MemberAuditEvent.create(validEvent());
  const id = created._id;
  const original = await MemberAuditEvent.findById(id).lean();
  const attempt = async (operation, pattern = /append-only/i) => {
    await assert.rejects(async () => operation(), pattern);
    await assertStoredUnchanged(id, original);
  };

  await attempt(() => MemberAuditEvent.updateOne(
    { _id: id },
    { $set: { reason: 'Changed' } },
    { middleware: false },
  ));
  await attempt(() => MemberAuditEvent.updateMany(
    { _id: id },
    { $unset: { after: 1 } },
    { middleware: false },
  ));
  await attempt(() => MemberAuditEvent.findOneAndUpdate(
    { _id: id },
    { $set: { action: 'member.restored' } },
    { middleware: false },
  ));
  await attempt(() => MemberAuditEvent.replaceOne(
    { _id: id },
    validEvent('member.archived', { _id: id }),
    { middleware: false },
  ));
  await attempt(() => MemberAuditEvent.findOneAndReplace(
    { _id: id },
    validEvent('member.archived', { _id: id }),
    { middleware: false },
  ));
  await attempt(() => MemberAuditEvent.bulkWrite([{
    updateOne: {
      filter: { _id: id },
      update: { $set: { reason: 'Changed' } },
    },
  }], { middleware: false }));

  const mutable = await MemberAuditEvent.findById(id);
  mutable.after.contact.fullName = 'Changed';
  await attempt(() => mutable.save({ middleware: false }));
  await attempt(() => MemberAuditEvent.insertOne(
    mutable,
    { middleware: false, validateBeforeSave: false, overwriteImmutable: true },
  ), /insertOne is disabled/i);

  await attempt(() => MemberAuditEvent.deleteOne({ _id: id }, { middleware: false }));
  await attempt(() => MemberAuditEvent.deleteMany({ _id: id }, { middleware: false }));
  await attempt(() => MemberAuditEvent.findOneAndDelete({ _id: id }, { middleware: false }));
  await attempt(() => MemberAuditEvent.findByIdAndDelete(id, { middleware: false }));
  await attempt(() => mutable.deleteOne(), /append-only/i);
});

test('validates insertMany and prevents bypassing creation validation', async () => {
  const incomplete = validEvent();
  delete incomplete.after;
  await assert.rejects(MemberAuditEvent.insertMany([incomplete]), /after|required/i);
  assert.equal(await MemberAuditEvent.countDocuments(), 0);

  await assert.rejects(
    MemberAuditEvent.insertMany([validEvent()], { middleware: false }),
    /requires validation/i,
  );
  await assert.rejects(
    MemberAuditEvent.insertMany([validEvent()], { lean: true }),
    /requires validation/i,
  );
  assert.equal(await MemberAuditEvent.countDocuments(), 0);

  const inserted = await MemberAuditEvent.insertMany([validEvent()]);
  assert.equal(inserted.length, 1);
  assert.ok(inserted[0].occurredAt instanceof Date);
  assert.equal(await MemberAuditEvent.countDocuments(), 1);
});

test('defines all indexes, enforces the unique partial idempotency index, and permits absent refs', async () => {
  const expected = [
    ['member_audit_by_member_time', { member: 1, occurredAt: -1 }, undefined],
    ['member_audit_by_actor_time', { actorStaffId: 1, occurredAt: -1 }, undefined],
    ['member_audit_by_creation', { occurredAt: 1 }, undefined],
    [
      'uniq_member_audit_idempotency_record',
      { idempotencyRecordId: 1 },
      { idempotencyRecordId: { $type: 'objectId' } },
    ],
  ];

  const declared = MemberAuditEvent.schema.indexes();
  for (const [name, keys, partialFilterExpression] of expected) {
    const found = declared.find(([, options]) => options.name === name);
    assert.ok(found, `missing schema index ${name}`);
    assert.deepEqual(found[0], keys);
    if (name === 'uniq_member_audit_idempotency_record') {
      assert.equal(found[1].unique, true);
      assert.deepEqual(found[1].partialFilterExpression, partialFilterExpression);
    }
  }

  const actual = await MemberAuditEvent.collection.indexes();
  for (const [name, keys, partialFilterExpression] of expected) {
    const found = actual.find((index) => index.name === name);
    assert.ok(found, `missing database index ${name}`);
    assert.deepEqual(found.key, keys);
    if (name === 'uniq_member_audit_idempotency_record') {
      assert.equal(found.unique, true);
      assert.deepEqual(found.partialFilterExpression, partialFilterExpression);
    }
  }

  const idempotencyRecordId = new mongoose.Types.ObjectId();
  await MemberAuditEvent.create(validEvent('member.renewed', { idempotencyRecordId }));
  await assert.rejects(
    MemberAuditEvent.create(validEvent('member.renewed', { idempotencyRecordId })),
    (error) => error?.code === 11000,
  );

  await MemberAuditEvent.create(validEvent('member.contact_updated'));
  await MemberAuditEvent.create(validEvent('member.contact_updated'));
  assert.equal(await MemberAuditEvent.countDocuments(), 3);
});

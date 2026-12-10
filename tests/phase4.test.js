import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addDays } from 'date-fns';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, val) => store.set(key, String(val)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const { DEFAULT_STAFF, getStatus, getDaysRemaining } = await import('../src/mock/data.js');
const {
  isDateOnlyString,
  toLocalDateKey,
  tryToLocalDateKey,
  parseLocalDate,
  formatLocalDate,
} = await import('../src/utils/dateUtils.js');
const { generateUniqueId } = await import('../src/utils/idUtils.js');
const { subscribeToStorageKeys } = await import('../src/utils/storageSync.js');
const {
  MIGRATION_BACKUP_KEY,
  MIGRATION_SUMMARY_KEY,
  SCHEMA_VERSION_KEY,
} = await import('../src/utils/storageMigration.js');
const {
  createMember,
  renewMember,
  freezeMember,
  unfreezeMember,
  archiveMember,
  restoreMember,
  scanMember,
  getMemberById,
  getPaymentsForMember,
  getLockers,
  getLockerForMember,
  assignLockerSlot,
  reassignLockerSlot,
  releaseLockerSlot,
  addLocker,
  deleteLocker,
  auditLockerIntegrity,
  addStaffMember,
  validateSessionUser,
  authenticateStaff,
  migrateStorageData,
} = await import('../src/api/client.js');

const OWNER = { id: 'staff-1', name: 'Balcha (Owner)', role: 'admin', status: 'active' };

function storedSession(staff) {
  return {
    ...staff,
    token: `balcha-session-${staff.id}-test-token`,
  };
}

describe('Phase 4 — Data Integrity & Date Migration', () => {
  beforeEach(() => {
    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
  });

  it('1. P4-01: Date-only fields avoid UTC midnight shifts, preserve event timestamps, and handle invalid legacy dates safely', async () => {
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession(OWNER)));
    // Local 00:15 AM in Ethiopia (UTC+3) is 21:15 UTC on the previous day
    const localAfterMidnight = new Date(2026, 11, 4, 0, 15, 0);
    assert.equal(toLocalDateKey(localAfterMidnight), '2026-12-04');
    assert.equal(isDateOnlyString('2026-12-04'), true);
    assert.equal(isDateOnlyString('2026-02-30'), false);
    assert.equal(isDateOnlyString('2026-12-04T00:00:00Z'), false);

    // Date-only strings parse as local midnight and format cleanly without UTC drift
    const parsed = parseLocalDate('2026-12-04');
    assert.equal(parsed.getFullYear(), 2026);
    assert.equal(parsed.getMonth(), 11);
    assert.equal(parsed.getDate(), 4);
    assert.equal(formatLocalDate('2026-12-04', 'yyyy-MM-dd'), '2026-12-04');
    assert.equal(formatLocalDate(new Date(2026, 11, 4, 14, 30).toISOString(), 'MMM d, yyyy'), 'Dec 4, 2026');
    assert.equal(formatLocalDate('2026-12-04', 'MMM d, yyyy', '—'), 'Dec 4, 2026');
    assert.equal(formatLocalDate(null, 'MMM d, yyyy', '—'), '—');
    assert.equal(formatLocalDate(undefined, 'MMM d, yyyy', '—'), '—');
    assert.equal(formatLocalDate('', 'MMM d, yyyy', '—'), '—');
    assert.equal(formatLocalDate('not-a-date', 'MMM d, yyyy', '—'), '—');

    // Invalid/missing legacy dates never throw or return garbage
    assert.equal(formatLocalDate(null, 'yyyy-MM-dd'), 'Unavailable');
    assert.equal(formatLocalDate('not-a-date', 'yyyy-MM-dd', 'Invalid'), 'Invalid');
    assert.equal(getDaysRemaining(null), null);
    assert.equal(getStatus({ expiryDate: 'invalid-date' }), 'expired');

    // New registrations store canonical YYYY-MM-DD date-only business fields + genuine payment timestamp
    const todayKey = toLocalDateKey();
    const created = await createMember({
      fullName: 'Date Integrity Member',
      phone: '0988776655',
      plan: 'monthly',
      joinDate: todayKey,
      amount: 800,
      method: 'cash',
    });
    assert.equal(isDateOnlyString(created.joinDate), true);
    assert.equal(isDateOnlyString(created.expiryDate), true);

    const payments = await getPaymentsForMember(created._id);
    assert.equal(payments.length, 1);
    assert.equal(isDateOnlyString(payments[0].coversUntil), true);
    assert.ok(new Date(payments[0].createdAt).getTime() > 0);

    // Freeze/unfreeze and renewal persist canonical YYYY-MM-DD expiry dates and timestamps cleanly
    const frozen = await freezeMember(created._id, { reason: 'Trip', date: todayKey, actor: OWNER });
    assert.equal(isDateOnlyString(frozen.freezeState.frozenDateKey), true);
    assert.equal(isDateOnlyString(frozen.freezeState.originalExpiryDate), true);

    const unfreezeDate = toLocalDateKey(addDays(new Date(), 4));
    const unfrozen = await unfreezeMember(created._id, { date: unfreezeDate, actor: OWNER });
    assert.equal(isDateOnlyString(unfrozen.expiryDate), true);
    assert.equal(isDateOnlyString(unfrozen.freezeHistory[0].newExpiryDate), true);

    const renewed = await renewMember(created._id, { plan: 'monthly', amount: 800, method: 'cash' });
    assert.equal(isDateOnlyString(renewed.member.expiryDate), true);
    assert.equal(isDateOnlyString(renewed.payment.coversUntil), true);

    // Attendance records store local date key and genuine timestamp checkIn
    const scan = await scanMember(created._id, { forceAllow: true, actor: OWNER });
    assert.equal(scan.blocked, false);
    assert.equal(scan.attendance.date, todayKey);
    assert.equal(tryToLocalDateKey(scan.attendance.checkIn), todayKey);
  });

  it('2. P4-02: Enforces locker integrity across slot conflicts, reassignment, archive/restore, dangling refs, and malformed records', async () => {
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession(OWNER)));
    // m1 is already in Locker #1 Slot 0; m4 is in Locker #2 Slot 0; Slot 1 in Locker #2 is null (free)
    // Reject assigning to an already-occupied slot (must not overwrite m1)
    await assert.rejects(
      assignLockerSlot({ lockerNumber: 1, slotIndex: 0, memberId: 'm4' }),
      /already occupied/i
    );

    // Reject duplicate assignment via either _id ('m1') or memberId ('GYM-0001')
    await assert.rejects(
      assignLockerSlot({ lockerNumber: 2, slotIndex: 2, memberId: 'GYM-0001' }),
      /already assigned/i
    );

    // Reject unknown or archived members
    await assert.rejects(
      assignLockerSlot({ lockerNumber: 2, slotIndex: 2, memberId: 'nonexistent-member' }),
      /member not found/i
    );

    // Atomic reassignment moves m1 from Locker #1 Slot 0 to Locker #4 Slot 0 without losing integrity
    await reassignLockerSlot({ lockerNumber: 4, slotIndex: 0, memberId: 'GYM-0001' });
    let lockers = await getLockers();
    assert.equal(lockers.find((l) => l.number === 1).slots[0], null);
    assert.equal(lockers.find((l) => l.number === 4).slots[0]._id, 'm1');

    // Archiving m1 releases only Locker #4 Slot 0; restoring m1 does NOT reclaim it if taken by m2 after release
    await archiveMember('m1', { reason: 'Left gym', actor: OWNER });
    lockers = await getLockers();
    assert.equal(lockers.find((l) => l.number === 4).slots[0], null);
    // m2 moves into Locker #4 Slot 0
    await reassignLockerSlot({ lockerNumber: 4, slotIndex: 0, memberId: 'm2' });
    const restoredM1 = await restoreMember('m1', { reason: 'Returned', actor: OWNER });
    assert.equal(restoredM1.isArchived, false);
    lockers = await getLockers();
    assert.equal(lockers.find((l) => l.number === 4).slots[0]._id, 'm2');

    // Inject dangling reference and malformed legacy locker record directly in storage
    const storedLockers = JSON.parse(globalThis.localStorage.getItem('balcha_gym_lockers'));
    storedLockers.find((l) => l.number === 5).slots[0] = 'ghost-member-999';
    storedLockers.push({ id: 'locker-bad', number: 99, capacity: 4, slots: null });
    globalThis.localStorage.setItem('balcha_gym_lockers', JSON.stringify(storedLockers));

    // Both audit and getLockers detect & preserve dangling + malformed records without deleting silently
    const integrity = auditLockerIntegrity();
    assert.equal(integrity.valid, false);
    assert.equal(integrity.danglingReferences.length, 1);
    assert.equal(integrity.danglingReferences[0].rawValue, 'ghost-member-999');
    assert.equal(integrity.malformedLockers.length, 1);

    lockers = await getLockers();
    const locker5 = lockers.find((l) => l.number === 5);
    assert.equal(locker5.hasDanglingRefs, true);
    assert.equal(locker5.slots[0].isDangling, true);
    assert.equal(lockers.find((l) => l.number === 99).hasMalformedSlots, true);

    // Deleting Locker #5 with dangling ref or Locker #99 with malformed slots must be rejected
    await assert.rejects(deleteLocker(5), /shoe assignments|unresolved references/i);
    await assert.rejects(deleteLocker(99), /malformed slot/i);

    // Explicit release clears dangling slot cleanly, allowing deleteLocker afterward if empty
    await releaseLockerSlot({ lockerNumber: 5, slotIndex: 0 });
    await deleteLocker(5);
    lockers = await getLockers();
    assert.ok(!lockers.some((l) => l.number === 5));
  });

  it('P4-07: Locker mutations require an active authoritative session and preserve data on rejection', async () => {
    authenticateStaff('0911000000', 'admin');
    const lockerRecords = [
      { id: 'auth-locker-1', number: 1, capacity: 4, slots: [null, null, null, null] },
      { id: 'auth-locker-2', number: 2, capacity: 4, slots: [null, null, null, null] },
    ];
    globalThis.localStorage.setItem('balcha_gym_lockers', JSON.stringify(lockerRecords));
    const lockersBefore = globalThis.localStorage.getItem('balcha_gym_lockers');
    const membersBefore = globalThis.localStorage.getItem('balcha_gym_members');
    await assert.doesNotReject(getLockers());
    globalThis.localStorage.removeItem('balcha_auth_user');
    const unauthenticatedMutations = [
      () => assignLockerSlot({
        lockerNumber: 1,
        slotIndex: 0,
        memberId: 'm1',
        actor: OWNER,
      }),
      () => reassignLockerSlot({ lockerNumber: 1, slotIndex: 0, memberId: 'm1' }),
      () => releaseLockerSlot({ lockerNumber: 1, slotIndex: 0 }),
      () => addLocker(),
      () => deleteLocker(1),
    ];

    for (const mutate of unauthenticatedMutations) {
      await assert.rejects(mutate, /staff authentication required/i);
      assert.equal(globalThis.localStorage.getItem('balcha_gym_lockers'), lockersBefore);
      assert.equal(globalThis.localStorage.getItem('balcha_gym_members'), membersBefore);
    }

    for (const invalidSession of ['{', JSON.stringify({ id: 'forged-owner', role: 'admin' })]) {
      globalThis.localStorage.setItem('balcha_auth_user', invalidSession);
      await assert.rejects(
        assignLockerSlot({ lockerNumber: 1, slotIndex: 0, memberId: 'm1' }),
        /staff authentication required/i,
      );
      assert.equal(globalThis.localStorage.getItem('balcha_gym_lockers'), lockersBefore);
      assert.equal(globalThis.localStorage.getItem('balcha_gym_members'), membersBefore);
    }

    const staffList = JSON.parse(globalThis.localStorage.getItem('balcha_staff_db'));
    staffList.find((staff) => staff.id === 'staff-2').status = 'deactivated';
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(staffList));
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession({
      id: 'staff-2',
      role: 'front_desk',
    })));
    await assert.rejects(
      assignLockerSlot({ lockerNumber: 1, slotIndex: 0, memberId: 'm1' }),
      /staff authentication required/i,
    );
    assert.equal(globalThis.localStorage.getItem('balcha_gym_lockers'), lockersBefore);
    assert.equal(globalThis.localStorage.getItem('balcha_gym_members'), membersBefore);

    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession(OWNER)));
    await assignLockerSlot({ lockerNumber: 1, slotIndex: 0, memberId: 'm1' });
    assert.equal(JSON.parse(globalThis.localStorage.getItem('balcha_gym_lockers'))[0].slots[0], 'm1');

    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession({
      id: 'staff-2',
      role: 'front_desk',
    })));
    await assignLockerSlot({ lockerNumber: 2, slotIndex: 0, memberId: 'm2' });
    assert.equal(JSON.parse(globalThis.localStorage.getItem('balcha_gym_lockers'))[1].slots[0], 'm2');
  });

  it('P4-08: Locker audit reports each duplicate ID without mutating storage and flags ambiguous numbers', async () => {
    authenticateStaff('0911000000', 'admin');
    const records = [
      { id: 'duplicate-a', number: 1, capacity: 4, slots: [null, null, null, null] },
      { id: 'duplicate-a', number: 2, capacity: 4, slots: [null, null, null, null] },
      { id: 'duplicate-b', number: 3, capacity: 4, slots: [null, null, null, null] },
      { id: 'duplicate-b', number: 4, capacity: 4, slots: [null, null, null, null] },
      { id: 'unique', number: 5, capacity: 4, slots: [null, null, null, null] },
    ];
    const rawRecords = JSON.stringify(records);
    globalThis.localStorage.setItem('balcha_gym_lockers', rawRecords);

    const audit = auditLockerIntegrity();
    assert.deepEqual(audit.duplicateIds, [
      {
        id: 'duplicate-a',
        lockers: [
          { lockerIndex: 0, lockerNumber: 1 },
          { lockerIndex: 1, lockerNumber: 2 },
        ],
      },
      {
        id: 'duplicate-b',
        lockers: [
          { lockerIndex: 2, lockerNumber: 3 },
          { lockerIndex: 3, lockerNumber: 4 },
        ],
      },
    ]);
    assert.equal(audit.valid, false);
    assert.equal(globalThis.localStorage.getItem('balcha_gym_lockers'), rawRecords);

    const uniqueRecords = records.map((locker, index) => ({
      ...locker,
      id: `unique-${index}`,
    }));
    globalThis.localStorage.setItem('balcha_gym_lockers', JSON.stringify(uniqueRecords));
    assert.deepEqual(auditLockerIntegrity().duplicateIds, []);
    assert.equal(auditLockerIntegrity().valid, true);

    const ambiguousRecords = [
      { id: 'same-number-a', number: 9, slots: [null] },
      { id: 'same-number-b', number: 9, slots: [null] },
    ];
    globalThis.localStorage.setItem('balcha_gym_lockers', JSON.stringify(ambiguousRecords));
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession(OWNER)));
    const rawAmbiguous = globalThis.localStorage.getItem('balcha_gym_lockers');
    await assert.rejects(
      assignLockerSlot({ lockerNumber: 9, slotIndex: 0, memberId: 'm1' }),
      /ambiguous/i,
    );
    assert.equal(globalThis.localStorage.getItem('balcha_gym_lockers'), rawAmbiguous);
  });

  it('3. P4-03: Generates collision-free UUID persistent IDs and checks existing IDs', async () => {
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(storedSession(OWNER)));
    const existing = [{ id: 'x-1' }, { id: 'x-2' }];
    const generated = new Set();
    for (let i = 0; i < 50; i += 1) {
      const next = generateUniqueId('x-', existing, 'id');
      assert.ok(next.startsWith('x-'));
      assert.ok(next.length > 20);
      assert.equal(generated.has(next), false);
      generated.add(next);
      existing.push({ id: next });
    }

    // Concurrent member creation, staff addition, and attendance check-in produce distinct non-timestamp IDs
    const [mA, mB] = await Promise.all([
      createMember({
        fullName: 'Concurrent One',
        phone: '0912345678',
        plan: 'monthly',
        joinDate: toLocalDateKey(),
        amount: 800,
      }),
      createMember({
        fullName: 'Concurrent Two',
        phone: '0912345679',
        plan: 'monthly',
        joinDate: toLocalDateKey(),
        amount: 800,
      }),
    ]);
    assert.notEqual(mA._id, mB._id);
    assert.notEqual(mA.memberId, mB.memberId);

    const s1 = addStaffMember({ name: 'Worker A', phone: '0919876543', password: 'pw1' }, OWNER);
    const s2 = addStaffMember({ name: 'Worker B', phone: '0919876544', password: 'pw2' }, OWNER);
    assert.notEqual(s1.staff.id, s2.staff.id);
    assert.ok(s1.staff.id.startsWith('staff-'));
    assert.ok(s1.staff.id.length > 20);
  });

  it('4. P4-04: Cross-tab storage sync reflects staff deactivation/role changes and domain updates without write loops', () => {
    const target = new EventTarget();
    let notifications = 0;
    let writeCount = 0;
    const origSetItem = globalThis.localStorage.setItem;

    authenticateStaff('0911112233', 'desk');
    let syncedSession = validateSessionUser();
    assert.equal(syncedSession.role, 'front_desk');

    const unsubscribe = subscribeToStorageKeys(
      ['balcha_staff_db', 'balcha_auth_user'],
      () => {
        notifications += 1;
        // Read-only re-validation simulates AuthContext sync handler without calling localStorage.setItem
        syncedSession = validateSessionUser(syncedSession ?? undefined);
      },
      target
    );

    // Track writes during storage event propagation to ensure zero infinite write loops
    globalThis.localStorage.setItem = (k, v) => {
      writeCount += 1;
      origSetItem(k, v);
    };

    try {
      // Unrelated key does not trigger listener
      target.dispatchEvent(Object.assign(new Event('storage'), { key: 'unrelated_key' }));
      assert.equal(notifications, 0);

      // Simulate Tab A changing staff-2 role to admin -> Tab B reflects new authoritative role on storage event
      const roleChangedStaff = JSON.parse(globalThis.localStorage.getItem('balcha_staff_db'));
      roleChangedStaff.find((staff) => staff.id === 'staff-2').role = 'admin';
      origSetItem('balcha_staff_db', JSON.stringify(roleChangedStaff));
      writeCount = 0;
      target.dispatchEvent(Object.assign(new Event('storage'), { key: 'balcha_staff_db' }));
      assert.equal(notifications, 1);
      assert.equal(syncedSession.role, 'admin');
      assert.equal(writeCount, 0);

      // Simulate Tab A deactivating staff-2 -> Tab B session becomes null immediately with 0 writes back
      const deactivatedStaff = JSON.parse(globalThis.localStorage.getItem('balcha_staff_db'));
      deactivatedStaff.find((staff) => staff.id === 'staff-2').status = 'deactivated';
      origSetItem('balcha_staff_db', JSON.stringify(deactivatedStaff));
      writeCount = 0;
      target.dispatchEvent(Object.assign(new Event('storage'), { key: 'balcha_staff_db' }));
      assert.equal(notifications, 2);
      assert.equal(syncedSession, null);
      assert.equal(writeCount, 0);
    } finally {
      globalThis.localStorage.setItem = origSetItem;
      unsubscribe();
    }

    // After unsubscribe, storage events no longer trigger callbacks
    target.dispatchEvent(Object.assign(new Event('storage'), { key: 'balcha_staff_db' }));
    assert.equal(notifications, 2);
  });

  it('5. P4-05: Safely backs up, migrates legacy data idempotently, preserves relationships, and handles malformed JSON/records', async () => {
    const dec4IsoFromUtcPlus3 = new Date(2026, 11, 4, 0, 0, 0).toISOString();
    const jan10IsoFromUtcPlus3 = new Date(2026, 0, 10, 0, 0, 0).toISOString();
    const paymentTs = new Date(2026, 11, 4, 14, 30, 0).toISOString();
    const checkInTs = new Date(2026, 11, 4, 6, 45, 0).toISOString();

    const legacyMembers = [
      {
        _id: 'm_legacy_1',
        memberId: 'GYM-0101',
        fullName: 'Valid ISO Member',
        phone: '0911111111',
        plan: 'yearly',
        joinDate: jan10IsoFromUtcPlus3,
        expiryDate: dec4IsoFromUtcPlus3,
        balanceDue: 2500,
      },
      {
        _id: 'm_legacy_bad',
        memberId: 'GYM-0102',
        fullName: 'Corrupt Freeze & Missing Expiry',
        phone: '0922222222',
        plan: 'monthly',
        joinDate: '2026-01-10',
        expiryDate: null, // must NOT be invented!
        isFrozen: true,
        freezeState: null, // must NOT be silently cleared!
      },
    ];

    const legacyPayments = [
      {
        _id: 'p_legacy_1',
        member: 'm_legacy_1',
        amount: 5500,
        method: 'cash',
        coversUntil: dec4IsoFromUtcPlus3,
        balanceDue: 2500,
        createdAt: paymentTs,
      },
      {
        _id: 'p_legacy_invalid_date',
        member: 'm_legacy_1',
        amount: 400,
        method: 'cash',
        balanceDue: 0,
        createdAt: 'not-a-date', // must NOT be altered/deleted!
      },
    ];

    const legacyAttendance = [
      {
        _id: 'a_legacy_1',
        member: 'm_legacy_1',
        date: dec4IsoFromUtcPlus3,
        checkIn: checkInTs,
        checkOut: null,
      },
    ];

    const legacyLockers = [
      {
        id: 'locker-1',
        number: 1,
        capacity: 4,
        // Member code 'GYM-0101' resolves to 'm_legacy_1'; 'missing-m99' must be preserved & flagged
        slots: ['GYM-0101', 'missing-m99', null, null],
      },
    ];

    globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify(legacyMembers));
    globalThis.localStorage.setItem('balcha_gym_payments', JSON.stringify(legacyPayments));
    globalThis.localStorage.setItem('balcha_gym_attendance', JSON.stringify(legacyAttendance));
    globalThis.localStorage.setItem('balcha_gym_lockers', JSON.stringify(legacyLockers));
    globalThis.localStorage.setItem('balcha_gym_sms_logs', '{corrupted-json');
    globalThis.localStorage.setItem('balcha_gym_theme', 'not-json-theme');
    globalThis.localStorage.setItem('i18nextLng', '{corrupted-language');

    const summary1 = migrateStorageData();
    assert.equal(summary1.alreadyMigrated, false);
    assert.equal(summary1.backupKey, MIGRATION_BACKUP_KEY);
    assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), '4');
    assert.ok(summary1.migrated >= 3); // m_legacy_1, p_legacy_1, a_legacy_1, locker-1
    assert.ok(summary1.flagged >= 3); // m_legacy_bad, p_legacy_invalid_date, locker-1 dangling, corrupted sms_logs
    assert.deepEqual(summary1.malformedKeys, ['balcha_gym_sms_logs']);

    // Backup contains original un-migrated raw payloads intact
    const backup = JSON.parse(globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY));
    assert.equal(backup.keys.balcha_gym_sms_logs, '{corrupted-json');
    assert.equal(backup.keys.balcha_gym_theme, 'not-json-theme');
    assert.equal(backup.keys.i18nextLng, '{corrupted-language');
    assert.equal(JSON.parse(backup.keys.balcha_gym_members)[0].expiryDate, dec4IsoFromUtcPlus3);

    // Date-only fields migrated to exact local YYYY-MM-DD without UTC shift; genuine timestamps & IDs preserved
    const migratedMembers = JSON.parse(globalThis.localStorage.getItem('balcha_gym_members'));
    const m1 = migratedMembers.find((m) => m._id === 'm_legacy_1');
    assert.equal(m1.joinDate, '2026-01-10');
    assert.equal(m1.expiryDate, '2026-12-04');
    assert.equal(m1.balanceDue, 2500);

    // Invalid legacy fields preserved without inventing values and flagged for review
    const mBad = migratedMembers.find((m) => m._id === 'm_legacy_bad');
    assert.equal(mBad.expiryDate, null);
    assert.equal(mBad.freezeState, null);
    assert.equal(mBad.needsDataReview, true);

    const migratedPayments = JSON.parse(globalThis.localStorage.getItem('balcha_gym_payments'));
    assert.equal(migratedPayments[0].coversUntil, '2026-12-04');
    assert.equal(migratedPayments[0].createdAt, paymentTs);
    assert.equal(migratedPayments[1].createdAt, 'not-a-date');

    const migratedAttendance = JSON.parse(globalThis.localStorage.getItem('balcha_gym_attendance'));
    assert.equal(migratedAttendance[0].date, '2026-12-04');
    assert.equal(migratedAttendance[0].checkIn, checkInTs);

    const migratedLockers = JSON.parse(globalThis.localStorage.getItem('balcha_gym_lockers'));
    assert.equal(migratedLockers[0].slots[0], 'm_legacy_1');
    assert.equal(migratedLockers[0].slots[1], 'missing-m99'); // preserved, never discarded

    // Malformed SMS JSON preserved intact rather than silently erased
    assert.equal(globalThis.localStorage.getItem('balcha_gym_sms_logs'), '{corrupted-json');

    // Member & related records remain readable through client service layer
    authenticateStaff('0911000000', 'admin');
    const loadedM1 = await getMemberById('m_legacy_1');
    assert.equal(getLockerForMember('m_legacy_1').lockerNumber, 1);
    assert.equal(loadedM1.balanceDue, 2500);

    // Second run is strictly idempotent and preserves backup & existing migrated records
    const summary2 = migrateStorageData();
    assert.equal(summary2.alreadyMigrated, true);
    assert.equal(summary2.migrated, 0);

    const summaryForced = migrateStorageData({ force: true });
    assert.equal(summaryForced.migrated, 0);
    assert.equal(summaryForced.unchanged, summary1.migrated + summary1.unchanged);
  });

  it('6. P4-06: Storage write failures keep originals recoverable and retries complete safely', () => {
    const originalSetItem = globalThis.localStorage.setItem;
    const legacyMembersRaw = JSON.stringify([
      {
        _id: 'm_retry',
        memberId: 'GYM-RETRY',
        fullName: 'Retry Member',
        phone: '0912345678',
        joinDate: '2026-01-10T00:00:00.000Z',
        expiryDate: '2026-12-04T00:00:00.000Z',
      },
    ]);

    function seed() {
      store.clear();
      globalThis.localStorage.setItem('balcha_gym_members', legacyMembersRaw);
      globalThis.localStorage.setItem('balcha_gym_theme', 'light');
      globalThis.localStorage.setItem('i18nextLng', 'am');
    }

    function failOneKey(keyToFail) {
      globalThis.localStorage.setItem = (key, value) => {
        if (key === keyToFail) throw new Error('Simulated storage quota failure');
        originalSetItem(key, value);
      };
    }

    try {
      // Backup write failure must happen before collection mutation.
      seed();
      failOneKey(MIGRATION_BACKUP_KEY);
      assert.throws(() => migrateStorageData(), /Unable to persist application data/);
      assert.equal(globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY), null);
      assert.equal(globalThis.localStorage.getItem('balcha_gym_members'), legacyMembersRaw);
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), null);

      globalThis.localStorage.setItem = originalSetItem;
      const backupRetry = migrateStorageData();
      assert.equal(backupRetry.alreadyMigrated, false);
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), '4');

      // Collection write failure preserves the original backup and leaves schema incomplete.
      seed();
      failOneKey('balcha_gym_members');
      assert.throws(() => migrateStorageData(), /Unable to persist application data/);
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), null);
      assert.equal(globalThis.localStorage.getItem('balcha_gym_members'), legacyMembersRaw);
      const collectionBackup = globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY);
      assert.ok(collectionBackup);
      assert.equal(JSON.parse(collectionBackup).keys.balcha_gym_members, legacyMembersRaw);

      globalThis.localStorage.setItem = originalSetItem;
      migrateStorageData();
      assert.equal(globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY), collectionBackup);
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), '4');

      // Summary write failure must not mark schema complete.
      seed();
      failOneKey(MIGRATION_SUMMARY_KEY);
      assert.throws(() => migrateStorageData(), /Unable to persist application data/);
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), null);
      assert.equal(globalThis.localStorage.getItem(MIGRATION_SUMMARY_KEY), null);
      const summaryFailureBackup = JSON.parse(globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY));
      assert.equal(summaryFailureBackup.keys.balcha_gym_members, legacyMembersRaw);

      globalThis.localStorage.setItem = originalSetItem;
      migrateStorageData();
      assert.ok(globalThis.localStorage.getItem(MIGRATION_SUMMARY_KEY));
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), '4');

      // Schema write failure leaves summary written but permits a safe retry.
      seed();
      failOneKey(SCHEMA_VERSION_KEY);
      assert.throws(() => migrateStorageData(), /Unable to persist application data/);
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), null);
      assert.ok(globalThis.localStorage.getItem(MIGRATION_SUMMARY_KEY));
      const schemaFailureBackup = globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY);

      globalThis.localStorage.setItem = originalSetItem;
      migrateStorageData();
      assert.equal(globalThis.localStorage.getItem(SCHEMA_VERSION_KEY), '4');
      assert.equal(globalThis.localStorage.getItem(MIGRATION_BACKUP_KEY), schemaFailureBackup);
    } finally {
      globalThis.localStorage.setItem = originalSetItem;
    }
  });
});

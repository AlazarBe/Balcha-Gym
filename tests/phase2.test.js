import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, differenceInCalendarDays, subDays } from 'date-fns';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, val) => store.set(key, String(val)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const { toLocalDateKey, toLocalStartOfDay } = await import('../src/utils/dateUtils.js');
const {
  createMember,
  updateMember,
  freezeMember,
  unfreezeMember,
  recoverMalformedFreeze,
  archiveMember,
  restoreMember,
  renewMember,
  scanMember,
  checkOutAttendance,
  getMemberById,
  getMembers,
  getDashboardSummary,
  getAttendanceForMember,
  getPaymentsForMember,
  getFinancialSummary,
  getLockers,
  assignLockerSlot,
  getPendingSmsMembers,
  isGymOpenNow,
} = await import('../src/api/client.js');

const OWNER = { id: 'staff-1', name: 'Balcha (Owner)', role: 'admin', status: 'active' };
const RECEPTIONIST = { id: 'staff-2', name: 'Selam Tesfaye', role: 'front_desk', status: 'active' };
const DEACTIVATED = { id: 'staff-9', name: 'Fired User', role: 'front_desk', status: 'deactivated' };

function setSessionUser(actor) {
  if (actor) {
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify({
      ...actor,
      token: `balcha-session-${actor.id}-test-token`,
    }));
  } else {
    globalThis.localStorage.removeItem('balcha_auth_user');
  }
}

function seedPersistedMember(member) {
  globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify([member]));
  globalThis.localStorage.setItem('balcha_gym_payments', '[]');
  globalThis.localStorage.setItem('balcha_gym_lockers', '[]');
}

function readPersistedMember(memberId) {
  return JSON.parse(globalThis.localStorage.getItem('balcha_gym_members'))
    .find((member) => member._id === memberId);
}

describe('Phase 2 — Membership Lifecycle & Attendance Integrity', () => {
  beforeEach(() => {
    store.clear();
    globalThis.localStorage.setItem(
      'balcha_staff_db',
      JSON.stringify([OWNER, RECEPTIONIST, DEACTIVATED])
    );
    setSessionUser(OWNER);
  });

  it('1. Freeze & unfreeze preserves original expiry while frozen and extends by exact frozen duration', async () => {
    const m1Before = await getMemberById('m1');
    const originalExpiryKey = toLocalDateKey(m1Before.expiryDate);

    const freezeDate = toLocalDateKey();
    const unfreezeDate = toLocalDateKey(addDays(new Date(), 7));

    setSessionUser(RECEPTIONIST);
    const frozen = await freezeMember('m1', {
      reason: 'Business travel',
      date: freezeDate,
      actor: RECEPTIONIST,
    });
    assert.equal(frozen.status, 'frozen');
    assert.equal(frozen.isFrozen, true);
    assert.equal(frozen.freezeState.reason, 'Business travel');
    assert.equal(frozen.freezeState.frozenDateKey, freezeDate);
    assert.equal(frozen.freezeState.frozenBy.name, RECEPTIONIST.name);
    assert.equal(toLocalDateKey(frozen.expiryDate), originalExpiryKey);

    // Frozen members must not receive expiry SMS alerts
    const pendingSms = await getPendingSmsMembers();
    assert.ok(!pendingSms.some((m) => m._id === 'm1'));

    setSessionUser(OWNER);
    const unfrozen = await unfreezeMember('m1', {
      date: unfreezeDate,
      actor: OWNER,
    });
    assert.equal(unfrozen.isFrozen, false);
    assert.equal(unfrozen.freezeState, null);
    assert.equal(unfrozen.status, 'active');
    assert.equal(
      differenceInCalendarDays(toLocalStartOfDay(unfrozen.expiryDate), toLocalStartOfDay(originalExpiryKey)),
      7
    );
    assert.equal(unfrozen.freezeHistory.length, 1);
    assert.equal(unfrozen.freezeHistory[0].daysExtended, 7);
    assert.equal(unfrozen.freezeHistory[0].frozenBy.name, RECEPTIONIST.name);
    assert.equal(unfrozen.freezeHistory[0].unfrozenBy.name, OWNER.name);
  });

  it('2. Multiple separate freeze periods extend accurately without double-counting', async () => {
    const m1Before = await getMemberById('m1');
    const baseExpiry = toLocalStartOfDay(m1Before.expiryDate);

    // Freeze #1: 5 days
    const f1Start = toLocalDateKey();
    const f1End = toLocalDateKey(addDays(new Date(), 5));
    await freezeMember('m1', { reason: 'Freeze 1', date: f1Start, actor: RECEPTIONIST });
    const afterF1 = await unfreezeMember('m1', { date: f1End, actor: RECEPTIONIST });
    assert.equal(differenceInCalendarDays(toLocalStartOfDay(afterF1.expiryDate), baseExpiry), 5);

    // Freeze #2: 4 days (total should be +9, NOT +5+5+4)
    const f2Start = toLocalDateKey(addDays(new Date(), 10));
    const f2End = toLocalDateKey(addDays(new Date(), 14));
    await freezeMember('m1', { reason: 'Freeze 2', date: f2Start, actor: OWNER });
    const afterF2 = await unfreezeMember('m1', { date: f2End, actor: OWNER });

    assert.equal(differenceInCalendarDays(toLocalStartOfDay(afterF2.expiryDate), baseExpiry), 9);
    assert.equal(afterF2.freezeHistory.length, 2);
  });

  it('3. Prevents duplicate freeze/unfreeze, invalid dates, freezing expired members, and renewing while frozen', async () => {
    // Cannot unfreeze when not frozen
    await assert.rejects(
      unfreezeMember('m1', { actor: OWNER }),
      /not currently frozen/i
    );

    // Cannot freeze expired member m4
    await assert.rejects(
      freezeMember('m4', { reason: 'Test', actor: OWNER }),
      /expired/i
    );

    // Freeze m1
    const todayKey = toLocalDateKey();
    await freezeMember('m1', { reason: 'Medical', date: todayKey, actor: RECEPTIONIST });

    // Duplicate freeze rejected
    await assert.rejects(
      freezeMember('m1', { reason: 'Second freeze', date: todayKey, actor: OWNER }),
      /already frozen/i
    );

    // Unfreeze date earlier than freeze date rejected
    await assert.rejects(
      unfreezeMember('m1', { date: toLocalDateKey(subDays(new Date(), 1)), actor: OWNER }),
      /earlier than the freeze date/i
    );

    // Renewal blocked while frozen
    await assert.rejects(
      renewMember('m1', { plan: 'monthly', amount: 800, method: 'cash' }),
      /frozen/i
    );

    // Unfreeze once succeeds, second unfreeze fails (no double extension!)
    await unfreezeMember('m1', { date: toLocalDateKey(addDays(new Date(), 3)), actor: OWNER });
    await assert.rejects(
      unfreezeMember('m1', { date: toLocalDateKey(addDays(new Date(), 6)), actor: OWNER }),
      /not currently frozen/i
    );
  });

  it('4. Soft-archive releases occupied lockers, preserves debt/payments/attendance, and restore preserves exact expiry', async () => {
    setSessionUser(OWNER);
    // m5 is in Locker #2, has balanceDue 3000 (p2), and attendance a3
    const m5Before = await getMemberById('m5');
    const originalExpiryKey = toLocalDateKey(m5Before.expiryDate);

    const archRes = await archiveMember('m5', {
      reason: 'Relocated to another city',
      actor: OWNER,
    });
    assert.equal(archRes.member.status, 'archived');
    assert.equal(archRes.member.isArchived, true);
    assert.equal(archRes.releasedLockers.length, 1);
    assert.equal(archRes.releasedLockers[0].lockerNumber, 2);

    // Locker slot is now released
    const lockers = await getLockers();
    const locker2 = lockers.find((l) => l.number === 2);
    assert.ok(!locker2.slots.some((s) => s && s._id === 'm5'));

    // Cannot assign archived member to a locker
    await assert.rejects(
      assignLockerSlot({ lockerNumber: 2, slotIndex: 1, memberId: 'm5' }),
      /archived/i
    );

    // Excluded from normal directory, included in archivedOnly view
    const activeList = await getMembers();
    assert.ok(!activeList.some((m) => m._id === 'm5'));
    const archivedList = await getMembers({ archivedOnly: true });
    assert.ok(archivedList.some((m) => m._id === 'm5'));

    // Dashboard summary excludes m5 from active total and counts archived=1
    const dash = await getDashboardSummary();
    assert.equal(dash.archived, 1);
    assert.equal(dash.total, 6);

    // Archived receivables separated from active receivables; payment/attendance history preserved
    const fin = await getFinancialSummary();
    assert.equal(fin.archivedBalanceDue, 3000);
    assert.equal(fin.activeBalanceDue, 0);
    assert.equal((await getPaymentsForMember('m5')).length, 1);
    assert.equal((await getAttendanceForMember('m5')).length, 1);

    // Duplicate archive rejected
    await assert.rejects(
      archiveMember('m5', { reason: 'Again', actor: OWNER }),
      /already archived/i
    );

    // Restore preserves exact expiry date
    const restored = await restoreMember('m5', {
      reason: 'Member returned',
      actor: OWNER,
    });
    assert.equal(restored.isArchived, false);
    assert.equal(toLocalDateKey(restored.expiryDate), originalExpiryKey);
    assert.equal(restored.archiveHistory.length, 2);

    // Duplicate restore rejected
    await assert.rejects(
      restoreMember('m5', { reason: 'Again', actor: OWNER }),
      /not archived/i
    );
  });

  it('5. Restoring an expired archived member keeps it expired and blocks check-in until renewed', async () => {
    setSessionUser(OWNER);
    // m4 is expired; archive then restore
    await archiveMember('m4', { reason: 'Long inactivity', actor: OWNER });
    const restored = await restoreMember('m4', { reason: 'Returned to gym', actor: OWNER });
    assert.equal(restored.status, 'expired');

    const scanAfterRestore = await scanMember('GYM-0004', { forceAllow: true, actor: OWNER });
    assert.equal(scanAfterRestore.blocked, true);
    assert.equal(scanAfterRestore.blockCode, 'expired');
    assert.equal(scanAfterRestore.attendance, null);
  });

  it('6. Denies check-in for expired, frozen, and archived members with zero attendance records created', async () => {
    setSessionUser(OWNER);
    // Expired (m4)
    const expAttBefore = (await getAttendanceForMember('m4')).length;
    const expScan = await scanMember('GYM-0004', { forceAllow: true, actor: OWNER });
    assert.equal(expScan.blocked, true);
    assert.equal(expScan.blockCode, 'expired');
    assert.equal(expScan.attendance, null);
    assert.equal((await getAttendanceForMember('m4')).length, expAttBefore);

    // Frozen (m6)
    await freezeMember('m6', { reason: 'Injury', actor: RECEPTIONIST });
    const frzAttBefore = (await getAttendanceForMember('m6')).length;
    const frzScan = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(frzScan.blocked, true);
    assert.equal(frzScan.blockCode, 'frozen');
    assert.equal(frzScan.attendance, null);
    assert.equal((await getAttendanceForMember('m6')).length, frzAttBefore);

    // Archived (m7)
    await archiveMember('m7', { reason: 'Cancelled', actor: OWNER });
    const archAttBefore = (await getAttendanceForMember('m7')).length;
    const archScan = await scanMember('GYM-0007', { forceAllow: true, actor: OWNER });
    assert.equal(archScan.blocked, true);
    assert.equal(archScan.blockCode, 'archived');
    assert.equal(archScan.attendance, null);
    assert.equal((await getAttendanceForMember('m7')).length, archAttBefore);
  });

  it('7. Prevents duplicate active check-ins and invalid or duplicate check-outs while preserving historical records', async () => {
    setSessionUser(OWNER);
    // m6 active -> first scan creates 1 attendance row; second scan sets duplicateScan & duplicateActiveCheckIn
    const s1 = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(s1.blocked, false);
    assert.equal(s1.duplicateScan, false);
    assert.equal(s1.duplicateActiveCheckIn, false);

    const s2 = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(s2.blocked, false);
    assert.equal(s2.duplicateScan, true);
    assert.equal(s2.duplicateActiveCheckIn, true);
    assert.equal((await getAttendanceForMember('m6')).length, 1);

    // Checkout succeeds once, duplicate checkout fails
    const co1 = await checkOutAttendance(s1.attendance._id, undefined, RECEPTIONIST);
    assert.ok(co1.checkOut);
    await assert.rejects(
      checkOutAttendance(s1.attendance._id, undefined, RECEPTIONIST),
      /already been checked out/i
    );

    // Historical attendance integrity
    const pastDate = toLocalDateKey(subDays(new Date(), 3));
    const histAtt = JSON.parse(globalThis.localStorage.getItem('balcha_gym_attendance'));
    histAtt.push({
      _id: 'a_hist_1',
      member: 'm1',
      date: pastDate,
      checkIn: new Date(toLocalStartOfDay(pastDate).setHours(7, 0, 0)),
      checkOut: null,
    });
    globalThis.localStorage.setItem('balcha_gym_attendance', JSON.stringify(histAtt));

    // Historical checkout without explicit time rejected (no silent today-stamp corruption)
    await assert.rejects(
      checkOutAttendance('a_hist_1', undefined, OWNER),
      /explicit check-out time/i
    );

    // Earlier than check-in rejected
    await assert.rejects(
      checkOutAttendance('a_hist_1', '06:30', OWNER),
      /earlier than check-in/i
    );

    // Valid historical checkout on visit date succeeds and preserves visit date
    const histDone = await checkOutAttendance('a_hist_1', '08:15', OWNER);
    assert.equal(toLocalDateKey(histDone.checkOut), pastDate);
  });

  it('8. Enforces Owner vs Receptionist permissions and handles malformed legacy fields safely', async () => {
    // Receptionist can edit contact info and freeze/unfreeze
    setSessionUser(RECEPTIONIST);
    const edited = await updateMember(
      'm1',
      { fullName: 'Abel Tesfaye Updated', phone: '+251911111199', emergencyContact: 'Sister' },
      RECEPTIONIST
    );
    assert.equal(edited.fullName, 'Abel Tesfaye Updated');
    assert.equal(edited.phone, '0911111199');

    // Duplicate phone edit rejected
    await assert.rejects(
      updateMember('m1', { phone: '0922222222' }, RECEPTIONIST),
      /already registered/i
    );

    // Receptionist CANNOT archive or restore
    setSessionUser(RECEPTIONIST);
    await assert.rejects(
      archiveMember('m1', { reason: 'Unauthorized attempt', actor: RECEPTIONIST }),
      /owner authorization required/i
    );

    setSessionUser(OWNER);
    await archiveMember('m1', { reason: 'Owner archive', actor: OWNER });
    setSessionUser(RECEPTIONIST);
    await assert.rejects(
      restoreMember('m1', { reason: 'Unauthorized restore', actor: RECEPTIONIST }),
      /owner authorization required/i
    );

    // Deactivated or unauthenticated staff rejected
    setSessionUser(DEACTIVATED);
    await assert.rejects(
      freezeMember('m2', { reason: 'Deactivated test', actor: DEACTIVATED }),
      /authentication required/i
    );
    setSessionUser(null);
    await assert.rejects(
      updateMember('m2', { fullName: 'No Auth' }, null),
      /authentication required/i
    );

    // Malformed legacy member fields handled safely
    const members = JSON.parse(globalThis.localStorage.getItem('balcha_gym_members'));
    members.push({
      _id: 'm_malformed',
      memberId: 'GYM-0888',
      fullName: 'Legacy Malformed',
      phone: '0988999999',
      plan: 'monthly',
      joinDate: toLocalDateKey(subDays(new Date(), 10)),
      expiryDate: toLocalDateKey(addDays(new Date(), 20)),
      isFrozen: 'not-a-boolean',
      freezeHistory: 'corrupt-not-array',
      archiveHistory: null,
    });
    globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify(members));

    setSessionUser(OWNER);
    const loadedMalformed = await getMemberById('m_malformed');
    assert.equal(loadedMalformed.status, 'active');
    assert.deepEqual(loadedMalformed.freezeHistory, []);
    assert.deepEqual(loadedMalformed.archiveHistory, []);

    setSessionUser(OWNER);
    const created = await createMember({
      fullName: 'Fresh Member',
      phone: '0988777888',
      plan: 'monthly',
      joinDate: toLocalDateKey(),
      amount: 800,
      method: 'cash',
    });
    assert.equal(created.isFrozen, false);
    assert.equal(created.isArchived, false);
  });

  it('9. V-P2-01: Restricts operating-hours bypass to verified Owner and rejects spoofed/deactivated/unauthenticated callers', async () => {
    setSessionUser(null);
    // Unauthenticated rejected
    await assert.rejects(
      scanMember('GYM-0001', { forceAllow: true }),
      /authentication required/i
    );

    // Receptionist cannot enable bypass
    setSessionUser(RECEPTIONIST);
    await assert.rejects(
      scanMember('GYM-0001', { forceAllow: true, actor: RECEPTIONIST }),
      /owner authorization required/i
    );

    // Receptionist ID spoofing role: 'admin' must be rejected via staff DB validation
    await assert.rejects(
      scanMember('GYM-0001', {
        forceAllow: true,
        actor: { id: 'staff-2', name: 'Selam', role: 'admin', status: 'active' },
      }),
      /owner authorization required/i
    );

    // Nonexistent forged admin object rejected
    setSessionUser(null);
    await assert.rejects(
      scanMember('GYM-0001', {
        forceAllow: true,
        actor: { id: 'forged-99', name: 'Fake Owner', role: 'admin', status: 'active' },
      }),
      /authentication required/i
    );

    // Deactivated owner in staff DB rejected even if caller claims active
    globalThis.localStorage.setItem(
      'balcha_staff_db',
      JSON.stringify([{ ...OWNER, status: 'deactivated' }, RECEPTIONIST])
    );
    setSessionUser(OWNER);
    await assert.rejects(
      scanMember('GYM-0001', { forceAllow: true, actor: OWNER }),
      /authentication required/i
    );

    // Restore active staff DB -> Owner bypass succeeds; Receptionist without bypass obeys operating hours
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify([OWNER, RECEPTIONIST]));
    setSessionUser(OWNER);
    const ownerBypassScan = await scanMember('GYM-0001', { forceAllow: true, actor: OWNER });
    assert.equal(ownerBypassScan.blocked, false);
    assert.ok(ownerBypassScan.attendance);

    setSessionUser(RECEPTIONIST);
    const strictScan = await scanMember('GYM-0006', { forceAllow: false, actor: RECEPTIONIST });
    if (isGymOpenNow()) {
      assert.equal(strictScan.blocked, false);
      assert.ok(strictScan.attendance);
    } else {
      assert.equal(strictScan.blocked, true);
      assert.equal(strictScan.blockCode, 'gym_closed');
      assert.equal(strictScan.attendance, null);
    }
  });

  it('10. V-P2-02: Allows multiple same-day sessions after check-out while preventing duplicate open check-ins', async () => {
    setSessionUser(OWNER);
    // 1. First daily check-in (m6 has 0 initial visits today)
    const scan1 = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(scan1.blocked, false);
    assert.equal(scan1.duplicateScan, false);
    assert.equal(scan1.duplicateActiveCheckIn, false);
    assert.equal(scan1.attendance.checkedInBy.id, OWNER.id);
    const session1Id = scan1.attendance._id;

    // 2. Duplicate scan while checked in -> blocked from creating a second open row
    const dup1 = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(dup1.duplicateScan, true);
    assert.equal(dup1.duplicateActiveCheckIn, true);
    assert.equal(dup1.attendance._id, session1Id);
    assert.equal((await getAttendanceForMember('m6')).length, 1);

    // 3. Check-out session 1 (Receptionist allowed)
    const co1 = await checkOutAttendance(session1Id, undefined, RECEPTIONIST);
    assert.ok(co1.checkOut);

    // 4. Second check-in on the same day -> creates distinct session 2
    const scan2 = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(scan2.blocked, false);
    assert.equal(scan2.duplicateScan, false);
    assert.equal(scan2.duplicateActiveCheckIn, false);
    assert.notEqual(scan2.attendance._id, session1Id);
    assert.equal(scan2.attendance.checkedInBy.id, OWNER.id);

    // 5. Duplicate scan while session 2 is open -> returns session 2 without creating a 3rd row
    const dup2 = await scanMember('GYM-0006', { forceAllow: true, actor: OWNER });
    assert.equal(dup2.duplicateScan, true);
    assert.equal(dup2.duplicateActiveCheckIn, true);
    assert.equal(dup2.attendance._id, scan2.attendance._id);
    assert.equal((await getAttendanceForMember('m6')).length, 2);

    // 6. Second check-out
    const co2 = await checkOutAttendance(scan2.attendance._id, undefined, OWNER);
    assert.ok(co2.checkOut);

    // 7. Both completed attendance records preserved intact
    const allM6Visits = await getAttendanceForMember('m6');
    assert.equal(allM6Visits.length, 2);
    assert.ok(allM6Visits.every((v) => Boolean(v.checkIn) && Boolean(v.checkOut)));
    assert.ok(allM6Visits.every((v) => v.checkedInBy.id === OWNER.id));
  });

  it('11. V-P2-03: Recovers null, missing, and malformed freezeState safely without inventing dates or extensions', async () => {
    setSessionUser(OWNER);
    const m1Before = await getMemberById('m1');
    const origExpiryKey = toLocalDateKey(m1Before.expiryDate);

    // Seed three malformed legacy freeze cases: null, missing (undefined), invalid date inside freezeState
    const { mockMembers } = await import('../src/mock/data.js');
    const members = JSON.parse(JSON.stringify(mockMembers));
    members.find((m) => m._id === 'm1').isFrozen = true;
    members.find((m) => m._id === 'm1').freezeState = null;

    members.find((m) => m._id === 'm2').isFrozen = true;
    delete members.find((m) => m._id === 'm2').freezeState;

    members.find((m) => m._id === 'm6').isFrozen = true;
    members.find((m) => m._id === 'm6').freezeState = {
      isFrozen: true,
      frozenDateKey: 'bad-date',
      reason: 'Legacy freeze reason',
    };
    globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify(members));

    for (const id of ['m1', 'm2', 'm6']) {
      const m = await getMemberById(id);
      assert.equal(m.status, 'frozen');
      assert.equal(m.hasMalformedFreeze, true);

      // Standard unfreeze rejects malformed records instead of inventing math
      await assert.rejects(
        unfreezeMember(id, { actor: OWNER }),
        /malformed.*recovery is required/i
      );
    }

    // Receptionist, deactivated, and unauthenticated cannot perform recovery
    setSessionUser(RECEPTIONIST);
    await assert.rejects(
      recoverMalformedFreeze('m1', { note: 'Unauthorized', actor: RECEPTIONIST }),
      /owner authorization required/i
    );
    setSessionUser(null);
    await assert.rejects(
      recoverMalformedFreeze('m1', { note: 'Unauth', actor: null }),
      /authentication required/i
    );

    // Owner recovery clears frozen state without extending expiry and preserves legacy metadata
    setSessionUser(OWNER);
    const recoveredM1 = await recoverMalformedFreeze('m1', {
      note: 'Cleared null legacy freeze',
      actor: OWNER,
    });
    assert.equal(recoveredM1.isFrozen, false);
    assert.equal(recoveredM1.hasMalformedFreeze, false);
    assert.equal(recoveredM1.status, 'active');
    assert.equal(toLocalDateKey(recoveredM1.expiryDate), origExpiryKey);
    assert.equal(recoveredM1.needsFreezeHistoryReview, true);
    assert.equal(recoveredM1.freezeHistory[0].daysExtended, 0);
    assert.equal(recoveredM1.freezeHistory[0].frozenDateKey, null);
    assert.equal(recoveredM1.freezeHistory[0].requiresFreezeReview, true);

    const recoveredM6 = await recoverMalformedFreeze('m6', {
      note: 'Cleared malformed date freeze',
      actor: OWNER,
    });
    assert.equal(recoveredM6.isFrozen, false);
    assert.equal(recoveredM6.freezeHistory[0].reason, 'Legacy freeze reason');
    assert.deepEqual(recoveredM6.freezeHistory[0].preservedLegacyFreezeState, {
      isFrozen: true,
      frozenDateKey: 'bad-date',
      reason: 'Legacy freeze reason',
    });

    await recoverMalformedFreeze('m2', { note: 'Cleared missing freezeState', actor: OWNER });
    const m2After = await getMemberById('m2');
    assert.equal(m2After.isFrozen, false);
    assert.equal(m2After.needsFreezeHistoryReview, true);
  });

  it('V-P6.1: Archives malformed freeze metadata without inventing dates and preserves it through restore', async () => {
    const member = {
      _id: 'archive-missing-freeze-start',
      memberId: 'GYM-9001',
      fullName: 'Malformed Freeze Start',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2027-01-01',
      isFrozen: true,
      freezeState: {
        isFrozen: true,
        originalExpiryDate: '2027-01-01',
        reason: 'Legacy freeze with missing start date',
      },
      freezeHistory: [],
      needsFreezeHistoryReview: true,
      freezeHistoryReviewReason: 'Existing review note',
    };
    const originalFreezeState = structuredClone(member.freezeState);
    seedPersistedMember(member);

    await archiveMember(member._id, { reason: 'Archive malformed freeze', date: '2026-12-10' });
    const archived = readPersistedMember(member._id);
    assert.deepEqual(archived.freezeState, originalFreezeState);
    assert.equal(archived.isFrozen, true);
    assert.deepEqual(archived.freezeHistory, []);
    assert.equal(archived.expiryDate, member.expiryDate);
    assert.equal(archived.needsFreezeHistoryReview, true);
    assert.equal(archived.freezeHistoryReviewReason, 'Existing review note');

    await restoreMember(member._id, { reason: 'Restore malformed freeze', date: '2026-12-11' });
    const restored = readPersistedMember(member._id);
    assert.deepEqual(restored.freezeState, originalFreezeState);
    assert.equal(restored.isFrozen, true);
    assert.deepEqual(restored.freezeHistory, []);
    assert.equal(restored.expiryDate, member.expiryDate);
    assert.equal(restored.needsFreezeHistoryReview, true);
    assert.equal(restored.freezeHistoryReviewReason, 'Existing review note');
  });

  it('V-P6.1: Preserves invalid active freeze dates during archive', async () => {
    const member = {
      _id: 'archive-invalid-freeze-date',
      memberId: 'GYM-9002',
      fullName: 'Invalid Freeze Date',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2027-01-01',
      isFrozen: true,
      freezeState: {
        isFrozen: true,
        frozenAt: 'not-a-date',
        frozenDateKey: '2026-02-31',
        originalExpiryDate: '2027-01-01',
      },
      freezeHistory: [],
    };
    const originalFreezeState = structuredClone(member.freezeState);
    seedPersistedMember(member);

    await archiveMember(member._id, { reason: 'Archive invalid freeze', date: '2026-12-10' });
    const archived = readPersistedMember(member._id);
    assert.deepEqual(archived.freezeState, originalFreezeState);
    assert.equal(archived.isFrozen, true);
    assert.deepEqual(archived.freezeHistory, []);
    assert.equal(archived.needsFreezeHistoryReview, true);
    assert.ok(archived.freezeHistoryReviewReason);
  });

  it('V-P6.1: Preserves incomplete and invalid historical freeze records and flags review', async () => {
    const malformedHistory = [
      {
        id: 'legacy-missing-freeze-end',
        frozenDateKey: '2026-01-01',
        reason: 'Missing end date',
      },
      {
        id: 'legacy-invalid-freeze-period',
        frozenDateKey: 'not-a-date',
        unfrozenDateKey: '2026-02-01',
        reason: 'Invalid start date',
      },
    ];
    const member = {
      _id: 'archive-malformed-history-array',
      memberId: 'GYM-9003',
      fullName: 'Malformed History Array',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2027-01-01',
      isFrozen: true,
      freezeState: {
        isFrozen: true,
        frozenDateKey: '2026-12-01',
        originalExpiryDate: '2027-01-01',
      },
      freezeHistory: malformedHistory,
    };
    seedPersistedMember(member);

    await archiveMember(member._id, { reason: 'Archive malformed history', date: '2026-12-10' });
    const archived = readPersistedMember(member._id);
    assert.equal(archived.isFrozen, false);
    assert.equal(archived.freezeState, null);
    assert.equal(archived.freezeHistory[0].closedOnArchive, true);
    assert.deepEqual(archived.freezeHistory.slice(1), malformedHistory);
    assert.equal(archived.freezeHistory[1].unfrozenDateKey, undefined);
    assert.equal(archived.freezeHistory[1].unfrozenAt, undefined);
    assert.equal(archived.freezeHistory[2].frozenDateKey, 'not-a-date');
    assert.equal(archived.needsFreezeHistoryReview, true);
    assert.ok(archived.freezeHistoryReviewReason);

    await restoreMember(member._id, { reason: 'Restore malformed history', date: '2026-12-11' });
    const restored = readPersistedMember(member._id);
    assert.deepEqual(restored.freezeHistory.slice(1), malformedHistory);
    assert.equal(restored.freezeHistory[1].unfrozenDateKey, undefined);
    assert.equal(restored.freezeHistory[2].frozenDateKey, 'not-a-date');
    assert.equal(restored.needsFreezeHistoryReview, true);
    assert.ok(restored.freezeHistoryReviewReason);
  });

  it('V-P6.1: Preserves a non-array freeze history through archive and restore', async () => {
    const member = {
      _id: 'archive-non-array-freeze-history',
      memberId: 'GYM-9004',
      fullName: 'Non-array Freeze History',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2027-01-01',
      isFrozen: true,
      freezeState: {
        isFrozen: true,
        frozenDateKey: '2026-12-01',
        originalExpiryDate: '2027-01-01',
      },
      freezeHistory: 'legacy malformed history',
    };
    seedPersistedMember(member);

    await archiveMember(member._id, { reason: 'Archive legacy history', date: '2026-12-10' });
    const archived = readPersistedMember(member._id);
    assert.equal(archived.freezeHistory, member.freezeHistory);
    assert.deepEqual(archived.freezeState, member.freezeState);
    assert.equal(archived.isFrozen, true);
    assert.equal(archived.needsFreezeHistoryReview, true);

    await restoreMember(member._id, { reason: 'Restore legacy history', date: '2026-12-11' });
    const restored = readPersistedMember(member._id);
    assert.equal(restored.freezeHistory, member.freezeHistory);
    assert.deepEqual(restored.freezeState, member.freezeState);
    assert.equal(restored.isFrozen, true);
    assert.equal(restored.expiryDate, member.expiryDate);
    assert.equal(restored.needsFreezeHistoryReview, true);
  });

  it('V-P6.1: Keeps valid active freeze closure and ordinary archive behavior unchanged', async () => {
    const activeMember = {
      _id: 'archive-valid-freeze',
      memberId: 'GYM-9005',
      fullName: 'Valid Freeze',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2027-01-01',
      isFrozen: false,
      freezeState: null,
      freezeHistory: [],
    };
    seedPersistedMember(activeMember);
    await freezeMember(activeMember._id, {
      reason: 'Valid freeze',
      date: '2026-12-01',
      actor: OWNER,
    });

    await archiveMember(activeMember._id, { reason: 'Archive valid freeze', date: '2026-12-10' });
    const archivedFreeze = readPersistedMember(activeMember._id);
    assert.equal(archivedFreeze.isFrozen, false);
    assert.equal(archivedFreeze.freezeState, null);
    assert.equal(archivedFreeze.freezeHistory[0].closedOnArchive, true);
    assert.equal(archivedFreeze.freezeHistory[0].frozenDateKey, '2026-12-01');
    assert.equal(archivedFreeze.freezeHistory[0].unfrozenDateKey, '2026-12-10');
    assert.equal(archivedFreeze.freezeHistory[0].daysExtended, 0);
    assert.equal(archivedFreeze.expiryDate, activeMember.expiryDate);
    assert.notEqual(archivedFreeze.needsFreezeHistoryReview, true);

    const ordinaryMember = {
      _id: 'archive-no-freeze',
      memberId: 'GYM-9006',
      fullName: 'No Freeze History',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2027-01-01',
      isFrozen: false,
      freezeState: null,
      freezeHistory: [],
    };
    seedPersistedMember(ordinaryMember);
    await archiveMember(ordinaryMember._id, { reason: 'Ordinary archive', date: '2026-12-10' });
    const archivedOrdinary = readPersistedMember(ordinaryMember._id);
    assert.equal(archivedOrdinary.isArchived, true);
    assert.equal(archivedOrdinary.expiryDate, ordinaryMember.expiryDate);
    assert.deepEqual(archivedOrdinary.freezeHistory, []);
    assert.notEqual(archivedOrdinary.needsFreezeHistoryReview, true);
  });

  it('12. V-P2-04: Enforces active staff DB validation in scanMember and checkOutAttendance', async () => {
    setSessionUser(null);
    // 1. Unauthenticated rejected
    await assert.rejects(scanMember('GYM-0001', { actor: null }), /authentication required/i);
    await assert.rejects(checkOutAttendance('a2', undefined, null), /authentication required/i);

    // 2. Forged/nonexistent staff object rejected
    const forged = { id: 'fake-id', name: 'Spoof', role: 'admin', status: 'active' };
    await assert.rejects(scanMember('GYM-0001', { actor: forged }), /authentication required/i);
    await assert.rejects(checkOutAttendance('a2', undefined, forged), /authentication required/i);

    // 3. Deactivated staff in balcha_staff_db rejected even if actor payload claims active
    globalThis.localStorage.setItem(
      'balcha_staff_db',
      JSON.stringify([OWNER, { ...RECEPTIONIST, status: 'deactivated' }])
    );
    setSessionUser(RECEPTIONIST);
    const attendanceBeforeRejectedCheckIn = globalThis.localStorage.getItem('balcha_gym_attendance');
    await assert.rejects(
      scanMember('GYM-0001', { actor: RECEPTIONIST }),
      /authentication required/i
    );
    assert.equal(
      globalThis.localStorage.getItem('balcha_gym_attendance'),
      attendanceBeforeRejectedCheckIn
    );
    await assert.rejects(
      checkOutAttendance('a2', undefined, RECEPTIONIST),
      /authentication required/i
    );

    // 4. Active Receptionist & Owner succeed
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify([OWNER, RECEPTIONIST]));
    setSessionUser(RECEPTIONIST);
    const coRes = await checkOutAttendance('a2', '08:00', RECEPTIONIST);
    assert.ok(coRes.checkOut);
    setSessionUser(OWNER);
    const ownerCo = await checkOutAttendance('a3', '08:30', OWNER);
    assert.ok(ownerCo.checkOut);
  });

  it('13. Attributes new check-ins to the authenticated Owner or Receptionist and preserves history', async (t) => {
    t.mock.timers.enable({
      apis: ['Date'],
      now: new Date('2026-06-15T04:00:00.000Z'),
    });
    const ownerMember = {
      _id: 'phase2-owner-checkin',
      memberId: 'GYM-P2-OWNER',
      fullName: 'Synthetic Owner Check-in Member',
      phone: '0900000001',
      plan: 'monthly',
      expiryDate: '2026-06-20',
      balanceDue: 0,
      balanceVersion: 1,
      isFrozen: false,
      isArchived: false,
    };
    const receptionistMember = {
      ...ownerMember,
      _id: 'phase2-reception-checkin',
      memberId: 'GYM-P2-RECEPTION',
      fullName: 'Synthetic Reception Check-in Member',
    };
    const historicalRecord = {
      _id: 'a-phase2-historical',
      member: ownerMember._id,
      date: '2026-06-14',
      checkIn: '2026-06-14T04:00:00.000Z',
      checkOut: '2026-06-14T05:00:00.000Z',
    };

    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify([OWNER, RECEPTIONIST]));
    globalThis.localStorage.setItem(
      'balcha_gym_members',
      JSON.stringify([ownerMember, receptionistMember])
    );
    globalThis.localStorage.setItem('balcha_gym_payments', '[]');
    globalThis.localStorage.setItem('balcha_gym_attendance', JSON.stringify([historicalRecord]));

    setSessionUser(OWNER);
    const ownerScan = await scanMember(ownerMember.memberId, {
      forceAllow: true,
      actor: RECEPTIONIST,
    });
    assert.equal(ownerScan.attendance.checkedInBy.id, OWNER.id);
    assert.deepEqual(ownerScan.attendance.checkedInBy, {
      id: OWNER.id,
      name: OWNER.name,
      role: OWNER.role,
    });

    setSessionUser(RECEPTIONIST);
    const receptionistScan = await scanMember(receptionistMember.memberId, { actor: OWNER });
    assert.equal(receptionistScan.attendance.checkedInBy.id, RECEPTIONIST.id);
    assert.deepEqual(receptionistScan.attendance.checkedInBy, {
      id: RECEPTIONIST.id,
      name: RECEPTIONIST.name,
      role: RECEPTIONIST.role,
    });

    const storedAttendance = JSON.parse(
      globalThis.localStorage.getItem('balcha_gym_attendance')
    );
    assert.deepEqual(storedAttendance.find(({ _id }) => _id === historicalRecord._id), historicalRecord);
    assert.equal('checkedInBy' in storedAttendance.find(({ _id }) => _id === historicalRecord._id), false);
    assert.deepEqual(
      storedAttendance.filter(({ _id }) => _id !== historicalRecord._id)
        .map(({ checkedInBy }) => checkedInBy.id),
      [RECEPTIONIST.id, OWNER.id]
    );
  });

  it('14. Rejects a deactivated authenticated staff member without writing attendance', async () => {
    globalThis.localStorage.setItem(
      'balcha_staff_db',
      JSON.stringify([OWNER, { ...RECEPTIONIST, status: 'deactivated' }])
    );
    globalThis.localStorage.setItem('balcha_gym_attendance', '[]');
    globalThis.localStorage.setItem(
      'balcha_gym_members',
      JSON.stringify([{
        _id: 'phase2-disabled-checkin',
        memberId: 'GYM-P2-DISABLED',
        fullName: 'Synthetic Disabled Check-in Member',
        phone: '0900000002',
        plan: 'monthly',
        expiryDate: '2099-01-01',
        balanceDue: 0,
        balanceVersion: 1,
        isFrozen: false,
        isArchived: false,
      }])
    );
    setSessionUser(RECEPTIONIST);
    const before = globalThis.localStorage.getItem('balcha_gym_attendance');

    await assert.rejects(
      scanMember('GYM-P2-DISABLED', { actor: OWNER }),
      /authentication required/i
    );
    assert.equal(globalThis.localStorage.getItem('balcha_gym_attendance'), before);
  });
});

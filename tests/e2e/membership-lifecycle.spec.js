import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_NOW = '2026-06-15T04:00:00.000Z';
const TODAY = '2026-06-15';
const MEMBER_ID = 'e2e-lifecycle-target';
const MEMBER_CODE = 'GYM-9401';
const MEMBER_NAME = 'E2E Lifecycle Target';
const UNRELATED_ID = 'e2e-lifecycle-unrelated';
const UNRELATED_CODE = 'GYM-9402';
const UNRELATED_NAME = 'E2E Lifecycle Unrelated';
const OWNER = {
  identifier: '0900000001',
  password: 'e2e-only-owner',
  id: 'e2e-owner',
  name: 'E2E Artificial Owner',
  role: 'admin',
  status: 'active',
};
const RECEPTIONIST = {
  identifier: '0900000002',
  password: 'e2e-only-desk',
  id: 'e2e-reception',
  name: 'E2E Artificial Receptionist',
  role: 'front_desk',
  status: 'active',
};
const DATA_KEYS = [
  'balcha_gym_members',
  'balcha_gym_payments',
  'balcha_gym_attendance',
  'balcha_gym_lockers',
  'balcha_staff_db',
];

function makeMember({
  id = MEMBER_ID,
  code = MEMBER_CODE,
  name = MEMBER_NAME,
  expiryDate = '2026-07-15',
  isFrozen = false,
  freezeState = null,
  freezeHistory = [],
  isArchived = false,
  archivedAt = null,
  archiveDateKey = null,
  archiveReason = null,
  archivedBy = null,
  archiveHistory = [],
} = {}) {
  return {
    _id: id,
    memberId: code,
    fullName: name,
    phone: '0900000071',
    photoUrl: '',
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate,
    address: 'Synthetic test address',
    emergencyContact: '0900000072',
    balanceDue: 800,
    balanceVersion: 1,
    historicalUnpaidDebt: 250,
    historicalUnpaidDebts: [{ id: `${id}-debt`, amount: 250, date: '2026-01-01' }],
    isFrozen,
    freezeState,
    freezeHistory,
    isArchived,
    archivedAt,
    archiveDateKey,
    archiveReason,
    archivedBy,
    archiveHistory,
  };
}

function makeHistoricalFreeze(id = 'e2e-old-freeze') {
  return {
    id,
    frozenAt: '2026-01-01T00:00:00.000Z',
    frozenDateKey: '2026-01-01',
    frozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
    reason: 'Prior synthetic freeze',
    unfrozenAt: '2026-01-02T00:00:00.000Z',
    unfrozenDateKey: '2026-01-02',
    unfrozenBy: { id: RECEPTIONIST.id, name: RECEPTIONIST.name, role: RECEPTIONIST.role },
    daysExtended: 1,
    previousExpiryDate: '2026-01-31',
    newExpiryDate: '2026-02-01',
  };
}

function makePayment(memberId, id, amount = 800) {
  return {
    _id: id,
    member: memberId,
    amount,
    method: 'cash',
    coversUntil: '2026-07-15',
    isPartial: true,
    balanceDue: 800,
    isInstallment: false,
    priorUnpaidPreserved: 0,
    balanceTrackedOnMember: true,
    createdAt: '2026-05-01T10:00:00.000Z',
  };
}

function makeAttendance(memberId, id) {
  return {
    _id: id,
    member: memberId,
    date: '2026-06-14',
    checkIn: '2026-06-14T04:00:00.000Z',
    checkOut: '2026-06-14T05:00:00.000Z',
  };
}

async function login(page, staff = OWNER) {
  await page.clock.install({ time: new Date(CONTROLLED_NOW) });
  await page.clock.setFixedTime(new Date(CONTROLLED_NOW));
  await page.goto('/login');
  await page.getByPlaceholder('e.g. 0911000000').fill(staff.identifier);
  await page.locator('input[type="password"]').fill(staff.password);
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page.getByRole('button', { name: 'Log Out' })).toBeVisible();
}

async function seedLifecycleData(page, {
  target = makeMember(),
  unrelated = makeMember({
    id: UNRELATED_ID,
    code: UNRELATED_CODE,
    name: UNRELATED_NAME,
    expiryDate: '2026-08-20',
  }),
  payments = [makePayment(target._id, 'p-e2e-lifecycle-target'), makePayment(UNRELATED_ID, 'p-e2e-lifecycle-unrelated', 125)],
  attendance = [makeAttendance(target._id, 'a-e2e-lifecycle-target'), makeAttendance(UNRELATED_ID, 'a-e2e-lifecycle-unrelated')],
  lockers = [
    { id: 'e2e-lifecycle-locker-1', number: 1, capacity: 4, slots: [target._id, UNRELATED_ID, null, null] },
    { id: 'e2e-lifecycle-locker-2', number: 2, capacity: 4, slots: [null, null, null, null] },
  ],
} = {}) {
  await page.evaluate(({ memberRecords, paymentRecords, attendanceRecords, lockerRecords }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(memberRecords));
    localStorage.setItem('balcha_gym_payments', JSON.stringify(paymentRecords));
    localStorage.setItem('balcha_gym_attendance', JSON.stringify(attendanceRecords));
    localStorage.setItem('balcha_gym_lockers', JSON.stringify(lockerRecords));
  }, {
    memberRecords: [target, unrelated],
    paymentRecords: payments,
    attendanceRecords: attendance,
    lockerRecords: lockers,
  });
}

async function storageSnapshot(page) {
  return page.evaluate((keys) => Object.fromEntries(
    keys.map((key) => [key, localStorage.getItem(key)])
  ), DATA_KEYS);
}

function storedMember(snapshot, id = MEMBER_ID) {
  return JSON.parse(snapshot.balcha_gym_members).find((member) => member._id === id);
}

async function visitProfile(page, id = MEMBER_ID, name = MEMBER_NAME) {
  await page.goto(`/members/${id}`);
  await expect(page.getByRole('heading', { name })).toBeVisible();
}

async function freezeThroughUi(page, { reason, date = TODAY } = {}) {
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Freeze Membership' })).toBeVisible();
  await page.locator('input[type="date"]').fill(date);
  if (reason !== undefined) await page.locator('textarea').first().fill(reason);
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();
}

async function unfreezeThroughUi(page, { date, click = true } = {}) {
  await page.getByRole('button', { name: 'Unfreeze', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Unfreeze Membership' })).toBeVisible();
  if (date) await page.locator('input[type="date"]').fill(date);
  if (click) await page.getByRole('button', { name: 'Confirm Unfreeze' }).click();
}

async function archiveThroughUi(page, { reason, confirm = true } = {}) {
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Archive Member (Soft Cancel)' })).toBeVisible();
  if (reason !== undefined) await page.locator('textarea').first().fill(reason);
  if (confirm) await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
}

async function restoreThroughUi(page, reason) {
  await page.getByRole('button', { name: 'Restore Member', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Restore Archived Member' })).toBeVisible();
  await page.locator('textarea').first().fill(reason);
  await page.getByRole('button', { name: 'Confirm Restore' }).click();
}

async function invokeService(page, method, args) {
  return page.evaluate(async ({ functionName, parameters }) => {
    try {
      const api = await import('/src/api/client.js');
      await api[functionName](...parameters);
      return { error: null, code: null };
    } catch (error) {
      return { error: error.message, code: error.code || null };
    }
  }, { functionName: method, parameters: args });
}

test.describe('membership lifecycle through the isolated browser UI', () => {
  test('Owner freeze and unfreeze preserve history, use local dates, and persist across refresh', async ({ page }) => {
    await login(page);
    const target = makeMember({ freezeHistory: [makeHistoricalFreeze()] });
    const unrelated = makeMember({
      id: UNRELATED_ID,
      code: UNRELATED_CODE,
      name: UNRELATED_NAME,
      expiryDate: '2026-08-20',
    });
    await seedLifecycleData(page, { target, unrelated });
    await visitProfile(page);
    const before = await storageSnapshot(page);

    await freezeThroughUi(page);
    expect(await page.locator('textarea').first().evaluate((element) => element.validity.valueMissing)).toBe(true);
    expect(await storageSnapshot(page)).toEqual(before);
    await page.locator('textarea').first().fill('Medical recovery');
    await page.getByRole('button', { name: 'Confirm Freeze' }).click();
    await expect(page.getByText('Membership frozen. Original expiry date is preserved.')).toBeVisible();

    let afterFreeze = await storageSnapshot(page);
    let frozenMember = storedMember(afterFreeze);
    expect(frozenMember).toMatchObject({
      _id: MEMBER_ID,
      expiryDate: '2026-07-15',
      isFrozen: true,
      freezeState: {
        isFrozen: true,
        frozenDateKey: TODAY,
        reason: 'Medical recovery',
        frozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
        originalExpiryDate: '2026-07-15',
      },
    });
    expect(frozenMember.freezeHistory).toEqual([makeHistoricalFreeze()]);
    expect(storedMember(afterFreeze, UNRELATED_ID)).toEqual(unrelated);
    expect(afterFreeze.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterFreeze.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(afterFreeze.balcha_gym_lockers).toBe(before.balcha_gym_lockers);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toBeVisible();
    const frozenSnapshot = await storageSnapshot(page);
    const duplicateFreeze = await invokeService(page, 'freezeMember', [
      MEMBER_ID,
      { reason: 'Duplicate attempt', date: TODAY, actor: OWNER },
    ]);
    expect(duplicateFreeze.error).toMatch(/already frozen/i);
    expect(await storageSnapshot(page)).toEqual(frozenSnapshot);

    await unfreezeThroughUi(page, { date: '2026-06-14' });
    await expect(page.getByText('Unfreeze date cannot be earlier than the freeze date.')).toBeVisible();
    expect(await storageSnapshot(page)).toEqual(frozenSnapshot);
    await page.locator('input[type="date"]').fill('2026-06-18');
    await page.getByRole('button', { name: 'Confirm Unfreeze' }).click();
    await expect(page.getByText(/Membership unfrozen! Expiry extended to/)).toBeVisible();

    const afterUnfreeze = await storageSnapshot(page);
    const unfrozenMember = storedMember(afterUnfreeze);
    expect(unfrozenMember).toMatchObject({
      expiryDate: '2026-07-18',
      isFrozen: false,
      freezeState: null,
    });
    expect(unfrozenMember.freezeHistory).toHaveLength(2);
    expect(unfrozenMember.freezeHistory[0]).toMatchObject({
      frozenDateKey: TODAY,
      unfrozenDateKey: '2026-06-18',
      daysExtended: 3,
      reason: 'Medical recovery',
      frozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
      unfrozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
      previousExpiryDate: '2026-07-15',
      newExpiryDate: '2026-07-18',
    });
    expect(unfrozenMember.freezeHistory[1]).toEqual(makeHistoricalFreeze());
    expect(storedMember(afterUnfreeze, UNRELATED_ID)).toEqual(unrelated);
    expect(afterUnfreeze.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterUnfreeze.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(afterUnfreeze.balcha_gym_lockers).toBe(before.balcha_gym_lockers);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();
    expect(await storageSnapshot(page)).toEqual(afterUnfreeze);
    const duplicateUnfreeze = await invokeService(page, 'unfreezeMember', [
      MEMBER_ID,
      { date: '2026-06-20', actor: OWNER },
    ]);
    expect(duplicateUnfreeze.error).toMatch(/not currently frozen/i);
    expect(await storageSnapshot(page)).toEqual(afterUnfreeze);
  });

  test('Receptionist can freeze and unfreeze repeatedly with exact zero-day and one-day extensions', async ({ page }) => {
    await login(page, RECEPTIONIST);
    await seedLifecycleData(page, { target: makeMember({ freezeHistory: [] }) });
    await visitProfile(page);
    const before = await storageSnapshot(page);

    await freezeThroughUi(page, { reason: 'Reception desk freeze', date: TODAY });
    await expect(page.getByText('Membership frozen. Original expiry date is preserved.')).toBeVisible();
    await unfreezeThroughUi(page, { date: TODAY });
    await expect(page.getByText(/Membership unfrozen! Expiry extended to/)).toBeVisible();

    let state = await storageSnapshot(page);
    let member = storedMember(state);
    expect(member.expiryDate).toBe('2026-07-15');
    expect(member.freezeHistory).toHaveLength(1);
    expect(member.freezeHistory[0]).toMatchObject({
      frozenDateKey: TODAY,
      unfrozenDateKey: TODAY,
      daysExtended: 0,
      frozenBy: { id: RECEPTIONIST.id, name: RECEPTIONIST.name, role: RECEPTIONIST.role },
      unfrozenBy: { id: RECEPTIONIST.id, name: RECEPTIONIST.name, role: RECEPTIONIST.role },
    });

    await page.clock.setFixedTime(new Date('2026-06-16T04:00:00.000Z'));
    await freezeThroughUi(page, { reason: 'Second receptionist freeze', date: '2026-06-16' });
    await expect(page.getByText('Membership frozen. Original expiry date is preserved.')).toBeVisible();
    await page.reload();
    await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toBeVisible();
    await unfreezeThroughUi(page, { date: '2026-06-17' });
    await expect(page.getByText(/Membership unfrozen! Expiry extended to/)).toBeVisible();

    state = await storageSnapshot(page);
    member = storedMember(state);
    expect(member.expiryDate).toBe('2026-07-16');
    expect(member.freezeHistory).toHaveLength(2);
    expect(member.freezeHistory.map((entry) => entry.daysExtended)).toEqual([1, 0]);
    expect(member.freezeHistory.map((entry) => entry.frozenBy.id))
      .toEqual([RECEPTIONIST.id, RECEPTIONIST.id]);
    expect(member.freezeHistory.map((entry) => entry.unfrozenBy.id))
      .toEqual([RECEPTIONIST.id, RECEPTIONIST.id]);
    expect(state.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(state.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(state.balcha_gym_lockers).toBe(before.balcha_gym_lockers);
    await page.reload();
    expect(await storageSnapshot(page)).toEqual(state);
  });

  test('Unauthenticated access and forged service actors cannot perform lifecycle operations', async ({ page }) => {
    await page.goto('/login');
    const archived = makeMember({
      id: 'e2e-lifecycle-unauth-archived',
      code: 'GYM-9406',
      name: 'E2E Lifecycle Unauth Archived',
      isArchived: true,
    });
    await seedLifecycleData(page, { unrelated: archived });
    const before = await storageSnapshot(page);

    await page.goto(`/members/${MEMBER_ID}`);
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    const unauthenticatedFreeze = await invokeService(page, 'freezeMember', [
      MEMBER_ID,
      { reason: 'Unauthenticated attempt', date: TODAY, actor: null },
    ]);
    expect(unauthenticatedFreeze.error).toMatch(/authentication required/i);
    const unauthenticatedUnfreeze = await invokeService(page, 'unfreezeMember', [
      MEMBER_ID,
      { date: '2026-06-18', actor: null },
    ]);
    expect(unauthenticatedUnfreeze.error).toMatch(/authentication required/i);
    const unauthenticatedArchive = await invokeService(page, 'archiveMember', [
      MEMBER_ID,
      { reason: 'Unauthenticated attempt', actor: null },
    ]);
    expect(unauthenticatedArchive.error).toMatch(/authentication required/i);
    const unauthenticatedRestore = await invokeService(page, 'restoreMember', [
      archived._id,
      { reason: 'Unauthenticated attempt', actor: null },
    ]);
    expect(unauthenticatedRestore.error).toMatch(/authentication required/i);
    expect(await storageSnapshot(page)).toEqual(before);

    await login(page, RECEPTIONIST);
    await seedLifecycleData(page);
    const receptionistSnapshot = await storageSnapshot(page);
    const forgedFreeze = await invokeService(page, 'freezeMember', [
      MEMBER_ID,
      {
        reason: 'Forged actor attempt',
        date: TODAY,
        actor: { id: 'e2e-forged-staff', name: 'Forged Owner', role: 'admin', status: 'active' },
      },
    ]);
    expect(forgedFreeze.error).toBeNull();
    const afterForgedFreeze = await storageSnapshot(page);
    const frozenTarget = storedMember(afterForgedFreeze);
    expect(frozenTarget.freezeState.frozenBy).toEqual({
      id: RECEPTIONIST.id,
      name: RECEPTIONIST.name,
      role: RECEPTIONIST.role,
    });
    expect(afterForgedFreeze.balcha_gym_payments).toBe(receptionistSnapshot.balcha_gym_payments);
    expect(afterForgedFreeze.balcha_gym_attendance).toBe(receptionistSnapshot.balcha_gym_attendance);
    expect(afterForgedFreeze.balcha_gym_lockers).toBe(receptionistSnapshot.balcha_gym_lockers);

    const forgedArchive = await invokeService(page, 'archiveMember', [
      MEMBER_ID,
      {
        reason: 'Forged Owner attempt',
        actor: { id: RECEPTIONIST.id, name: RECEPTIONIST.name, role: 'admin', status: 'active' },
      },
    ]);
    expect(forgedArchive.error).toMatch(/owner authorization required/i);
    expect(await storageSnapshot(page)).toEqual(afterForgedFreeze);
  });

  test('Deactivated Receptionist cannot freeze or unfreeze despite a stale browser session', async ({ page }) => {
    await login(page, RECEPTIONIST);
    const frozen = makeMember({
      id: 'e2e-lifecycle-frozen',
      code: 'GYM-9403',
      name: 'E2E Lifecycle Frozen',
      isFrozen: true,
      freezeState: {
        isFrozen: true,
        frozenAt: '2026-06-15T00:00:00.000Z',
        frozenDateKey: TODAY,
        reason: 'Existing synthetic freeze',
        frozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
        originalExpiryDate: '2026-07-15',
      },
    });
    await seedLifecycleData(page, { target: makeMember(), unrelated: frozen });
    await visitProfile(page);
    await page.evaluate(() => {
      const staff = JSON.parse(localStorage.getItem('balcha_staff_db'));
      localStorage.setItem(
        'balcha_staff_db',
        JSON.stringify(staff.map((entry) => (
          entry.id === 'e2e-reception' ? { ...entry, status: 'deactivated' } : entry
        ))),
      );
    });
    const before = await storageSnapshot(page);

    await freezeThroughUi(page, { reason: 'Should be rejected' });
    await expect(page.getByText('Staff authentication required to freeze a membership.')).toBeVisible();
    expect(await storageSnapshot(page)).toEqual(before);

    const rejectedUnfreeze = await invokeService(page, 'unfreezeMember', [
      frozen._id,
      { date: '2026-06-18', actor: RECEPTIONIST },
    ]);
    expect(rejectedUnfreeze.error).toMatch(/authentication required/i);
    expect(await storageSnapshot(page)).toEqual(before);
  });

  test('Owner archives and restores with history, payments, attendance, expiry, and locker integrity', async ({ page }) => {
    await login(page);
    const target = makeMember({ freezeHistory: [makeHistoricalFreeze()] });
    const unrelated = makeMember({
      id: UNRELATED_ID,
      code: UNRELATED_CODE,
      name: UNRELATED_NAME,
      expiryDate: '2026-08-20',
    });
    await seedLifecycleData(page, { target, unrelated });
    await visitProfile(page);
    const before = await storageSnapshot(page);

    await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
    await expect(page.getByRole('heading', { name: 'Archive Member (Soft Cancel)' })).toBeVisible();
    await page.getByRole('checkbox').check();
    await page.getByRole('button', { name: 'Confirm Archive' }).click();
    expect(await page.locator('textarea').first().evaluate((element) => element.validity.valueMissing)).toBe(true);
    expect(await storageSnapshot(page)).toEqual(before);

    await page.locator('textarea').first().fill('Member relocated');
    await page.getByRole('button', { name: 'Confirm Archive' }).click();
    await expect(page.getByText(/Member archived cleanly/)).toBeVisible();

    let archivedSnapshot = await storageSnapshot(page);
    let archivedMember = storedMember(archivedSnapshot);
    expect(archivedMember).toMatchObject({
      _id: MEMBER_ID,
      memberId: MEMBER_CODE,
      expiryDate: '2026-07-15',
      isArchived: true,
      archivedAt: expect.any(String),
      archiveDateKey: TODAY,
      archiveReason: 'Member relocated',
      archivedBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
    });
    expect(archivedMember.freezeHistory).toEqual(target.freezeHistory);
    expect(archivedMember.archiveHistory).toHaveLength(1);
    expect(archivedMember.archiveHistory[0]).toMatchObject({
      action: 'archived',
      dateKey: TODAY,
      reason: 'Member relocated',
      by: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
    });
    expect(storedMember(archivedSnapshot, UNRELATED_ID)).toEqual(unrelated);
    expect(archivedSnapshot.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(archivedSnapshot.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    const archivedLockers = JSON.parse(archivedSnapshot.balcha_gym_lockers);
    expect(archivedLockers[0].slots).toEqual([null, UNRELATED_ID, null, null]);
    expect(archivedLockers[1]).toEqual(JSON.parse(before.balcha_gym_lockers)[1]);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Restore Member', exact: true })).toBeVisible();
    await expect(page.getByText('ARCHIVED MEMBERSHIP — CHECK-IN & RENEWAL BLOCKED')).toBeVisible();
    await page.goto('/');
    await expect(page.getByRole('row').filter({ hasText: MEMBER_NAME })).toHaveCount(0);
    await page.getByRole('button', { name: /Archived/ }).click();
    await expect(page.getByRole('row').filter({ hasText: MEMBER_NAME })).toBeVisible();

    await visitProfile(page);
    await restoreThroughUi(page, 'Member returned');
    await expect(page.getByText('Member restored from archive. Original expiry date preserved.')).toBeVisible();

    const restoredSnapshot = await storageSnapshot(page);
    const restoredMember = storedMember(restoredSnapshot);
    expect(restoredMember).toMatchObject({
      _id: MEMBER_ID,
      memberId: MEMBER_CODE,
      expiryDate: '2026-07-15',
      isArchived: false,
      archivedAt: null,
      archiveDateKey: null,
      archiveReason: null,
      archivedBy: null,
      freezeHistory: target.freezeHistory,
    });
    expect(restoredMember.archiveHistory).toHaveLength(2);
    expect(restoredMember.archiveHistory.map((entry) => entry.action))
      .toEqual(['restored', 'archived']);
    expect(restoredMember.archiveHistory[1]).toEqual(archivedMember.archiveHistory[0]);
    expect(restoredMember.archiveHistory[0]).toMatchObject({
      dateKey: TODAY,
      reason: 'Member returned',
      by: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
    });
    expect(storedMember(restoredSnapshot, UNRELATED_ID)).toEqual(unrelated);
    expect(restoredSnapshot.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(restoredSnapshot.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(JSON.parse(restoredSnapshot.balcha_gym_lockers)[0].slots)
      .toEqual([null, UNRELATED_ID, null, null]);

    await page.reload();
    await expect(page.getByRole('button', { name: 'Archive Member', exact: true })).toBeVisible();
    await page.goto('/');
    await expect(page.getByRole('row').filter({ hasText: MEMBER_NAME })).toBeVisible();
    await page.getByRole('button', { name: /Archived/ }).click();
    await expect(page.getByRole('row').filter({ hasText: MEMBER_NAME })).toHaveCount(0);
  });

  test('Receptionist cannot archive or restore through UI or forged service actors', async ({ page }) => {
    await login(page, RECEPTIONIST);
    const archived = makeMember({
      id: 'e2e-lifecycle-already-archived',
      code: 'GYM-9404',
      name: 'E2E Lifecycle Archived',
      isArchived: true,
      archivedAt: '2026-06-14T00:00:00.000Z',
      archiveDateKey: '2026-06-14',
      archiveReason: 'Synthetic archive',
      archivedBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
      archiveHistory: [{
        id: 'e2e-archived-history',
        action: 'archived',
        at: '2026-06-14T00:00:00.000Z',
        dateKey: '2026-06-14',
        by: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
        reason: 'Synthetic archive',
      }],
    });
    await seedLifecycleData(page, {
      target: makeMember(),
      unrelated: archived,
      lockers: [
        { id: 'e2e-lifecycle-locker-1', number: 1, capacity: 4, slots: [MEMBER_ID, null, null, null] },
        { id: 'e2e-lifecycle-locker-2', number: 2, capacity: 4, slots: [null, null, null, null] },
      ],
    });
    await visitProfile(page);
    await expect(page.getByRole('button', { name: 'Archive Member', exact: true })).toHaveCount(0);
    const before = await storageSnapshot(page);
    await page.getByRole('link', { name: 'Back to Members' }).click();
    await page.getByRole('button', { name: /Archived/ }).click();
    const archivedRow = page.getByRole('row').filter({ hasText: archived.fullName });
    await expect(archivedRow).toBeVisible();
    await archivedRow.getByRole('link', { name: archived.fullName }).click();
    await expect(page.getByRole('heading', { name: archived.fullName })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Restore Member', exact: true })).toHaveCount(0);

    const forgedArchive = await invokeService(page, 'archiveMember', [
      MEMBER_ID,
      {
        reason: 'Unauthorized attempt',
        actor: { id: RECEPTIONIST.id, name: RECEPTIONIST.name, role: 'admin', status: 'active' },
      },
    ]);
    expect(forgedArchive.error).toMatch(/owner authorization required/i);
    expect(await storageSnapshot(page)).toEqual(before);

    const forgedRestore = await invokeService(page, 'restoreMember', [
      archived._id,
      {
        reason: 'Unauthorized attempt',
        actor: { id: RECEPTIONIST.id, name: RECEPTIONIST.name, role: 'admin', status: 'active' },
      },
    ]);
    expect(forgedRestore.error).toMatch(/owner authorization required/i);
    expect(await storageSnapshot(page)).toEqual(before);
  });

  test('Deactivated Owner cannot archive or restore using a stale browser session', async ({ page }) => {
    await login(page);
    const archived = makeMember({
      id: 'e2e-lifecycle-owner-archived',
      code: 'GYM-9405',
      name: 'E2E Lifecycle Owner Archived',
      isArchived: true,
      archivedAt: '2026-06-14T00:00:00.000Z',
      archiveDateKey: '2026-06-14',
      archiveReason: 'Synthetic archive',
      archivedBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
    });
    await seedLifecycleData(page, { target: makeMember(), unrelated: archived });
    await visitProfile(page);
    await page.evaluate(() => {
      const staff = JSON.parse(localStorage.getItem('balcha_staff_db'));
      localStorage.setItem(
        'balcha_staff_db',
        JSON.stringify(staff.map((entry) => (
          entry.id === 'e2e-owner' ? { ...entry, status: 'deactivated' } : entry
        ))),
      );
    });
    const before = await storageSnapshot(page);

    await archiveThroughUi(page, { reason: 'Deactivated Owner attempt' });
    await expect(page.getByText('Staff authentication required to archive a member.')).toBeVisible();
    expect(await storageSnapshot(page)).toEqual(before);

    const rejectedRestore = await invokeService(page, 'restoreMember', [
      archived._id,
      { reason: 'Deactivated Owner attempt', actor: OWNER },
    ]);
    expect(rejectedRestore.error).toMatch(/authentication required/i);
    expect(await storageSnapshot(page)).toEqual(before);
  });

  test('Expired member remains expired after archive and restoration', async ({ page }) => {
    await login(page);
    const expired = makeMember({
      expiryDate: '2026-06-10',
      isArchived: false,
    });
    await seedLifecycleData(page, { target: expired });
    await visitProfile(page);
    await expect(page.getByText('Expired', { exact: true }).first()).toBeVisible();

    await archiveThroughUi(page, { reason: 'Expired synthetic membership' });
    await expect(page.getByText(/Member archived cleanly/)).toBeVisible();
    await restoreThroughUi(page, 'Expired member returned');
    await expect(page.getByText('Member restored from archive. Original expiry date preserved.')).toBeVisible();
    await expect(page.getByText('Expired', { exact: true }).first()).toBeVisible();
    const restored = storedMember(await storageSnapshot(page));
    expect(restored.expiryDate).toBe('2026-06-10');
    expect(restored.isArchived).toBe(false);
    expect(restored.archiveHistory.map((entry) => entry.action))
      .toEqual(['restored', 'archived']);
  });

  test('Freeze then archive while frozen closes the period without extension and preserves it on restore', async ({ page }) => {
    await login(page);
    const target = makeMember({ freezeHistory: [makeHistoricalFreeze()] });
    await seedLifecycleData(page, { target });
    await visitProfile(page);

    await freezeThroughUi(page, { reason: 'Travel', date: TODAY });
    await expect(page.getByText('Membership frozen. Original expiry date is preserved.')).toBeVisible();
    await archiveThroughUi(page, { reason: 'Member relocated while frozen' });
    await expect(page.getByText(/Member archived cleanly/)).toBeVisible();

    let state = await storageSnapshot(page);
    let member = storedMember(state);
    expect(member.expiryDate).toBe('2026-07-15');
    expect(member.isFrozen).toBe(false);
    expect(member.freezeState).toBeNull();
    expect(member.freezeHistory).toHaveLength(2);
    expect(member.freezeHistory[0]).toMatchObject({
      frozenDateKey: TODAY,
      unfrozenDateKey: TODAY,
      daysExtended: 0,
      closedOnArchive: true,
      reason: 'Travel',
      frozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
      unfrozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
      previousExpiryDate: '2026-07-15',
      newExpiryDate: '2026-07-15',
    });
    await page.reload();
    await restoreThroughUi(page, 'Returned after relocation');
    await expect(page.getByText('Member restored from archive. Original expiry date preserved.')).toBeVisible();

    state = await storageSnapshot(page);
    member = storedMember(state);
    expect(member.expiryDate).toBe('2026-07-15');
    expect(member.isFrozen).toBe(false);
    expect(member.freezeHistory).toHaveLength(2);
    expect(member.freezeHistory[0].closedOnArchive).toBe(true);
    expect(member.archiveHistory.map((entry) => entry.action))
      .toEqual(['restored', 'archived']);
    expect(JSON.parse(state.balcha_gym_lockers)[0].slots)
      .toEqual([null, UNRELATED_ID, null, null]);
  });

  test('Owner recovery of malformed freeze data preserves expiry and flags unknown history', async ({ page }) => {
    await login(page);
    const legacyFreeze = {
      isFrozen: true,
      frozenDateKey: 'not-a-date',
      reason: 'Legacy synthetic freeze',
    };
    const malformedMember = makeMember({
      isFrozen: true,
      freezeState: legacyFreeze,
      freezeHistory: 'malformed-history',
    });
    await seedLifecycleData(page, { target: malformedMember });
    await visitProfile(page);
    const before = await storageSnapshot(page);
    await page.getByRole('button', { name: 'Recover Malformed Freeze' }).click();
    await expect(page.getByRole('heading', { name: 'Recover Malformed Freeze' })).toBeVisible();
    await page.locator('textarea').first().fill('Verified original expiry from synthetic source');
    await page.getByRole('button', { name: 'Confirm Recovery' }).click();
    await expect(page.getByText(/Malformed freeze cleared without extending expiry/)).toBeVisible();

    const after = await storageSnapshot(page);
    const recovered = storedMember(after);
    expect(recovered.expiryDate).toBe('2026-07-15');
    expect(recovered.isFrozen).toBe(false);
    expect(recovered.freezeState).toBeNull();
    expect(recovered.needsFreezeHistoryReview).toBe(true);
    expect(recovered.freezeHistory).toHaveLength(1);
    expect(recovered.freezeHistory[0]).toMatchObject({
      frozenAt: null,
      frozenDateKey: null,
      unfrozenDateKey: TODAY,
      daysExtended: 0,
      requiresFreezeReview: true,
      preservedLegacyFreezeState: legacyFreeze,
      recoveryNote: 'Verified original expiry from synthetic source',
      frozenBy: null,
      unfrozenBy: { id: OWNER.id, name: OWNER.name, role: OWNER.role },
    });
    expect(recovered.freezeHistory[0].id).toBeTruthy();
    expect(storedMember(after, UNRELATED_ID)).toEqual(storedMember(before, UNRELATED_ID));
    expect(after.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(after.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(after.balcha_gym_lockers).toBe(before.balcha_gym_lockers);
    await page.reload();
    expect(await storageSnapshot(page)).toEqual(after);
    await expect(page.getByText('Review Needed')).toBeVisible();
  });
});

import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_NOW = '2026-06-15T04:00:00.000Z';
const TODAY = '2026-06-15';
const OWNER = {
  identifier: '0900000001',
  password: 'e2e-only-owner',
  id: 'e2e-owner',
  name: 'E2E Artificial Owner',
  role: 'admin',
};
const RECEPTIONIST = {
  identifier: '0900000002',
  password: 'e2e-only-desk',
  id: 'e2e-reception',
  name: 'E2E Artificial Receptionist',
  role: 'front_desk',
};
const STORAGE_KEYS = [
  'balcha_gym_members',
  'balcha_gym_payments',
  'balcha_gym_attendance',
  'balcha_gym_lockers',
  'balcha_gym_sms_logs',
];

function makeMember({
  id,
  memberId,
  name,
  phone = '0900000071',
  plan = 'monthly',
  expiryDate = '2026-06-20',
  balanceDue = 0,
  historicalUnpaidDebt = 0,
  isFrozen = false,
  freezeState = null,
  freezeHistory = [],
  isArchived = false,
  archiveHistory = [],
} = {}) {
  return {
    _id: id,
    memberId,
    fullName: name,
    phone,
    photoUrl: '',
    plan,
    joinDate: '2026-01-01',
    expiryDate,
    address: 'Synthetic integration fixture',
    emergencyContact: '',
    balanceDue,
    balanceVersion: 1,
    historicalUnpaidDebt,
    historicalUnpaidDebts: [],
    isFrozen,
    freezeState,
    freezeHistory,
    isArchived,
    archivedAt: isArchived ? '2026-06-01T10:00:00.000Z' : null,
    archiveDateKey: isArchived ? '2026-06-01' : null,
    archiveReason: isArchived ? 'Synthetic historical archive' : null,
    archivedBy: isArchived ? { id: OWNER.id, name: OWNER.name, role: OWNER.role } : null,
    archiveHistory,
  };
}

function makePayment(member, {
  id,
  amount = 800,
  balanceDue = member.balanceDue,
  coversUntil = member.expiryDate,
  method = 'cash',
  isPartial = balanceDue > 0,
  isInstallment = false,
} = {}) {
  return {
    _id: id,
    member: member._id,
    amount,
    method,
    coversUntil,
    isPartial,
    balanceDue,
    isInstallment,
    priorUnpaidPreserved: 0,
    balanceTrackedOnMember: true,
    createdAt: '2026-06-01T10:00:00.000Z',
  };
}

function makeAttendance(memberId, id, date = '2026-06-14') {
  return {
    _id: id,
    member: memberId,
    date,
    checkIn: `${date}T04:00:00.000Z`,
    checkOut: `${date}T05:00:00.000Z`,
  };
}

function makeLocker(slots = [null, null, null, null]) {
  return { id: 'e2e-integration-locker', number: 1, capacity: 4, slots };
}

async function login(page, staff = OWNER, { installClock = true } = {}) {
  if (installClock) {
    await page.clock.install({ time: new Date(CONTROLLED_NOW) });
    await page.clock.setFixedTime(new Date(CONTROLLED_NOW));
  }
  await page.goto('/login');
  await page.getByPlaceholder('e.g. 0911000000').fill(staff.identifier);
  await page.locator('input[type="password"]').fill(staff.password);
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).not.toHaveURL(/\/login$/);
}

async function logout(page) {
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Log Out' }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
}

async function seedData(page, {
  members = [],
  payments = [],
  attendance = [],
  lockers = [makeLocker()],
  smsLogs = [],
} = {}) {
  await page.evaluate(({ memberRecords, paymentRecords, visits, lockerRecords, logs }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(memberRecords));
    localStorage.setItem('balcha_gym_payments', JSON.stringify(paymentRecords));
    localStorage.setItem('balcha_gym_attendance', JSON.stringify(visits));
    localStorage.setItem('balcha_gym_lockers', JSON.stringify(lockerRecords));
    localStorage.setItem('balcha_gym_sms_logs', JSON.stringify(logs));
  }, {
    memberRecords: members,
    paymentRecords: payments,
    visits: attendance,
    lockerRecords: lockers,
    logs: smsLogs,
  });
}

async function storageSnapshot(page) {
  return page.evaluate((keys) => Object.fromEntries(
    keys.map((key) => [key, localStorage.getItem(key)]),
  ), STORAGE_KEYS);
}

async function callService(page, method, args = []) {
  return page.evaluate(async ({ methodName, parameters }) => {
    try {
      const api = await import('/src/api/client.js');
      return { value: await api[methodName](...parameters), error: null, code: null };
    } catch (error) {
      return { value: null, error: error.message, code: error.code || null };
    }
  }, { methodName: method, parameters: args });
}

async function getStoredActor(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('balcha_auth_user')));
}

async function scanThroughUi(page, memberId) {
  await page.goto('/scan');
  const form = page.getByPlaceholder('Enter ID (e.g. GYM-0001) or phone...')
    .locator('xpath=ancestor::form');
  await page.getByPlaceholder('Enter ID (e.g. GYM-0001) or phone...').fill(memberId);
  await form.getByRole('button', { name: 'Lookup Member' }).click();
}

test.describe('Phase 7.2.9 cross-feature workflows in isolated storage', () => {
  test('registration, payment, membership, and check-in remain linked across Receptionist and Owner sessions', async ({ page }) => {
    await login(page, RECEPTIONIST);
    await page.goto('/register');
    await page.locator('input[name="fullName"]').fill('E2E Integration Registration');
    await page.locator('input[name="phone"]').fill('0912345791');
    await page.locator('input[name="joinDate"]').fill(TODAY);
    await page.locator('select[name="method"]').selectOption('mobile_money');
    await page.getByRole('button', { name: 'Complete Registration & Print Pass' }).click();
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

    const registration = await page.evaluate(() => {
      const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
      const payments = JSON.parse(localStorage.getItem('balcha_gym_payments'));
      const member = members.find((record) => record.fullName === 'E2E Integration Registration');
      return {
        member,
        linkedPayments: payments.filter((payment) => payment.member === member?._id),
        members,
        payments,
      };
    });
    expect(registration.member).toMatchObject({
      fullName: 'E2E Integration Registration',
      phone: '0912345791',
      plan: 'monthly',
      joinDate: TODAY,
      expiryDate: '2026-07-15',
      balanceDue: 0,
    });
    expect(registration.linkedPayments).toHaveLength(1);
    expect(registration.linkedPayments[0]).toMatchObject({
      member: registration.member._id,
      amount: 800,
      method: 'mobile_money',
      coversUntil: registration.member.expiryDate,
      balanceDue: 0,
    });
    expect(new Set(registration.members.map((member) => member._id)).size)
      .toBe(registration.members.length);
    expect(new Set(registration.payments.map((payment) => payment._id)).size)
      .toBe(registration.payments.length);

    await page.goto('/');
    await expect(page.getByRole('row').filter({
      hasText: 'E2E Integration Registration',
    })).toContainText(registration.member.memberId);
    const memberAndPaymentBeforeAttendance = await page.evaluate(() => ({
      members: localStorage.getItem('balcha_gym_members'),
      payments: localStorage.getItem('balcha_gym_payments'),
    }));

    await scanThroughUi(page, registration.member.memberId);
    await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
    let attendance = await page.evaluate(() => JSON.parse(localStorage.getItem('balcha_gym_attendance')));
    expect(attendance).toHaveLength(1);
    expect(attendance[0]).toMatchObject({
      member: registration.member._id,
      date: TODAY,
      checkIn: CONTROLLED_NOW,
      checkedInBy: {
        id: RECEPTIONIST.id,
        name: RECEPTIONIST.name,
        role: RECEPTIONIST.role,
      },
    });
    expect(await page.evaluate(() => ({
      members: localStorage.getItem('balcha_gym_members'),
      payments: localStorage.getItem('balcha_gym_payments'),
    }))).toEqual(memberAndPaymentBeforeAttendance);

    await page.clock.setFixedTime(new Date('2026-06-15T04:30:00.000Z'));
    await page.goto('/attendance');
    const visitRow = page.getByRole('row').filter({ hasText: registration.member.memberId });
    await visitRow.getByRole('button', { name: 'Check Out' }).click();
    await expect(page.getByText(/Checked out E2E Integration Registration/)).toBeVisible();
    await logout(page);
    await login(page, OWNER, { installClock: false });

    await scanThroughUi(page, registration.member.memberId);
    await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
    attendance = await page.evaluate(() => JSON.parse(localStorage.getItem('balcha_gym_attendance')));
    expect(attendance).toHaveLength(2);
    expect(attendance[0].checkedInBy).toMatchObject({
      id: OWNER.id,
      name: OWNER.name,
      role: OWNER.role,
    });
    expect(attendance[1].checkedInBy).toMatchObject({
      id: RECEPTIONIST.id,
      name: RECEPTIONIST.name,
      role: RECEPTIONIST.role,
    });
    expect(new Set(attendance.map((visit) => visit._id)).size).toBe(2);
    expect(await page.evaluate(() => ({
      members: localStorage.getItem('balcha_gym_members'),
      payments: localStorage.getItem('balcha_gym_payments'),
    }))).toEqual(memberAndPaymentBeforeAttendance);

    await page.reload();
    await page.goto('/attendance');
    await expect(page.getByRole('row').filter({
      hasText: registration.member.memberId,
    })).toHaveCount(2);
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_attendance)).toHaveLength(2);
  });

  test('yearly installments and the grace boundary produce consistent attendance eligibility', async ({ page }) => {
    await login(page);
    const yearly = makeMember({
      id: 'e2e-integration-yearly',
      memberId: 'GYM-9811',
      name: 'E2E Integration Yearly',
      plan: 'yearly',
      expiryDate: '2026-06-20',
      balanceDue: 3000,
    });
    const grace = makeMember({
      id: 'e2e-integration-grace',
      memberId: 'GYM-9812',
      name: 'E2E Integration Grace',
      expiryDate: '2026-06-12',
    });
    await seedData(page, {
      members: [yearly, grace],
      payments: [
        makePayment(yearly, {
          id: 'p-e2e-integration-yearly',
          amount: 5000,
          balanceDue: 3000,
          isPartial: true,
        }),
        makePayment(grace, { id: 'p-e2e-integration-grace' }),
      ],
    });

    const installment = await callService(page, 'renewMember', [
      yearly._id,
      { plan: 'yearly', amount: 1500, method: 'cash' },
    ]);
    expect(installment.error).toBeNull();
    expect(installment.value.member).toMatchObject({
      expiryDate: '2026-08-27',
      balanceDue: 1500,
    });
    expect(installment.value.payment).toMatchObject({
      member: yearly._id,
      amount: 1500,
      balanceDue: 1500,
      isInstallment: true,
      coversUntil: '2026-08-27',
    });

    const yearlyCheckIn = await callService(page, 'scanMember', [yearly.memberId]);
    const graceBoundaryCheckIn = await callService(page, 'scanMember', [grace.memberId]);
    expect(yearlyCheckIn.value.blocked).toBe(false);
    expect(graceBoundaryCheckIn.value.blocked).toBe(false);
    expect(graceBoundaryCheckIn.value.member.status).toBe('grace_period');
    const attendanceAtBoundary = await page.evaluate(() => JSON.parse(localStorage.getItem('balcha_gym_attendance')));
    expect(attendanceAtBoundary).toHaveLength(2);

    await page.clock.setFixedTime(new Date('2026-06-16T04:00:00.000Z'));
    const beforeExpiredCheckIn = await storageSnapshot(page);
    const expiredCheckIn = await callService(page, 'scanMember', [grace.memberId]);
    expect(expiredCheckIn.value).toMatchObject({ blocked: true, blockCode: 'expired' });
    expect(await storageSnapshot(page)).toEqual(beforeExpiredCheckIn);

    const graceRenewal = await callService(page, 'renewMember', [
      grace._id,
      { plan: 'monthly', amount: 800, method: 'cash' },
    ]);
    expect(graceRenewal.error).toBeNull();
    expect(graceRenewal.value.member).toMatchObject({
      expiryDate: '2026-07-16',
      balanceDue: 0,
    });
    expect(graceRenewal.value.payment.coversUntil).toBe('2026-07-16');
    const renewedCheckIn = await callService(page, 'scanMember', [grace.memberId]);
    expect(renewedCheckIn.value.blocked).toBe(false);

    const persisted = await storageSnapshot(page);
    expect(JSON.parse(persisted.balcha_gym_attendance)).toHaveLength(3);
    expect(JSON.parse(persisted.balcha_gym_payments)
      .filter((payment) => payment.member === yearly._id)).toHaveLength(2);
    expect(JSON.parse(persisted.balcha_gym_payments)
      .filter((payment) => payment.member === grace._id)).toHaveLength(2);
    await page.reload();
    expect(await storageSnapshot(page)).toEqual(persisted);
  });

  test('freeze blocks attendance, unfreeze extends expiry, and the next renewal uses the extended date', async ({ page }) => {
    await login(page);
    const member = makeMember({
      id: 'e2e-integration-freeze',
      memberId: 'GYM-9821',
      name: 'E2E Integration Freeze',
      expiryDate: '2026-06-30',
    });
    await seedData(page, {
      members: [member],
      payments: [makePayment(member, { id: 'p-e2e-integration-freeze' })],
    });
    const actor = await getStoredActor(page);

    const frozen = await callService(page, 'freezeMember', [
      member._id,
      { reason: 'Synthetic integration hold', date: TODAY, actor },
    ]);
    expect(frozen.error).toBeNull();
    const beforeBlockedScan = await storageSnapshot(page);
    const blockedScan = await callService(page, 'scanMember', [member.memberId]);
    expect(blockedScan.value).toMatchObject({ blocked: true, blockCode: 'frozen' });
    expect(await storageSnapshot(page)).toEqual(beforeBlockedScan);

    const unfrozen = await callService(page, 'unfreezeMember', [
      member._id,
      { date: '2026-06-18', actor },
    ]);
    expect(unfrozen.error).toBeNull();
    expect(unfrozen.value).toMatchObject({
      expiryDate: '2026-07-03',
      isFrozen: false,
      freezeState: null,
    });
    expect(unfrozen.value.freezeHistory[0]).toMatchObject({
      daysExtended: 3,
      previousExpiryDate: '2026-06-30',
      newExpiryDate: '2026-07-03',
    });

    const allowedAfterUnfreeze = await callService(page, 'scanMember', [member.memberId]);
    expect(allowedAfterUnfreeze.value.blocked).toBe(false);
    const duplicateBeforeRenewal = await callService(page, 'scanMember', [member.memberId]);
    expect(duplicateBeforeRenewal.value.duplicateActiveCheckIn).toBe(true);

    await page.clock.setFixedTime(new Date('2026-06-18T04:00:00.000Z'));
    const renewal = await callService(page, 'renewMember', [
      member._id,
      { plan: 'monthly', amount: 800, method: 'cash' },
    ]);
    expect(renewal.error).toBeNull();
    expect(renewal.value.member.expiryDate).toBe('2026-08-03');
    expect(renewal.value.payment.coversUntil).toBe('2026-08-03');

    const after = await storageSnapshot(page);
    expect(JSON.parse(after.balcha_gym_attendance)).toHaveLength(1);
    expect(JSON.parse(after.balcha_gym_payments)).toHaveLength(2);
    expect(JSON.parse(after.balcha_gym_members)[0].freezeHistory).toHaveLength(1);
    await page.reload();
    expect(await storageSnapshot(page)).toEqual(after);
  });

  test('archive, receivables, restoration, attendance, and locker reassignment preserve related records', async ({ page }) => {
    await login(page);
    const archived = makeMember({
      id: 'e2e-integration-archive',
      memberId: 'GYM-9831',
      name: 'E2E Integration Archived Debtor',
      expiryDate: '2026-06-10',
      balanceDue: 1500,
      historicalUnpaidDebt: 300,
    });
    const other = makeMember({
      id: 'e2e-integration-archive-other',
      memberId: 'GYM-9832',
      name: 'E2E Integration Other Member',
      expiryDate: '2026-07-20',
    });
    const substitute = makeMember({
      id: 'e2e-integration-substitute',
      memberId: 'GYM-9833',
      name: 'E2E Integration Locker Substitute',
      expiryDate: '2026-07-25',
    });
    const payment = makePayment(archived, {
      id: 'p-e2e-integration-archive',
      amount: 5000,
      balanceDue: 1500,
      isPartial: true,
    });
    const historicalAttendance = makeAttendance(archived._id, 'a-e2e-integration-archive');
    const locker = makeLocker([archived._id, other._id, null, null]);
    await seedData(page, {
      members: [archived, other, substitute],
      payments: [payment],
      attendance: [historicalAttendance],
      lockers: [locker],
    });
    const before = await storageSnapshot(page);
    const initialFinancials = await callService(page, 'getFinancialSummary');
    expect(initialFinancials.error).toBeNull();
    expect(initialFinancials.value.activeBalanceDue).toBe(1500);

    const actor = await getStoredActor(page);
    const archive = await callService(page, 'archiveMember', [
      archived._id,
      { reason: 'Synthetic integration archive', date: TODAY, actor },
    ]);
    expect(archive.error).toBeNull();
    expect(archive.value.releasedLockers).toHaveLength(1);
    const afterArchive = await storageSnapshot(page);
    expect(JSON.parse(afterArchive.balcha_gym_lockers)[0].slots)
      .toEqual([null, other._id, null, null]);
    expect(afterArchive.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterArchive.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    const activeDirectory = await callService(page, 'getMembers');
    expect(activeDirectory.value.map((record) => record._id)).not.toContain(archived._id);
    const archivedFinancials = await callService(page, 'getFinancialSummary');
    expect(archivedFinancials.value).toMatchObject({
      activeBalanceDue: 0,
      archivedBalanceDue: 1500,
      archivedHistoricalUnpaidDebt: 300,
    });
    const archivedScan = await callService(page, 'scanMember', [archived.memberId]);
    expect(archivedScan.value).toMatchObject({ blocked: true, blockCode: 'archived' });

    const restore = await callService(page, 'restoreMember', [
      archived._id,
      { reason: 'Synthetic return', date: TODAY, actor },
    ]);
    expect(restore.error).toBeNull();
    expect(restore.value).toMatchObject({
      expiryDate: '2026-06-10',
      balanceDue: 1500,
      isArchived: false,
      status: 'expired',
    });
    const restoredScan = await callService(page, 'scanMember', [archived.memberId]);
    expect(restoredScan.value).toMatchObject({ blocked: true, blockCode: 'expired' });
    const restoredFinancials = await callService(page, 'getFinancialSummary');
    expect(restoredFinancials.value).toMatchObject({
      activeBalanceDue: 1500,
      archivedBalanceDue: 0,
      activeHistoricalUnpaidDebt: 300,
    });

    const reassignment = await callService(page, 'assignLockerSlot', [{
      lockerNumber: 1,
      slotIndex: 0,
      memberId: substitute._id,
    }]);
    expect(reassignment.error).toBeNull();
    const afterRestore = await storageSnapshot(page);
    expect(JSON.parse(afterRestore.balcha_gym_lockers)[0].slots)
      .toEqual([substitute._id, other._id, null, null]);
    expect(afterRestore.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterRestore.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(JSON.parse(afterRestore.balcha_gym_members)
      .find((record) => record._id === archived._id).archiveHistory.map((entry) => entry.action))
      .toEqual(['restored', 'archived']);
    expect(new Set(JSON.parse(afterRestore.balcha_gym_payments).map((record) => record._id)).size)
      .toBe(1);

    await page.reload();
    expect(await storageSnapshot(page)).toEqual(afterRestore);
  });

  test('SMS eligibility follows freeze, archive, restore, renewal, and existing reminder history', async ({ page }) => {
    await login(page);
    const pending = makeMember({
      id: 'e2e-integration-sms-pending',
      memberId: 'GYM-9841',
      name: 'E2E Integration SMS Pending',
      expiryDate: '2026-06-20',
    });
    const deduplicated = makeMember({
      id: 'e2e-integration-sms-dedup',
      memberId: 'GYM-9842',
      name: 'E2E Integration SMS Deduplicated',
      expiryDate: '2026-06-20',
    });
    const frozen = makeMember({
      id: 'e2e-integration-sms-frozen',
      memberId: 'GYM-9843',
      name: 'E2E Integration SMS Frozen',
      expiryDate: '2026-06-20',
    });
    const archived = makeMember({
      id: 'e2e-integration-sms-archived',
      memberId: 'GYM-9844',
      name: 'E2E Integration SMS Archived',
      expiryDate: '2026-06-20',
    });
    const renewed = makeMember({
      id: 'e2e-integration-sms-renewed',
      memberId: 'GYM-9845',
      name: 'E2E Integration SMS Renewed',
      expiryDate: '2026-06-20',
    });
    const existingLogs = [deduplicated, archived].map((member, index) => ({
      id: `e2e-sms-history-${index}`,
      memberId: member.memberId,
      memberName: member.fullName,
      phone: member.phone,
      message: 'Membership expires in 5 days',
      sentAt: `${TODAY}T04:00:00.000Z`,
      sentDate: TODAY,
      status: 'Delivered',
      type: 'Automated Expiry Dispatch',
      reminderPeriod: 'exp_5',
    }));
    await seedData(page, {
      members: [pending, deduplicated, frozen, archived, renewed],
      payments: [pending, deduplicated, frozen, archived, renewed]
        .map((member, index) => makePayment(member, { id: `p-e2e-integration-sms-${index}` })),
      smsLogs: existingLogs,
    });

    const actor = await getStoredActor(page);
    const initialPending = await callService(page, 'getPendingSmsMembers');
    expect(initialPending.error).toBeNull();
    expect(initialPending.value.map((member) => member.memberId).sort()).toEqual([
      pending.memberId,
      frozen.memberId,
      renewed.memberId,
    ].sort());

    const freeze = await callService(page, 'freezeMember', [
      frozen._id,
      { reason: 'Synthetic SMS lifecycle freeze', date: TODAY, actor },
    ]);
    const archive = await callService(page, 'archiveMember', [
      archived._id,
      { reason: 'Synthetic SMS lifecycle archive', date: TODAY, actor },
    ]);
    const renewal = await callService(page, 'renewMember', [
      renewed._id,
      { plan: 'monthly', amount: 800, method: 'cash' },
    ]);
    expect(freeze.error).toBeNull();
    expect(archive.error).toBeNull();
    expect(renewal.error).toBeNull();

    const pendingWhileChanged = await callService(page, 'getPendingSmsMembers');
    expect(pendingWhileChanged.value.map((member) => member.memberId)).toEqual([pending.memberId]);
    const restore = await callService(page, 'restoreMember', [
      archived._id,
      { reason: 'Synthetic SMS lifecycle restore', date: TODAY, actor },
    ]);
    expect(restore.error).toBeNull();
    const restoredSmsPending = await callService(page, 'getPendingSmsMembers');
    expect(restoredSmsPending.value.map((member) => member.memberId)).toEqual([pending.memberId]);

    const unfreeze = await callService(page, 'unfreezeMember', [
      frozen._id,
      { date: '2026-06-16', actor },
    ]);
    expect(unfreeze.error).toBeNull();
    expect(unfreeze.value.expiryDate).toBe('2026-06-21');
    await page.clock.setFixedTime(new Date('2026-06-16T04:00:00.000Z'));
    const pendingAfterUnfreeze = await callService(page, 'getPendingSmsMembers');
    expect(pendingAfterUnfreeze.value.map((member) => member.memberId).sort()).toEqual([
      frozen.memberId,
    ].sort());

    const dispatch = await callService(page, 'autoDispatchSmsReminders', [{
      lang: 'en',
      actor,
    }]);
    expect(dispatch.error).toBeNull();
    expect(dispatch.value.sentCount).toBe(1);
    expect(dispatch.value.newLogs.map((log) => log.memberId)).toEqual([frozen.memberId]);
    const afterDispatch = await storageSnapshot(page);
    expect(JSON.parse(afterDispatch.balcha_gym_sms_logs)).toHaveLength(3);
    expect((await callService(page, 'getPendingSmsMembers')).value).toHaveLength(0);

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '{corrupt integration SMS history'));
    const corruptRaw = (await storageSnapshot(page)).balcha_gym_sms_logs;
    const failedDispatch = await callService(page, 'autoDispatchSmsReminders', [{
      lang: 'en',
      actor,
    }]);
    expect(failedDispatch.code).toBe('smsStorageUnavailable');
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(corruptRaw);

    await page.reload();
    await expect(page.getByRole('alert')).toContainText(/storage is unavailable/i);
    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    await logout(page);
    await login(page, RECEPTIONIST, { installClock: false });
    const receptionistBulk = await callService(page, 'autoDispatchSmsReminders', [{
      lang: 'en',
      actor: OWNER,
    }]);
    expect(receptionistBulk.code).toBe('ownerAuthorizationRequired');
    const receptionistManual = await callService(page, 'sendSmsNotification', [
      pending._id,
      'Synthetic integration desk reminder',
      OWNER,
    ]);
    expect(receptionistManual.error).toBeNull();
    expect(receptionistManual.value.type).toBe('Desk Portal Dispatch');
  });

  test('unauthenticated service mutations reject caller-supplied actor identities without writes', async ({ page }) => {
    await page.clock.install({ time: new Date(CONTROLLED_NOW) });
    await page.goto('/login');
    const member = makeMember({
      id: 'e2e-integration-service-auth',
      memberId: 'GYM-9851',
      name: 'E2E Integration Service Authorization',
    });
    await seedData(page, {
      members: [member],
      payments: [makePayment(member, { id: 'p-e2e-integration-service-auth' })],
      lockers: [makeLocker()],
    });

    const beforeRejectedCalls = await storageSnapshot(page);
    const rejectedMutations = await Promise.all([
      callService(page, 'scanMember', [
        member.memberId,
        { actor: OWNER, forceAllow: true },
      ]),
      callService(page, 'createMember', [{
        fullName: 'E2E Unauthenticated Service Registration',
        phone: '0912345798',
        plan: 'monthly',
        joinDate: TODAY,
        amount: 800,
        method: 'cash',
        actor: OWNER,
      }]),
      callService(page, 'renewMember', [
        member._id,
        { plan: 'monthly', amount: 800, method: 'cash', actor: OWNER },
      ]),
      callService(page, 'archiveMember', [
        member._id,
        {
          reason: 'Forged owner service call',
          date: TODAY,
          actor: OWNER,
        },
      ]),
      callService(page, 'assignLockerSlot', [{
        lockerNumber: 1,
        slotIndex: 0,
        memberId: member._id,
      }]),
      callService(page, 'autoDispatchSmsReminders', [{ lang: 'en', actor: OWNER }]),
      callService(page, 'sendSmsNotification', [
        member._id,
        'Unauthenticated SMS attempt',
        OWNER,
      ]),
    ]);
    expect(rejectedMutations.map((result) => result.error).every(Boolean)).toBe(true);
    expect(await storageSnapshot(page)).toEqual(beforeRejectedCalls);
  });

  test('storage-backed member and payment updates synchronize to a second isolated page and survive refresh', async ({ page, context }) => {
    await login(page);
    const secondPage = await context.newPage();
    await secondPage.clock.install({ time: new Date(CONTROLLED_NOW) });
    await secondPage.clock.setFixedTime(new Date(CONTROLLED_NOW));
    await secondPage.goto('/');
    await expect(secondPage.getByRole('button', { name: 'Log Out' })).toBeVisible();

    await page.goto('/register');
    await page.locator('input[name="fullName"]').fill('E2E Cross-Tab Integration Member');
    await page.locator('input[name="phone"]').fill('0912345799');
    await page.locator('input[name="joinDate"]').fill(TODAY);
    await page.getByRole('button', { name: 'Complete Registration & Print Pass' }).click();
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

    const memberRow = secondPage.getByRole('row').filter({
      hasText: 'E2E Cross-Tab Integration Member',
    });
    await expect(memberRow).toBeVisible();
    const pageOne = await storageSnapshot(page);
    const pageTwo = await storageSnapshot(secondPage);
    expect(pageTwo.balcha_gym_members).toBe(pageOne.balcha_gym_members);
    expect(pageTwo.balcha_gym_payments).toBe(pageOne.balcha_gym_payments);

    await secondPage.reload();
    await expect(secondPage.getByRole('row').filter({
      hasText: 'E2E Cross-Tab Integration Member',
    })).toBeVisible();
    expect(await storageSnapshot(secondPage)).toEqual(pageOne);
    await secondPage.close();
  });
});

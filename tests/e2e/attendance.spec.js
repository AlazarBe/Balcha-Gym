import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_MORNING = '2026-06-15T04:00:00.000Z';
const TODAY = '2026-06-15';
const OWNER = { identifier: '0900000001', password: 'e2e-only-owner', id: 'e2e-owner' };
const RECEPTIONIST = { identifier: '0900000002', password: 'e2e-only-desk', id: 'e2e-reception' };
const MEMBER_ID = 'e2e-attendance-target';
const MEMBER_CODE = 'GYM-9101';
const MEMBER_NAME = 'E2E Attendance Target';

function makeMember({
  id = MEMBER_ID,
  code = MEMBER_CODE,
  name = MEMBER_NAME,
  expiryDate = '2026-06-20',
  isFrozen = false,
  isArchived = false,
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
    address: '',
    emergencyContact: '',
    balanceDue: 0,
    balanceVersion: 1,
    historicalUnpaidDebt: 0,
    historicalUnpaidDebts: [],
    isFrozen,
    freezeState: null,
    freezeHistory: [],
    isArchived,
    archivedAt: null,
    archiveDateKey: null,
    archiveReason: null,
    archivedBy: null,
    archiveHistory: [],
  };
}

function makeAttendance({
  id = 'a-e2e-attendance-1',
  member = MEMBER_ID,
  date = TODAY,
  checkIn = CONTROLLED_MORNING,
  checkOut = null,
} = {}) {
  return { _id: id, member, date, checkIn, checkOut };
}

async function login(page, staff = OWNER, time = CONTROLLED_MORNING) {
  await page.clock.install({ time: new Date(time) });
  await page.clock.setFixedTime(new Date(time));
  await page.goto('/login');
  await page.getByPlaceholder('e.g. 0911000000').fill(staff.identifier);
  await page.locator('input[type="password"]').fill(staff.password);
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}/`);
}

async function seedData(page, { members = [], attendance = [] } = {}) {
  return page.evaluate(({ additionalMembers, visits }) => {
    const membersBefore = JSON.parse(localStorage.getItem('balcha_gym_members'));
    const paymentsBefore = localStorage.getItem('balcha_gym_payments');
    localStorage.setItem(
      'balcha_gym_members',
      JSON.stringify([...additionalMembers, ...membersBefore]),
    );
    localStorage.setItem('balcha_gym_attendance', JSON.stringify(visits));
    return { membersBefore, paymentsBefore };
  }, { additionalMembers: members, visits: attendance });
}

async function snapshot(page) {
  return page.evaluate(() => ({
    attendance: localStorage.getItem('balcha_gym_attendance'),
    members: localStorage.getItem('balcha_gym_members'),
    payments: localStorage.getItem('balcha_gym_payments'),
  }));
}

async function storedAttendance(page) {
  return page.evaluate(() => JSON.parse(localStorage.getItem('balcha_gym_attendance')));
}

async function scan(page, memberCode) {
  const input = page.getByPlaceholder('Enter ID (e.g. GYM-0001) or phone...');
  const form = input.locator('xpath=ancestor::form');
  await input.fill(memberCode);
  await form.getByRole('button', { name: 'Lookup Member' }).click();
}

function attendanceRow(page, memberCode = MEMBER_CODE) {
  return page.getByRole('row').filter({ hasText: memberCode });
}

async function navigateByLink(page, name, path) {
  await page.getByRole('link', { name, exact: true }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}${path}`);
}

test.describe('attendance check-in through Scan / Check-In', () => {
  test('active member check-in persists with local date and timestamp', async ({ page }) => {
    await login(page);
    const { membersBefore, paymentsBefore } = await seedData(page, {
      members: [makeMember()],
    });

    await page.goto('/scan');
    await expect(page.locator('h1', { hasText: 'QR Code Scanner' })).toBeVisible();
    await scan(page, MEMBER_CODE);
    await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
    await expect(page.getByRole('heading', { name: MEMBER_NAME })).toBeVisible();

    const attendance = await storedAttendance(page);
    expect(attendance).toHaveLength(1);
    expect(attendance[0]).toMatchObject({
      _id: expect.stringMatching(/^a-/),
      member: MEMBER_ID,
      date: TODAY,
      checkIn: CONTROLLED_MORNING,
      checkOut: null,
      checkedInBy: { id: OWNER.id, name: 'E2E Artificial Owner', role: 'admin' },
    });
    expect(Object.keys(attendance[0]).sort()).toEqual([
      '_id',
      'checkIn',
      'checkOut',
      'checkedInBy',
      'date',
      'member',
    ]);
    expect(JSON.parse((await page.evaluate(() => localStorage.getItem('balcha_auth_user')))).id)
      .toBe(OWNER.id);
    expect(await page.evaluate(() => localStorage.getItem('balcha_gym_members')))
      .toBe(JSON.stringify([makeMember(), ...membersBefore]));
    expect(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')))
      .toBe(paymentsBefore);

    await navigateByLink(page, 'Daily Attendance', '/attendance');
    const row = attendanceRow(page);
    await expect(row).toBeVisible();
    await expect(row).toContainText('7:00:00 AM');
    await page.reload();
    await expect(attendanceRow(page)).toBeVisible();
    expect(await storedAttendance(page)).toEqual(attendance);
  });

  test('expired, frozen, and archived members are denied without attendance writes', async ({ page }) => {
    await login(page);
    const members = [
      makeMember({ id: 'e2e-expired', code: 'GYM-9102', name: 'E2E Expired', expiryDate: '2026-06-10' }),
      makeMember({ id: 'e2e-frozen', code: 'GYM-9103', name: 'E2E Frozen', isFrozen: true }),
      makeMember({ id: 'e2e-archived', code: 'GYM-9104', name: 'E2E Archived', isArchived: true }),
    ];
    await seedData(page, { members });
    await page.goto('/scan');

    const cases = [
      { code: 'GYM-9102', heading: /MEMBERSHIP EXPIRED/ },
      { code: 'GYM-9103', heading: /MEMBERSHIP FROZEN/ },
      { code: 'GYM-9104', heading: /MEMBERSHIP ARCHIVED/ },
    ];
    for (const { code, heading } of cases) {
      const before = await snapshot(page);
      await scan(page, code);
      await expect(page.getByRole('heading', { name: heading })).toBeVisible();
      await expect(page.getByText(/Not Logged \(Access Blocked\)/)).toBeVisible();
      expect(await snapshot(page)).toEqual(before);
      await page.getByRole('button', { name: 'Clear' }).click();
    }
  });

  test('empty and unknown member references do not create attendance records', async ({ page }) => {
    await login(page);
    await seedData(page, { members: [makeMember()] });
    await page.goto('/scan');
    const before = await snapshot(page);
    const form = page.getByPlaceholder('Enter ID (e.g. GYM-0001) or phone...')
      .locator('xpath=ancestor::form');

    await form.getByRole('button', { name: 'Lookup Member' }).click();
    expect(await snapshot(page)).toEqual(before);

    await scan(page, 'GYM-9999');
    await expect(page.getByText('No member found with ID: GYM-9999')).toBeVisible();
    expect(await snapshot(page)).toEqual(before);
  });

  test('duplicate check-in is prevented, then a later same-day session preserves both visits', async ({ page }) => {
    await login(page);
    const { membersBefore, paymentsBefore } = await seedData(page, {
      members: [makeMember()],
    });
    await page.goto('/scan');

    await scan(page, MEMBER_CODE);
    await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
    const firstRecord = (await storedAttendance(page))[0];
    expect(firstRecord.checkedInBy).toMatchObject({
      id: OWNER.id,
      name: 'E2E Artificial Owner',
      role: 'admin',
    });

    await scan(page, MEMBER_CODE);
    await expect(page.getByText(/ALREADY SCANNED TODAY AT/)).toBeVisible();
    await expect(page.getByText(/duplicate active check-in prevented/i)).toBeVisible();
    expect(await storedAttendance(page)).toEqual([firstRecord]);

    await navigateByLink(page, 'Daily Attendance', '/attendance');
    const firstRow = attendanceRow(page);
    await page.clock.setFixedTime(new Date('2026-06-15T04:30:00.000Z'));
    await firstRow.getByRole('button', { name: 'Check Out' }).click();
    await expect(page.getByText(/Checked out E2E Attendance Target/)).toBeVisible();
    const firstCheckedOut = (await storedAttendance(page))[0];
    expect(firstCheckedOut.checkOut).toBe('2026-06-15T04:30:00.000Z');

    await navigateByLink(page, 'Scan / Check-In', '/scan');
    await scan(page, MEMBER_CODE);
    await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
    const visits = await storedAttendance(page);
    expect(visits).toHaveLength(2);
    expect(visits[0]._id).not.toBe(firstRecord._id);
    expect(visits[0].checkedInBy.id).toBe(OWNER.id);
    expect(visits[1].checkedInBy.id).toBe(OWNER.id);
    expect(visits[1]).toEqual(firstCheckedOut);
    expect(new Set(visits.map((visit) => visit._id)).size).toBe(visits.length);

    await navigateByLink(page, 'Daily Attendance', '/attendance');
    const secondRow = attendanceRow(page);
    await page.clock.setFixedTime(new Date('2026-06-15T05:00:00.000Z'));
    await secondRow.getByRole('button', { name: 'Check Out' }).click();
    await expect(page.getByText(/Checked out E2E Attendance Target/)).toBeVisible();
    const completedVisits = await storedAttendance(page);
    expect(completedVisits).toHaveLength(2);
    expect(completedVisits.every((visit) => Boolean(visit.checkIn && visit.checkOut))).toBe(true);
    expect(await page.evaluate(() => localStorage.getItem('balcha_gym_members')))
      .toBe(JSON.stringify([makeMember(), ...membersBefore]));
    expect(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')))
      .toBe(paymentsBefore);
  });
});

test.describe('attendance checkout validation', () => {
  test('no active check-in means the attendance UI offers no checkout action', async ({ page }) => {
    await login(page);
    await seedData(page, { members: [makeMember()] });
    await page.goto('/attendance');

    await expect(page.getByText(/Daily Visits \(0\)/)).toBeVisible();
    await expect(page.getByRole('button', { name: 'Check Out' })).toHaveCount(0);
    expect(await storedAttendance(page)).toEqual([]);
  });

  test('a stale checkout reference is rejected without changing the current attendance snapshot', async ({ page }) => {
    await login(page);
    await seedData(page, {
      members: [makeMember()],
      attendance: [makeAttendance({ id: 'a-e2e-stale-reference' })],
    });
    await page.goto('/attendance');
    const staleRow = attendanceRow(page);
    await expect(staleRow).toBeVisible();

    await page.evaluate(() => localStorage.setItem('balcha_gym_attendance', '[]'));
    const beforeCheckout = await snapshot(page);
    await expect(staleRow.getByRole('button', { name: 'Check Out' })).toBeVisible();
    await staleRow.getByRole('button', { name: 'Check Out' }).click();

    await expect(page.getByText('Attendance record not found')).toBeVisible();
    expect(await snapshot(page)).toEqual(beforeCheckout);
  });

  test('duplicate checkout from a stale row is rejected without another write', async ({ page }) => {
    await login(page);
    const completed = makeAttendance({
      id: 'a-e2e-already-completed',
      checkOut: '2026-06-15T04:30:00.000Z',
    });
    await seedData(page, {
      members: [makeMember()],
      attendance: [makeAttendance({ id: completed._id })],
    });
    await page.goto('/attendance');
    const staleRow = attendanceRow(page);
    await expect(staleRow).toBeVisible();

    await page.evaluate((record) => {
      localStorage.setItem('balcha_gym_attendance', JSON.stringify([record]));
    }, completed);
    const beforeCheckout = await snapshot(page);
    await staleRow.getByRole('button', { name: 'Check Out' }).click();

    await expect(page.getByText('Member has already been checked out for this attendance record.'))
      .toBeVisible();
    expect(await snapshot(page)).toEqual(beforeCheckout);
  });

  test('historical checkout earlier than check-in is rejected without corrupting history', async ({ page }) => {
    await login(page);
    const historicalVisit = makeAttendance({
      id: 'a-e2e-history-order',
      date: '2026-06-14',
      checkIn: '2026-06-14T07:00:00.000Z',
    });
    await seedData(page, {
      members: [makeMember()],
      attendance: [historicalVisit],
    });
    await page.goto('/attendance');
    await page.locator('input[type="date"]').fill('2026-06-14');
    const row = attendanceRow(page);
    await expect(row).toBeVisible();
    await row.getByRole('button', { name: 'Check Out' }).click();
    const checkoutInput = row.locator('input[type="time"]');
    await expect(checkoutInput).toBeVisible();
    await checkoutInput.fill('09:59');
    const beforeCheckout = await snapshot(page);

    await row.getByRole('button', { name: 'Save' }).click();

    await expect(page.getByText('Check-out time cannot be earlier than check-in time.')).toBeVisible();
    expect(await snapshot(page)).toEqual(beforeCheckout);
  });
});

test.describe('operating hours and staff authorization', () => {
  const boundaryCases = [
    { time: '2026-06-15T02:29:00.000Z', label: '05:29', allowed: false },
    { time: '2026-06-15T02:30:00.000Z', label: '05:30', allowed: true },
    { time: '2026-06-15T05:00:00.000Z', label: '08:00', allowed: true },
    { time: '2026-06-15T05:01:00.000Z', label: '08:01', allowed: false },
    { time: '2026-06-15T11:59:00.000Z', label: '14:59', allowed: false },
    { time: '2026-06-15T12:00:00.000Z', label: '15:00', allowed: true },
    { time: '2026-06-15T17:00:00.000Z', label: '20:00', allowed: true },
    { time: '2026-06-15T17:01:00.000Z', label: '20:01', allowed: false },
  ];

  test('Receptionist check-in follows every inclusive operating-hours boundary', async ({ page }) => {
    await login(page, RECEPTIONIST, boundaryCases[0].time);
    const members = boundaryCases.map(({ label }, index) => makeMember({
      id: `e2e-hours-${index}`,
      code: `GYM-${9200 + index}`,
      name: `E2E Hours ${label}`,
    }));
    await seedData(page, { members });
    await page.goto('/scan');
    await expect(page.getByText('Hours Check: Strict Hours Enforced')).toBeVisible();

    for (let index = 0; index < boundaryCases.length; index += 1) {
      const boundary = boundaryCases[index];
      await page.clock.setFixedTime(new Date(boundary.time));
      const before = await storedAttendance(page);
      await scan(page, members[index].memberId);

      if (boundary.allowed) {
        await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
        const after = await storedAttendance(page);
        expect(after).toHaveLength(before.length + 1);
        expect(after[0]).toMatchObject({
          member: members[index]._id,
          date: TODAY,
          checkIn: boundary.time,
          checkOut: null,
          checkedInBy: {
            id: RECEPTIONIST.id,
            name: 'E2E Artificial Receptionist',
            role: 'front_desk',
          },
        });
      } else {
        await expect(page.getByRole('heading', { name: /GYM CLOSED.*ENTRY DENIED/ })).toBeVisible();
        expect(await storedAttendance(page)).toEqual(before);
      }

      await page.getByRole('button', { name: 'Clear' }).click();
    }
  });

  test('Owner bypass allows check-in when open, and disabling it restores strict hours', async ({ page }) => {
    await login(page, OWNER, '2026-06-15T06:00:00.000Z');
    const members = [
      makeMember({ id: 'e2e-owner-hours-1', code: 'GYM-9301', name: 'E2E Owner Hours One' }),
      makeMember({ id: 'e2e-owner-hours-2', code: 'GYM-9302', name: 'E2E Owner Hours Two' }),
    ];
    await seedData(page, { members });
    await page.goto('/scan');
    const hoursToggle = page.getByRole('button', { name: /Hours Check:/ });
    await expect(hoursToggle).toContainText('Strict Hours');

    await scan(page, members[0].memberId);
    await expect(page.getByRole('heading', { name: /GYM CLOSED.*ENTRY DENIED/ })).toBeVisible();
    expect(await storedAttendance(page)).toEqual([]);
    await page.getByRole('button', { name: 'Clear' }).click();

    await hoursToggle.click();
    await expect(page.getByRole('button', { name: /Owner Bypass \(Always Open\)/ })).toBeVisible();
    await scan(page, members[0].memberId);
    await expect(page.getByRole('heading', { name: 'ACCESS GRANTED' })).toBeVisible();
    expect(await storedAttendance(page)).toHaveLength(1);
    await page.getByRole('button', { name: 'Clear' }).click();

    await page.getByRole('button', { name: /Owner Bypass \(Always Open\)/ }).click();
    await expect(page.getByRole('button', { name: /Hours Check:.*Strict Hours/ })).toBeVisible();
    await scan(page, members[1].memberId);
    await expect(page.getByRole('heading', { name: /GYM CLOSED.*ENTRY DENIED/ })).toBeVisible();
    expect((await storedAttendance(page)).map((visit) => visit.member))
      .toEqual([members[0]._id]);
  });

  test('Receptionist cannot enable Owner bypass and remains blocked outside hours', async ({ page }) => {
    await login(page, RECEPTIONIST, '2026-06-15T06:00:00.000Z');
    await seedData(page, { members: [makeMember()] });
    await page.goto('/scan');

    await expect(page.getByText('Hours Check: Strict Hours Enforced')).toBeVisible();
    await expect(page.getByRole('button', { name: /Hours Check:/ })).toHaveCount(0);
    await scan(page, MEMBER_CODE);
    await expect(page.getByRole('heading', { name: /GYM CLOSED.*ENTRY DENIED/ })).toBeVisible();
    expect(await storedAttendance(page)).toEqual([]);
  });

  test('deactivated staff cannot check in and the invalid stored session is cleared', async ({ page }) => {
    await login(page, RECEPTIONIST);
    await seedData(page, { members: [makeMember()] });
    await page.goto('/scan');
    await page.evaluate(() => {
      const staff = JSON.parse(localStorage.getItem('balcha_staff_db'));
      localStorage.setItem(
        'balcha_staff_db',
        JSON.stringify(staff.map((entry) => (
          entry.id === 'e2e-reception' ? { ...entry, status: 'deactivated' } : entry
        ))),
      );
    });
    const before = await snapshot(page);
    await scan(page, MEMBER_CODE);

    await expect(page.getByText('Staff authentication required to process member check-in.')).toBeVisible();
    expect(await snapshot(page)).toEqual(before);
    expect(await page.evaluate(() => localStorage.getItem('balcha_auth_user'))).toBeNull();
  });
});

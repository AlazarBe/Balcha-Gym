import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_NOW = '2026-06-15T04:00:00.000Z';
const MEMBER_ONE_ID = 'e2e-locker-member-one';
const MEMBER_TWO_ID = 'e2e-locker-member-two';
const MEMBER_THREE_ID = 'e2e-locker-member-three';
const ARCHIVED_MEMBER_ID = 'e2e-locker-archived-member';
const MEMBER_ONE_NAME = 'E2E Locker Member One';
const MEMBER_TWO_NAME = 'E2E Locker Member Two';
const MEMBER_THREE_NAME = 'E2E Locker Member Three';

const STORAGE_KEYS = [
  'balcha_gym_members',
  'balcha_gym_payments',
  'balcha_gym_attendance',
  'balcha_gym_lockers',
  'balcha_staff_db',
];

function makeMember({
  id = MEMBER_ONE_ID,
  memberId = 'GYM-9701',
  name = MEMBER_ONE_NAME,
  isArchived = false,
} = {}) {
  return {
    _id: id,
    memberId,
    fullName: name,
    phone: '0900000081',
    photoUrl: '',
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2026-07-15',
    address: '',
    emergencyContact: '',
    balanceDue: 0,
    balanceVersion: 1,
    historicalUnpaidDebt: 0,
    historicalUnpaidDebts: [],
    isFrozen: false,
    freezeState: null,
    freezeHistory: [],
    isArchived,
    archivedAt: isArchived ? '2026-06-01T10:00:00.000Z' : null,
    archiveDateKey: isArchived ? '2026-06-01' : null,
    archiveReason: isArchived ? 'Synthetic archived fixture' : null,
    archivedBy: null,
    archiveHistory: [],
  };
}

function makeLocker(id, number, slots = [null, null, null, null], extra = {}) {
  return { id, number, capacity: 4, slots, ...extra };
}

function makePayment(memberId, id, amount = 800) {
  return {
    _id: id,
    member: memberId,
    amount,
    method: 'cash',
    coversUntil: '2026-07-15',
    isPartial: false,
    balanceDue: 0,
    isInstallment: false,
    priorUnpaidPreserved: 0,
    balanceTrackedOnMember: true,
    createdAt: '2026-06-01T10:00:00.000Z',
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

async function login(page, { role = 'owner' } = {}) {
  await page.clock.install({ time: new Date(CONTROLLED_NOW) });
  await page.goto('/login');
  const credentials = role === 'receptionist'
    ? { phone: '0900000002', password: 'e2e-only-desk' }
    : { phone: '0900000001', password: 'e2e-only-owner' };
  await page.getByPlaceholder('e.g. 0911000000').fill(credentials.phone);
  await page.locator('input[type="password"]').fill(credentials.password);
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page.getByRole('button', { name: 'Log Out' })).toBeVisible();
}

async function seedData(page, {
  members = [makeMember(), makeMember({
    id: MEMBER_TWO_ID,
    memberId: 'GYM-9702',
    name: MEMBER_TWO_NAME,
  })],
  lockers = [
    makeLocker('e2e-locker-1', 1),
    makeLocker('e2e-locker-2', 2),
  ],
  payments = [],
  attendance = [],
} = {}) {
  await page.evaluate(({ memberRecords, lockerRecords, paymentRecords, attendanceRecords }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(memberRecords));
    localStorage.setItem('balcha_gym_lockers', JSON.stringify(lockerRecords));
    localStorage.setItem('balcha_gym_payments', JSON.stringify(paymentRecords));
    localStorage.setItem('balcha_gym_attendance', JSON.stringify(attendanceRecords));
  }, {
    memberRecords: members,
    lockerRecords: lockers,
    paymentRecords: payments,
    attendanceRecords: attendance,
  });
}

async function storageSnapshot(page) {
  return page.evaluate((keys) => Object.fromEntries(
    keys.map((key) => [key, localStorage.getItem(key)]),
  ), STORAGE_KEYS);
}

async function openLockers(page) {
  await page.goto('/lockers');
  await expect(page.getByRole('heading', { name: 'Shoe Locker Grid' })).toBeVisible();
}

function lockerCard(page, number) {
  return page.locator('div.bg-gym-card')
    .filter({ has: page.getByText(`Locker #${number}`, { exact: true }) })
    .first();
}

async function openAssignment(page, lockerNumber, slotNumber) {
  await lockerCard(page, lockerNumber)
    .getByRole('button', { name: new RegExp(`Assign Member \\(Slot ${slotNumber}\\)`) })
    .click();
  await expect(page.getByRole('heading', {
    name: `Assign Member to Locker #${lockerNumber} (Slot ${slotNumber})`,
  })).toBeVisible();
}

async function chooseMember(page, name) {
  const row = page.getByText(name, { exact: true }).locator('xpath=../../..');
  await row.getByRole('button', { name: 'Assign', exact: true }).click();
}

async function releaseSlot(page, lockerNumber, slotNumber, dangling = false) {
  const title = dangling
    ? 'Release dangling reference slot'
    : "Release slot (Remove member's shoes)";
  const releaseButtons = lockerCard(page, lockerNumber).getByTitle(title);
  const releaseButton = dangling ? releaseButtons.first() : releaseButtons.nth(slotNumber - 1);
  page.once('dialog', (dialog) => dialog.accept());
  await releaseButton.click();
  await expect(page.getByText('Locker slot released successfully!')).toBeVisible();
}

async function archiveMember(page) {
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Archive Member (Soft Cancel)' })).toBeVisible();
  await page.locator('textarea').first().fill('Synthetic locker integration test');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
  await expect(page.getByText(/Member archived cleanly/)).toBeVisible();
}

async function restoreMember(page) {
  await page.getByRole('button', { name: 'Restore Member', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Restore Archived Member' })).toBeVisible();
  await page.locator('textarea').first().fill('Synthetic locker member restored');
  await page.getByRole('button', { name: 'Confirm Restore' }).click();
  await expect(page.getByText('Member restored from archive. Original expiry date preserved.'))
    .toBeVisible();
}

async function invokeLockerServices(page, calls) {
  return page.evaluate(async (serviceCalls) => {
    const api = await import('/src/api/client.js');
    const results = [];
    for (const { method, args } of serviceCalls) {
      try {
        await api[method](...args);
        results.push({ method, error: null });
      } catch (error) {
        results.push({ method, error: error.message });
      }
    }
    return results;
  }, calls);
}

test.describe('locker management through the isolated browser UI', () => {
  test('Owner assigns a locker, persists the slot reference, and excludes already-assigned members', async ({ page }) => {
    await login(page);
    const memberOne = makeMember();
    const memberTwo = makeMember({
      id: MEMBER_TWO_ID,
      memberId: 'GYM-9702',
      name: MEMBER_TWO_NAME,
    });
    const lockers = [
      makeLocker('e2e-locker-1', 1, [null, MEMBER_TWO_ID, null, null]),
      makeLocker('e2e-locker-2', 2),
    ];
    const payments = [makePayment(MEMBER_ONE_ID, 'p-e2e-locker-one'), makePayment(MEMBER_TWO_ID, 'p-e2e-locker-two')];
    const attendance = [
      makeAttendance(MEMBER_ONE_ID, 'a-e2e-locker-one'),
      makeAttendance(MEMBER_TWO_ID, 'a-e2e-locker-two'),
    ];
    await seedData(page, { members: [memberOne, memberTwo], lockers, payments, attendance });
    const before = await storageSnapshot(page);
    await openLockers(page);

    await openAssignment(page, 1, 1);
    await chooseMember(page, MEMBER_ONE_NAME);
    await expect(page.getByText('Member successfully assigned to locker!')).toBeVisible();

    let after = await storageSnapshot(page);
    let storedLockers = JSON.parse(after.balcha_gym_lockers);
    expect(storedLockers[0].slots).toEqual([MEMBER_ONE_ID, MEMBER_TWO_ID, null, null]);
    expect(storedLockers[1]).toEqual(lockers[1]);
    expect(after.balcha_gym_members).toBe(before.balcha_gym_members);
    expect(after.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(after.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(new Set(storedLockers.map((locker) => locker.id)).size).toBe(storedLockers.length);
    expect(storedLockers.flatMap((locker) => locker.slots).filter((slot) => slot === MEMBER_ONE_ID))
      .toHaveLength(1);

    await page.reload();
    await expect(lockerCard(page, 1).getByText(MEMBER_ONE_NAME, { exact: true })).toBeVisible();
    await page.goto(`/members/${MEMBER_ONE_ID}`);
    await expect(page.getByText('Locker #01 (Slot 1)', { exact: true })).toBeVisible();
    const memberAfterAssignment = JSON.parse((await storageSnapshot(page)).balcha_gym_members)
      .find((member) => member._id === MEMBER_ONE_ID);
    expect(memberAfterAssignment.lockerId).toBeUndefined();

    await openLockers(page);
    await openAssignment(page, 1, 3);
    await page.getByPlaceholder('Type member name, phone or ID...').fill(MEMBER_ONE_NAME);
    await expect(page.getByText('No unassigned members found.')).toBeVisible();
    after = await storageSnapshot(page);
    storedLockers = JSON.parse(after.balcha_gym_lockers);
    expect(storedLockers[0].slots).toEqual([MEMBER_ONE_ID, MEMBER_TWO_ID, null, null]);

    await page.reload();
    await releaseSlot(page, 1, 1);
    storedLockers = JSON.parse((await storageSnapshot(page)).balcha_gym_lockers);
    expect(storedLockers[0].slots).toEqual([null, MEMBER_TWO_ID, null, null]);
  });

  test('Receptionist can release and reassign through the UI without changing other assignments', async ({ page }) => {
    await login(page, { role: 'receptionist' });
    const members = [
      makeMember(),
      makeMember({ id: MEMBER_TWO_ID, memberId: 'GYM-9702', name: MEMBER_TWO_NAME }),
    ];
    const lockers = [
      makeLocker('e2e-locker-1', 1, [MEMBER_ONE_ID, null, null, null]),
      makeLocker('e2e-locker-2', 2, [MEMBER_TWO_ID, null, null, null]),
    ];
    const payments = [makePayment(MEMBER_ONE_ID, 'p-e2e-release-one')];
    const attendance = [makeAttendance(MEMBER_ONE_ID, 'a-e2e-release-one')];
    await seedData(page, { members, lockers, payments, attendance });
    await openLockers(page);
    const before = await storageSnapshot(page);

    await releaseSlot(page, 1, 1);
    let current = JSON.parse((await storageSnapshot(page)).balcha_gym_lockers);
    expect(current[0].slots).toEqual([null, null, null, null]);
    expect(current[1].slots[0]).toBe(MEMBER_TWO_ID);

    await page.reload();
    await openAssignment(page, 2, 2);
    await chooseMember(page, MEMBER_ONE_NAME);
    await expect(page.getByText('Member successfully assigned to locker!')).toBeVisible();
    current = JSON.parse((await storageSnapshot(page)).balcha_gym_lockers);
    expect(current[0].slots[0]).toBeNull();
    expect(current[1].slots).toEqual([MEMBER_TWO_ID, MEMBER_ONE_ID, null, null]);
    expect(current.flatMap((locker) => locker.slots).filter((slot) => slot === MEMBER_ONE_ID))
      .toHaveLength(1);

    await page.reload();
    await expect(lockerCard(page, 2).getByText(MEMBER_ONE_NAME, { exact: true })).toBeVisible();
    await releaseSlot(page, 2, 2);
    const afterFinalRelease = await storageSnapshot(page);
    current = JSON.parse(afterFinalRelease.balcha_gym_lockers);
    expect(current[1].slots).toEqual([MEMBER_TWO_ID, null, null, null]);
    expect(afterFinalRelease.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterFinalRelease.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(afterFinalRelease.balcha_gym_members).toBe(before.balcha_gym_members);

    await page.reload();
    await expect(lockerCard(page, 2).getByText(MEMBER_ONE_NAME, { exact: true })).toHaveCount(0);
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_lockers)[1].slots[1]).toBeNull();
    const beforeRepeatedRelease = await storageSnapshot(page);
    const repeatedRelease = await invokeLockerServices(page, [{
      method: 'releaseLockerSlot',
      args: [{ lockerNumber: 2, slotIndex: 1 }],
    }]);
    expect(repeatedRelease[0].error).toBeNull();
    expect(await storageSnapshot(page)).toEqual(beforeRepeatedRelease);
  });

  test('a stale assignment modal cannot overwrite a locker occupied after it opened', async ({ page }) => {
    await login(page);
    const members = [
      makeMember(),
      makeMember({ id: MEMBER_TWO_ID, memberId: 'GYM-9702', name: MEMBER_TWO_NAME }),
      makeMember({ id: MEMBER_THREE_ID, memberId: 'GYM-9703', name: MEMBER_THREE_NAME }),
    ];
    await seedData(page, {
      members,
      lockers: [makeLocker('e2e-locker-1', 1), makeLocker('e2e-locker-2', 2)],
    });
    await openLockers(page);
    await openAssignment(page, 1, 1);

    await page.evaluate((occupantId) => {
      const lockers = JSON.parse(localStorage.getItem('balcha_gym_lockers'));
      lockers[0].slots[0] = occupantId;
      localStorage.setItem('balcha_gym_lockers', JSON.stringify(lockers));
    }, MEMBER_TWO_ID);
    const beforeRejectedAttempt = await storageSnapshot(page);

    await chooseMember(page, MEMBER_THREE_NAME);
    await expect(page.getByText(/Locker #1 \(Slot 1\) is already occupied/i)).toBeVisible();
    expect(await storageSnapshot(page)).toEqual(beforeRejectedAttempt);
  });

  test('rapid repeated assignment creates a single locker-to-member reference', async ({ page }) => {
    await login(page);
    await seedData(page, {
      members: [makeMember()],
      lockers: [makeLocker('e2e-locker-1', 1)],
    });
    await openLockers(page);
    await openAssignment(page, 1, 1);
    const memberRow = page.getByText(MEMBER_ONE_NAME, { exact: true }).locator('xpath=../../..');
    await memberRow.getByRole('button', { name: 'Assign', exact: true }).dblclick({ delay: 30 });
    await expect(page.getByText('Member successfully assigned to locker!')).toBeVisible();
    await expect.poll(async () => {
      const lockers = JSON.parse((await storageSnapshot(page)).balcha_gym_lockers);
      return lockers.flatMap((locker) => locker.slots)
        .filter((slot) => slot === MEMBER_ONE_ID).length;
    }).toBe(1);
  });

  test('invalid member, locker, occupied-slot, archived-member, and malformed-slot assignments make no writes', async ({ page }) => {
    await login(page);
    const members = [
      makeMember(),
      makeMember({ id: MEMBER_TWO_ID, memberId: 'GYM-9702', name: MEMBER_TWO_NAME }),
      makeMember({
        id: ARCHIVED_MEMBER_ID,
        memberId: 'GYM-9704',
        name: 'E2E Archived Locker Member',
        isArchived: true,
      }),
    ];
    await seedData(page, {
      members,
      lockers: [
        makeLocker('e2e-locker-1', 1, [MEMBER_ONE_ID, null, null, null]),
        makeLocker('e2e-locker-2', 2, [MEMBER_TWO_ID, null, null, null]),
        makeLocker('e2e-locker-malformed', 3, null),
      ],
    });
    await openLockers(page);
    const before = await storageSnapshot(page);

    const results = await invokeLockerServices(page, [
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 1, slotIndex: 0, memberId: MEMBER_TWO_ID }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 2, slotIndex: 1, memberId: MEMBER_ONE_ID }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 2, slotIndex: 1, memberId: ARCHIVED_MEMBER_ID }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 2, slotIndex: 1, memberId: 'e2e-missing-member' }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 99, slotIndex: 0, memberId: MEMBER_TWO_ID }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 3, slotIndex: 0, memberId: MEMBER_TWO_ID }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 2, slotIndex: 4, memberId: MEMBER_TWO_ID }],
      },
      {
        method: 'reassignLockerSlot',
        args: [{ lockerNumber: 1, slotIndex: 0, memberId: MEMBER_TWO_ID }],
      },
    ]);
    expect(results.map((result) => result.error)).toEqual([
      expect.stringMatching(/already occupied/i),
      expect.stringMatching(/already assigned/i),
      expect.stringMatching(/archived member/i),
      expect.stringMatching(/member not found/i),
      expect.stringMatching(/not found/i),
      expect.stringMatching(/malformed slot data/i),
      expect.stringMatching(/invalid slot index/i),
      expect.stringMatching(/already occupied/i),
    ]);
    expect(await storageSnapshot(page)).toEqual(before);
  });

  test('archiving releases only that member’s locker and restoration does not reclaim it', async ({ page }) => {
    await login(page);
    const target = makeMember();
    const otherMember = makeMember({
      id: MEMBER_TWO_ID,
      memberId: 'GYM-9702',
      name: MEMBER_TWO_NAME,
    });
    const substitute = makeMember({
      id: MEMBER_THREE_ID,
      memberId: 'GYM-9703',
      name: MEMBER_THREE_NAME,
    });
    const lockers = [
      makeLocker('e2e-locker-1', 1, [MEMBER_ONE_ID, MEMBER_TWO_ID, null, null]),
      makeLocker('e2e-locker-2', 2),
    ];
    const payments = [
      makePayment(MEMBER_ONE_ID, 'p-e2e-archive-target'),
      makePayment(MEMBER_TWO_ID, 'p-e2e-archive-other', 125),
    ];
    const attendance = [
      makeAttendance(MEMBER_ONE_ID, 'a-e2e-archive-target'),
      makeAttendance(MEMBER_TWO_ID, 'a-e2e-archive-other'),
    ];
    await seedData(page, { members: [target, otherMember, substitute], lockers, payments, attendance });
    const before = await storageSnapshot(page);

    await page.goto(`/members/${MEMBER_ONE_ID}`);
    await expect(page.getByRole('heading', { name: MEMBER_ONE_NAME })).toBeVisible();
    await archiveMember(page);
    let afterArchive = await storageSnapshot(page);
    let storedMembers = JSON.parse(afterArchive.balcha_gym_members);
    expect(storedMembers.find((member) => member._id === MEMBER_ONE_ID).isArchived).toBe(true);
    expect(JSON.parse(afterArchive.balcha_gym_lockers)[0].slots)
      .toEqual([null, MEMBER_TWO_ID, null, null]);
    expect(afterArchive.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterArchive.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(storedMembers.find((member) => member._id === MEMBER_TWO_ID)).toEqual(otherMember);

    await page.reload();
    await expect(page.getByText('+ Assign Locker', { exact: true })).toBeVisible();
    await openLockers(page);
    await openAssignment(page, 1, 1);
    await chooseMember(page, MEMBER_THREE_NAME);
    await expect(page.getByText('Member successfully assigned to locker!')).toBeVisible();
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_lockers)[0].slots)
      .toEqual([MEMBER_THREE_ID, MEMBER_TWO_ID, null, null]);

    await page.goto(`/members/${MEMBER_ONE_ID}`);
    await expect(page.getByRole('button', { name: 'Restore Member', exact: true })).toBeVisible();
    await restoreMember(page);
    const afterRestore = await storageSnapshot(page);
    storedMembers = JSON.parse(afterRestore.balcha_gym_members);
    expect(storedMembers.find((member) => member._id === MEMBER_ONE_ID).isArchived).toBe(false);
    expect(JSON.parse(afterRestore.balcha_gym_lockers)[0].slots)
      .toEqual([MEMBER_THREE_ID, MEMBER_TWO_ID, null, null]);
    expect(afterRestore.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterRestore.balcha_gym_attendance).toBe(before.balcha_gym_attendance);

    await page.reload();
    await expect(page.getByText('+ Assign Locker', { exact: true })).toBeVisible();
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_lockers)[0].slots)
      .not.toContain(MEMBER_ONE_ID);
  });

  test('malformed, dangling, archived, duplicate-ID, and unrecognized-status locker records remain recoverable', async ({ page }) => {
    await login(page);
    const activeMember = makeMember();
    const archivedMember = makeMember({
      id: ARCHIVED_MEMBER_ID,
      memberId: 'GYM-9704',
      name: 'E2E Archived Locker Member',
      isArchived: true,
    });
    const lockers = [
      makeLocker('e2e-locker-1', 1, [MEMBER_ONE_ID, 'e2e-ghost-member', null, null]),
      makeLocker('e2e-locker-malformed', 2, null),
      makeLocker('e2e-locker-duplicate', 3, [null, null, null, null]),
      makeLocker('e2e-locker-duplicate', 4, [null, null, null, null]),
      makeLocker('e2e-locker-status', 5, [null, null, null, null], {
        capacity: 0,
        status: 'unavailable',
      }),
      makeLocker('e2e-locker-archived-ref', 6, [ARCHIVED_MEMBER_ID, null, null, null]),
      makeLocker('e2e-locker-duplicate-member-ref', 7, [MEMBER_ONE_ID, null, null, null]),
      { id: 'e2e-locker-missing-slots', number: 8, capacity: 4 },
    ];
    await seedData(page, { members: [activeMember, archivedMember], lockers });
    const before = await storageSnapshot(page);
    const duplicateKeyWarnings = [];
    page.on('console', (message) => {
      if (message.type() === 'error' && /same key/i.test(message.text())) {
        duplicateKeyWarnings.push(message.text());
      }
    });
    await openLockers(page);

    await expect(page.getByText('Dangling Ref (e2e-ghost-member)', { exact: true })).toBeVisible();
    await expect(page.getByText(archivedMember.fullName, { exact: true })).toBeVisible();
    await expect(page.getByText(activeMember.fullName, { exact: true })).toHaveCount(2);
    await expect(lockerCard(page, 2).getByRole('alert')).toHaveText('Malformed slot data — occupancy unavailable');
    await expect(lockerCard(page, 8).getByRole('alert')).toHaveText('Malformed slot data — occupancy unavailable');
    await expect(lockerCard(page, 2).getByText('0 of 4 Slots Filled', { exact: true })).toHaveCount(0);
    await expect(lockerCard(page, 8).getByText('0 of 4 Slots Filled', { exact: true })).toHaveCount(0);
    await expect(lockerCard(page, 3).getByText('0 of 4 Slots Filled', { exact: true })).toBeVisible();
    await expect(lockerCard(page, 1).getByText('2 of 4 Slots Filled', { exact: true })).toBeVisible();
    await expect(lockerCard(page, 5).getByText('0 of 4 Slots Filled', { exact: true })).toBeVisible();
    await expect(page.getByText('Locker #3', { exact: true })).toBeVisible();
    await expect(page.getByText('Locker #4', { exact: true })).toBeVisible();
    expect(duplicateKeyWarnings).toEqual([]);
    expect(await storageSnapshot(page)).toEqual(before);

    const integrity = await page.evaluate(async () => {
      const { auditLockerIntegrity } = await import('/src/api/client.js');
      return auditLockerIntegrity();
    });
    expect(integrity.valid).toBe(false);
    expect(integrity.danglingReferences).toHaveLength(1);
    expect(integrity.danglingReferences[0].rawValue).toBe('e2e-ghost-member');
    expect(integrity.archivedAssignments).toHaveLength(1);
    expect(integrity.duplicateAssignments).toHaveLength(1);
    expect(integrity.duplicateIds).toEqual([{
      id: 'e2e-locker-duplicate',
      lockers: [
        { lockerIndex: 2, lockerNumber: 3 },
        { lockerIndex: 3, lockerNumber: 4 },
      ],
    }]);
    expect(integrity.malformedLockers).toHaveLength(2);

    await page.reload();
    expect(await storageSnapshot(page)).toEqual(before);
    await openAssignment(page, 1, 3);
    await page.getByPlaceholder('Type member name, phone or ID...').fill(archivedMember.fullName);
    await expect(page.getByText('No unassigned members found.')).toBeVisible();
    await page.reload();
    await releaseSlot(page, 1, 2, true);
    const afterExplicitRelease = await storageSnapshot(page);
    expect(JSON.parse(afterExplicitRelease.balcha_gym_lockers)[0].slots)
      .toEqual([MEMBER_ONE_ID, null, null, null]);
    expect(JSON.parse(afterExplicitRelease.balcha_gym_members)).toEqual(
      JSON.parse(before.balcha_gym_members),
    );
    const afterIntegrity = await page.evaluate(async () => {
      const { auditLockerIntegrity } = await import('/src/api/client.js');
      return auditLockerIntegrity();
    });
    expect(afterIntegrity.danglingReferences).toHaveLength(0);
    expect(afterIntegrity.archivedAssignments).toHaveLength(1);
    expect(afterIntegrity.duplicateAssignments).toHaveLength(1);
    expect(afterIntegrity.malformedLockers).toHaveLength(2);
    expect(afterIntegrity.duplicateIds).toEqual(integrity.duplicateIds);

    const malformedOperations = await invokeLockerServices(page, [
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 2, slotIndex: 0, memberId: MEMBER_ONE_ID }],
      },
      {
        method: 'releaseLockerSlot',
        args: [{ lockerNumber: 2, slotIndex: 0 }],
      },
      {
        method: 'assignLockerSlot',
        args: [{ lockerNumber: 8, slotIndex: 0, memberId: MEMBER_ONE_ID }],
      },
      {
        method: 'releaseLockerSlot',
        args: [{ lockerNumber: 8, slotIndex: 0 }],
      },
    ]);
    expect(malformedOperations.map((operation) => operation.error))
      .toEqual(Array(4).fill(expect.stringMatching(/malformed slot data/i)));
    expect((await storageSnapshot(page)).balcha_gym_lockers)
      .toBe(afterExplicitRelease.balcha_gym_lockers);
  });

  test('Owner can add and delete an empty locker without reusing an existing persistent ID', async ({ page }) => {
    await login(page);
    const locker = makeLocker('e2e-locker-1', 1);
    await seedData(page, { members: [makeMember()], lockers: [locker] });
    await openLockers(page);
    const before = await storageSnapshot(page);

    await page.getByRole('button', { name: 'Add New Locker' }).click();
    await expect(page.getByText('New locker added successfully!')).toBeVisible();
    let storedLockers = JSON.parse((await storageSnapshot(page)).balcha_gym_lockers);
    expect(storedLockers).toHaveLength(2);
    expect(storedLockers[1]).toMatchObject({
      number: 2,
      capacity: 4,
      slots: [null, null, null, null],
    });
    expect(storedLockers[1].id).not.toBe(locker.id);
    expect(new Set(storedLockers.map((record) => record.id)).size).toBe(storedLockers.length);

    page.once('dialog', (dialog) => dialog.accept());
    await lockerCard(page, 2).getByTitle('Delete empty locker').click();
    await expect(page.getByText('Locker #2', { exact: true })).toHaveCount(0);
    storedLockers = JSON.parse((await storageSnapshot(page)).balcha_gym_lockers);
    expect(storedLockers).toEqual([locker]);
    expect((await storageSnapshot(page)).balcha_gym_members).toBe(before.balcha_gym_members);
    expect((await storageSnapshot(page)).balcha_gym_payments).toBe(before.balcha_gym_payments);
  });

  test('unauthenticated and deactivated staff cannot access the locker UI', async ({ page, context }) => {
    await page.goto('/login');
    const before = await storageSnapshot(page);
    await page.goto('/lockers');
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    expect(await storageSnapshot(page)).toEqual(before);

    await login(page, { role: 'receptionist' });
    await seedData(page, {
      members: [makeMember()],
      lockers: [makeLocker('e2e-locker-1', 1)],
    });
    await openLockers(page);
    const beforeDeactivation = await storageSnapshot(page);

    const secondTab = await context.newPage();
    await secondTab.goto('/login');
    await secondTab.evaluate(() => {
      const staff = JSON.parse(localStorage.getItem('balcha_staff_db'));
      const receptionist = staff.find((entry) => entry.id === 'e2e-reception');
      receptionist.status = 'deactivated';
      localStorage.setItem('balcha_staff_db', JSON.stringify(staff));
    });
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    expect(await storageSnapshot(page)).toEqual({
      ...beforeDeactivation,
      balcha_staff_db: await secondTab.evaluate(() => localStorage.getItem('balcha_staff_db')),
    });
    await expect(page.getByRole('heading', { name: 'Shoe Locker Grid' })).toHaveCount(0);
  });

  test('locker mutation services reject unauthenticated, forged, invalid, and deactivated sessions', async ({ page }) => {
    await page.goto('/login');
    await seedData(page, {
      members: [makeMember()],
      lockers: [makeLocker('e2e-locker-1', 1)],
    });
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    const before = await storageSnapshot(page);

    const unauthenticatedResults = await invokeLockerServices(page, [
      {
        method: 'assignLockerSlot',
        args: [{
          lockerNumber: 1,
          slotIndex: 0,
          memberId: MEMBER_ONE_ID,
          actor: { id: 'forged-owner', role: 'admin' },
        }],
      },
      {
        method: 'reassignLockerSlot',
        args: [{ lockerNumber: 1, slotIndex: 0, memberId: MEMBER_ONE_ID }],
      },
      {
        method: 'releaseLockerSlot',
        args: [{ lockerNumber: 1, slotIndex: 0 }],
      },
      { method: 'addLocker', args: [] },
      { method: 'deleteLocker', args: [1] },
    ]);
    expect(unauthenticatedResults.map((result) => result.error))
      .toEqual(Array(5).fill(expect.stringMatching(/staff authentication required/i)));
    expect(await storageSnapshot(page)).toEqual(before);

    await page.evaluate(() => {
      localStorage.setItem('balcha_auth_user', '{');
    });
    const malformedSessionResult = await invokeLockerServices(page, [{
      method: 'assignLockerSlot',
      args: [{ lockerNumber: 1, slotIndex: 0, memberId: MEMBER_ONE_ID }],
    }]);
    expect(malformedSessionResult[0].error).toMatch(/staff authentication required/i);
    expect((await storageSnapshot(page)).balcha_gym_lockers).toBe(before.balcha_gym_lockers);

    await page.evaluate(() => {
      localStorage.setItem('balcha_auth_user', JSON.stringify({
        id: 'forged-owner-not-in-db',
        role: 'admin',
        name: 'Forged owner',
      }));
    });
    const forgedSessionResult = await invokeLockerServices(page, [{
      method: 'assignLockerSlot',
      args: [{ lockerNumber: 1, slotIndex: 0, memberId: MEMBER_ONE_ID }],
    }]);
    expect(forgedSessionResult[0].error).toMatch(/staff authentication required/i);
    expect((await storageSnapshot(page)).balcha_gym_lockers).toBe(before.balcha_gym_lockers);

    await login(page, { role: 'receptionist' });
    await page.evaluate(() => {
      const staff = JSON.parse(localStorage.getItem('balcha_staff_db'));
      staff.find((entry) => entry.id === 'e2e-reception').status = 'deactivated';
      localStorage.setItem('balcha_staff_db', JSON.stringify(staff));
    });
    const deactivatedResult = await invokeLockerServices(page, [{
      method: 'assignLockerSlot',
      args: [{ lockerNumber: 1, slotIndex: 0, memberId: MEMBER_ONE_ID }],
    }]);
    expect(deactivatedResult[0].error).toMatch(/staff authentication required/i);
    expect((await storageSnapshot(page)).balcha_gym_lockers).toBe(before.balcha_gym_lockers);
    expect((await storageSnapshot(page)).balcha_gym_members).toBe(before.balcha_gym_members);
  });
});

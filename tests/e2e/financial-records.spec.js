import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_NOW = '2026-06-15T12:00:00.000Z';
const TARGET_ID = 'e2e-financial-target';
const TARGET_NAME = 'E2E Financial Target';
const UNRELATED_ID = 'e2e-member-1';

function controlledDateKey(dayOffset = 0) {
  const date = new Date(CONTROLLED_NOW);
  date.setUTCDate(date.getUTCDate() + dayOffset);
  return date.toISOString().slice(0, 10);
}

function addDaysToDateKey(dateKey, days) {
  const date = new Date(`${dateKey}T12:00:00.000Z`);
  date.setUTCDate(date.getUTCDate() + days);
  return date.toISOString().slice(0, 10);
}

function makeTargetMember({
  plan = 'monthly',
  expiryOffset = 5,
  balanceDue = 0,
  historicalUnpaidDebt = 0,
} = {}) {
  return {
    _id: TARGET_ID,
    memberId: 'GYM-9101',
    fullName: TARGET_NAME,
    phone: '0900000071',
    photoUrl: '',
    plan,
    joinDate: '2026-01-01',
    expiryDate: controlledDateKey(expiryOffset),
    address: '',
    emergencyContact: '',
    balanceDue,
    balanceVersion: 1,
    historicalUnpaidDebt,
    historicalUnpaidDebts: [],
    isFrozen: false,
    freezeState: null,
    freezeHistory: [],
    isArchived: false,
    archivedAt: null,
    archiveDateKey: null,
    archiveReason: null,
    archivedBy: null,
    archiveHistory: [],
    status: 'active',
    daysLeft: expiryOffset,
    needsFinancialReview: false,
  };
}

function makePayment(member, {
  id = 'p-e2e-initial',
  amount = 800,
  balanceDue = 0,
  method = 'cash',
  createdAt = '2026-06-01T10:00:00.000Z',
} = {}) {
  return {
    _id: id,
    member: member._id,
    amount,
    method,
    coversUntil: member.expiryDate,
    isPartial: balanceDue > 0,
    balanceDue,
    isInstallment: false,
    priorUnpaidPreserved: 0,
    balanceTrackedOnMember: true,
    createdAt,
  };
}

async function loginAsOwner(page, expectedPath = '/') {
  await page.clock.install({ time: new Date(CONTROLLED_NOW) });
  await page.goto('/login');
  await page.getByPlaceholder('e.g. 0911000000').fill('0900000001');
  await page.locator('input[type="password"]').fill('e2e-only-owner');
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}${expectedPath}`);
}

async function storageSnapshot(page) {
  return page.evaluate(() => Object.fromEntries(
    [
      'balcha_gym_members',
      'balcha_gym_payments',
      'balcha_gym_attendance',
      'balcha_gym_lockers',
      'balcha_staff_db',
    ].map((key) => [key, localStorage.getItem(key)]),
  ));
}

async function prepareRenewal(page, {
  memberOptions = {},
  payments: suppliedPayments,
} = {}) {
  await loginAsOwner(page);
  const member = makeTargetMember(memberOptions);
  const unrelated = await page.evaluate((id) => {
    const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
    return members.find((record) => record._id === id);
  }, UNRELATED_ID);
  const priorPayments = suppliedPayments || [
    makePayment(member, {
      amount: memberOptions.amount ?? (memberOptions.balanceDue || 800),
      balanceDue: memberOptions.balanceDue || 0,
    }),
  ];
  const unrelatedPayment = {
    _id: 'p-e2e-unrelated',
    member: UNRELATED_ID,
    amount: 125,
    method: 'other',
    coversUntil: '2026-07-01',
    isPartial: false,
    balanceDue: 0,
    isInstallment: false,
    priorUnpaidPreserved: 0,
    balanceTrackedOnMember: true,
    createdAt: '2026-06-10T10:00:00.000Z',
  };

  await page.evaluate(({ memberRecord, unrelatedRecord, paymentRecords, unrelatedPaymentRecord }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify([memberRecord, unrelatedRecord]));
    localStorage.setItem(
      'balcha_gym_payments',
      JSON.stringify([...paymentRecords, unrelatedPaymentRecord]),
    );
  }, {
    memberRecord: member,
    unrelatedRecord: unrelated,
    paymentRecords: priorPayments,
    unrelatedPaymentRecord: unrelatedPayment,
  });

  await page.goto(`/members/${TARGET_ID}`);
  await expect(page.getByRole('heading', { name: TARGET_NAME })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Payment History' })).toBeVisible();
  return { member, unrelated, priorPayments, unrelatedPayment };
}

async function readTargetData(page) {
  return page.evaluate(({ targetId, unrelatedId }) => {
    const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
    const payments = JSON.parse(localStorage.getItem('balcha_gym_payments'));
    return {
      member: members.find((record) => record._id === targetId),
      unrelated: members.find((record) => record._id === unrelatedId),
      payments: payments.filter((payment) => payment.member === targetId),
      allPayments: payments,
      allPaymentIds: payments.map((payment) => payment._id),
    };
  }, { targetId: TARGET_ID, unrelatedId: UNRELATED_ID });
}

async function selectYearlyRenewal(page) {
  await page.getByRole('button', { name: /Yearly 8,000 ETB/ }).click();
}

async function submitRenewal(page) {
  const paymentCount = await page.evaluate(
    () => JSON.parse(localStorage.getItem('balcha_gym_payments')).length,
  );
  const submitButton = page.getByRole('button', { name: 'Process Renewal & Collect Payment' });
  await submitButton.click();
  await expect.poll(() => page.evaluate(
    () => JSON.parse(localStorage.getItem('balcha_gym_payments')).length,
  )).toBe(paymentCount + 1);
  await expect(submitButton).toBeEnabled();
  await expect(page.getByText(/Payment recorded! Membership renewed under YEARLY plan until|Payment recorded! Membership renewed under MONTHLY plan until/))
    .toBeVisible();
}

function paymentHistoryTable(page) {
  return page.getByRole('heading', { name: 'Payment History' })
    .locator('xpath=../..')
    .getByRole('table');
}

async function openFinancialSummary(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Financials' }).click();
  await expect(page.getByRole('heading', { name: 'Financial & Revenue Intelligence' }))
    .toBeVisible();
}

async function financialMetric(page, label) {
  const metric = page.getByText(label, { exact: true })
    .locator('xpath=../..')
    .locator('div.text-2xl, div.text-xl')
    .first();
  return Number((await metric.innerText()).replace(/[^\d.-]/g, ''));
}

async function expectedFinancialsFromStorage(page) {
  return page.evaluate(() => {
    const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
    const payments = JSON.parse(localStorage.getItem('balcha_gym_payments'));
    const today = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Africa/Addis_Ababa',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
    }).format(new Date());
    const paymentDay = (createdAt) => {
      if (!createdAt || Number.isNaN(new Date(createdAt).getTime())) return null;
      const parts = new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Africa/Addis_Ababa',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit',
      }).formatToParts(new Date(createdAt));
      const values = Object.fromEntries(parts.map(({ type, value }) => [type, value]));
      return `${values.year}-${values.month}-${values.day}`;
    };
    const sum = (records, field) =>
      records.reduce((total, record) => total + (Number(record[field]) || 0), 0);
    const activeMembers = members.filter((member) => !member.isArchived);
    const archivedMembers = members.filter((member) => member.isArchived);
    return {
      lifetimeRevenue: sum(payments, 'amount'),
      todayRevenue: payments
        .filter((payment) => paymentDay(payment.createdAt) === today)
        .reduce((total, payment) => total + (Number(payment.amount) || 0), 0),
      activeBalanceDue: sum(activeMembers, 'balanceDue'),
      archivedBalanceDue: sum(archivedMembers, 'balanceDue'),
      historicalUnpaidDebt: sum(members, 'historicalUnpaidDebt'),
      activeHistoricalUnpaidDebt: sum(activeMembers, 'historicalUnpaidDebt'),
      archivedHistoricalUnpaidDebt: sum(archivedMembers, 'historicalUnpaidDebt'),
      transactions: payments.length,
    };
  });
}

async function expectSummaryMatchesStorage(page) {
  const expected = await expectedFinancialsFromStorage(page);
  await openFinancialSummary(page);
  expect(await financialMetric(page, 'Lifetime Revenue')).toBe(expected.lifetimeRevenue);
  expect(await financialMetric(page, 'Collected Today')).toBe(expected.todayRevenue);
  expect(await financialMetric(page, 'Active Pending Receivables')).toBe(expected.activeBalanceDue);
  expect(await financialMetric(page, 'Archived Receivables')).toBe(expected.archivedBalanceDue);
  expect(await financialMetric(page, 'Historical Unpaid Debt')).toBe(expected.historicalUnpaidDebt);
  await expect(page.getByText(`Across ${expected.transactions} transactions`, { exact: true }))
    .toBeVisible();
  return expected;
}

async function archiveThroughUi(page) {
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Archive Member (Soft Cancel)' })).toBeVisible();
  await page.locator('textarea').first().fill('Synthetic financial receivable test');
  await page.getByRole('checkbox').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
  await expect(page.getByText(/Member archived cleanly/)).toBeVisible();
}

async function restoreThroughUi(page) {
  await page.getByRole('button', { name: 'Restore Member', exact: true }).click();
  await expect(page.getByRole('heading', { name: 'Restore Archived Member' })).toBeVisible();
  await page.locator('textarea').first().fill('Synthetic receivable restored');
  await page.getByRole('button', { name: 'Confirm Restore' }).click();
  await expect(page.getByText('Member restored from archive. Original expiry date preserved.'))
    .toBeVisible();
}

test.describe('financial records and receivables through the isolated browser UI', () => {
  test('yearly registration persists a partial payment and independently reconciles the summary', async ({ page }) => {
    await loginAsOwner(page);
    await page.goto('/register');
    await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();

    const before = await storageSnapshot(page);
    const joinDate = '2026-06-15';
    await page.locator('input[name="fullName"]').fill('E2E Yearly Registration Payment');
    await page.locator('input[name="phone"]').fill('0912345791');
    await page.getByText('Yearly', { exact: true }).click();
    await page.locator('input[name="joinDate"]').fill(joinDate);
    await page.locator('input[name="amount"]').fill('2500');
    await page.locator('select[name="method"]').selectOption('mobile_money');
    await page.getByRole('button', { name: 'Complete Registration & Print Pass' }).click();
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

    const stored = await page.evaluate(() => ({
      members: JSON.parse(localStorage.getItem('balcha_gym_members')),
      payments: JSON.parse(localStorage.getItem('balcha_gym_payments')),
    }));
    const member = stored.members.find((record) => record.fullName === 'E2E Yearly Registration Payment');
    const payment = stored.payments.find((record) => record.member === member?._id);
    expect(member).toMatchObject({
      plan: 'yearly',
      joinDate,
      expiryDate: addDaysToDateKey(joinDate, 114),
      balanceDue: 5500,
      balanceVersion: 1,
    });
    expect(payment).toMatchObject({
      member: member._id,
      amount: 2500,
      method: 'mobile_money',
      coversUntil: member.expiryDate,
      isPartial: true,
      balanceDue: 5500,
      isInstallment: false,
    });
    expect(member._id).toBeTruthy();
    expect(payment._id).toBeTruthy();
    expect(new Set(stored.members.map((record) => record._id)).size).toBe(stored.members.length);
    expect(new Set(stored.payments.map((record) => record._id)).size).toBe(stored.payments.length);
    expect(stored.members).toHaveLength(JSON.parse(before.balcha_gym_members).length + 1);
    expect(stored.payments).toHaveLength(JSON.parse(before.balcha_gym_payments).length + 1);

    await page.goto('/');
    await expect(page.getByRole('row').filter({ hasText: 'E2E Yearly Registration Payment' }))
      .toContainText(member.memberId);
    await page.reload();
    await expectSummaryMatchesStorage(page);
    expect(await financialMetric(page, 'Lifetime Revenue')).toBe(2500);
    expect(await financialMetric(page, 'Active Pending Receivables')).toBe(5500);
  });

  test('invalid yearly registration amounts do not create partial member or payment records', async ({ page }) => {
    await loginAsOwner(page);
    await page.goto('/register');
    await page.locator('input[name="fullName"]').fill('E2E Rejected Financial Registration');
    await page.locator('input[name="phone"]').fill('0912345792');
    await page.getByText('Yearly', { exact: true }).click();
    const amountInput = page.locator('input[name="amount"]');

    for (const invalidAmount of ['', '0', '-1', '499', '8001', '1e309']) {
      await amountInput.fill(invalidAmount);
      const before = await storageSnapshot(page);
      await page.getByRole('button', { name: 'Complete Registration & Print Pass' }).click();
      await expect.poll(() => amountInput.evaluate((input) => input.validity.valid)).toBe(false);
      expect(await storageSnapshot(page)).toEqual(before);
      await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toHaveCount(0);
    }
  });

  test('full yearly renewal preserves prior payments, updates expiry, and reconciles revenue', async ({ page }) => {
    const { priorPayments, unrelated } = await prepareRenewal(page, {
      memberOptions: { plan: 'monthly', expiryOffset: 5 },
    });
    const before = await storageSnapshot(page);
    await selectYearlyRenewal(page);
    await page.locator('input[type="number"]').fill('8000');
    await submitRenewal(page);

    const result = await readTargetData(page);
    const expectedExpiry = addDaysToDateKey(controlledDateKey(5), 365);
    expect(result.member).toMatchObject({
      plan: 'yearly',
      expiryDate: expectedExpiry,
      balanceDue: 0,
    });
    expect(result.payments).toHaveLength(priorPayments.length + 1);
    expect(result.payments[0]).toMatchObject({
      amount: 8000,
      coversUntil: expectedExpiry,
      balanceDue: 0,
      isPartial: false,
      isInstallment: false,
    });
    expect(result.payments.slice(1)).toEqual(priorPayments);
    expect(result.unrelated).toEqual(unrelated);
    expect(new Set(result.allPaymentIds).size).toBe(result.allPaymentIds.length);
    expect(JSON.parse(before.balcha_gym_payments)
      .find((payment) => payment._id === priorPayments[0]._id)).toEqual(priorPayments[0]);

    await page.reload();
    expect((await readTargetData(page)).payments.slice(1)).toEqual(priorPayments);
    const summary = await expectSummaryMatchesStorage(page);
    expect(summary.activeBalanceDue).toBe(0);
  });

  test('multiple yearly installments reduce the current balance without rewriting history', async ({ page }) => {
    const member = makeTargetMember({ plan: 'yearly', expiryOffset: 5, balanceDue: 4000 });
    const priorPayment = makePayment(member, { amount: 4000, balanceDue: 4000 });
    const { unrelated } = await prepareRenewal(page, {
      memberOptions: { plan: 'yearly', expiryOffset: 5, balanceDue: 4000 },
      payments: [priorPayment],
    });
    const amounts = [1500, 1200, 800, 500];
    let expectedExpiry = member.expiryDate;
    let expectedBalance = 4000;

    for (const amount of amounts) {
      await page.locator('input[type="number"]').fill(String(amount));
      await submitRenewal(page);
      expectedBalance -= amount;
      expectedExpiry = addDaysToDateKey(
        expectedExpiry,
        Math.round((amount / 8000) * 365),
      );
      const result = await readTargetData(page);
      expect(result.member.balanceDue).toBe(expectedBalance);
      expect(result.member.expiryDate).toBe(expectedExpiry);
      expect(result.payments[0]).toMatchObject({
        amount,
        balanceDue: expectedBalance,
        coversUntil: expectedExpiry,
        isInstallment: true,
        isPartial: expectedBalance > 0,
      });
    }

    const result = await readTargetData(page);
    expect(result.member.balanceDue).toBe(0);
    expect(result.member.historicalUnpaidDebt).toBe(0);
    expect(result.payments).toHaveLength(amounts.length + 1);
    expect(result.payments.at(-1)).toEqual(priorPayment);
    expect(result.unrelated).toEqual(unrelated);
    expect(new Set(result.allPaymentIds).size).toBe(result.allPaymentIds.length);

    await page.reload();
    const persisted = await readTargetData(page);
    expect(persisted.member.balanceDue).toBe(0);
    expect(persisted.payments.at(-1)).toEqual(priorPayment);
    const summary = await expectSummaryMatchesStorage(page);
    expect(summary.activeBalanceDue).toBe(0);
    expect(summary.lifetimeRevenue).toBe(8125);
  });

  const yearlyBoundaryCases = [
    { title: 'before expiry', expiryOffset: 1, amount: 1000, expectedBalance: 3000 },
    { title: 'on expiry', expiryOffset: 0, amount: 1000, expectedBalance: 3000 },
    { title: 'first day after expiry', expiryOffset: -1, amount: 1000, expectedBalance: 3000 },
    { title: 'third day after expiry', expiryOffset: -3, amount: 1000, expectedBalance: 3000 },
    { title: 'fourth day after expiry', expiryOffset: -4, amount: 2000, expectedBalance: 6000 },
  ];

  for (const { title, expiryOffset, amount, expectedBalance } of yearlyBoundaryCases) {
    test(`yearly payment uses the correct cycle at the ${title} boundary`, async ({ page }) => {
      const member = makeTargetMember({
        plan: 'yearly',
        expiryOffset,
        balanceDue: 4000,
      });
      const priorPayments = expiryOffset === -4
        ? [
            makePayment(member, {
              id: 'p-e2e-prior-older',
              amount: 3000,
              balanceDue: 5000,
              createdAt: '2026-04-15T10:00:00.000Z',
            }),
            makePayment(member, {
              id: 'p-e2e-prior-latest',
              amount: 1000,
              balanceDue: 4000,
              createdAt: '2026-05-15T10:00:00.000Z',
            }),
          ]
        : [makePayment(member, { amount: 4000, balanceDue: 4000 })];
      await prepareRenewal(page, {
        memberOptions: { plan: 'yearly', expiryOffset, balanceDue: 4000 },
        payments: priorPayments,
      });
      await selectYearlyRenewal(page);
      await page.locator('input[type="number"]').fill(String(amount));
      await submitRenewal(page);

      const daysPurchased = Math.round((amount / 8000) * 365);
      const expiryBase = expiryOffset < -3 ? controlledDateKey() : member.expiryDate;
      const expectedExpiry = addDaysToDateKey(expiryBase, daysPurchased);
      const result = await readTargetData(page);
      const startsNewCycle = expiryOffset < -3;
      expect(result.member).toMatchObject({
        expiryDate: expectedExpiry,
        balanceDue: expectedBalance,
        historicalUnpaidDebt: startsNewCycle ? 4000 : 0,
      });
      expect(result.payments).toHaveLength(priorPayments.length + 1);
      expect(result.payments[0]).toMatchObject({
        amount,
        coversUntil: expectedExpiry,
        balanceDue: expectedBalance,
        isInstallment: !startsNewCycle,
        priorUnpaidPreserved: startsNewCycle ? 4000 : 0,
      });
      expect(result.payments.slice(1)).toEqual(priorPayments);
      expect(new Set(result.allPaymentIds).size).toBe(result.allPaymentIds.length);

      await page.reload();
      const persisted = await readTargetData(page);
      expect(persisted.member.expiryDate).toBe(expectedExpiry);
      expect(persisted.payments.slice(1)).toEqual(priorPayments);

      if (startsNewCycle) {
        expect(persisted.member.historicalUnpaidDebts).toHaveLength(1);
        expect(persisted.member.historicalUnpaidDebts[0]).toMatchObject({
          unpaidAmount: 4000,
          previousExpiryDate: member.expiryDate,
        });
        const summary = await expectSummaryMatchesStorage(page);
        expect(summary.activeBalanceDue).toBe(6000);
        expect(summary.activeHistoricalUnpaidDebt).toBe(4000);
      }
    });
  }

  test('archive and restore reclassify receivables without changing debt or payment history', async ({ page }) => {
    await loginAsOwner(page);
    const target = makeTargetMember({
      plan: 'yearly',
      expiryOffset: 30,
      balanceDue: 3000,
      historicalUnpaidDebt: 1000,
    });
    const archivedDebtor = {
      ...makeTargetMember({
        plan: 'yearly',
        expiryOffset: 40,
        balanceDue: 2500,
        historicalUnpaidDebt: 500,
      }),
      _id: 'e2e-financial-archived',
      memberId: 'GYM-9102',
      fullName: 'E2E Existing Archived Debtor',
      phone: '0900000072',
      isArchived: true,
      archivedAt: '2026-06-01T10:00:00.000Z',
      archiveDateKey: '2026-06-01',
    };
    const unrelated = await page.evaluate((id) => {
      const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
      return members.find((record) => record._id === id);
    }, UNRELATED_ID);
    const targetPayment = makePayment(target, { amount: 5000, balanceDue: 3000 });
    const unrelatedPayment = {
      _id: 'p-e2e-unrelated',
      member: UNRELATED_ID,
      amount: 125,
      method: 'other',
      coversUntil: '2026-07-01',
      isPartial: false,
      balanceDue: 0,
      isInstallment: false,
      priorUnpaidPreserved: 0,
      balanceTrackedOnMember: true,
      createdAt: '2026-06-10T10:00:00.000Z',
    };
    await page.evaluate(({ targetRecord, archivedRecord, unrelatedRecord, paymentRecords }) => {
      localStorage.setItem(
        'balcha_gym_members',
        JSON.stringify([targetRecord, archivedRecord, unrelatedRecord]),
      );
      localStorage.setItem('balcha_gym_payments', JSON.stringify(paymentRecords));
    }, {
      targetRecord: target,
      archivedRecord: archivedDebtor,
      unrelatedRecord: unrelated,
      paymentRecords: [targetPayment, unrelatedPayment],
    });
    const before = await storageSnapshot(page);
    const beforeExpected = await expectSummaryMatchesStorage(page);
    expect(beforeExpected).toMatchObject({
      lifetimeRevenue: 5125,
      activeBalanceDue: 3000,
      archivedBalanceDue: 2500,
      historicalUnpaidDebt: 1500,
      activeHistoricalUnpaidDebt: 1000,
      archivedHistoricalUnpaidDebt: 500,
    });

    await page.goto(`/members/${TARGET_ID}`);
    await expect(page.getByRole('heading', { name: TARGET_NAME })).toBeVisible();
    await archiveThroughUi(page);
    let afterArchive = await storageSnapshot(page);
    let archivedTarget = JSON.parse(afterArchive.balcha_gym_members)
      .find((record) => record._id === TARGET_ID);
    expect(archivedTarget).toMatchObject({
      isArchived: true,
      balanceDue: 3000,
      historicalUnpaidDebt: 1000,
    });
    expect(afterArchive.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterArchive.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(afterArchive.balcha_gym_lockers).toBe(before.balcha_gym_lockers);
    expect(afterArchive.balcha_staff_db).toBe(before.balcha_staff_db);
    expect(JSON.parse(afterArchive.balcha_gym_members)
      .find((record) => record._id === UNRELATED_ID)).toEqual(unrelated);
    const archivedExpected = await expectSummaryMatchesStorage(page);
    expect(archivedExpected).toMatchObject({
      activeBalanceDue: 0,
      archivedBalanceDue: 5500,
      historicalUnpaidDebt: 1500,
      activeHistoricalUnpaidDebt: 0,
      archivedHistoricalUnpaidDebt: 1500,
    });

    await page.goto(`/members/${TARGET_ID}`);
    await expect(page.getByRole('button', { name: 'Restore Member', exact: true })).toBeVisible();
    await restoreThroughUi(page);
    const afterRestore = await storageSnapshot(page);
    const restoredTarget = JSON.parse(afterRestore.balcha_gym_members)
      .find((record) => record._id === TARGET_ID);
    expect(restoredTarget).toMatchObject({
      isArchived: false,
      balanceDue: 3000,
      historicalUnpaidDebt: 1000,
    });
    expect(afterRestore.balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect(afterRestore.balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect(afterRestore.balcha_gym_lockers).toBe(before.balcha_gym_lockers);
    expect(afterRestore.balcha_staff_db).toBe(before.balcha_staff_db);
    expect(JSON.parse(afterRestore.balcha_gym_members)
      .find((record) => record._id === UNRELATED_ID)).toEqual(unrelated);
    const restoredExpected = await expectSummaryMatchesStorage(page);
    expect(restoredExpected).toMatchObject({
      activeBalanceDue: 3000,
      archivedBalanceDue: 2500,
      historicalUnpaidDebt: 1500,
      activeHistoricalUnpaidDebt: 1000,
      archivedHistoricalUnpaidDebt: 500,
    });

    await page.goto(`/members/${TARGET_ID}`);
    await expect(paymentHistoryTable(page).getByRole('row')).toHaveCount(2);
    await expect(paymentHistoryTable(page).getByRole('row').nth(1)).toContainText('5000 ETB');
    expect(JSON.parse(afterRestore.balcha_gym_payments)).toEqual(
      JSON.parse(before.balcha_gym_payments),
    );
  });

  test('invalid payment member references and unauthenticated renewal access make no financial writes', async ({ page }) => {
    await page.goto('/login');
    const member = makeTargetMember({ plan: 'monthly', expiryOffset: 5 });
    const priorPayment = makePayment(member);
    await page.evaluate(({ memberRecord, paymentRecord }) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify([memberRecord]));
      localStorage.setItem('balcha_gym_payments', JSON.stringify([paymentRecord]));
    }, { memberRecord: member, paymentRecord: priorPayment });
    const before = await storageSnapshot(page);

    await page.goto(`/members/${TARGET_ID}`);
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    expect(await storageSnapshot(page)).toEqual(before);

    await loginAsOwner(page, `/members/${TARGET_ID}`);
    const invalidReferenceResult = await page.evaluate(async () => {
      try {
        const { renewMember } = await import('/src/api/client.js');
        await renewMember('e2e-missing-financial-member', {
          plan: 'monthly',
          amount: 800,
          method: 'cash',
        });
        return null;
      } catch (error) {
        return error.message;
      }
    });
    expect(invalidReferenceResult).toBe('Member not found');
    expect(await storageSnapshot(page)).toEqual(before);
  });
});

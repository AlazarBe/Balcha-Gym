import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_NOW = '2026-06-15T12:00:00.000Z';
const TARGET_ID = 'e2e-renewal-target';
const TARGET_NAME = 'E2E Renewal Target';
const UNRELATED_ID = 'e2e-member-1';
const RENEW_BUTTON = 'Process Renewal & Collect Payment';

function controlledDateKey(dayOffset = 0) {
  const date = new Date('2026-06-15T12:00:00.000Z');
  date.setUTCDate(date.getUTCDate() + dayOffset);
  return date.toISOString().slice(0, 10);
}

function formatDateKey(dateKey) {
  return new Intl.DateTimeFormat('en-US', {
    month: 'short',
    day: 'numeric',
    year: 'numeric',
    timeZone: 'UTC',
  }).format(new Date(`${dateKey}T12:00:00.000Z`));
}

function makeTargetMember({
  plan = 'monthly',
  expiryOffset = 1,
  balanceDue = 0,
  historicalUnpaidDebt = 0,
} = {}) {
  const expiryDate = controlledDateKey(expiryOffset);
  return {
    _id: TARGET_ID,
    memberId: 'GYM-9001',
    fullName: TARGET_NAME,
    phone: '0900000071',
    photoUrl: '',
    plan,
    joinDate: '2026-01-01',
    expiryDate,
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

function makeInitialPayment(member, amount = 800, balanceDue = 0) {
  return {
    _id: 'p-e2e-initial',
    member: member._id,
    amount,
    method: 'cash',
    coversUntil: member.expiryDate,
    isPartial: balanceDue > 0,
    balanceDue,
    isInstallment: false,
    priorUnpaidPreserved: 0,
    balanceTrackedOnMember: true,
    createdAt: '2026-05-01T10:00:00.000Z',
  };
}

async function loginAsOwner(page) {
  await page.clock.install({ time: new Date(CONTROLLED_NOW) });
  await page.goto('/login');
  await page.getByPlaceholder('e.g. 0911000000').fill('0900000001');
  await page.locator('input[type="password"]').fill('e2e-only-owner');
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}/`);
}

async function prepareRenewal(page, options = {}) {
  await loginAsOwner(page);
  const member = makeTargetMember(options);
  const unrelated = await page.evaluate((unrelatedId) => {
    const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
    return members.find((entry) => entry._id === unrelatedId);
  }, UNRELATED_ID);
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
    createdAt: '2026-05-02T10:00:00.000Z',
  };
  const initialPayment = makeInitialPayment(member, options.amount ?? 800, options.balanceDue ?? 0);

  await page.evaluate(({ memberRecord, unrelatedRecord, payments }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify([memberRecord, unrelatedRecord]));
    localStorage.setItem('balcha_gym_payments', JSON.stringify(payments));
  }, {
    memberRecord: member,
    unrelatedRecord: unrelated,
    payments: [initialPayment, unrelatedPayment],
  });

  await page.goto(`/members/${TARGET_ID}`);
  await expect(page.getByRole('heading', { name: TARGET_NAME })).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Payment History' })).toBeVisible();
  return { member, unrelated, initialPayment, unrelatedPayment };
}

async function storageSnapshot(page) {
  return page.evaluate(() => ({
    members: localStorage.getItem('balcha_gym_members'),
    payments: localStorage.getItem('balcha_gym_payments'),
  }));
}

async function selectYearly(page) {
  await page.getByRole('button', { name: /Yearly 8,000 ETB/ }).click();
}

async function submitRenewal(page) {
  await page.getByRole('button', { name: RENEW_BUTTON }).click();
}

function paymentHistoryTable(page) {
  return page.getByRole('heading', { name: 'Payment History' })
    .locator('xpath=../..')
    .getByRole('table');
}

async function readTargetData(page) {
  return page.evaluate(({ targetId, unrelatedId }) => {
    const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
    const payments = JSON.parse(localStorage.getItem('balcha_gym_payments'));
    return {
      member: members.find((record) => record._id === targetId),
      unrelated: members.find((record) => record._id === unrelatedId),
      payments: payments.filter((payment) => payment.member === targetId),
      allPaymentIds: payments.map((payment) => payment._id),
    };
  }, { targetId: TARGET_ID, unrelatedId: UNRELATED_ID });
}

async function openFinancialSummary(page) {
  await page.goto('/');
  await page.getByRole('button', { name: 'Financials' }).click();
  await expect(page.getByRole('heading', { name: 'Financial & Revenue Intelligence' })).toBeVisible();
}

async function financialMetric(page, label) {
  const metric = page.getByText(label, { exact: true })
    .locator('xpath=../..')
    .locator('div.text-2xl, div.text-xl')
    .first();
  const text = await metric.innerText();
  return Number(text.replace(/[^\d.-]/g, ''));
}

test.describe('membership renewal dates and payment history', () => {
  const dateCases = [
    { title: 'last day before expiry', expiryOffset: 1, expectedExpiry: '2026-07-16' },
    { title: 'on the expiry date', expiryOffset: 0, expectedExpiry: '2026-07-15' },
    { title: 'one day into grace', expiryOffset: -1, expectedExpiry: '2026-07-14' },
    { title: 'two days into grace', expiryOffset: -2, expectedExpiry: '2026-07-13' },
    { title: 'last day of grace', expiryOffset: -3, expectedExpiry: '2026-07-12' },
    { title: 'first day beyond grace', expiryOffset: -4, expectedExpiry: '2026-07-15' },
  ];

  for (const { title, expiryOffset, expectedExpiry } of dateCases) {
    test(`monthly renewal uses the correct date base: ${title}`, async ({ page }) => {
      const { initialPayment, unrelated } = await prepareRenewal(page, { expiryOffset });
      const before = await storageSnapshot(page);

      await expect(page.locator('input[type="number"]')).toHaveValue('800');
      await submitRenewal(page);
      await expect(page.getByText(/Payment recorded! Membership renewed under MONTHLY plan until/)).toBeVisible();

      const { member, unrelated: unrelatedAfter, payments, allPaymentIds } = await readTargetData(page);
      expect(member.expiryDate).toBe(expectedExpiry);
      expect(member.balanceDue).toBe(0);
      expect(payments).toHaveLength(2);
      expect(payments[0]).toMatchObject({
        member: TARGET_ID,
        amount: 800,
        method: 'cash',
        coversUntil: expectedExpiry,
        balanceDue: 0,
        isPartial: false,
        priorUnpaidPreserved: 0,
      });
      expect(payments[0]._id).not.toBe(initialPayment._id);
      expect(new Set(allPaymentIds).size).toBe(allPaymentIds.length);
      expect(payments[1]).toEqual(initialPayment);
      expect(unrelatedAfter).toEqual(unrelated);

      const beforeMembers = JSON.parse(before.members);
      expect(beforeMembers.find((record) => record._id === UNRELATED_ID)).toEqual(unrelated);
      const historyTable = paymentHistoryTable(page);
      await expect(historyTable.getByRole('row')).toHaveCount(3);
      await expect(historyTable.getByRole('row').nth(1))
        .toContainText(formatDateKey(expectedExpiry));
      await expect(historyTable.getByRole('row').nth(2)).toContainText('May 1, 2026');

      await page.reload();
      await expect(page.getByRole('heading', { name: TARGET_NAME })).toBeVisible();
      await expect(paymentHistoryTable(page).getByRole('row').nth(1))
        .toContainText(formatDateKey(expectedExpiry));
      const persisted = await readTargetData(page);
      expect(persisted.member.expiryDate).toBe(expectedExpiry);
      expect(persisted.payments).toHaveLength(2);
      expect(persisted.payments[1]).toEqual(initialPayment);

      await openFinancialSummary(page);
      expect(await financialMetric(page, 'Lifetime Revenue')).toBe(1725);
      expect(await financialMetric(page, 'Collected Today')).toBe(800);
      expect(await financialMetric(page, 'Active Pending Receivables')).toBe(0);
      await expect(page.getByText('Across 3 transactions', { exact: true })).toBeVisible();
    });
  }
});

test.describe('renewal payment validation and yearly balance rules', () => {
  const invalidAmounts = [
    { label: 'empty amount', value: '', validity: 'valueMissing' },
    { label: 'zero amount', value: '0', validity: 'rangeUnderflow' },
    { label: 'negative amount', value: '-1', validity: 'rangeUnderflow' },
    { label: 'amount above yearly price', value: '8001', validity: 'rangeOverflow' },
  ];

  for (const { label, value, validity } of invalidAmounts) {
    test(`rejects ${label} without changing balances, expiry, or payment history`, async ({ page }) => {
      await prepareRenewal(page, { plan: 'yearly', expiryOffset: 20 });
      await selectYearly(page);
      const amountInput = page.locator('input[type="number"]');
      await amountInput.fill(value);
      const before = await storageSnapshot(page);

      await submitRenewal(page);

      await expect.poll(() => amountInput.evaluate(
        (input, property) => input.validity[property],
        validity,
      ))
        .toBe(true);
      expect(await storageSnapshot(page)).toEqual(before);
    });
  }

  test('non-numeric input is rejected without writes', async ({ page }) => {
    await prepareRenewal(page, { plan: 'yearly', expiryOffset: 20 });
    await selectYearly(page);
    const amountInput = page.locator('input[type="number"]');
    await amountInput.fill('1e309');
    const before = await storageSnapshot(page);

    await submitRenewal(page);

    const inputState = await amountInput.evaluate((input) => ({
      value: input.value,
      valueMissing: input.validity.valueMissing,
      badInput: input.validity.badInput,
      rangeOverflow: input.validity.rangeOverflow,
    }));
    expect(
      inputState.valueMissing || inputState.badInput || inputState.rangeOverflow,
      `Unexpected numeric-input state: ${JSON.stringify(inputState)}`,
    ).toBe(true);
    expect(await storageSnapshot(page)).toEqual(before);
  });

  test('yearly installment above the remaining balance is rejected without writes', async ({ page }) => {
    await prepareRenewal(page, {
      plan: 'yearly',
      expiryOffset: 5,
      balanceDue: 3000,
      amount: 5000,
    });
    await selectYearly(page);
    const amountInput = page.locator('input[type="number"]');
    await amountInput.fill('3001');
    const before = await storageSnapshot(page);

    await submitRenewal(page);

    await expect.poll(() => amountInput.evaluate((input) => input.validity.rangeOverflow))
      .toBe(true);
    expect(await storageSnapshot(page)).toEqual(before);
  });

  test('valid full monthly payment preserves history and updates financial summary', async ({ page }) => {
    const { initialPayment, unrelated } = await prepareRenewal(page, { expiryOffset: 30 });
    const before = await storageSnapshot(page);
    await page.locator('select').selectOption('mobile_money');

    await submitRenewal(page);
    await expect(page.getByText(/Payment recorded! Membership renewed under MONTHLY plan until/)).toBeVisible();

    const data = await readTargetData(page);
    expect(data.member.expiryDate).toBe('2026-08-15');
    expect(data.member.balanceDue).toBe(0);
    expect(data.payments).toHaveLength(2);
    expect(data.payments[0]).toMatchObject({
      amount: 800,
      method: 'mobile_money',
      coversUntil: '2026-08-15',
      isPartial: false,
      balanceDue: 0,
    });
    expect(data.payments[1]).toEqual(initialPayment);
    expect(data.unrelated).toEqual(unrelated);
    expect(JSON.parse(before.payments)).toHaveLength(2);
    await page.reload();
    expect((await readTargetData(page)).payments).toHaveLength(2);

    await openFinancialSummary(page);
    expect(await financialMetric(page, 'Lifetime Revenue')).toBe(1725);
    expect(await financialMetric(page, 'Collected Today')).toBe(800);
    expect(await financialMetric(page, 'Active Pending Receivables')).toBe(0);
    await expect(page.getByText('Across 3 transactions', { exact: true })).toBeVisible();
  });

  test('rapid repeated monthly submission creates only one payment', async ({ page }) => {
    await prepareRenewal(page, { expiryOffset: 30 });
    const submitButton = page.getByRole('button', { name: RENEW_BUTTON });

    await submitButton.dblclick({ delay: 50 });
    await expect(page.getByText(/Payment recorded! Membership renewed under MONTHLY plan until/)).toBeVisible();

    const data = await readTargetData(page);
    expect(data.payments).toHaveLength(2);
    expect(data.payments[0]).toMatchObject({
      amount: 800,
      coversUntil: '2026-08-15',
    });
    expect(data.payments[1]._id).toBe('p-e2e-initial');
    expect(new Set(data.allPaymentIds).size).toBe(data.allPaymentIds.length);
  });

  test('valid new yearly partial payment records 8000 minus amount as current balance', async ({ page }) => {
    const { unrelated } = await prepareRenewal(page, { plan: 'monthly', expiryOffset: 20 });
    await selectYearly(page);
    await page.locator('input[type="number"]').fill('4000');
    const before = await storageSnapshot(page);

    await submitRenewal(page);
    await expect(page.getByText(/Payment recorded! Membership renewed under YEARLY plan until/)).toBeVisible();

    const data = await readTargetData(page);
    expect(data.member.plan).toBe('yearly');
    expect(data.member.balanceDue).toBe(4000);
    expect(data.member.expiryDate).toBe('2027-01-04');
    expect(data.payments).toHaveLength(2);
    expect(data.payments[0]).toMatchObject({
      amount: 4000,
      balanceDue: 4000,
      isPartial: true,
      isInstallment: false,
      priorUnpaidPreserved: 0,
      coversUntil: '2027-01-04',
    });
    expect(data.payments[1]).toMatchObject({
      _id: 'p-e2e-initial',
      amount: 800,
    });
    expect(data.unrelated).toEqual(unrelated);
    expect(new Set(data.allPaymentIds).size).toBe(data.allPaymentIds.length);
    expect(JSON.parse(before.payments)).toHaveLength(2);

    await openFinancialSummary(page);
    expect(await financialMetric(page, 'Lifetime Revenue')).toBe(4925);
    expect(await financialMetric(page, 'Collected Today')).toBe(4000);
    expect(await financialMetric(page, 'Active Pending Receivables')).toBe(4000);
    await expect(page.getByText('Across 3 transactions', { exact: true })).toBeVisible();
  });

  test('yearly installment reduces existing current balance without creating prior debt', async ({ page }) => {
    const { unrelated } = await prepareRenewal(page, {
      plan: 'yearly',
      expiryOffset: 5,
      balanceDue: 3000,
      amount: 5000,
    });
    await selectYearly(page);
    await page.locator('input[type="number"]').fill('1500');

    await submitRenewal(page);
    await expect(page.getByText(/Payment recorded! Membership renewed under YEARLY plan until/)).toBeVisible();

    const data = await readTargetData(page);
    expect(data.member.balanceDue).toBe(1500);
    expect(data.member.historicalUnpaidDebt).toBe(0);
    expect(data.member.expiryDate).toBe('2026-08-27');
    expect(data.payments).toHaveLength(2);
    expect(data.payments[0]).toMatchObject({
      amount: 1500,
      balanceDue: 1500,
      isPartial: true,
      isInstallment: true,
      priorUnpaidPreserved: 0,
    });
    expect(data.payments[1]).toMatchObject({
      _id: 'p-e2e-initial',
      amount: 5000,
      balanceDue: 3000,
    });
    expect(data.unrelated).toEqual(unrelated);
    expect(new Set(data.allPaymentIds).size).toBe(data.allPaymentIds.length);

    await openFinancialSummary(page);
    expect(await financialMetric(page, 'Lifetime Revenue')).toBe(6625);
    expect(await financialMetric(page, 'Collected Today')).toBe(1500);
    expect(await financialMetric(page, 'Active Pending Receivables')).toBe(1500);
    await expect(page.getByText('Across 3 transactions', { exact: true })).toBeVisible();
  });

  test('overdue yearly partial balance becomes historical debt when the next cycle starts', async ({ page }) => {
    const { initialPayment, unrelated } = await prepareRenewal(page, {
      plan: 'yearly',
      expiryOffset: -4,
      balanceDue: 7000,
      amount: 1000,
    });
    await selectYearly(page);
    await page.locator('input[type="number"]').fill('2000');

    await submitRenewal(page);
    await expect(page.getByText(/Payment recorded! Membership renewed under YEARLY plan until/)).toBeVisible();

    const data = await readTargetData(page);
    expect(data.member.plan).toBe('yearly');
    expect(data.member.balanceDue).toBe(6000);
    expect(data.member.historicalUnpaidDebt).toBe(7000);
    expect(data.member.historicalUnpaidDebts).toHaveLength(1);
    expect(data.member.historicalUnpaidDebts[0]).toMatchObject({
      previousPlan: 'yearly',
      unpaidAmount: 7000,
      previousExpiryDate: '2026-06-11',
    });
    expect(data.member.expiryDate).toBe('2026-09-14');
    expect(data.payments).toHaveLength(2);
    expect(data.payments[0]).toMatchObject({
      amount: 2000,
      balanceDue: 6000,
      isPartial: true,
      isInstallment: false,
      priorUnpaidPreserved: 7000,
      coversUntil: '2026-09-14',
    });
    expect(data.payments[1]).toEqual(initialPayment);
    expect(data.unrelated).toEqual(unrelated);

    await page.reload();
    const persisted = await readTargetData(page);
    expect(persisted.member.balanceDue).toBe(6000);
    expect(persisted.member.historicalUnpaidDebt).toBe(7000);
    expect(persisted.payments).toHaveLength(2);
    expect(persisted.payments[1]).toEqual(initialPayment);

    await openFinancialSummary(page);
    expect(await financialMetric(page, 'Lifetime Revenue')).toBe(3125);
    expect(await financialMetric(page, 'Collected Today')).toBe(2000);
    expect(await financialMetric(page, 'Active Pending Receivables')).toBe(6000);
    expect(await financialMetric(page, 'Historical Unpaid Debt')).toBe(7000);
    await expect(page.getByText('Across 3 transactions', { exact: true })).toBeVisible();
  });
});

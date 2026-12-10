import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const SUBMIT_BUTTON = 'Complete Registration & Print Pass';

async function loginAsReceptionist(page) {
  await page.goto('/login');
  await page.getByPlaceholder('e.g. 0911000000').fill('0900000002');
  await page.locator('input[type="password"]').fill('e2e-only-desk');
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}/`);
}

async function openRegistration(page) {
  await loginAsReceptionist(page);
  await page.goto('/register');
  await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();
}

async function fillRequiredFields(page, { name = 'E2E Registered Member', phone = '0912345678' } = {}) {
  await page.locator('input[name="fullName"]').fill(name);
  await page.locator('input[name="phone"]').fill(phone);
}

async function submitRegistration(page) {
  await page.getByRole('button', { name: SUBMIT_BUTTON }).click();
}

async function readRegistrationStorage(page) {
  return page.evaluate(() => ({
    staff: localStorage.getItem('balcha_staff_db'),
    members: localStorage.getItem('balcha_gym_members'),
    payments: localStorage.getItem('balcha_gym_payments'),
    attendance: localStorage.getItem('balcha_gym_attendance'),
    lockers: localStorage.getItem('balcha_gym_lockers'),
  }));
}

async function expectRegistrationError(page, message) {
  await expect(page.getByText(message)).toBeVisible();
}

test.describe('member registration through the browser UI', () => {
  test('persists submitted fields, displays success, lists the member, and survives refresh', async ({ page }) => {
    await openRegistration(page);
    const joinDate = await page.locator('input[name="joinDate"]').inputValue();
    const original = await readRegistrationStorage(page);

    await fillRequiredFields(page, {
      name: 'E2E Registration Persistence',
      phone: '0912345678',
    });
    await page.locator('input[name="emergencyContact"]').fill('0900000098');
    await page.locator('select[name="method"]').selectOption('mobile_money');
    const submittedJoinDate = await page.locator('input[name="joinDate"]').inputValue();
    const submittedAmount = await page.locator('input[name="amount"]').inputValue();

    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

    const members = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_members')));
    const payments = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')));
    const created = members.find((member) => member.fullName === 'E2E Registration Persistence');
    const createdPayment = payments.find((payment) => payment.member === created?._id);

    expect(created).toMatchObject({
      fullName: 'E2E Registration Persistence',
      phone: '0912345678',
      plan: 'monthly',
      joinDate: submittedJoinDate,
      emergencyContact: '0900000098',
      address: '',
    });
    expect(created.memberId).toMatch(/^GYM-\d{4}$/);
    expect(created._id).toBeTruthy();
    expect(created.balanceDue).toBe(0);
    expect(createdPayment).toMatchObject({
      member: created._id,
      amount: Number(submittedAmount),
      method: 'mobile_money',
      coversUntil: created.expiryDate,
    });
    expect(new Set(members.map((member) => member._id)).size).toBe(members.length);
    expect(new Set(payments.map((payment) => payment._id)).size).toBe(payments.length);
    expect(members).toHaveLength(JSON.parse(original.members).length + 1);
    expect(payments).toHaveLength(JSON.parse(original.payments).length + 1);
    expect(members.find((member) => member._id === 'e2e-member-1'))
      .toEqual(JSON.parse(original.members).find((member) => member._id === 'e2e-member-1'));

    await page.goto('/');
    const memberRow = page.getByRole('row').filter({ hasText: 'E2E Registration Persistence' });
    await expect(memberRow).toContainText(created.memberId);
    await page.reload();
    await expect(page.getByRole('row').filter({ hasText: 'E2E Registration Persistence' }))
      .toContainText(created.memberId);
    expect(joinDate).toBe(submittedJoinDate);
  });

  test('empty submission is rejected by required-field validation without storage changes', async ({ page }) => {
    await openRegistration(page);
    const before = await readRegistrationStorage(page);

    await submitRegistration(page);

    const missingRequired = await page.locator('form input[required]').evaluateAll((inputs) =>
      inputs.filter((input) => input.validity.valueMissing).map((input) => input.name),
    );
    expect(missingRequired).toEqual(['fullName', 'phone']);
    expect(await readRegistrationStorage(page)).toEqual(before);
  });

  for (const requiredField of ['fullName', 'phone', 'joinDate', 'amount']) {
    test(`rejects a missing ${requiredField} without creating a member or payment`, async ({ page }) => {
      await openRegistration(page);
      await fillRequiredFields(page);
      if (requiredField === 'fullName') {
        await page.locator('input[name="fullName"]').fill('');
      } else if (requiredField === 'phone') {
        await page.locator('input[name="phone"]').fill('');
      } else {
        await page.locator(`input[name="${requiredField}"]`).fill('');
      }
      const before = await readRegistrationStorage(page);

      await submitRegistration(page);

      await expect.poll(() =>
        page.locator(`input[name="${requiredField}"]`).evaluate((input) => input.validity.valueMissing),
      ).toBe(true);
      expect(await readRegistrationStorage(page)).toEqual(before);
    });
  }

  const phoneCases = [
    ['canonical local mobile', '0912345601', '0912345601'],
    ['international plus country code', '+251912345602', '0912345602'],
    ['country code without plus', '251912345603', '0912345603'],
    ['international 00 prefix', '00251912345604', '0912345604'],
    ['country code with local leading zero', '+2510912345605', '0912345605'],
    ['national nine-digit form', '912345606', '0912345606'],
    ['formatted local number', '091-234-5608', '0912345608'],
    ['valid 07 mobile prefix', '0712345607', '0712345607'],
  ];

  for (const [description, enteredPhone, canonicalPhone] of phoneCases) {
    test(`normalizes ${description} to the canonical local format`, async ({ page }) => {
      await openRegistration(page);
      await fillRequiredFields(page, {
        name: `E2E Phone ${description}`,
        phone: enteredPhone,
      });

      await submitRegistration(page);
      await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

      const members = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_members')));
      expect(members.find((member) => member.fullName === `E2E Phone ${description}`).phone)
        .toBe(canonicalPhone);
    });
  }

  test('rejects invalid Ethiopian phone formats without modifying stored records', async ({ page }) => {
    await openRegistration(page);
    const before = await readRegistrationStorage(page);

    for (const invalidPhone of ['12345', '0612345678', '+251612345678', '091234567']) {
      await fillRequiredFields(page, {
        name: `E2E Invalid Phone ${invalidPhone}`,
        phone: invalidPhone,
      });
      await submitRegistration(page);
      await expectRegistrationError(
        page,
        'Please enter a valid Ethiopian mobile number (e.g. 0911111111 or +251911111111).',
      );
      expect(await readRegistrationStorage(page)).toEqual(before);
    }
  });

  test('rejects equivalent phone formats as duplicates and preserves the original member', async ({ page }) => {
    await openRegistration(page);
    await fillRequiredFields(page, {
      name: 'E2E Original Duplicate Target',
      phone: '0912345678',
    });
    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

    const membersAfterOriginal = await page.evaluate(() => localStorage.getItem('balcha_gym_members'));
    const paymentsAfterOriginal = await page.evaluate(() => localStorage.getItem('balcha_gym_payments'));
    const originalMember = JSON.parse(membersAfterOriginal)
      .find((member) => member.fullName === 'E2E Original Duplicate Target');

    await page.goto('/register');
    await fillRequiredFields(page, {
      name: 'E2E Duplicate Attempt',
      phone: '+251 91 234 5678',
    });
    await submitRegistration(page);

    await expect(page.getByText(/already registered/i)).toBeVisible();
    expect(await page.evaluate(() => localStorage.getItem('balcha_gym_members')))
      .toBe(membersAfterOriginal);
    expect(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')))
      .toBe(paymentsAfterOriginal);
    expect(JSON.parse(membersAfterOriginal)
      .find((member) => member._id === originalMember._id)).toEqual(originalMember);
    expect(JSON.parse(membersAfterOriginal)
      .filter((member) => member.phone === '0912345678')).toHaveLength(1);
  });

  test('multiple registrations generate distinct persistent member and record IDs', async ({ page }) => {
    await openRegistration(page);

    for (const [name, phone] of [
      ['E2E Unique ID First', '0912345681'],
      ['E2E Unique ID Second', '0912345682'],
    ]) {
      await fillRequiredFields(page, { name, phone });
      await submitRegistration(page);
      await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
      if (name === 'E2E Unique ID First') {
        await page.getByRole('button', { name: 'New Member' }).click();
        await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();
      }
    }

    const members = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_members')));
    const payments = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')));
    const created = members.filter((member) => member.fullName.startsWith('E2E Unique ID '));
    const createdPayments = payments.filter((payment) =>
      created.some((member) => member._id === payment.member),
    );
    expect(created).toHaveLength(2);
    expect(new Set(created.map((member) => member.memberId)).size).toBe(2);
    expect(new Set(created.map((member) => member._id)).size).toBe(2);
    expect(createdPayments).toHaveLength(2);
    expect(new Set(createdPayments.map((payment) => payment._id)).size).toBe(2);
    expect(new Set(members.map((member) => member.memberId)).size).toBe(members.length);
  });

  test('rapid repeated submit creates at most one registration', async ({ page }) => {
    await openRegistration(page);
    await fillRequiredFields(page, {
      name: 'E2E Rapid Submit Member',
      phone: '0912345690',
    });
    const membersBefore = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_members')));
    const paymentsBefore = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')));

    await page.getByRole('button', { name: SUBMIT_BUTTON }).dblclick({ delay: 20 });
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();

    const membersAfter = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_members')));
    const paymentsAfter = JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_gym_payments')));
    expect(membersAfter.filter((member) => member.fullName === 'E2E Rapid Submit Member')).toHaveLength(1);
    expect(membersAfter).toHaveLength(membersBefore.length + 1);
    expect(paymentsAfter).toHaveLength(paymentsBefore.length + 1);
  });
});

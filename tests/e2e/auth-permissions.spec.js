import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const LOGIN_IDENTIFIER = 'e.g. 0911000000';

async function openLogin(page) {
  await page.goto('/login');
}

async function submitLogin(page, identifier, password) {
  await page.getByPlaceholder(LOGIN_IDENTIFIER).fill(identifier);
  await page.locator('input[type="password"]').fill(password);
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
}

async function login(page, identifier, password) {
  await openLogin(page);
  await submitLogin(page, identifier, password);
  await expect(page).not.toHaveURL(`${TEST_ORIGIN}/login`);
}

async function storedValue(page, key) {
  return page.evaluate((storageKey) => localStorage.getItem(storageKey), key);
}

async function logout(page) {
  page.once('dialog', (dialog) => dialog.accept());
  await page.getByRole('button', { name: 'Log Out' }).click();
  await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
}

test.describe('authentication through the login UI', () => {
  test('Owner can log in and log out', async ({ page }) => {
    await login(page, '0900000001', 'e2e-only-owner');

    await expect(page.getByText('E2E Artificial Owner', { exact: true })).toBeVisible();
    await expect.poll(async () => JSON.parse(await storedValue(page, 'balcha_auth_user'))?.role)
      .toBe('admin');

    await logout(page);
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('Receptionist can log in and log out', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');

    await expect(page.getByText('E2E Artificial Receptionist', { exact: true })).toBeVisible();
    await expect.poll(async () => JSON.parse(await storedValue(page, 'balcha_auth_user'))?.role)
      .toBe('front_desk');

    await logout(page);
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('rejects an incorrect password without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '0900000001', 'incorrect-e2e-password');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('rejects an unknown account without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '0900000099', 'e2e-only-owner');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('rejects a partial phone number without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '090000000', 'e2e-only-owner');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('rejects non-phone, non-account input without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, 'not-a-phone-or-name', 'e2e-only-owner');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('matches exact names and usernames case-insensitively', async ({ page }) => {
    await login(page, 'e2e artificial owner', 'e2e-only-owner');
    await expect(page.getByText('E2E Artificial Owner', { exact: true })).toBeVisible();

    await logout(page);
    await login(page, 'E2E-DESK', 'e2e-only-desk');
    await expect(page.getByText('E2E Artificial Receptionist', { exact: true })).toBeVisible();
  });

  test('rejects ambiguous exact name matches', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, 'E2E Shared Name', 'e2e-only-shared-one');

    await expect(page.getByText(/ambiguous login identifier/i)).toBeVisible();
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('rejects deactivated staff credentials', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '0900000005', 'e2e-only-disabled');

    await expect(page.getByText(/deactivated|access revoked/i)).toBeVisible();
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('requires both login fields', async ({ page }) => {
    await openLogin(page);
    await page.getByRole('button', { name: 'Authenticate & Enter' }).click();

    const [identifierInvalid, passwordInvalid] = await page.locator('form input').evaluateAll(
      (inputs) => inputs.map((input) => input.validity.valueMissing),
    );
    expect(identifierInvalid).toBe(true);
    expect(passwordInvalid).toBe(true);
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });
});

test.describe('session integrity and protected routes', () => {
  test('unauthenticated direct navigation redirects to login and returns to the requested route', async ({ page }) => {
    await page.goto('/staff');
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);

    await submitLogin(page, '0900000001', 'e2e-only-owner');
    await expect(page).toHaveURL(`${TEST_ORIGIN}/staff`);
    await expect(page.getByRole('heading', { name: 'Staff & Workers Management' })).toBeVisible();
  });

  test('Owner and Receptionist can access the permitted registration route', async ({ page }) => {
    await login(page, '0900000001', 'e2e-only-owner');
    await page.goto('/register');
    await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();

    await logout(page);
    await login(page, '0900000002', 'e2e-only-desk');
    await page.goto('/register');
    await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();
  });

  test('refresh preserves a valid authenticated session', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');
    await page.goto('/register');
    await page.reload();

    await expect(page).toHaveURL(`${TEST_ORIGIN}/register`);
    await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();
    await expect(page.getByText('E2E Artificial Receptionist', { exact: true })).toBeVisible();
  });

  test('malformed stored session is cleared and rejected safely', async ({ page }) => {
    await openLogin(page);
    await page.evaluate(() => localStorage.setItem('balcha_auth_user', '{malformed'));
    await page.goto('/register');

    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
  });

  test('session for a deactivated staff account is cleared and rejected', async ({ page }) => {
    await openLogin(page);
    await page.evaluate(() => {
      const staff = JSON.parse(localStorage.getItem('balcha_staff_db'));
      const receptionist = staff.find((entry) => entry.id === 'e2e-reception');
      receptionist.status = 'deactivated';
      localStorage.setItem('balcha_staff_db', JSON.stringify(staff));
      localStorage.setItem('balcha_auth_user', JSON.stringify({
        id: 'e2e-reception',
        role: 'front_desk',
        status: 'active',
      }));
    });
    await page.goto('/register');

    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    expect(await storedValue(page, 'balcha_auth_user')).toBeNull();
    const staff = JSON.parse(await storedValue(page, 'balcha_staff_db'));
    expect(staff.find((entry) => entry.id === 'e2e-reception').status).toBe('deactivated');
  });

  test('stored Receptionist role tampering does not grant Owner access', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');
    const originalStaff = await storedValue(page, 'balcha_staff_db');

    await page.evaluate(() => {
      const session = JSON.parse(localStorage.getItem('balcha_auth_user'));
      session.role = 'admin';
      localStorage.setItem('balcha_auth_user', JSON.stringify(session));
    });
    await page.goto('/staff');

    await expect(page.getByText('Restricted to Gym Owner')).toBeVisible();
    await expect(page.getByText('Front Desk', { exact: true })).toBeVisible();
    expect(await storedValue(page, 'balcha_staff_db')).toBe(originalStaff);
  });
});

test.describe('Owner and Receptionist permissions', () => {
  test('Owner can access staff management and the Owner-only member export control', async ({ page }) => {
    await login(page, '0900000001', 'e2e-only-owner');

    await page.goto('/staff');
    await expect(page.getByRole('heading', { name: 'Staff & Workers Management' })).toBeVisible();
    await expect(page.getByText('E2E Artificial Receptionist', { exact: true })).toBeVisible();

    await page.getByRole('button', { name: 'Add Worker Account' }).click();
    await page.getByPlaceholder('e.g. Bethlehem Tadesse').fill('E2E Added Worker');
    await page.getByPlaceholder('e.g. 0933445566').fill('0933445566');
    await page.getByPlaceholder('Create desk password or 4-digit PIN').fill('e2e-added-password');
    await page.getByRole('button', { name: 'Authorize Worker' }).click();
    await expect(page.getByText('E2E Added Worker', { exact: true })).toBeVisible();
    await expect(page.getByText('e2e-added-password', { exact: true })).toHaveCount(0);

    await page.goto('/');
    await expect(page.getByRole('button', { name: 'Export CSV' })).toBeVisible();
  });

  test('Receptionist direct access to staff management is denied without changing staff data', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');
    const originalStaff = await storedValue(page, 'balcha_staff_db');

    await page.goto('/staff');
    await expect(page.getByText('Restricted to Gym Owner')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Add Worker Account' })).toHaveCount(0);
    await expect(page.locator('select[aria-label^="Change role for"]')).toHaveCount(0);
    await expect(page.locator('button[title^="Fire worker"]')).toHaveCount(0);
    await expect(page.locator('button[title="Delete record permanently"]')).toHaveCount(0);
    expect(await storedValue(page, 'balcha_staff_db')).toBe(originalStaff);
  });

  test('Receptionist has operational access but no Owner-only exports or bulk dispatch; individual SMS remains available', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');
    await page.goto('/');
    await expect(page.getByRole('heading', { name: 'Front-Desk Overview' })).toBeVisible();
    await expect(page.getByText('Owner-Only Bulk Dispatch', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Auto-Send All/ })).toHaveCount(0);
    await expect(page.getByRole('button', { name: 'Export CSV' })).toHaveCount(0);
    await expect(page.getByRole('link', { name: 'Staff Management' })).toHaveCount(0);

    const before = await Promise.all([
      storedValue(page, 'balcha_staff_db'),
      storedValue(page, 'balcha_gym_members'),
      storedValue(page, 'balcha_gym_payments'),
      storedValue(page, 'balcha_gym_sms_logs'),
    ]);

    const memberRow = page.getByRole('row').filter({ hasText: 'E2E Artificial Member' });
    await memberRow.getByRole('button', { name: 'SMS' }).click();
    await expect(page.getByRole('heading', { name: 'Send SMS Expiry Reminder' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send SMS Now' })).toBeVisible();

    const after = await Promise.all([
      storedValue(page, 'balcha_staff_db'),
      storedValue(page, 'balcha_gym_members'),
      storedValue(page, 'balcha_gym_payments'),
      storedValue(page, 'balcha_gym_sms_logs'),
    ]);
    expect(after).toEqual(before);
  });
});

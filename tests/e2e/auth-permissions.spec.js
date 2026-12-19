import { expect, test } from './fixtures.js';

const TEST_ORIGIN = 'http://127.0.0.1:4174';
const API_ORIGIN = 'http://127.0.0.1:5001';
const LOGIN_IDENTIFIER = 'e.g. 0911000000';

test.beforeEach(async ({ page }) => {
  await page.addInitScript(({ origin }) => {
    if (location.origin !== origin) return;
    const expiryDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    localStorage.setItem('balcha_gym_members', JSON.stringify([{
      _id: 'e2e-member-1',
      memberId: 'GYM-0001',
      fullName: 'E2E Artificial Member',
      phone: '0900000011',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate,
      balanceDue: 0,
      status: 'active',
    }]));
  }, { origin: TEST_ORIGIN });
  let sessionStaff = null;
  const owner = {
    id: 'server-owner',
    name: 'E2E Artificial Owner',
    phone: '0900000001',
    role: 'owner',
    status: 'active',
  };
  const receptionist = {
    id: 'server-receptionist',
    name: 'E2E Artificial Receptionist',
    phone: '0900000002',
    role: 'receptionist',
    status: 'active',
  };
  const sharedOne = { id: 'shared-one', name: 'E2E Shared Name', phone: '0900000003', role: 'receptionist', status: 'active' };
  const sharedTwo = { id: 'shared-two', name: 'E2E Shared Name', phone: '0900000004', role: 'receptionist', status: 'active' };
  const deactivated = { id: 'server-deactivated', name: 'E2E Deactivated Staff', phone: '0900000005', role: 'receptionist', status: 'deactivated' };
  const staffByIdentifier = new Map([
    [owner.phone, owner],
    [owner.name.toLowerCase(), owner],
    [receptionist.phone, receptionist],
    [receptionist.name.toLowerCase(), receptionist],
    ['e2e-desk', receptionist],
    [sharedOne.phone, sharedOne],
    [sharedOne.name.toLowerCase(), sharedOne],
    [sharedTwo.phone, sharedTwo],
    [deactivated.phone, deactivated],
  ]);
  const passwordById = new Map([
    [owner.id, 'e2e-only-owner'],
    [receptionist.id, 'e2e-only-desk'],
    [sharedOne.id, 'e2e-only-shared-one'],
    [sharedTwo.id, 'e2e-only-shared-two'],
    [deactivated.id, 'e2e-only-disabled'],
  ]);

  await page.route(`${API_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const corsHeaders = {
      'access-control-allow-origin': TEST_ORIGIN,
      'access-control-allow-credentials': 'true',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...corsHeaders,
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, x-csrf-token, idempotency-key',
        },
      });
      return;
    }
    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          data: {
            staff: sessionStaff,
            session: sessionStaff ? {} : null,
            csrfToken: sessionStaff ? 'auth-e2e-csrf' : null,
          },
        }),
      });
      return;
    }
    if (request.method() === 'POST' && url.pathname === '/api/auth/login') {
      const body = request.postDataJSON();
      const identifier = String(body.identifier || '').trim().toLowerCase();
      const matched = staffByIdentifier.get(identifier);
      if (matched?.status === 'deactivated') {
        await route.fulfill({
          status: 403,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'error', error: { code: 'STAFF_DEACTIVATED', message: 'Deactivated staff account. Access revoked.' } }),
        });
        return;
      }
      if (identifier === 'e2e shared name') {
        await route.fulfill({
          status: 400,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'error', error: { code: 'AMBIGUOUS_LOGIN', message: 'Ambiguous login identifier.' } }),
        });
        return;
      }
      if (!matched || body.password !== passwordById.get(matched.id)) {
        await route.fulfill({
          status: 401,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({ status: 'error', error: { code: 'INVALID_CREDENTIALS', message: 'Invalid phone number or password.' } }),
        });
        return;
      }
      sessionStaff = matched;
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          data: { staff: matched, session: {}, csrfToken: 'auth-e2e-csrf' },
        }),
      });
      return;
    }
    if (request.method() === 'POST' && (url.pathname === '/api/auth/logout' || url.pathname === '/api/auth/logout-all')) {
      sessionStaff = null;
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({ status: 'ok', data: null }),
      });
      return;
    }
    if (request.method() === 'GET' && url.pathname === '/api/members') {
      const expiryDate = new Date(Date.now() + 5 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'ok',
          data: {
            members: [{
              memberId: 'GYM-0001',
              memberVersion: 0,
              fullName: 'E2E Artificial Member',
              phone: '0900000011',
              photoUrl: null,
              address: '',
              emergencyContact: '',
              plan: 'monthly',
              joinDate: '2026-01-01',
              expiryDate,
              balanceDueCents: 0,
              historicalUnpaidDebtCents: 0,
              isArchived: false,
              isFrozen: false,
              freezeState: null,
              freezeHistory: [],
              hasMalformedFreeze: false,
              malformedFreezeReason: null,
              needsFreezeHistoryReview: false,
              freezeHistoryReviewReason: null,
            }],
            pageSize: 25,
            nextCursor: null,
            previousCursor: null,
          },
        }),
      });
      return;
    }
    await route.fulfill({
      status: 200,
      headers: corsHeaders,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'ok', data: [] }),
    });
  });
});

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
  test('transient session restoration failure preserves a pending renewal attempt', async ({ page }) => {
    let releaseRestore;
    const pendingRestore = new Promise((resolve) => { releaseRestore = resolve; });
    let markRestoreStarted;
    const restoreStarted = new Promise((resolve) => { markRestoreStarted = resolve; });
    await page.route(`${API_ORIGIN}/api/auth/session`, async (route) => {
      if (route.request().method() !== 'GET') {
        await route.fallback();
        return;
      }
      markRestoreStarted();
      await pendingRestore;
      await route.fulfill({
        status: 503,
        headers: {
          'access-control-allow-origin': TEST_ORIGIN,
          'access-control-allow-credentials': 'true',
        },
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'error',
          error: { code: 'SERVICE_UNAVAILABLE', message: 'Temporary test failure.' },
        }),
      });
    });

    await page.goto('/');
    await restoreStarted;
    await page.evaluate(async () => {
      const { updateRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
      updateRenewalAttemptState({
        memberId: 'GYM-9001',
        payload: { plan: 'yearly', amountCents: 500_000, method: 'cash' },
        payloadSignature: '{"plan":"yearly","amountCents":500000,"method":"cash"}',
        attempt: {
          idempotencyKey: '123e4567-e89b-42d3-a456-426614174001',
          payloadSignature: '{"plan":"yearly","amountCents":500000,"method":"cash"}',
        },
        submitting: true,
      });
    });
    releaseRestore();
    await expect(page).toHaveURL(`${TEST_ORIGIN}/login`);
    const attemptState = await page.evaluate(async () => {
      const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
      return getRenewalAttemptState();
    });
    expect(attemptState.attempt?.idempotencyKey).toBe('123e4567-e89b-42d3-a456-426614174001');
    expect(attemptState.payload.amountCents).toBe(500_000);
    expect(attemptState.submitting).toBe(true);
  });

  test('unauthenticated-to-authenticated login clears a stale renewal attempt through AuthContext', async ({ page }) => {
    await openLogin(page);
    await page.evaluate(async () => {
      const { updateRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
      updateRenewalAttemptState({
        memberId: 'GYM-9001',
        payload: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
        payloadSignature: '{"plan":"monthly","amountCents":80000,"method":"cash"}',
        attempt: {
          idempotencyKey: '123e4567-e89b-42d3-a456-426614174000',
          payloadSignature: '{"plan":"monthly","amountCents":80000,"method":"cash"}',
        },
      });
    });

    await submitLogin(page, '0900000001', 'e2e-only-owner');
    await expect(page).not.toHaveURL(`${TEST_ORIGIN}/login`);
    const attemptState = await page.evaluate(async () => {
      const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
      return getRenewalAttemptState();
    });
    expect(attemptState.memberId).toBeNull();
    expect(attemptState.attempt).toBeNull();
    expect(attemptState.payload).toBeNull();
  });

  test('AuthProvider resets renewal state on identity/logout transitions but not same-identity login', async ({ page }) => {
    await page.goto('/login');
    await page.evaluate(async () => {
      const { mountAuthContextHarness } = await import('/tests/e2e/auth-context-harness.js');
      mountAuthContextHarness();
    });
    await page.waitForFunction(() => (
      globalThis.__testAuthContext && !globalThis.__testAuthContext.initializing
    ));

    const transitions = await page.evaluate(async () => {
      const { getRenewalAttemptState, updateRenewalAttemptState } = await import(
        '/src/utils/renewalAttemptStore.js'
      );
      const seedAttempt = (memberId, key) => updateRenewalAttemptState({
        memberId,
        payload: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
        payloadSignature: `attempt-${key}`,
        attempt: { idempotencyKey: key, payloadSignature: `attempt-${key}` },
      });

      seedAttempt(
        'GYM-9001',
        '123e4567-e89b-42d3-a456-426614174002',
      );
      await globalThis.__testAuthContext.login('0900000001', 'e2e-only-owner');
      const unauthenticatedToAuthenticated = getRenewalAttemptState().attempt;

      seedAttempt(
        'GYM-9001',
        '123e4567-e89b-42d3-a456-426614174003',
      );
      await globalThis.__testAuthContext.login('0900000001', 'e2e-only-owner');
      const sameIdentity = getRenewalAttemptState().attempt?.idempotencyKey;

      await globalThis.__testAuthContext.login('0900000002', 'e2e-only-desk');
      const differentIdentity = getRenewalAttemptState().attempt;

      seedAttempt(
        'GYM-9001',
        '123e4567-e89b-42d3-a456-426614174004',
      );
      await globalThis.__testAuthContext.logout();
      const authenticatedToUnauthenticated = getRenewalAttemptState().attempt;

      return {
        unauthenticatedToAuthenticated,
        sameIdentity,
        differentIdentity,
        authenticatedToUnauthenticated,
      };
    });

    expect(transitions.unauthenticatedToAuthenticated).toBeNull();
    expect(transitions.sameIdentity).toBe('123e4567-e89b-42d3-a456-426614174003');
    expect(transitions.differentIdentity).toBeNull();
    expect(transitions.authenticatedToUnauthenticated).toBeNull();
    await page.evaluate(() => globalThis.__unmountAuthContextHarness());
  });

  test('Owner can log in and log out', async ({ page }) => {
    await login(page, '0900000001', 'e2e-only-owner');

    await expect(page.getByText('E2E Artificial Owner', { exact: true })).toBeVisible();

    await logout(page);
  });

  test('Receptionist can log in and log out', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');

    await expect(page.getByText('E2E Artificial Receptionist', { exact: true })).toBeVisible();

    await logout(page);
  });

  test('rejects an incorrect password without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '0900000001', 'incorrect-e2e-password');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
  });

  test('rejects an unknown account without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '0900000099', 'e2e-only-owner');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
  });

  test('rejects a partial phone number without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '090000000', 'e2e-only-owner');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
  });

  test('rejects non-phone, non-account input without creating a session', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, 'not-a-phone-or-name', 'e2e-only-owner');

    await expect(page.getByText('Invalid phone number or password.')).toBeVisible();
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
  });

  test('rejects deactivated staff credentials', async ({ page }) => {
    await openLogin(page);
    await submitLogin(page, '0900000005', 'e2e-only-disabled');

    await expect(page.getByText(/deactivated|access revoked/i)).toBeVisible();
  });

  test('requires both login fields', async ({ page }) => {
    await openLogin(page);
    await page.getByRole('button', { name: 'Authenticate & Enter' }).click();

    const [identifierInvalid, passwordInvalid] = await page.locator('form input').evaluateAll(
      (inputs) => inputs.map((input) => input.validity.valueMissing),
    );
    expect(identifierInvalid).toBe(true);
    expect(passwordInvalid).toBe(true);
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
    const staff = JSON.parse(await storedValue(page, 'balcha_staff_db'));
    expect(staff.find((entry) => entry.id === 'e2e-reception').status).toBe('deactivated');
  });

  test('stored Receptionist role tampering does not grant Owner access', async ({ page }) => {
    await login(page, '0900000002', 'e2e-only-desk');
    const originalStaff = await storedValue(page, 'balcha_staff_db');

    await page.evaluate(() => {
      localStorage.setItem('balcha_auth_user', JSON.stringify({
        id: 'e2e-reception',
        role: 'admin',
        status: 'active',
      }));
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

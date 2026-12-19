import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const SUBMIT_BUTTON = 'Complete Registration & Print Pass';
const UUID_V4_REGEX = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

const pendingResolvers = [];

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  pendingResolvers.push(resolve);
  return { promise, resolve };
}

test.afterEach(() => {
  while (pendingResolvers.length > 0) {
    const resolve = pendingResolvers.pop();
    resolve();
  }
});

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

function makeServerMember(overrides = {}) {
  return {
    memberId: 'GYM-1001',
    memberVersion: 0,
    fullName: 'Server Registered Member',
    phone: '0912345678',
    photoUrl: null,
    address: '',
    emergencyContact: '',
    plan: 'monthly',
    joinDate: '2026-06-15',
    expiryDate: '2026-07-15',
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
    ...overrides,
  };
}

function makeServerPayment(member, overrides = {}) {
  return {
    id: '667000000000000000000101',
    amountCents: 80_000,
    method: 'cash',
    coversUntil: member.expiryDate,
    isPartial: member.balanceDueCents > 0,
    isInstallment: false,
    balanceDueCents: member.balanceDueCents,
    priorUnpaidPreservedCents: 0,
    createdAt: '2026-06-15T10:00:00.000Z',
    ...overrides,
  };
}

async function setupRegistrationPage(page, onRegister, { listMembers = [] } = {}) {
  await page.route(`${API_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const corsHeaders = {
      'access-control-allow-origin': WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
    };

    if (request.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...corsHeaders,
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, idempotency-key, x-csrf-token',
        },
      });
      return;
    }

    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({
          staff: {
            id: 'server-receptionist',
            name: 'Server Receptionist',
            phone: '0900000002',
            role: 'receptionist',
            status: 'active',
          },
          session: {},
          csrfToken: 'csrf-token-registration',
        }),
      });
      return;
    }

    if (request.method() === 'GET' && url.pathname === '/api/members') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({
          members: listMembers,
          pageSize: 25,
          nextCursor: null,
          previousCursor: null,
        }),
      });
      return;
    }

    if (request.method() === 'POST' && url.pathname === '/api/members') {
      const headers = request.headers();
      await onRegister({
        route,
        body: request.postDataJSON(),
        idempotencyKey: headers['idempotency-key'],
        csrfToken: headers['x-csrf-token'],
        corsHeaders,
      });
      return;
    }

    await route.fulfill({
      status: 404,
      headers: corsHeaders,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: { code: 'NOT_FOUND', message: 'Not found.' },
      }),
    });
  });

  await page.goto('/register');
  await expect(page.getByRole('heading', { name: 'Register New Member' })).toBeVisible();
  await expect(page.getByText(/Legacy local-only financial summaries and check-in scanning do not yet read new server registrations/i)).toBeVisible();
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

async function fillRequiredFields(page, { name = 'E2E Server Member', phone = '0912345678' } = {}) {
  await page.locator('input[name="fullName"]').fill(name);
  await page.locator('input[name="phone"]').fill(phone);
}

async function submitRegistration(page) {
  await page.getByRole('button', { name: SUBMIT_BUTTON }).click();
}

async function expectFormDisabled(page, disabled) {
  const fields = [
    page.locator('input[name="photoUrl"]'),
    page.locator('input[name="fullName"]'),
    page.locator('input[name="phone"]'),
    page.locator('input[name="emergencyContact"]'),
    page.locator('input[name="address"]'),
    page.locator('input[name="joinDate"]'),
    page.locator('input[name="amount"]'),
    page.locator('select[name="method"]'),
    page.getByRole('button', { name: /Monthly/i }),
    page.getByRole('button', { name: /Quarterly/i }),
    page.getByRole('button', { name: /Yearly/i }),
    page.locator('button[type="submit"]'),
  ];
  for (const control of fields) {
    if (disabled) {
      await expect(control).toBeDisabled();
    } else {
      await expect(control).toBeEnabled();
    }
  }
}

test.describe('server-backed member registration', () => {
  test('registers via POST /api/members with cents, photoUrl, address, Idempotency-Key, and zero localStorage writes', async ({ page }) => {
    const requests = [];
    const registeredList = [];
    const postStarted = createDeferred();
    const releasePost = createDeferred();

    await setupRegistrationPage(page, async ({ route, body, idempotencyKey, csrfToken, corsHeaders }) => {
      requests.push({ body, idempotencyKey, csrfToken });
      postStarted.resolve();
      await releasePost.promise;
      const member = makeServerMember({
        memberId: 'GYM-2041',
        fullName: body.fullName,
        phone: body.phone,
        photoUrl: body.photoUrl,
        address: body.address,
        emergencyContact: body.emergencyContact,
        plan: body.plan,
        joinDate: body.joinDate,
        expiryDate: '2026-10-07',
        balanceDueCents: 800_000 - body.amountCents,
      });
      registeredList.push(member);
      await route.fulfill({
        status: 201,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({
          member,
          payment: makeServerPayment(member, {
            amountCents: body.amountCents,
            method: body.method,
          }),
        }),
      });
    }, { listMembers: registeredList });

    const beforeStorage = await readRegistrationStorage(page);

    await fillRequiredFields(page, {
      name: '  Abel Server Member  ',
      phone: '+251 91 234 5678',
    });
    await page.locator('input[name="photoUrl"]').fill('https://images.example.test/member.jpg');
    await page.getByRole('button', { name: 'Clear Photo URL' }).click();
    await expect(page.locator('input[name="photoUrl"]')).toHaveValue('');
    await page.locator('input[name="photoUrl"]').fill('https://images.example.test/final.jpg');
    await page.locator('input[name="emergencyContact"]').fill('0900000098');
    await page.locator('input[name="address"]').fill('Bole, Addis Ababa');
    await page.getByRole('button', { name: /Yearly/i }).click();
    await page.locator('input[name="joinDate"]').fill('2026-06-15');
    await page.locator('input[name="amount"]').fill('2500.50');
    await page.locator('select[name="method"]').selectOption('mobile_money');

    await expect(page.getByText(/Remaining balance of/i)).toContainText('5499.50 ETB');

    const form = page.locator('form');
    await submitRegistration(page);
    await postStarted.promise;

    await expectFormDisabled(page, true);
    await expect(page.getByRole('button', { name: 'Clear Photo URL' })).toBeDisabled();
    await form.evaluate((el) => el.requestSubmit());
    expect(requests).toHaveLength(1);

    releasePost.resolve();

    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    await expect(page.getByText('GYM-2041').first()).toBeVisible();
    await expect(page.getByText(/Saved on the server/i)).toBeVisible();
    await expect(page.getByRole('button', { name: 'New Member' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Print Pass', exact: true }).last()).toBeVisible();
    await expect(page.getByRole('link', { name: /View Member Profile/i })).toHaveCount(0);

    expect(requests).toHaveLength(1);
    expect(requests[0].csrfToken).toBe('csrf-token-registration');
    expect(requests[0].idempotencyKey).toMatch(UUID_V4_REGEX);
    expect(requests[0].body).toEqual({
      fullName: 'Abel Server Member',
      phone: '0912345678',
      photoUrl: 'https://images.example.test/final.jpg',
      address: 'Bole, Addis Ababa',
      emergencyContact: '0900000098',
      plan: 'yearly',
      joinDate: '2026-06-15',
      amountCents: 250_050,
      method: 'mobile_money',
    });
    expect(Object.hasOwn(requests[0].body, 'memberId')).toBe(false);
    expect(Object.hasOwn(requests[0].body, '_id')).toBe(false);

    expect(await readRegistrationStorage(page)).toEqual(beforeStorage);

    await page.goto('/');
    await expect(page.getByRole('row').filter({ hasText: 'Abel Server Member' }))
      .toContainText('GYM-2041');
  });

  test('validates photo URLs, phone formats, and decimal ETB amounts without sending invalid requests', async ({ page }) => {
    let postCount = 0;
    await setupRegistrationPage(page, async () => {
      postCount += 1;
    });
    const beforeStorage = await readRegistrationStorage(page);

    await fillRequiredFields(page, { name: 'Validation Target', phone: '0912345678' });
    await page.locator('input[name="photoUrl"]').fill('data:image/png;base64,not-allowed');
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('base64 image data is not supported');

    await page.locator('input[name="photoUrl"]').fill('');
    await page.locator('input[name="phone"]').fill('abc0912345678');
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('valid Ethiopian mobile number');

    await page.locator('input[name="phone"]').fill('0912345678');
    await page.getByRole('button', { name: /Yearly/i }).click();
    const amountInput = page.locator('input[name="amount"]');
    for (const invalidAmount of ['500.123', '499', '8001', '0', '-1']) {
      await amountInput.fill(invalidAmount);
      await submitRegistration(page);
      await expect.poll(() => amountInput.evaluate((input) => input.validity.valid)).toBe(false);
      await page.locator('form').evaluate((el) => {
        el.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      await expect(page.getByRole('alert')).toContainText('at most two decimal places');
    }

    expect(postCount).toBe(0);
    expect(await readRegistrationStorage(page)).toEqual(beforeStorage);
  });

  test('retries network/503 failure with the same Idempotency-Key and mints new keys on edit or New Member', async ({ page }) => {
    const attempts = [];
    await setupRegistrationPage(page, async ({ route, body, idempotencyKey, corsHeaders }) => {
      attempts.push({ body, idempotencyKey });
      if (attempts.length === 1) {
        await route.abort('failed');
        return;
      }
      const member = makeServerMember({
        memberId: `GYM-${2100 + attempts.length}`,
        fullName: body.fullName,
        phone: body.phone,
        photoUrl: body.photoUrl,
        address: body.address,
      });
      await route.fulfill({
        status: 201,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({ member, payment: makeServerPayment(member) }),
      });
    });

    await fillRequiredFields(page, { name: 'Retry Target', phone: '0912345671' });
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('Unable to reach the server');
    expect(attempts).toHaveLength(1);

    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].idempotencyKey).toBe(attempts[0].idempotencyKey);
    expect(attempts[1].body).toEqual(attempts[0].body);

    await page.getByRole('button', { name: 'New Member' }).click();
    await fillRequiredFields(page, { name: 'Second Logical Member', phone: '0912345672' });
    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    expect(attempts).toHaveLength(3);
    expect(attempts[2].idempotencyKey).not.toBe(attempts[0].idempotencyKey);
  });

  test('preserves an uncertain attempt and form across ordinary route navigation', async ({ page }) => {
    const attempts = [];
    await setupRegistrationPage(page, async ({ route, body, idempotencyKey, corsHeaders }) => {
      attempts.push({ body, idempotencyKey });
      if (attempts.length === 1) {
        await route.abort('failed');
        return;
      }
      const member = makeServerMember({
        memberId: 'GYM-2350',
        fullName: body.fullName,
        phone: body.phone,
      });
      await route.fulfill({
        status: 201,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({ member, payment: makeServerPayment(member) }),
      });
    });

    await fillRequiredFields(page, { name: 'Navigation Preserved Member', phone: '0912345678' });
    await page.locator('input[name="address"]').fill('Navigation Address');
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('Unable to reach the server');

    await page.getByRole('link', { name: 'Dashboard', exact: true }).click();
    await expect(page).toHaveURL(`${WEB_ORIGIN}/`);
    await page.getByRole('link', { name: 'Register Member', exact: true }).click();
    await expect(page).toHaveURL(`${WEB_ORIGIN}/register`);

    await expect(page.locator('input[name="fullName"]')).toHaveValue('Navigation Preserved Member');
    await expect(page.locator('input[name="phone"]')).toHaveValue('0912345678');
    await expect(page.locator('input[name="address"]')).toHaveValue('Navigation Address');

    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].idempotencyKey).toBe(attempts[0].idempotencyKey);
    expect(attempts[1].body).toEqual(attempts[0].body);
  });

  test('retries a 503 server failure with the same key and a later edit creates a genuinely new attempt', async ({ page }) => {
    const attempts = [];
    await setupRegistrationPage(page, async ({ route, body, idempotencyKey, corsHeaders }) => {
      attempts.push({ body, idempotencyKey });
      if (attempts.length === 1) {
        await route.fulfill({
          status: 503,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'MEMBER_COUNTER_UNAVAILABLE', message: 'private counter detail' },
          }),
        });
        return;
      }
      if (attempts.length === 2) {
        await route.fulfill({
          status: 201,
          headers: corsHeaders,
          contentType: 'application/json',
          body: envelope({
            member: makeServerMember({
              memberId: 'GYM-2301',
              fullName: body.fullName,
              phone: body.phone,
            }),
            payment: makeServerPayment(makeServerMember()),
          }),
        });
        return;
      }
      await route.fulfill({
        status: 201,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({
          member: makeServerMember({
            memberId: 'GYM-2302',
            fullName: body.fullName,
            phone: body.phone,
          }),
          payment: makeServerPayment(makeServerMember()),
        }),
      });
    });

    const beforeStorage = await readRegistrationStorage(page);
    await fillRequiredFields(page, { name: '503 Retry Member', phone: '0912345677' });
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('temporarily unavailable');
    await expect(page.getByText('private counter detail')).toHaveCount(0);
    await expectFormDisabled(page, false);
    expect(attempts).toHaveLength(1);

    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].idempotencyKey).toBe(attempts[0].idempotencyKey);
    expect(attempts[1].body).toEqual(attempts[0].body);

    await page.getByRole('button', { name: 'New Member' }).click();
    await fillRequiredFields(page, { name: 'Edited Logical Member', phone: '0912345679' });
    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    expect(attempts).toHaveLength(3);
    expect(attempts[2].idempotencyKey).not.toBe(attempts[0].idempotencyKey);
    expect(attempts[2].body.fullName).toBe('Edited Logical Member');
    expect(await readRegistrationStorage(page)).toEqual(beforeStorage);
  });

  test('preserves 409 IDEMPOTENCY_CONFLICT without auto-retrying and requires explicit user action', async ({ page }) => {
    const attempts = [];
    await setupRegistrationPage(page, async ({ route, body, idempotencyKey, corsHeaders }) => {
      attempts.push({ body, idempotencyKey });
      if (attempts.length === 1) {
        await route.fulfill({
          status: 409,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'IDEMPOTENCY_CONFLICT', message: 'private idempotency conflict' },
          }),
        });
        return;
      }
      const member = makeServerMember({
        memberId: 'GYM-2201',
        fullName: body.fullName,
        phone: body.phone,
      });
      await route.fulfill({
        status: 201,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({ member, payment: makeServerPayment(member) }),
      });
    });

    await fillRequiredFields(page, { name: 'Conflict Member', phone: '0912345673' });
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('already belongs to a different registration request');
    await expect(page.getByText('private idempotency conflict')).toHaveCount(0);
    expect(attempts).toHaveLength(1);

    await submitRegistration(page);
    expect(attempts).toHaveLength(1);
    await expect(page.getByRole('alert')).toContainText('already belongs to a different registration request');

    await page.getByRole('button', { name: 'Start New Registration Attempt' }).click();
    await expect(page.getByRole('alert')).toHaveCount(0);
    await submitRegistration(page);
    await expect(page.getByRole('heading', { name: 'Member Registered Successfully!' })).toBeVisible();
    expect(attempts).toHaveLength(2);
    expect(attempts[1].idempotencyKey).not.toBe(attempts[0].idempotencyKey);
  });

  test('handles 409 phone conflict, 403 forbidden, and 401 session invalidation safely without localStorage writes', async ({ page }) => {
    let mode = 'phone_conflict';
    await setupRegistrationPage(page, async ({ route, corsHeaders }) => {
      if (mode === 'phone_conflict') {
        await route.fulfill({
          status: 409,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'MEMBER_PHONE_CONFLICT', message: 'private phone duplicate detail' },
          }),
        });
        return;
      }
      if (mode === 'forbidden') {
        await route.fulfill({
          status: 403,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'NOT_AUTHORIZED', message: 'private authz detail' },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 401,
        headers: corsHeaders,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'error',
          error: { code: 'SESSION_INVALID', message: 'Session is invalid or expired.' },
        }),
      });
    });

    const beforeStorage = await readRegistrationStorage(page);
    await fillRequiredFields(page, { name: 'Error Flow Member', phone: '0912345674' });

    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('already registered');
    await expect(page.getByText('private phone duplicate detail')).toHaveCount(0);

    mode = 'forbidden';
    await page.locator('input[name="phone"]').fill('0912345675');
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('registration details changed');
    await page.getByRole('button', { name: 'Start New Registration Attempt' }).click();
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('not authorized');
    await expect(page.getByText('private authz detail')).toHaveCount(0);
    expect(await readRegistrationStorage(page)).toEqual(beforeStorage);

    mode = 'unauthorized';
    await page.locator('input[name="phone"]').fill('0912345676');
    await submitRegistration(page);
    await expect(page.getByRole('alert')).toContainText('registration details changed');
    await page.getByRole('button', { name: 'Start New Registration Attempt' }).click();
    await submitRegistration(page);
    await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
    await expect(page.getByRole('heading', { name: 'Sign In to Station' })).toBeVisible();
  });
});

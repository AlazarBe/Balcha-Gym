import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const CONTROLLED_NOW = '2026-06-15T12:00:00.000Z';
const UUID_V4_REGEX = /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i;

const SERVER_MEMBER = {
  memberId: 'GYM-9001',
  memberVersion: 1,
  fullName: 'Renewal Target',
  phone: '0912345678',
  photoUrl: null,
  address: '',
  emergencyContact: '',
  plan: 'monthly',
  joinDate: '2026-01-01',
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
};

const OTHER_SERVER_MEMBER = {
  ...SERVER_MEMBER,
  memberId: 'GYM-9002',
  fullName: 'Other Renewal Target',
};

function renewalResponse({ plan, amountCents, expiryDate, balanceDueCents = 0, id }) {
  return {
    businessDate: '2026-06-15',
    member: {
      ...SERVER_MEMBER,
      plan,
      expiryDate,
      balanceDueCents,
      memberVersion: 2,
    },
    payment: {
      id,
      amountCents,
      method: 'cash',
      coversUntil: expiryDate,
      isPartial: balanceDueCents > 0,
      isInstallment: false,
      balanceDueCents,
      priorUnpaidPreservedCents: 0,
      createdAt: '2026-06-15T10:00:00.000Z',
    },
  };
}

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

async function setupRenewalPage(page, onRenew, getMember = () => SERVER_MEMBER) {
  await page.clock.install({ time: new Date(CONTROLLED_NOW) });
  await page.route(`${API_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const headers = {
      'access-control-allow-origin': WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...headers,
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, x-csrf-token, idempotency-key',
        },
      });
      return;
    }
    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope({
          staff: { id: 'server-owner', name: 'Server Owner', phone: '0900000001', role: 'owner', status: 'active' },
          session: {},
          csrfToken: 'renewal-csrf',
        }),
      });
      return;
    }
    if (request.method() === 'POST' && url.pathname === '/api/auth/login') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope({
          staff: {
            id: 'server-owner',
            name: 'Server Owner',
            phone: '0900000001',
            role: 'owner',
            status: 'active',
          },
          session: {},
          csrfToken: 'renewal-csrf',
        }),
      });
      return;
    }
    if (request.method() === 'GET' && url.pathname === '/api/members') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope({
          members: [SERVER_MEMBER, OTHER_SERVER_MEMBER],
          pageSize: 25,
          nextCursor: null,
          previousCursor: null,
        }),
      });
      return;
    }
    if (request.method() === 'GET' && url.pathname === '/api/members/GYM-9001') {
      await route.fulfill({ status: 200, headers, contentType: 'application/json', body: envelope(getMember()) });
      return;
    }
    if (request.method() === 'GET' && url.pathname === '/api/members/GYM-9002') {
      await route.fulfill({ status: 200, headers, contentType: 'application/json', body: envelope(OTHER_SERVER_MEMBER) });
      return;
    }
    if (request.method() === 'POST' && url.pathname === '/api/members/GYM-9001/renew') {
      await onRenew({
        route,
        body: request.postDataJSON(),
        idempotencyKey: request.headers()['idempotency-key'],
        csrfToken: request.headers()['x-csrf-token'],
        headers,
      });
      return;
    }
    await route.fulfill({ status: 404, headers, contentType: 'application/json', body: JSON.stringify({ status: 'error', error: { code: 'NOT_FOUND' } }) });
  });

  await page.goto('/');
  await page.evaluate(() => {
    localStorage.setItem('balcha_gym_members', JSON.stringify([{
      _id: 'e2e-member-1',
      memberId: 'GYM-9001',
      fullName: 'Renewal Target',
      phone: '0912345678',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2026-07-15',
      balanceDue: 0,
      status: 'active',
    }, {
      _id: 'e2e-member-2',
      memberId: 'GYM-9002',
      fullName: 'Other Renewal Target',
      phone: '0912345679',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2026-07-15',
      balanceDue: 0,
      status: 'active',
    }]));
  });
  await page.goto('/members/GYM-9001');
  await expect(page.getByText('Renewal Target', { exact: true }).first()).toBeVisible();
}

test('renewal uses authenticated backend endpoint, cents, CSRF, and UUIDv4 key', async ({ page }) => {
  const requests = [];
  await setupRenewalPage(page, async ({ route, body, idempotencyKey, csrfToken, headers }) => {
    requests.push({ body, idempotencyKey, csrfToken });
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({
        businessDate: '2026-06-15',
        member: { ...SERVER_MEMBER, plan: 'monthly', expiryDate: '2026-08-15', memberVersion: 2 },
        payment: {
          id: '667000000000000000000001',
          amountCents: 80_000,
          method: body.method,
          coversUntil: '2026-08-15',
          isPartial: false,
          isInstallment: false,
          balanceDueCents: 0,
          priorUnpaidPreservedCents: 0,
          createdAt: '2026-06-15T10:00:00.000Z',
        },
      }),
    });
  });

  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();
  expect(requests).toHaveLength(1);
  expect(requests[0].csrfToken).toBe('renewal-csrf');
  expect(requests[0].idempotencyKey).toMatch(UUID_V4_REGEX);
  expect(requests[0].body).toEqual({ plan: 'monthly', amountCents: 80_000, method: 'cash' });
});

test('duplicate renewal submission creates only one request', async ({ page }) => {
  let requestCount = 0;
  let release;
  const started = new Promise((resolve) => { release = resolve; });
  await setupRenewalPage(page, async ({ route, body, headers }) => {
    requestCount += 1;
    release();
    await new Promise((resolve) => setTimeout(resolve, 300));
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({
        businessDate: '2026-06-15',
        member: { ...SERVER_MEMBER, expiryDate: '2026-08-15', memberVersion: 2 },
        payment: {
          id: '667000000000000000000002',
          amountCents: body.amountCents,
          method: body.method,
          coversUntil: '2026-08-15',
          isPartial: false,
          isInstallment: false,
          balanceDueCents: 0,
          priorUnpaidPreservedCents: 0,
          createdAt: '2026-06-15T10:00:00.000Z',
        },
      }),
    });
  });

  const submit = page.getByRole('button', { name: 'Process Renewal & Collect Payment' });
  await submit.click();
  await started;
  await page.locator('form').last().evaluate((form) => form.requestSubmit());
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();
  expect(requestCount).toBe(1);
});

test('completed renewal blocks repeats until an explicit new attempt starts', async ({ page }) => {
  const requests = [];
  let committedMember = SERVER_MEMBER;
  await setupRenewalPage(page, async ({ route, body, idempotencyKey, headers }) => {
    requests.push({ body, idempotencyKey });
    const isFirstRenewal = requests.length === 1;
    const expiryDate = isFirstRenewal ? '2026-08-15' : '2026-09-15';
    const response = renewalResponse({
      plan: 'monthly',
      amountCents: body.amountCents,
      expiryDate,
      id: isFirstRenewal
        ? '667000000000000000000010'
        : '667000000000000000000011',
    });
    response.member.memberVersion = isFirstRenewal ? 2 : 3;
    committedMember = response.member;
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope(response),
    });
  }, () => committedMember);

  const submit = page.getByRole('button', { name: 'Process Renewal & Collect Payment' });
  await submit.click();
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();
  const firstKey = requests[0].idempotencyKey;

  await expect(submit).toBeDisabled();
  await page.locator('form').last().evaluate((form) => form.requestSubmit());
  expect(requests).toHaveLength(1);

  await page.getByRole('button', { name: 'Start New Renewal' }).click();
  await expect(submit).toBeEnabled();
  await submit.click();
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();

  expect(requests).toHaveLength(2);
  expect(requests[1].body).toEqual(requests[0].body);
  expect(requests[1].idempotencyKey).not.toBe(firstKey);
});

test('malformed success remains uncertain and retry reuses the same attempt', async ({ page }) => {
  const requests = [];
  await setupRenewalPage(page, async ({ route, body, idempotencyKey, headers }) => {
    requests.push({ body, idempotencyKey });
    const response = renewalResponse({
      plan: 'monthly',
      amountCents: body.amountCents,
      expiryDate: '2026-08-15',
      id: '667000000000000000000006',
    });
    if (requests.length === 1) response.businessDate = '2026-02-30';
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope(response),
    });
  });

  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(page.getByText(/renewal result could not be confirmed safely/i)).toBeVisible();
  await expect(page.getByText(/Payment confirmed by the server/i)).toHaveCount(0);
  const uncertainAttempt = await page.evaluate(async () => {
    const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
    return getRenewalAttemptState();
  });
  expect(uncertainAttempt.attempt?.idempotencyKey).toBe(requests[0].idempotencyKey);
  expect(uncertainAttempt.payload).toEqual(requests[0].body);
  expect(uncertainAttempt.submitting).toBe(false);

  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);
});

test('navigating away releases a pending attempt and retry reuses its exact key and payload', async ({ page }) => {
  const requests = [];
  let committedResponse = null;
  let logicalRenewalCount = 0;
  const committedMember = {
    ...SERVER_MEMBER,
    plan: 'yearly',
    expiryDate: '2027-02-28',
    balanceDueCents: 300_000,
    memberVersion: 2,
  };
  let releaseOriginal;
  const originalResponse = new Promise((resolve) => { releaseOriginal = resolve; });
  let markOriginalDelivered;
  const originalDelivered = new Promise((resolve) => { markOriginalDelivered = resolve; });
  let firstRequestStarted;
  const firstRequest = new Promise((resolve) => { firstRequestStarted = resolve; });
  await setupRenewalPage(page, async ({ route, body, idempotencyKey, headers }) => {
    requests.push({ body, idempotencyKey });
    if (requests.length === 1) {
      logicalRenewalCount += 1;
      committedResponse = renewalResponse({
        plan: 'yearly',
        amountCents: body.amountCents,
        expiryDate: '2027-02-28',
        balanceDueCents: 300_000,
        id: '667000000000000000000003',
      });
      firstRequestStarted();
      await originalResponse;
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope(committedResponse),
      });
      markOriginalDelivered();
      return;
    }
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope(committedResponse),
    });
  }, () => (committedResponse ? committedMember : SERVER_MEMBER));

  await page.getByRole('button', { name: /Yearly 8,000 ETB/ }).click();
  await page.locator('input[type="number"]').fill('5000');
  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await firstRequest;

  await page.locator('a[href="/"]').first().click();
  await page.locator('a[href="/members/GYM-9001"]').first().click();
  await expect(page.getByText('Renewal Target', { exact: true }).first()).toBeVisible();
  const amountInput = page.locator('input[type="number"]');
  await expect(amountInput).toHaveValue('5000');
  await expect(page.getByRole('button', { name: 'Process Renewal & Collect Payment' })).toBeEnabled();

  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1]).toEqual(requests[0]);

  releaseOriginal();
  await originalDelivered;
  await expect(page.getByText(/Payment confirmed by the server/i)).toBeVisible();
  await expect(amountInput).toHaveValue('5000');
  expect(requests[1]).toEqual(requests[0]);
  expect(committedResponse.payment.id).toBe('667000000000000000000003');
  expect(logicalRenewalCount).toBe(1);
});

test('a pending renewal attempt is not exposed on another Member profile', async ({ page }) => {
  let releasePending;
  const pendingResponse = new Promise((resolve) => { releasePending = resolve; });
  let markRequestStarted;
  const requestStarted = new Promise((resolve) => { markRequestStarted = resolve; });
  await setupRenewalPage(page, async ({ route, headers }) => {
    markRequestStarted();
    await pendingResponse;
    await route.fulfill({
      status: 503,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({ status: 'error', error: { code: 'SERVICE_UNAVAILABLE' } }),
    });
  });

  await page.getByRole('button', { name: /Yearly 8,000 ETB/ }).click();
  await page.locator('input[type="number"]').fill('5000');
  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await requestStarted;

  await page.locator('a[href="/"]').first().click();
  await page.locator('a[href="/members/GYM-9002"]').first().click();
  await expect(page.getByText('Other Renewal Target', { exact: true }).first()).toBeVisible();
  await expect(page.locator('input[type="number"]')).toHaveValue('800');
  await expect(page.getByRole('button', { name: /Monthly 800 ETB/ })).toBeVisible();
  releasePending();
});

test('authentication invalidation clears a pending attempt and stale completion cannot restore it', async ({ page }) => {
  let releaseRenewal;
  const pendingResponse = new Promise((resolve) => { releaseRenewal = resolve; });
  let requestStarted;
  const started = new Promise((resolve) => { requestStarted = resolve; });
  await setupRenewalPage(page, async ({ route, headers }) => {
    requestStarted();
    await pendingResponse;
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope(renewalResponse({
        plan: 'monthly',
        amountCents: 80_000,
        expiryDate: '2026-08-15',
        id: '667000000000000000000005',
      })),
    });
  });

  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await started;
  await page.evaluate(() => {
    const invalidation = {
      type: 'balcha-auth-invalidated',
      version: 1,
      nonce: 'e2e-auth-invalidation',
    };
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'balcha_auth_invalidation',
      newValue: JSON.stringify(invalidation),
      storageArea: localStorage,
    }));
  });
  await expect(page).toHaveURL(/\/login$/);
  const cleared = await page.evaluate(async () => {
    const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
    return getRenewalAttemptState();
  });
  expect(cleared.memberId).toBeNull();
  expect(cleared.attempt).toBeNull();

  releaseRenewal();
  await page.waitForTimeout(100);
  const afterStaleResponse = await page.evaluate(async () => {
    const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
    return getRenewalAttemptState();
  });
  expect(afterStaleResponse.memberId).toBeNull();
  expect(afterStaleResponse.attempt).toBeNull();
});

test('a late response cannot overwrite a newer attempt after authentication reset', async ({ page }) => {
  const requests = [];
  let releaseOriginal;
  const originalResponse = new Promise((resolve) => { releaseOriginal = resolve; });
  let markOriginalStarted;
  const originalStarted = new Promise((resolve) => { markOriginalStarted = resolve; });
  let markOriginalDelivered;
  const originalDelivered = new Promise((resolve) => { markOriginalDelivered = resolve; });
  let committedMember = SERVER_MEMBER;
  await setupRenewalPage(page, async ({ route, body, idempotencyKey, headers }) => {
    requests.push({ body, idempotencyKey });
    if (requests.length === 1) {
      const staleResponse = renewalResponse({
        plan: 'monthly',
        amountCents: body.amountCents,
        expiryDate: '2026-08-15',
        id: '667000000000000000000012',
      });
      staleResponse.member.fullName = 'Late original result';
      staleResponse.member.memberVersion = 2;
      committedMember = staleResponse.member;
      markOriginalStarted();
      await originalResponse;
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope(staleResponse),
      });
      markOriginalDelivered();
      return;
    }

    const newerResponse = renewalResponse({
      plan: 'monthly',
      amountCents: body.amountCents,
      expiryDate: '2026-09-15',
      id: '667000000000000000000013',
    });
    newerResponse.member.fullName = 'Newer confirmed member';
    newerResponse.member.memberVersion = 3;
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope(newerResponse),
    });
  }, () => committedMember);

  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await originalStarted;
  await page.evaluate(() => {
    window.dispatchEvent(new StorageEvent('storage', {
      key: 'balcha_auth_invalidation',
      newValue: JSON.stringify({
        type: 'balcha-auth-invalidated',
        version: 1,
        nonce: 'e2e-reset-before-new-renewal',
      }),
      storageArea: localStorage,
    }));
  });
  await expect(page).toHaveURL(/\/login$/);

  await page.getByPlaceholder('e.g. 0911000000').fill('0900000001');
  await page.locator('input[type="password"]').fill('e2e-only-owner');
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).toHaveURL(`${WEB_ORIGIN}/members/GYM-9001`);
  await expect(page.getByText('Renewal Target', { exact: true }).first()).toBeVisible();
  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(page.getByText('Newer confirmed member', { exact: true })).toBeVisible();
  await expect(page.getByText(/until Sep 15, 2026/i)).toBeVisible();
  expect(requests).toHaveLength(2);
  expect(requests[1].idempotencyKey).not.toBe(requests[0].idempotencyKey);

  const newerAttempt = await page.evaluate(async () => {
    const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
    return getRenewalAttemptState();
  });
  expect(newerAttempt.completed?.idempotencyKey).toBe(requests[1].idempotencyKey);
  const newerResult = newerAttempt.result;

  releaseOriginal();
  await originalDelivered;
  await expect(page.getByText('Newer confirmed member', { exact: true })).toBeVisible();
  await expect(page.getByText('Late original result', { exact: true })).toHaveCount(0);
  const finalAttempt = await page.evaluate(async () => {
    const { getRenewalAttemptState } = await import('/src/utils/renewalAttemptStore.js');
    return getRenewalAttemptState();
  });
  expect(finalAttempt.completed?.idempotencyKey).toBe(requests[1].idempotencyKey);
  expect(finalAttempt.result).toBe(newerResult);
});

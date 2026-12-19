import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const STAFF = {
  id: 'payment-history-owner',
  name: 'Payment History Owner',
  phone: '0900000001',
  role: 'owner',
  status: 'active',
};

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

function makeMember(memberId, fullName = `Server ${memberId}`) {
  return {
    memberId,
    memberVersion: 1,
    fullName,
    phone: '0912345678',
    photoUrl: null,
    address: '',
    emergencyContact: '',
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2026-06-15',
    balanceDueCents: 0,
    historicalUnpaidDebtCents: 0,
    isArchived: false,
    archivedAt: null,
    archiveDateKey: null,
    archiveReason: null,
    archivedBy: null,
    archiveHistory: [],
    isFrozen: false,
    freezeState: null,
    freezeHistory: [],
    hasMalformedFreeze: false,
    malformedFreezeReason: null,
    needsFreezeHistoryReview: false,
    freezeHistoryReviewReason: null,
  };
}

function makePayment(id, amountCents = 12_345) {
  return {
    id,
    amountCents,
    method: 'mobile_money',
    coversUntil: '2026-07-15',
    isPartial: true,
    isInstallment: false,
    balanceDueCents: 54_995,
    priorUnpaidPreservedCents: 2_500,
    createdAt: '2026-06-15T10:00:00.000Z',
  };
}

function makeLegacyMember(member) {
  return {
    _id: member.memberId.toLowerCase(),
    memberId: member.memberId,
    fullName: member.fullName,
    phone: member.phone,
    plan: member.plan,
    joinDate: member.joinDate,
    expiryDate: member.expiryDate,
    balanceDue: member.balanceDueCents / 100,
    historicalUnpaidDebt: member.historicalUnpaidDebtCents / 100,
    isFrozen: false,
    isArchived: false,
    freezeState: null,
    freezeHistory: [],
    archiveHistory: [],
  };
}

function createGate() {
  let start;
  let release;
  return {
    started: new Promise((resolve) => { start = resolve; }),
    released: new Promise((resolve) => { release = resolve; }),
    signal: () => start(),
    release: () => release(),
  };
}

async function setupPaymentPage(page, {
  members = [makeMember('GYM-9501')],
  payments = new Map(),
  onPaymentRead = null,
  onRenew = null,
  localPayments = [],
} = {}) {
  const memberById = new Map(members.map((member) => [member.memberId, member]));
  const paymentData = new Map(payments);
  const paymentReads = [];
  const renewalRequests = [];
  await page.route(`${API_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const cors = {
      'access-control-allow-origin': WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
    };
    if (request.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...cors,
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, x-csrf-token, idempotency-key',
        },
      });
      return;
    }
    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope({ staff: STAFF, session: {}, csrfToken: 'payment-history-csrf' }),
      });
      return;
    }
    const paymentMatch = url.pathname.match(/^\/api\/members\/(GYM-\d+)\/payments$/);
    if (request.method() === 'GET' && paymentMatch) {
      const [, memberId] = paymentMatch;
      paymentReads.push(memberId);
      if (onPaymentRead) {
        const result = await onPaymentRead({ route, memberId, reads: paymentReads });
        if (result === 'handled') return;
      }
      const member = memberById.get(memberId);
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope({ member, payments: paymentData.get(memberId) || [] }),
      });
      return;
    }
    const memberMatch = url.pathname.match(/^\/api\/members\/(GYM-\d+)$/);
    if (request.method() === 'GET' && memberMatch) {
      const member = memberById.get(memberMatch[1]);
      await route.fulfill({
        status: member ? 200 : 404,
        headers: cors,
        contentType: 'application/json',
        body: member
          ? envelope(member)
          : JSON.stringify({
              status: 'error',
              error: { code: 'MEMBER_NOT_FOUND', message: 'Not found.' },
            }),
      });
      return;
    }
    if (request.method() === 'POST' && /\/renew$/.test(url.pathname)) {
      const memberId = url.pathname.split('/').at(-2);
      renewalRequests.push({
        memberId,
        body: request.postDataJSON(),
        key: request.headers()['idempotency-key'],
      });
      if (onRenew) {
        await onRenew({ route, memberId, request, memberById, paymentData });
        return;
      }
      await route.fulfill({
        status: 503,
        headers: cors,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'error',
          error: { code: 'SERVICE_UNAVAILABLE', message: 'Unavailable.' },
        }),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/login');
  await page.evaluate(({ legacyMembers, stalePayments }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(legacyMembers));
    localStorage.setItem('balcha_gym_payments', JSON.stringify(stalePayments));
    localStorage.setItem('balcha_gym_attendance', '[]');
    localStorage.setItem('balcha_gym_lockers', '[]');
  }, {
    legacyMembers: members.map(makeLegacyMember),
    stalePayments: localPayments,
  });
  return { memberById, paymentData, paymentReads, renewalRequests };
}

test('renders validated server Payment DTOs with exact cents-to-ETB conversion and no local fallback', async ({ page }) => {
  const payment = makePayment('667000000000000000000001');
  const { paymentReads } = await setupPaymentPage(page, {
    payments: new Map([['GYM-9501', [payment]]]),
    localPayments: [{
      _id: 'local-payment',
      amount: 99_999,
      method: 'cash',
      createdAt: '2026-06-15T10:00:00.000Z',
      coversUntil: '2026-07-15',
    }],
  });
  const localBefore = await page.evaluate(() => localStorage.getItem('balcha_gym_payments'));
  await page.goto('/members/GYM-9501');
  const history = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(history.getByText('123.45 ETB')).toBeVisible();
  await expect(history.getByText('549.95 ETB')).toBeVisible();
  await expect(history.getByText('25 ETB')).toBeVisible();
  await expect(history.getByText('mobile money')).toBeVisible();
  await expect(history.getByText('Installment')).toHaveCount(0);
  await expect(history.getByText('Partial')).toBeVisible();
  await expect(history.getByText('99,999')).toHaveCount(0);
  expect(paymentReads).toEqual(['GYM-9501']);
  expect(await page.evaluate(() => localStorage.getItem('balcha_gym_payments'))).toBe(localBefore);
});

test('empty payment history and retryable server errors have distinct states', async ({ page }) => {
  let calls = 0;
  await setupPaymentPage(page, {
    onPaymentRead: async ({ route, memberId }) => {
      calls += 1;
      if (calls === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'SERVICE_UNAVAILABLE', message: 'private error details' },
          }),
        });
        return 'handled';
      }
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: envelope({ member: makeMember(memberId), payments: [] }),
      });
      return 'handled';
    },
  });
  await page.goto('/members/GYM-9501');
  const section = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(section.getByRole('alert')).toContainText('Server payment history could not be loaded');
  await expect(section.getByText('private error details')).toHaveCount(0);
  await section.getByRole('button', { name: 'Retry' }).click();
  await expect(section.getByText('No payment history recorded yet.')).toBeVisible();
  expect(calls).toBe(2);
});

test('payment history 401 follows the existing session invalidation flow', async ({ page }) => {
  await setupPaymentPage(page, {
    onPaymentRead: async ({ route }) => {
      await route.fulfill({
        status: 401,
        contentType: 'application/json',
        body: JSON.stringify({
          status: 'error',
          error: { code: 'SESSION_INVALID', message: 'Session is invalid or expired.' },
        }),
      });
      return 'handled';
    },
  });

  await page.goto('/members/GYM-9501');
  await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
  await expect(page.getByRole('heading', { name: 'Sign In to Station' })).toBeVisible();
});

test('network failures show a retryable state without local fallback', async ({ page }) => {
  let calls = 0;
  await setupPaymentPage(page, {
    onPaymentRead: async ({ route, memberId }) => {
      calls += 1;
      if (calls === 1) {
        await route.abort('timedout');
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope({ member: makeMember(memberId), payments: [] }),
        });
      }
      return 'handled';
    },
    localPayments: [makePayment('667000000000000000000005', 99_999)],
  });

  await page.goto('/members/GYM-9501');
  const section = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(section.getByRole('alert')).toContainText('Unable to load payment history');
  await expect(section.getByText('999.99 ETB')).toHaveCount(0);
  await section.getByRole('button', { name: 'Retry' }).click();
  await expect(section.getByText('No payment history recorded yet.')).toBeVisible();
});

test('a stale payment response from another Member cannot replace current history', async ({ page }) => {
  const memberA = makeMember('GYM-9501', 'Server Member A');
  const memberB = makeMember('GYM-9502', 'Server Member B');
  const gate = createGate();
  const { paymentReads } = await setupPaymentPage(page, {
    members: [memberA, memberB],
    payments: new Map([
      ['GYM-9501', [makePayment('667000000000000000000001', 11_111)]],
      ['GYM-9502', [makePayment('667000000000000000000002', 22_222)]],
    ]),
    onPaymentRead: async ({ route, memberId }) => {
      if (memberId === 'GYM-9501') {
        gate.signal();
        await gate.released;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope({
            member: memberA,
            payments: [makePayment('667000000000000000000001', 11_111)],
          }),
        });
        return 'handled';
      }
      return null;
    },
  });
  await page.goto('/members/GYM-9501');
  await gate.started;
  await page.goto('/members/GYM-9502');
  const history = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(history.getByText('222.22 ETB')).toBeVisible();
  gate.release();
  await expect(history.getByText('222.22 ETB')).toBeVisible();
  await expect(history.getByText('111.11 ETB')).toHaveCount(0);
  expect(paymentReads).toEqual(['GYM-9501', 'GYM-9502']);
});

test('navigation during payment reads releases loading state and ignores the earlier response', async ({ page }) => {
  const gate = createGate();
  let first = true;
  await setupPaymentPage(page, {
    onPaymentRead: async ({ route, memberId }) => {
      if (first) {
        first = false;
        gate.signal();
        await gate.released;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope({ member: makeMember(memberId), payments: [] }),
        });
        return 'handled';
      }
      return null;
    },
    payments: new Map([['GYM-9501', [makePayment('667000000000000000000003', 33_333)]]]),
  });
  await page.goto('/members/GYM-9501');
  await gate.started;
  await page.goto('/');
  await page.goto('/members/GYM-9501');
  const history = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(history.getByText('333.33 ETB')).toBeVisible();
  gate.release();
  await expect(history.getByText('333.33 ETB')).toBeVisible();
});

test('SPA re-entry forces a fresh read instead of reusing the pending response', async ({ page }) => {
  const gate = createGate();
  const oldPayment = makePayment('667000000000000000000006', 11_111);
  const currentPayment = makePayment('667000000000000000000007', 22_222);
  let reads = 0;
  const { paymentReads } = await setupPaymentPage(page, {
    onPaymentRead: async ({ route, memberId }) => {
      reads += 1;
      if (reads === 1) {
        gate.signal();
        await gate.released;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope({ member: makeMember(memberId), payments: [oldPayment] }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope({ member: makeMember(memberId), payments: [currentPayment] }),
        });
      }
      return 'handled';
    },
  });

  await page.goto('/members/GYM-9501');
  await gate.started;
  await page.evaluate(() => {
    window.history.pushState({}, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  });
  await expect(page).toHaveURL(`${WEB_ORIGIN}/`);
  await expect(page.getByRole('heading', { name: 'Front-Desk Overview' })).toBeVisible();
  await page.evaluate(() => {
    window.history.pushState({}, '', '/members/GYM-9501');
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  });

  const history = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(history.getByText('222.22 ETB')).toBeVisible();
  expect(paymentReads).toEqual(['GYM-9501', 'GYM-9501']);
  gate.release();
  await expect(history.getByText('222.22 ETB')).toBeVisible();
  await expect(history.getByText('111.11 ETB')).toHaveCount(0);
});

test('confirmed renewal refreshes history, while uncertain renewal creates no displayed Payment', async ({ page }) => {
  await page.clock.install({ time: new Date('2026-06-15T10:00:00.000Z') });
  const initialMember = makeMember('GYM-9501');
  const payment = {
    id: '667000000000000000000004',
    amountCents: 80_000,
    method: 'cash',
    coversUntil: '2026-07-15',
    isPartial: false,
    isInstallment: false,
    balanceDueCents: 0,
    priorUnpaidPreservedCents: 0,
    createdAt: '2026-06-15T10:01:00.000Z',
  };
  let renewalMode = 'success';
  const { paymentReads, renewalRequests, paymentData } = await setupPaymentPage(page, {
    members: [initialMember],
    payments: new Map([['GYM-9501', []]]),
    onRenew: async ({ route, memberId, memberById }) => {
      if (renewalMode === 'uncertain') {
        await route.abort('failed');
        return;
      }
      const renewedMember = {
        ...memberById.get(memberId),
        memberVersion: 2,
        expiryDate: '2026-07-15',
      };
      memberById.set(memberId, renewedMember);
      paymentData.set(memberId, [payment]);
      await route.fulfill({
        status: 200,
        contentType: 'application/json',
        body: envelope({
          businessDate: '2026-06-15',
          member: renewedMember,
          payment,
        }),
      });
    },
  });
  await page.goto('/members/GYM-9501');
  const history = page.getByRole('heading', { name: 'Payment History' }).locator('xpath=../../..');
  await expect(history.getByText('No payment history recorded yet.')).toBeVisible();
  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(history.getByText('800 ETB')).toBeVisible();
  expect(renewalRequests).toHaveLength(1);
  expect(paymentReads).toHaveLength(2);

  renewalMode = 'uncertain';
  await page.getByRole('button', { name: 'Start New Renewal' }).click();
  await page.getByRole('button', { name: 'Process Renewal & Collect Payment' }).click();
  await expect(page.getByText('Unable to reach the server. Retry safely with the same renewal details.')).toBeVisible();
  expect(renewalRequests).toHaveLength(2);
  expect(paymentReads).toHaveLength(2);
  expect(paymentReads).toHaveLength(2);
  await expect(history.getByText('800 ETB')).toHaveCount(1);
});

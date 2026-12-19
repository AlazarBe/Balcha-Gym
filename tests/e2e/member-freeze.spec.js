import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const MEMBER_ONE_ID = 'GYM-9401';
const MEMBER_TWO_ID = 'GYM-9402';
const STAFF = {
  id: 'e2e-owner',
  name: 'E2E Artificial Owner',
  phone: '0900000001',
  role: 'owner',
  status: 'active',
};
const PROFILE_STORAGE_KEYS = [
  'balcha_gym_members',
  'balcha_gym_payments',
  'balcha_gym_attendance',
  'balcha_gym_lockers',
];

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

function makeServerMember(memberId, fullName) {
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
}

function makeLegacyMember(memberId, fullName) {
  return {
    _id: memberId.toLowerCase(),
    memberId,
    fullName,
    phone: '0912345678',
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2026-07-15',
    balanceDue: 0,
    historicalUnpaidDebt: 0,
    isFrozen: false,
    isArchived: false,
    freezeState: null,
    freezeHistory: [],
  };
}

function freezeResponse(member, { reason, date }) {
  return {
    ...member,
    memberVersion: member.memberVersion + 1,
    isFrozen: true,
    freezeState: {
      frozenAt: `${date}T10:00:00.000Z`,
      frozenDateKey: date,
      reason,
      frozenBy: { id: STAFF.id, name: STAFF.name, role: STAFF.role },
      originalExpiryDate: member.expiryDate,
    },
  };
}

function unfreezeResponse(member, date) {
  const previousExpiryDate = member.freezeState.originalExpiryDate;
  const extensionDays = Math.max(
    0,
    Math.round((Date.parse(`${date}T00:00:00.000Z`) - Date.parse(
      `${member.freezeState.frozenDateKey}T00:00:00.000Z`,
    )) / 86_400_000),
  );
  const expiryDate = new Date(`${previousExpiryDate}T00:00:00.000Z`);
  expiryDate.setUTCDate(expiryDate.getUTCDate() + extensionDays);
  const newExpiryDate = expiryDate.toISOString().slice(0, 10);
  return {
    ...member,
    memberVersion: member.memberVersion + 1,
    expiryDate: newExpiryDate,
    isFrozen: false,
    freezeState: null,
    freezeHistory: [{
      id: 'frz-e2e-result',
      frozenAt: member.freezeState.frozenAt,
      frozenDateKey: member.freezeState.frozenDateKey,
      frozenBy: member.freezeState.frozenBy,
      reason: member.freezeState.reason,
      unfrozenAt: `${date}T10:00:00.000Z`,
      unfrozenDateKey: date,
      unfrozenBy: { id: STAFF.id, name: STAFF.name, role: STAFF.role },
      daysExtended: extensionDays,
      previousExpiryDate,
      newExpiryDate,
      closedOnArchive: false,
      recoveredFromMalformedState: false,
      requiresFreezeReview: false,
      recoveryNote: null,
    }, ...member.freezeHistory],
  };
}

function createMutationGate() {
  let signalStarted;
  let releaseRequest;
  const started = new Promise((resolve) => {
    signalStarted = resolve;
  });
  const released = new Promise((resolve) => {
    releaseRequest = resolve;
  });
  return {
    started,
    wait: () => released,
    release: () => releaseRequest(),
    signalStarted,
  };
}

async function setupFreezePage(page, {
  members = [
    makeServerMember(MEMBER_ONE_ID, 'Server Freeze Member One'),
    makeServerMember(MEMBER_TWO_ID, 'Server Freeze Member Two'),
  ],
  mutationGate = null,
  mutationResponse = null,
  abortMutation = false,
} = {}) {
  const serverMembers = new Map(members.map((member) => [member.memberId, member]));
  const mutationRequests = [];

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
          'access-control-allow-headers': 'content-type, x-csrf-token',
        },
      });
      return;
    }

    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({ staff: STAFF, session: {}, csrfToken: 'freeze-test-csrf' }),
      });
      return;
    }

    const memberMatch = url.pathname.match(/^\/api\/members\/(GYM-\d+)$/);
    if (request.method() === 'GET' && memberMatch) {
      const member = serverMembers.get(memberMatch[1]);
      await route.fulfill({
        status: member ? 200 : 404,
        headers: corsHeaders,
        contentType: 'application/json',
        body: member
          ? envelope(member)
          : JSON.stringify({
              status: 'error',
              error: { code: 'MEMBER_NOT_FOUND', message: 'Member was not found.' },
            }),
      });
      return;
    }

    if (request.method() === 'GET' && url.pathname === '/api/members') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({ members: [], pageSize: 25, nextCursor: null, previousCursor: null }),
      });
      return;
    }

    const mutationMatch = url.pathname.match(/^\/api\/members\/(GYM-\d+)\/(freeze|unfreeze)$/);
    if (request.method() === 'POST' && mutationMatch) {
      const [, memberId, operation] = mutationMatch;
      const requestBaseMember = serverMembers.get(memberId);
      mutationRequests.push({
        memberId,
        operation,
        body: request.postDataJSON(),
        csrfToken: request.headers()['x-csrf-token'],
      });
      mutationGate?.signalStarted();
      if (mutationGate) await mutationGate.wait();
      if (abortMutation) {
        await route.abort('failed');
        return;
      }
      if (mutationResponse) {
        await route.fulfill({
          status: mutationResponse.status,
          headers: corsHeaders,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: {
              code: mutationResponse.code,
              message: mutationResponse.message || 'The operation was rejected.',
            },
          }),
        });
        return;
      }

      const updated = operation === 'freeze'
        ? freezeResponse(requestBaseMember, request.postDataJSON())
        : unfreezeResponse(requestBaseMember, request.postDataJSON().date);
      if (serverMembers.get(memberId)?.memberVersion <= updated.memberVersion) {
        serverMembers.set(memberId, updated);
      }
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope(updated),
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

  await page.clock.install({ time: new Date('2026-06-15T10:00:00.000Z') });
  await page.clock.setFixedTime(new Date('2026-06-15T10:00:00.000Z'));
  await page.goto('/login');
  await page.evaluate((legacyMembers) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(legacyMembers));
    localStorage.setItem('balcha_gym_payments', '[]');
    localStorage.setItem('balcha_gym_attendance', '[]');
    localStorage.setItem('balcha_gym_lockers', '[]');
  }, members.map(({ memberId, fullName }) => makeLegacyMember(memberId, fullName)));

  return { mutationRequests, serverMembers };
}

async function openMemberProfile(page, memberId = MEMBER_ONE_ID, freezeButtonName = 'Freeze') {
  await page.goto(`/members/${memberId}`);
  const member = (await page.evaluate((id) => (
    JSON.parse(localStorage.getItem('balcha_gym_members') || '[]')
      .find((record) => record.memberId === id)
  ), memberId));
  await expect(page.getByText(member.fullName, { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: freezeButtonName, exact: true })).toBeVisible();
}

async function changeRoute(page, memberId) {
  await page.evaluate((path) => {
    window.history.pushState({}, '', path);
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  }, `/members/${memberId}`);
}

async function profileStorageSnapshot(page) {
  return page.evaluate((keys) => Object.fromEntries(
    keys.map((key) => [key, localStorage.getItem(key)]),
  ), PROFILE_STORAGE_KEYS);
}

test('freeze and unfreeze use server-confirmed DTOs without localStorage mutation', async ({ page }) => {
  const { mutationRequests } = await setupFreezePage(page);
  await openMemberProfile(page);
  const localBefore = await profileStorageSnapshot(page);

  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();
  await expect(page.getByText('The freeze was confirmed by the server.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toBeVisible();
  expect(mutationRequests[0]).toEqual({
    memberId: MEMBER_ONE_ID,
    operation: 'freeze',
    body: { reason: 'Travel', date: '2026-06-15' },
    csrfToken: 'freeze-test-csrf',
  });
  expect(await profileStorageSnapshot(page)).toEqual(localBefore);

  await page.getByRole('button', { name: 'Unfreeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-18');
  await page.getByRole('button', { name: 'Confirm Unfreeze' }).click();
  await expect(page.getByText('The unfreeze was confirmed by the server.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();
  await expect(
    page.getByRole('region', { name: 'Server-backed Member record' }).getByText('Jul 18, 2026'),
  ).toBeVisible();
  expect(mutationRequests).toHaveLength(2);
  expect(mutationRequests[1].operation).toBe('unfreeze');
  expect(await profileStorageSnapshot(page)).toEqual(localBefore);
});

test('backend validation errors leave the displayed Member unchanged', async ({ page }) => {
  const { mutationRequests } = await setupFreezePage(page, {
    mutationResponse: {
      status: 400,
      code: 'VALIDATION_ERROR',
      message: 'private backend validation detail',
    },
  });
  await openMemberProfile(page);
  const localBefore = await profileStorageSnapshot(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();

  await expect(page.getByText('Check the freeze details and try again.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toHaveCount(0);
  await expect(page.getByText('private backend validation detail')).toHaveCount(0);
  expect(mutationRequests).toHaveLength(1);
  expect(await profileStorageSnapshot(page)).toEqual(localBefore);
});

test('authentication expiry redirects to login without displaying a successful freeze', async ({ page }) => {
  await setupFreezePage(page, {
    mutationResponse: {
      status: 401,
      code: 'SESSION_INVALID',
      message: 'Session is invalid or expired.',
    },
  });
  await openMemberProfile(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();

  await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
  await expect(page.getByText('The freeze was confirmed by the server.')).toHaveCount(0);
});

test('network failures do not update confirmed state or write local freeze data', async ({ page }) => {
  const { mutationRequests } = await setupFreezePage(page, { abortMutation: true });
  await openMemberProfile(page);
  const localBefore = await profileStorageSnapshot(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();

  await expect(page.getByText('Unable to reach the server. No local freeze change was made.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();
  expect(mutationRequests).toHaveLength(1);
  expect(await profileStorageSnapshot(page)).toEqual(localBefore);
});

test('malformed server freeze data cannot trigger a local recovery mutation', async ({ page }) => {
  const malformedMember = {
    ...makeServerMember(MEMBER_ONE_ID, 'Server Freeze Member One'),
    isFrozen: true,
    hasMalformedFreeze: true,
    malformedFreezeReason: 'Freeze metadata is incomplete.',
  };
  const { mutationRequests } = await setupFreezePage(page, { members: [malformedMember] });
  await openMemberProfile(page, MEMBER_ONE_ID, 'Recover Malformed Freeze');
  const localBefore = await profileStorageSnapshot(page);

  await page.getByRole('button', { name: 'Recover Malformed Freeze' }).click();
  await expect(page.getByText(
    'Malformed freeze recovery is not available in this workflow. No local changes were made.',
  )).toBeVisible();
  await expect(page.getByRole('button', { name: 'Recovery Unavailable' })).toBeDisabled();
  expect(mutationRequests).toHaveLength(0);
  expect(await profileStorageSnapshot(page)).toEqual(localBefore);
});

test('rapid repeated form submission issues one request', async ({ page }) => {
  const gate = createMutationGate();
  const { mutationRequests } = await setupFreezePage(page, { mutationGate: gate });
  await openMemberProfile(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).evaluate((button) => {
    button.form.requestSubmit();
    button.form.requestSubmit();
  });
  await gate.started;
  expect(mutationRequests).toHaveLength(1);
  gate.release();
  await expect(page.getByText('The freeze was confirmed by the server.')).toBeVisible();
  expect(mutationRequests).toHaveLength(1);
});

test('a late response for Member A cannot update Member B', async ({ page }) => {
  const gate = createMutationGate();
  const { mutationRequests } = await setupFreezePage(page, { mutationGate: gate });
  await openMemberProfile(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();
  await gate.started;

  await changeRoute(page, MEMBER_TWO_ID);
  await expect(page.getByText('Server Freeze Member Two', { exact: true }).first()).toBeVisible();
  await gate.release();

  await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toHaveCount(0);
  await expect(page.getByText('The freeze was confirmed by the server.')).toHaveCount(0);
  expect(mutationRequests).toHaveLength(1);
});

test('a late mutation response cannot overwrite a newer read for the same Member', async ({ page }) => {
  const gate = createMutationGate();
  const { mutationRequests, serverMembers } = await setupFreezePage(page, { mutationGate: gate });
  await openMemberProfile(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();
  await gate.started;

  const newerMember = {
    ...serverMembers.get(MEMBER_ONE_ID),
    memberVersion: 3,
    fullName: 'Server Freeze Member One Newer',
  };
  serverMembers.set(MEMBER_ONE_ID, newerMember);
  await changeRoute(page, MEMBER_TWO_ID);
  await expect(page.getByText('Server Freeze Member Two', { exact: true }).first()).toBeVisible();
  await changeRoute(page, MEMBER_ONE_ID);
  await expect(
    page.getByRole('region', { name: 'Server-backed Member record' })
      .getByText('Server Freeze Member One Newer', { exact: true }),
  ).toBeVisible();

  gate.release();
  await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();
  await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toHaveCount(0);
  await expect(page.getByText('The freeze was confirmed by the server.')).toHaveCount(0);
  expect(mutationRequests).toHaveLength(1);
});

test('navigation away and back releases UI submitting state and reconciles the confirmed response', async ({ page }) => {
  const gate = createMutationGate();
  const { mutationRequests } = await setupFreezePage(page, { mutationGate: gate });
  await openMemberProfile(page);
  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();
  await gate.started;

  await changeRoute(page, MEMBER_TWO_ID);
  await expect(page.getByText('Server Freeze Member Two', { exact: true }).first()).toBeVisible();
  await changeRoute(page, MEMBER_ONE_ID);
  await expect(page.getByText('Server Freeze Member One', { exact: true }).first()).toBeVisible();
  await expect(page.getByRole('button', { name: 'Freeze', exact: true })).toBeVisible();

  await page.getByRole('button', { name: 'Freeze', exact: true }).click();
  await page.locator('input[type="date"]').fill('2026-06-15');
  await page.locator('textarea').last().fill('Travel');
  await page.getByRole('button', { name: 'Confirm Freeze' }).click();
  await expect(page.getByText('A freeze update for this Member is already in progress.')).toBeVisible();
  expect(mutationRequests).toHaveLength(1);

  gate.release();
  await expect(page.getByRole('button', { name: 'Unfreeze', exact: true })).toBeVisible();
  await expect(page.getByText('The freeze was confirmed by the server.')).toBeVisible();
  expect(mutationRequests).toHaveLength(1);
});

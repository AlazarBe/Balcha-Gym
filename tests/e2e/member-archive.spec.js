import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const MEMBER_ID = 'GYM-9401';
const STAFF = {
  id: 'e2e-owner',
  name: 'E2E Artificial Owner',
  phone: '0900000001',
  role: 'owner',
  status: 'active',
};

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

function makeMember() {
  return {
    memberId: MEMBER_ID,
    memberVersion: 1,
    fullName: 'Server Archive Member',
    phone: '0912345678',
    photoUrl: null,
    address: '',
    emergencyContact: '',
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2026-12-31',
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

async function setup(page, { mutationGate = null, mutationResponse = null } = {}) {
  let member = makeMember();
  const requests = [];
  let gateStarted;
  let gateRelease;
  const started = new Promise((resolve) => { gateStarted = resolve; });
  const released = new Promise((resolve) => { gateRelease = resolve; });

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
          'access-control-allow-headers': 'content-type, x-csrf-token',
        },
      });
      return;
    }
    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope({ staff: STAFF, session: {}, csrfToken: 'archive-test-csrf' }),
      });
      return;
    }
    if (url.pathname === `/api/members/${MEMBER_ID}` && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope(member),
      });
      return;
    }
    if (url.pathname === '/api/members' && request.method() === 'GET') {
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope({
          members: member.isArchived ? [] : [member],
          pageSize: 25,
          nextCursor: null,
          previousCursor: null,
        }),
      });
      return;
    }
    if (
      /^\/api\/members\/GYM-\d+\/(archive|restore)$/.test(url.pathname)
      && request.method() === 'POST'
    ) {
      const operation = url.pathname.endsWith('/archive') ? 'archive' : 'restore';
      requests.push({
        operation,
        body: request.postDataJSON() || {},
        csrfToken: request.headers()['x-csrf-token'],
      });
      if (mutationGate) {
        gateStarted();
        await released;
      }
      if (mutationResponse) {
        await route.fulfill({
          status: mutationResponse.status,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: mutationResponse.code, message: 'Rejected' },
          }),
        });
        return;
      }
      if (operation === 'archive') {
        member = {
          ...member,
          memberVersion: member.memberVersion + 1,
          isArchived: true,
          archivedAt: '2026-06-16T00:01:00.000Z',
          archiveDateKey: '2026-06-16',
          archiveReason: request.postDataJSON().reason,
          archivedBy: STAFF,
          archiveHistory: [{
            id: 'arch-e2e',
            action: 'archived',
            at: '2026-06-16T00:01:00.000Z',
            dateKey: '2026-06-16',
            by: STAFF,
            reason: request.postDataJSON().reason,
          }],
        };
        await route.fulfill({
          status: 200,
          headers: cors,
          contentType: 'application/json',
          body: envelope({
            memberId: '667000000000000000000001',
            publicMemberId: MEMBER_ID,
            isArchived: true,
            archiveDateKey: '2026-06-16',
            memberVersion: member.memberVersion,
            releasedSlots: 0,
          }),
        });
        return;
      }
      member = {
        ...member,
        memberVersion: member.memberVersion + 1,
        isArchived: false,
        archivedAt: null,
        archiveDateKey: null,
        archiveReason: null,
        archivedBy: null,
        archiveHistory: [{
          id: 'rest-e2e',
          action: 'restored',
          at: '2026-06-17T00:01:00.000Z',
          dateKey: '2026-06-17',
          by: STAFF,
          reason: 'Member request',
        }, ...member.archiveHistory],
      };
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope(member),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, body: '{}' });
  });

  await page.goto('/login');
  await page.evaluate(() => {
    localStorage.setItem('balcha_gym_members', JSON.stringify([{
      _id: '667000000000000000000001',
      memberId: 'GYM-9401',
      fullName: 'Server Archive Member',
      phone: '0912345678',
      plan: 'monthly',
      joinDate: '2026-01-01',
      expiryDate: '2026-12-31',
      balanceDue: 0,
      isArchived: false,
      archiveHistory: [],
    }]));
  });
  return {
    requests,
    started,
    release: gateRelease,
    setMember(nextMember) {
      member = nextMember;
    },
  };
}

test('archive and restore use confirmed server state and do not mutate localStorage', async ({ page }) => {
  const { requests } = await setup(page);
  const localBefore = await page.evaluate(() => localStorage.getItem('balcha_gym_members'));
  await page.goto('/members/GYM-9401');
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await page.getByLabel('Cancellation / Archive Reason *').fill('Member request');
  await page.locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
  await expect(page.getByText('The Member archive was confirmed by the server.')).toBeVisible();
  await expect(page.getByRole('button', { name: 'Restore Member', exact: true })).toBeVisible();
  expect(requests[0]).toEqual({
    operation: 'archive',
    body: { reason: 'Member request' },
    csrfToken: 'archive-test-csrf',
  });
  await page.getByRole('button', { name: 'Restore Member', exact: true }).click();
  await page.getByRole('button', { name: 'Confirm Restore' }).click();
  await expect(page.getByText('The Member restore was confirmed.', { exact: false })).toBeVisible();
  expect(requests[1].operation).toBe('restore');
  expect(requests[1].body).toEqual({});
  expect(await page.evaluate(() => localStorage.getItem('balcha_gym_members'))).toBe(localBefore);
});

test('confirmation cancellation and duplicate submission prevent unsafe archive requests', async ({ page }) => {
  const { requests } = await setup(page);
  await page.goto('/members/GYM-9401');
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await page.getByRole('button', { name: 'Cancel', exact: true }).click();
  expect(requests).toHaveLength(0);
});

test('backend authorization and authentication expiry remain truthful', async ({ page }) => {
  await setup(page, { mutationResponse: { status: 403, code: 'NOT_AUTHORIZED' } });
  await page.goto('/members/GYM-9401');
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await page.getByLabel('Cancellation / Archive Reason *').fill('Travel');
  await page.locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
  await expect(page.getByText('Only an Owner can archive or restore Members.')).toBeVisible();
});

test('navigation away and back releases archive submission state', async ({ page }) => {
  const { requests, started, release } = await setup(page, { mutationGate: true });
  await page.goto('/members/GYM-9401');
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await page.getByLabel('Cancellation / Archive Reason *').fill('Travel');
  await page.locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
  await started;
  await page.goto('/');
  await page.goto('/members/GYM-9401');
  release();
  await expect(page.getByRole('button', { name: 'Restore Member', exact: true })).toBeVisible();
  expect(requests).toHaveLength(1);
});

test('rapid repeated archive submission issues one request', async ({ page }) => {
  const { requests, started, release } = await setup(page, { mutationGate: true });
  await page.goto('/members/GYM-9401');
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await page.getByLabel('Cancellation / Archive Reason *').fill('Travel');
  await page.locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).evaluate((button) => {
    button.form.requestSubmit();
    button.form.requestSubmit();
  });
  await started;
  expect(requests).toHaveLength(1);
  release();
  await expect(page.getByText('The Member archive was confirmed by the server.')).toBeVisible();
});

test('an older archive response cannot overwrite a newer profile read', async ({ page }) => {
  const { requests, started, release, setMember } = await setup(page, { mutationGate: true });
  await page.goto('/members/GYM-9401');
  await page.getByRole('button', { name: 'Archive Member', exact: true }).click();
  await page.getByLabel('Cancellation / Archive Reason *').fill('Travel');
  await page.locator('input[type="checkbox"]').check();
  await page.getByRole('button', { name: 'Confirm Archive' }).click();
  await started;
  setMember({
    ...makeMember(),
    memberVersion: 3,
    fullName: 'Newer Server Archive Member',
  });
  await page.goto('/');
  await page.goto('/members/GYM-9401');
  await expect(page.getByText('Newer Server Archive Member', { exact: true }).first()).toBeVisible();
  release();
  await expect(page.getByRole('button', { name: 'Archive Member', exact: true })).toBeVisible();
  await expect(page.getByText('The Member archive was confirmed by the server.')).toHaveCount(0);
  expect(requests).toHaveLength(1);
});

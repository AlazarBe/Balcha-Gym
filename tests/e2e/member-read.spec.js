import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';

const SERVER_MEMBER = {
  memberId: 'GYM-1234',
  memberVersion: 1,
  fullName: 'Server Member One',
  phone: '0912345678',
  photoUrl: null,
  address: '',
  emergencyContact: '',
  plan: 'monthly',
  joinDate: '2026-01-01',
  expiryDate: '2099-01-01',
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

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

async function mockSessionAndMembers(page, onMembersRequest) {
  await page.route(`${API_ORIGIN}/api/**`, async (route) => {
    const url = new URL(route.request().url());
    const headers = {
      'access-control-allow-origin': WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
    };

    if (url.pathname === '/api/auth/session') {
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
          csrfToken: 'csrf-token-not-persisted',
        }),
      });
      return;
    }

    await onMembersRequest(route, url, headers);
  });
}

test('Member list renders backend records and loads subsequent cursor pages', async ({ page }) => {
  const memberRequests = [];
  await mockSessionAndMembers(page, async (route, url, headers) => {
    if (url.pathname !== '/api/members') {
      await route.fulfill({ status: 404, headers, body: 'not found' });
      return;
    }
    memberRequests.push(url);
    const isSecondPage = url.searchParams.get('cursor') === 'next-cursor';
    await new Promise((resolve) => setTimeout(resolve, 100));
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({
        members: [{
          ...SERVER_MEMBER,
          memberId: isSecondPage ? 'GYM-1235' : SERVER_MEMBER.memberId,
          fullName: isSecondPage ? 'Server Member Two' : SERVER_MEMBER.fullName,
        }],
        pageSize: 1,
        nextCursor: isSecondPage ? null : 'next-cursor',
        previousCursor: null,
      }),
    });
  });

  await page.goto('/');
  await expect(page.getByText('Loading members...')).toBeVisible();
  const firstRow = page.getByRole('row').filter({ hasText: 'Server Member One' });
  await expect(firstRow).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'E2E Artificial Member' })).toHaveCount(0);
  await expect(page.getByRole('link', { name: /Server Member One/ }))
    .toHaveAttribute('href', '/members/GYM-1234');
  await expect(page.getByRole('button', { name: 'Load more Members' })).toBeVisible();
  expect(memberRequests).toHaveLength(1);

  await page.getByRole('button', { name: 'Load more Members' }).click();
  await expect(page.getByRole('row').filter({ hasText: 'Server Member Two' })).toBeVisible();
  expect(memberRequests).toHaveLength(2);
  expect(memberRequests[0].searchParams.get('isArchived')).toBe('false');
  expect(memberRequests[0].searchParams.get('limit')).toBe('25');
  expect(memberRequests[1].searchParams.get('cursor')).toBe('next-cursor');
});

test('Member list displays empty and safe error states without local Member fallback', async ({ page }) => {
  await mockSessionAndMembers(page, async (route, url, headers) => {
    if (url.pathname !== '/api/members') {
      await route.fulfill({ status: 404, headers, body: 'not found' });
      return;
    }
    if (url.searchParams.get('search') === 'GYM-9999') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope({ members: [], pageSize: 25, nextCursor: null, previousCursor: null }),
      });
      return;
    }
    await route.fulfill({
      status: 503,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: { code: 'SERVICE_UNAVAILABLE', message: 'private backend detail' },
      }),
    });
  });

  await page.goto('/');
  await expect(page.getByRole('alert')).toContainText('Unable to load Member records');
  await expect(page.getByText('private backend detail')).toHaveCount(0);
  await expect(page.getByRole('row').filter({ hasText: 'E2E Artificial Member' })).toHaveCount(0);

  const search = page.getByPlaceholder('Search Member ID or phone prefix');
  await search.fill('GYM-9999');
  await expect(page.getByText('No members found matching the selected filter.')).toBeVisible();
  await expect(page.getByRole('row').filter({ hasText: 'E2E Artificial Member' })).toHaveCount(0);
});

test('Member list session expiry clears protected content on a 401 response', async ({ page }) => {
  await mockSessionAndMembers(page, async (route, url, headers) => {
    if (url.pathname !== '/api/members') return;
    await route.fulfill({
      status: 401,
      headers: {
        ...headers,
        'content-type': 'application/json',
      },
      body: JSON.stringify({
        status: 'error',
        error: { code: 'SESSION_INVALID', message: 'Session is invalid or expired.' },
      }),
    });
  });

  await page.goto('/');
  await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
  await expect(page.getByRole('heading', { name: 'Sign In to Station' })).toBeVisible();
  await expect(page.getByText('E2E Artificial Member')).toHaveCount(0);
});

test('Member detail displays the backend record and handles missing records without local fallback', async ({ page }) => {
  await mockSessionAndMembers(page, async (route, url, headers) => {
    if (url.pathname === '/api/members/GYM-1234') {
      await route.fulfill({
        status: 200,
        headers,
        contentType: 'application/json',
        body: envelope(SERVER_MEMBER),
      });
      return;
    }
    await route.fulfill({
      status: 404,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: { code: 'MEMBER_NOT_FOUND', message: 'Member was not found.' },
      }),
    });
  });

  await page.goto('/members/GYM-1234');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' })).toContainText('Server Member One');
  await expect(page.getByText('matching legacy local record is unavailable')).toBeVisible();
  await expect(page.getByText('E2E Artificial Member')).toHaveCount(0);

  await page.goto('/members/GYM-9999');
  await expect(page.getByRole('alert')).toContainText('not found or is not available');
  await expect(page.getByText('E2E Artificial Member')).toHaveCount(0);
});

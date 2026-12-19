import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const STAFF = {
  id: 'attendance-owner',
  name: 'Attendance Owner',
  phone: '0900000001',
  role: 'owner',
  status: 'active',
};

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

function makeAttendance({
  id = '667000000000000000000030',
  memberId = '667000000000000000000010',
  visitDate = '2026-06-15',
  checkOutAt = null,
} = {}) {
  return {
    _id: id,
    member: memberId,
    visitDate,
    checkInAt: '2026-06-14T21:30:00.000Z',
    checkInActorStaff: '667000000000000000000020',
    checkInActorSnapshot: {
      id: '667000000000000000000020',
      name: 'Server Receptionist',
      role: 'receptionist',
    },
    checkOutAt,
    checkOutActorStaff: checkOutAt ? '667000000000000000000021' : null,
    checkOutActorSnapshot: checkOutAt
      ? {
          id: '667000000000000000000021',
          name: 'Attendance Owner',
          role: 'owner',
        }
      : null,
    createdAt: '2026-06-14T21:30:00.000Z',
    updatedAt: checkOutAt || '2026-06-14T21:30:00.000Z',
  };
}

async function setupAttendanceRoutes(page, onRequest) {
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
        body: envelope({ staff: STAFF, session: {}, csrfToken: 'attendance-csrf' }),
      });
      return;
    }
    await onRequest({ route, request, url, cors });
  });
}

test('server check-in success and duplicate responses display only confirmed state', async ({ page }) => {
  let mode = 'success';
  await setupAttendanceRoutes(page, async ({ route, request, url, cors }) => {
    if (request.method() === 'POST' && url.pathname === '/api/attendance/check-ins') {
      const duplicate = mode === 'duplicate';
      const attendance = makeAttendance();
      await route.fulfill({
        status: duplicate ? 200 : 201,
        headers: cors,
        contentType: 'application/json',
        body: envelope({
          member: {
            _id: '667000000000000000000010',
            memberId: 'GYM-9601',
            fullName: 'Server Member',
            photoUrl: null,
            plan: 'monthly',
            expiryDate: '2026-07-15',
            status: 'active',
          },
          blocked: false,
          blockCode: null,
          blockReason: null,
          attendance,
          duplicateScan: duplicate,
          duplicateActiveCheckIn: duplicate,
        }),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/scan');
  const input = page.getByPlaceholder('Enter ID (e.g. GYM-0001) or phone...');
  await input.fill('GYM-9601');
  await page.getByRole('button', { name: 'Lookup Member' }).click();
  await expect(page.getByRole('heading', { name: 'Server Member' })).toBeVisible();
  await expect(page.getByText('GYM-9601', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('First Entry Today')).toBeVisible();

  mode = 'duplicate';
  await input.fill('GYM-9601');
  await page.getByRole('button', { name: 'Lookup Member' }).click();
  await expect(page.getByText('ALREADY SCANNED TODAY AT')).toBeVisible();
  await expect(page.getByText('Member is still checked in')).toBeVisible();
});

test('server blocked check-in, network uncertainty, and 401 remain truthful', async ({ page }) => {
  let mode = 'blocked';
  await setupAttendanceRoutes(page, async ({ route, request, url, cors }) => {
    if (request.method() === 'POST' && url.pathname === '/api/attendance/check-ins') {
      if (mode === 'network') {
        await route.abort('failed');
        return;
      }
      if (mode === 'auth') {
        await route.fulfill({
          status: 401,
          headers: cors,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'SESSION_INVALID', message: 'Session expired.' },
          }),
        });
        return;
      }
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope({
          member: {
            _id: '667000000000000000000010',
            memberId: 'GYM-9601',
            fullName: 'Frozen Member',
            photoUrl: null,
            plan: 'monthly',
            expiryDate: '2026-07-15',
            status: 'frozen',
          },
          blocked: true,
          blockCode: 'frozen',
          blockReason: 'Frozen Members cannot check in.',
          attendance: null,
          duplicateScan: false,
          duplicateActiveCheckIn: false,
        }),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/scan');
  const input = page.getByPlaceholder('Enter ID (e.g. GYM-0001) or phone...');
  await input.fill('GYM-9601');
  await page.getByRole('button', { name: 'Lookup Member' }).click();
  await expect(page.getByText('Frozen Members cannot check in.', { exact: true }).first()).toBeVisible();
  await expect(page.getByText('MEMBERSHIP FROZEN — ENTRY DENIED')).toBeVisible();

  mode = 'network';
  await input.fill('GYM-9601');
  await page.getByRole('button', { name: 'Lookup Member' }).click();
  await expect(page.getByText('Unable to confirm the server result')).toBeVisible();

  mode = 'auth';
  await input.fill('GYM-9601');
  await page.getByRole('button', { name: 'Lookup Member' }).click();
  await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
});

test('daily attendance checkout updates only after a confirmed server response', async ({ page }) => {
  let checkedOut = false;
  await setupAttendanceRoutes(page, async ({ route, request, url, cors }) => {
    if (request.method() === 'GET' && url.pathname === '/api/attendance') {
      const record = makeAttendance({
        checkOutAt: checkedOut ? '2026-06-14T22:30:00.000Z' : null,
      });
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope([{
          ...record,
          memberName: 'Server Member',
          memberIdLabel: 'GYM-9601',
        }]),
      });
      return;
    }
    if (request.method() === 'POST' && url.pathname.endsWith('/checkout')) {
      checkedOut = true;
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope(makeAttendance({
          checkOutAt: '2026-06-14T22:30:00.000Z',
        })),
      });
      return;
    }
    await route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: '{}' });
  });

  await page.clock.install({ time: new Date('2026-06-15T10:00:00.000Z') });
  await page.goto('/attendance');
  await expect(page.getByText('Server Member')).toBeVisible();
  await page.getByRole('button', { name: 'Check Out' }).click();
  await expect(page.getByText('Completed')).toBeVisible();
  await expect(page.getByText('Working Out')).toHaveCount(0);
});

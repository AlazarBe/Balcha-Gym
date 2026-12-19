import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';
const STAFF = {
  id: 'attendance-history-owner',
  name: 'Attendance History Owner',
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

function makeAttendance(id, memberObjectId, {
  checkInAt = '2026-06-14T21:30:00.000Z',
  checkOutAt = null,
  visitDate = '2026-06-15',
} = {}) {
  const checkInActorStaff = '667000000000000000000020';
  const checkOutActorStaff = checkOutAt ? '667000000000000000000021' : null;
  return {
    _id: id,
    member: memberObjectId,
    visitDate,
    checkInAt,
    checkInActorStaff,
    checkInActorSnapshot: {
      id: checkInActorStaff,
      name: 'Server Receptionist',
      role: 'receptionist',
    },
    checkOutAt,
    checkOutActorStaff,
    checkOutActorSnapshot: checkOutActorStaff
      ? {
          id: checkOutActorStaff,
          name: 'Server Owner',
          role: 'owner',
        }
      : null,
    createdAt: checkInAt,
    updatedAt: checkOutAt || checkInAt,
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
    balanceDue: 0,
    historicalUnpaidDebt: 0,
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

async function setupAttendancePage(page, {
  members = [makeMember('GYM-9601')],
  records = new Map(),
  onAttendanceRead = null,
  localRecords = [],
  includeLegacyMember = true,
} = {}) {
  const memberById = new Map(members.map((member) => [member.memberId, member]));
  const attendanceReads = [];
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
        body: envelope({ staff: STAFF, session: {}, csrfToken: 'attendance-history-csrf' }),
      });
      return;
    }
    const attendanceMatch = url.pathname.match(/^\/api\/members\/(GYM-\d+)\/attendance$/);
    if (request.method() === 'GET' && attendanceMatch) {
      const [, memberId] = attendanceMatch;
      attendanceReads.push(memberId);
      if (onAttendanceRead) {
        const result = await onAttendanceRead({ route, memberId, reads: attendanceReads });
        if (result === 'handled') return;
      }
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope(records.get(memberId) || []),
      });
      return;
    }
    const paymentsMatch = url.pathname.match(/^\/api\/members\/(GYM-\d+)\/payments$/);
    if (request.method() === 'GET' && paymentsMatch) {
      const [, memberId] = paymentsMatch;
      await route.fulfill({
        status: 200,
        headers: cors,
        contentType: 'application/json',
        body: envelope({ member: memberById.get(memberId), payments: [] }),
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
    await route.fulfill({ status: 404, headers: cors, contentType: 'application/json', body: '{}' });
  });

  await page.goto('/login');
  await page.evaluate(({ legacyMembers, staleRecords }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(legacyMembers));
    localStorage.setItem('balcha_gym_attendance', JSON.stringify(staleRecords));
    localStorage.setItem('balcha_gym_payments', '[]');
    localStorage.setItem('balcha_gym_lockers', '[]');
  }, {
    legacyMembers: includeLegacyMember ? members.map(makeLegacyMember) : [],
    staleRecords: localRecords,
  });
  return { attendanceReads };
}

test('renders only server visits with Addis dates and truthful open-visit state', async ({ page }) => {
  const memberId = 'GYM-9601';
  const memberObjectId = '667000000000000000000010';
  const completed = makeAttendance('667000000000000000000030', memberObjectId, {
    checkOutAt: '2026-06-14T22:30:00.000Z',
  });
  const open = makeAttendance('667000000000000000000031', memberObjectId, {
    checkInAt: '2026-06-15T04:15:00.000Z',
  });
  const localRecords = [{
    _id: 'legacy-attendance',
    member: memberId.toLowerCase(),
    date: '1999-01-01',
    checkIn: '1999-01-01T10:00:00.000Z',
    checkOut: '1999-01-01T11:00:00.000Z',
  }];
  const { attendanceReads } = await setupAttendancePage(page, {
    records: new Map([[memberId, [open, completed]]]),
    localRecords,
  });
  const localBefore = await page.evaluate(() => localStorage.getItem('balcha_gym_attendance'));
  await page.goto(`/members/${memberId}`);

  const history = page.getByRole('region', { name: 'Attendance Log History' });
  await expect(history.getByText('2026-06-15')).toHaveCount(2);
  await expect(history.getByText('12:30:00 AM')).toBeVisible();
  await expect(history.getByText('1:30:00 AM')).toBeVisible();
  await expect(history.getByText('7:15:00 AM')).toBeVisible();
  await expect(history.getByText('Working Out')).toBeVisible();
  await expect(history.getByText('1999-01-01')).toHaveCount(0);
  expect(attendanceReads).toEqual([memberId]);
  expect(await page.evaluate(() => localStorage.getItem('balcha_gym_attendance'))).toBe(localBefore);
});

test('empty history and retryable server errors are distinct', async ({ page }) => {
  let reads = 0;
  await setupAttendancePage(page, {
    onAttendanceRead: async ({ route }) => {
      reads += 1;
      if (reads === 1) {
        await route.fulfill({
          status: 503,
          contentType: 'application/json',
          body: JSON.stringify({
            status: 'error',
            error: { code: 'SERVICE_UNAVAILABLE', message: 'private error details' },
          }),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope([]),
        });
      }
      return 'handled';
    },
  });
  await page.goto('/members/GYM-9601');
  const history = page.getByRole('region', { name: 'Attendance Log History' });
  await expect(history.getByRole('alert')).toContainText('Server attendance history could not be loaded');
  await expect(history.getByText('private error details')).toHaveCount(0);
  await history.getByRole('button', { name: 'Retry' }).click();
  await expect(history.getByText('No attendance records found.')).toBeVisible();
  expect(reads).toBe(2);
});

test('server attendance history remains available without a legacy local Member', async ({ page }) => {
  const memberId = 'GYM-9601';
  const record = makeAttendance(
    '667000000000000000000036',
    '667000000000000000000010',
  );
  await setupAttendancePage(page, {
    records: new Map([[memberId, [record]]]),
    includeLegacyMember: false,
  });
  await page.goto(`/members/${memberId}`);

  const history = page.getByRole('region', { name: 'Attendance Log History' });
  await expect(history.getByText('12:30:00 AM')).toBeVisible();
  await expect(page.getByText(/matching legacy local record is unavailable/i)).toBeVisible();
});

test('attendance history 401 follows existing session invalidation', async ({ page }) => {
  await setupAttendancePage(page, {
    onAttendanceRead: async ({ route }) => {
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
  await page.goto('/members/GYM-9601');
  await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
  await expect(page.getByRole('heading', { name: 'Sign In to Station' })).toBeVisible();
});

test('Member changes ignore stale attendance responses', async ({ page }) => {
  const memberA = makeMember('GYM-9601', 'Server Member A');
  const memberB = makeMember('GYM-9602', 'Server Member B');
  const memberObjectIdA = '667000000000000000000010';
  const memberObjectIdB = '667000000000000000000011';
  const oldRecord = makeAttendance('667000000000000000000032', memberObjectIdA);
  const currentRecord = makeAttendance('667000000000000000000033', memberObjectIdB, {
    checkInAt: '2026-06-15T05:30:00.000Z',
  });
  const gate = createGate();
  const { attendanceReads } = await setupAttendancePage(page, {
    members: [memberA, memberB],
    onAttendanceRead: async ({ route, memberId }) => {
      if (memberId === 'GYM-9601') {
        gate.signal();
        await gate.released;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope([oldRecord]),
        });
        return 'handled';
      }
      return null;
    },
    records: new Map([['GYM-9602', [currentRecord]]]),
  });

  await page.goto('/members/GYM-9601');
  await gate.started;
  await page.evaluate(() => {
    window.history.pushState({}, '', '/members/GYM-9602');
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  });
  const history = page.getByRole('region', { name: 'Attendance Log History' });
  await expect(history.getByText('2026-06-15')).toBeVisible();
  await expect(history.getByText('8:30:00 AM')).toBeVisible();
  expect(attendanceReads).toEqual(['GYM-9601', 'GYM-9602']);
  gate.release();
  await expect(history.getByText('12:30:00 AM')).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Server Member B' })).toBeVisible();
});

test('SPA re-entry forces a fresh attendance read while an older read remains pending', async ({ page }) => {
  const memberObjectId = '667000000000000000000010';
  const oldRecord = makeAttendance('667000000000000000000034', memberObjectId);
  const currentRecord = makeAttendance('667000000000000000000035', memberObjectId, {
    checkInAt: '2026-06-15T05:30:00.000Z',
  });
  const gate = createGate();
  let reads = 0;
  const { attendanceReads } = await setupAttendancePage(page, {
    onAttendanceRead: async ({ route }) => {
      reads += 1;
      if (reads === 1) {
        gate.signal();
        await gate.released;
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope([oldRecord]),
        });
      } else {
        await route.fulfill({
          status: 200,
          contentType: 'application/json',
          body: envelope([currentRecord]),
        });
      }
      return 'handled';
    },
  });

  await page.goto('/members/GYM-9601');
  await gate.started;
  const history = page.getByRole('region', { name: 'Attendance Log History' });
  await expect(history.getByRole('status')).toContainText('Loading server attendance history');
  await page.evaluate(() => {
    window.history.pushState({}, '', '/');
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  });
  await expect(page.getByRole('heading', { name: 'Front-Desk Overview' })).toBeVisible();
  await page.evaluate(() => {
    window.history.pushState({}, '', '/members/GYM-9601');
    window.dispatchEvent(new PopStateEvent('popstate', { state: window.history.state }));
  });

  await expect(history.getByText('2026-06-15')).toBeVisible();
  await expect(history.getByText('8:30:00 AM')).toBeVisible();
  expect(attendanceReads).toEqual(['GYM-9601', 'GYM-9601']);
  gate.release();
  await expect(history.getByText('2026-06-15')).toBeVisible();
  await expect(history.getByText('12:30:00 AM')).toHaveCount(0);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, httpClient } from '../src/api/httpClient.js';
import {
  checkInMemberServer,
  checkOutAttendanceServer,
  memberAttendanceMutationErrorKey,
  subscribeToAttendanceUpdates,
} from '../src/api/memberMutationService.js';

const attendance = {
  _id: '667000000000000000000030',
  member: '667000000000000000000010',
  visitDate: '2026-06-15',
  checkInAt: '2026-06-14T21:30:00.000Z',
  checkInActorStaff: '667000000000000000000020',
  checkInActorSnapshot: {
    id: '667000000000000000000020',
    name: 'Server Receptionist',
    role: 'receptionist',
  },
  checkOutAt: null,
  checkOutActorStaff: null,
  checkOutActorSnapshot: null,
  createdAt: '2026-06-14T21:30:00.000Z',
  updatedAt: '2026-06-14T21:30:00.000Z',
};

const serverMember = {
  _id: '667000000000000000000010',
  memberId: 'GYM-9601',
  fullName: 'Server Member',
  photoUrl: null,
  plan: 'monthly',
  expiryDate: '2026-07-15',
  status: 'active',
};

async function withHttpPost(mockPost, callback) {
  const originalPost = httpClient.post;
  httpClient.post = mockPost;
  try {
    await callback();
  } finally {
    httpClient.post = originalPost;
  }
}

test('check-in sends the exact backend payload and validates success or duplicate DTOs', async () => {
  const updates = [];
  const unsubscribe = subscribeToAttendanceUpdates((update) => updates.push(update));
  try {
    await withHttpPost(async (path, body, options) => {
      assert.equal(path, '/attendance/check-ins');
      assert.deepEqual(body, {
        memberIdentifier: 'GYM-9601',
        bypassOperatingHours: true,
      });
      assert.deepEqual(options, { requireCsrf: true, timeout: 30_000 });
      return {
        member: serverMember,
        blocked: false,
        blockCode: null,
        blockReason: null,
        attendance,
        duplicateScan: false,
        duplicateActiveCheckIn: false,
      };
    }, async () => {
      const result = await checkInMemberServer('GYM-9601', {
        bypassOperatingHours: true,
      });
      assert.equal(result.member.memberId, 'GYM-9601');
      assert.equal(result.attendance.checkOutAt, null);
    });

    await withHttpPost(async () => ({
      member: serverMember,
      blocked: false,
      blockCode: null,
      blockReason: null,
      attendance,
      duplicateScan: true,
      duplicateActiveCheckIn: true,
    }), async () => {
      const result = await checkInMemberServer('GYM-9601');
      assert.equal(result.duplicateScan, true);
      assert.equal(result.duplicateActiveCheckIn, true);
    });
  } finally {
    unsubscribe();
  }
  assert.equal(updates.length, 2);
});

test('check-in preserves frozen, archived, expired, grace and operating-hour blocks', async () => {
  for (const [status, blockCode] of [
    ['frozen', 'frozen'],
    ['archived', 'archived'],
    ['expired', 'expired'],
    ['grace_period', 'gym_closed'],
  ]) {
    await withHttpPost(async () => ({
      member: { ...serverMember, status },
      blocked: true,
      blockCode,
      blockReason: `${blockCode} block`,
      attendance: null,
      duplicateScan: false,
      duplicateActiveCheckIn: false,
    }), async () => {
      const result = await checkInMemberServer('GYM-9601');
      assert.equal(result.blocked, true);
      assert.equal(result.member.status, status);
    });
  }
});

test('check-in rejects malformed DTOs and prevents concurrent duplicate submissions', async () => {
  assert.throws(
    () => checkInMemberServer(''),
    (error) => error instanceof ApiError && error.code === 'INVALID_ATTENDANCE_INPUT',
  );

  await withHttpPost(async () => ({
    member: { ...serverMember, status: 'invalid-status' },
    blocked: false,
    blockCode: null,
    blockReason: null,
    attendance,
    duplicateScan: false,
    duplicateActiveCheckIn: false,
  }), async () => {
    await assert.rejects(
      () => checkInMemberServer('GYM-9601'),
      (error) => error.code === 'INVALID_ATTENDANCE_RESPONSE',
    );
  });

  let release;
  await withHttpPost(async () => new Promise((resolve) => {
    release = () => resolve({
      member: serverMember,
      blocked: false,
      blockCode: null,
      blockReason: null,
      attendance,
      duplicateScan: false,
      duplicateActiveCheckIn: false,
    });
  }), async () => {
    const pending = checkInMemberServer('GYM-9601');
    assert.throws(
      () => checkInMemberServer('GYM-9601'),
      (error) => error.code === 'ATTENDANCE_CHECK_IN_IN_PROGRESS',
    );
    release();
    await pending;
  });
});

test('check-out validates exact DTO and historical timestamp, and publishes confirmed updates', async () => {
  const checkedOut = {
    ...attendance,
    checkOutAt: '2026-06-14T22:30:00.000Z',
    checkOutActorStaff: '667000000000000000000021',
    checkOutActorSnapshot: {
      id: '667000000000000000000021',
      name: 'Server Owner',
      role: 'owner',
    },
  };
  const updates = [];
  const unsubscribe = subscribeToAttendanceUpdates((update) => updates.push(update));
  try {
    await withHttpPost(async (path, body, options) => {
      assert.equal(path, '/attendance/667000000000000000000030/checkout');
      assert.deepEqual(body, {
        historicalCheckOutAt: '2026-06-14T22:30:00.000Z',
      });
      assert.deepEqual(options, { requireCsrf: true, timeout: 30_000 });
      return checkedOut;
    }, async () => {
      const result = await checkOutAttendanceServer(
        '667000000000000000000030',
        '2026-06-14T22:30:00.000Z',
      );
      assert.equal(result.checkOutAt, checkedOut.checkOutAt);
    });
  } finally {
    unsubscribe();
  }
  assert.equal(updates.length, 1);

  await withHttpPost(async () => attendance, async () => {
    await assert.rejects(
      () => checkOutAttendanceServer('667000000000000000000030'),
      (error) => error.code === 'INVALID_ATTENDANCE_RESPONSE',
    );
  });
});

test('attendance mutation errors map uncertainty, authorization, and conflicts safely', () => {
  assert.equal(
    memberAttendanceMutationErrorKey(new ApiError('network', { code: 'NETWORK_ERROR' })),
    'memberAttendanceMutation.errors.uncertain',
  );
  assert.equal(
    memberAttendanceMutationErrorKey(new ApiError('auth', { status: 401, code: 'SESSION_INVALID' })),
    'memberAttendanceMutation.errors.sessionExpired',
  );
  assert.equal(
    memberAttendanceMutationErrorKey(new ApiError('forbidden', { status: 403, code: 'NOT_AUTHORIZED' })),
    'memberAttendanceMutation.errors.forbidden',
  );
  assert.equal(
    memberAttendanceMutationErrorKey(new ApiError('done', { status: 409, code: 'ATTENDANCE_ALREADY_CHECKED_OUT' })),
    'memberAttendanceMutation.errors.conflict',
  );
});

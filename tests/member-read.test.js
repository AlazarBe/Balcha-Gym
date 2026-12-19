import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, httpClient } from '../src/api/httpClient.js';
import {
  getAttendanceByDateServer,
  getMemberAttendanceHistory,
  getMemberPayments,
  getMemberByIdentifier,
  listMembers,
  memberAttendanceHistoryErrorKey,
} from '../src/api/memberReadService.js';
import {
  memberReadErrorKey,
  toMemberPresentation,
} from '../src/utils/memberPresentation.js';

const memberDto = {
  memberId: 'GYM-1234',
  memberVersion: 2,
  fullName: 'Server Member',
  phone: '0912345678',
  photoUrl: null,
  address: '',
  emergencyContact: '',
  plan: 'monthly',
  joinDate: '2026-01-01',
  expiryDate: '2000-01-01',
  balanceDueCents: 12_345,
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

const paymentDto = {
  id: '667000000000000000000001',
  amountCents: 80_000,
  method: 'cash',
  coversUntil: '2026-07-15',
  isPartial: false,
  isInstallment: false,
  balanceDueCents: 0,
  priorUnpaidPreservedCents: 0,
  createdAt: '2026-06-15T10:00:00.000Z',
};

const attendanceDto = {
  _id: '667000000000000000000002',
  member: '667000000000000000000010',
  visitDate: '2026-06-15',
  checkInAt: '2026-06-14T21:30:00.000Z',
  checkInActorStaff: '667000000000000000000020',
  checkInActorSnapshot: {
    id: '667000000000000000000020',
    name: 'Server Receptionist',
    role: 'receptionist',
  },
  checkOutAt: '2026-06-14T22:30:00.000Z',
  checkOutActorStaff: '667000000000000000000021',
  checkOutActorSnapshot: {
    id: '667000000000000000000021',
    name: 'Server Owner',
    role: 'owner',
  },
  createdAt: '2026-06-14T21:30:00.000Z',
  updatedAt: '2026-06-14T22:30:00.000Z',
};

const openAttendanceDto = {
  ...attendanceDto,
  _id: '667000000000000000000003',
  checkOutAt: null,
  checkOutActorStaff: null,
  checkOutActorSnapshot: null,
  updatedAt: '2026-06-14T21:30:00.000Z',
};

async function withHttpGet(mockGet, callback) {
  const originalGet = httpClient.get;
  httpClient.get = mockGet;
  try {
    await callback();
  } finally {
    httpClient.get = originalGet;
  }
}

test('Member list sends only backend-supported filters and preserves pagination metadata', async () => {
  await withHttpGet(async (path) => {
    assert.equal(
      path,
      '/members?isArchived=false&plan=monthly&search=GYM-12&limit=10&cursor=opaque-cursor',
    );
    return {
      members: [memberDto],
      pageSize: 10,
      nextCursor: 'next-page-cursor',
      previousCursor: null,
    };
  }, async () => {
    const page = await listMembers({
      isArchived: false,
      plan: 'monthly',
      search: ' GYM-12 ',
      limit: 10,
      cursor: 'opaque-cursor',
      status: 'active',
      window: 5,
    });
    assert.deepEqual(page, {
      members: [memberDto],
      pageSize: 10,
      nextCursor: 'next-page-cursor',
      previousCursor: null,
    });
  });
});

test('archived Member queries use the exact backend boolean filter', async () => {
  await withHttpGet(async (path) => {
    assert.equal(path, '/members?isArchived=true');
    return {
      members: [],
      pageSize: 25,
      nextCursor: null,
      previousCursor: null,
    };
  }, async () => {
    const page = await listMembers({ isArchived: true });
    assert.equal(page.members.length, 0);
    assert.equal(page.nextCursor, null);
    assert.equal(page.previousCursor, null);
  });
});

test('Member detail uses the public identifier and encodes it in the path', async () => {
  await withHttpGet(async (path) => {
    assert.equal(path, '/members/GYM-1234');
    return memberDto;
  }, async () => {
    assert.deepEqual(await getMemberByIdentifier('GYM-1234'), memberDto);
  });
});

test('Member payment history uses its unpaginated backend contract and validates Payment DTOs', async () => {
  await withHttpGet(async (path) => {
    assert.equal(path, '/members/GYM-1234/payments');
    return {
      member: memberDto,
      payments: [paymentDto],
    };
  }, async () => {
    assert.deepEqual(await getMemberPayments('GYM-1234'), {
      member: memberDto,
      payments: [paymentDto],
    });
  });
});

test('Member payment history rejects malformed, missing, and mismatched DTO fields', async () => {
  const invalidPayments = [
    { ...paymentDto, amountCents: 0 },
    { ...paymentDto, method: 'wire' },
    { ...paymentDto, coversUntil: '2026-02-30' },
    { ...paymentDto, createdAt: 'not-a-date' },
    { ...paymentDto, balanceDueCents: -1 },
    { ...paymentDto, isPartial: 'false' },
    Object.fromEntries(
      Object.entries(paymentDto).filter(([field]) => field !== 'id'),
    ),
  ];
  await withHttpGet(async () => ({
    member: memberDto,
    payments: [invalidPayments.shift()],
  }), async () => {
    for (let index = 0; index < invalidPayments.length + 1; index += 1) {
      await assert.rejects(
        () => getMemberPayments('GYM-1234', { fresh: true }),
        (error) => error instanceof ApiError && error.code === 'INVALID_PAYMENT_RESPONSE',
      );
    }
  });

  await withHttpGet(async () => ({ member: { ...memberDto, memberId: 'GYM-9999' }, payments: [] }), async () => {
    await assert.rejects(
      () => getMemberPayments('GYM-1234', { fresh: true }),
      (error) => error.code === 'INVALID_PAYMENT_RESPONSE',
    );
  });
});

test('payment history supports empty results and a fresh read bypasses an older in-flight request', async () => {
  let releaseInitial;
  let releaseFresh;
  let requests = 0;
  await withHttpGet(async () => {
    requests += 1;
    if (requests === 1) {
      return new Promise((resolve) => {
        releaseInitial = () => resolve({ member: memberDto, payments: [] });
      });
    }
    return new Promise((resolve) => {
      releaseFresh = () => resolve({ member: memberDto, payments: [paymentDto] });
    });
  }, async () => {
    const initial = getMemberPayments('GYM-1234');
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    const refreshed = getMemberPayments('GYM-1234', { fresh: true });
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    const deduplicatedFreshRead = getMemberPayments('GYM-1234');
    assert.equal(requests, 2);
    releaseFresh();
    assert.deepEqual((await refreshed).payments, [paymentDto]);
    assert.deepEqual(
      (await deduplicatedFreshRead).payments,
      [paymentDto],
    );
    releaseInitial();
    assert.deepEqual((await initial).payments, []);
    assert.equal(requests, 2);
  });
});

test('Member attendance history uses its unpaginated route and validates Addis-dated visits', async () => {
  await withHttpGet(async (path) => {
    assert.equal(path, '/members/GYM-1234/attendance');
    return [attendanceDto, openAttendanceDto];
  }, async () => {
    assert.deepEqual(
      await getMemberAttendanceHistory('GYM-1234', { fresh: true }),
      [attendanceDto, openAttendanceDto],
    );
  });
});

test('Member attendance history accepts an empty list and rejects malformed visits', async () => {
  await withHttpGet(async () => [], async () => {
    assert.deepEqual(
      await getMemberAttendanceHistory('GYM-1234', { fresh: true }),
      [],
    );
  });

  const invalidRecords = [
    { ...attendanceDto, visitDate: '2026-02-30' },
    { ...attendanceDto, visitDate: '2026-06-14' },
    { ...attendanceDto, checkInAt: 'not-a-timestamp' },
    { ...attendanceDto, checkInAt: '2026-02-30T21:30:00.000Z' },
    { ...attendanceDto, checkInActorStaff: 'not-an-object-id' },
    {
      ...attendanceDto,
      checkInActorSnapshot: { ...attendanceDto.checkInActorSnapshot, id: '667000000000000000000099' },
    },
    { ...attendanceDto, checkOutAt: '2026-06-14T20:30:00.000Z' },
    { ...attendanceDto, checkOutAt: null },
    { ...attendanceDto, createdAt: 'not-a-timestamp' },
    Object.fromEntries(
      Object.entries(attendanceDto).filter(([field]) => field !== 'visitDate'),
    ),
  ];
  let responseRecord;
  await withHttpGet(async () => [responseRecord], async () => {
    for (const [index, invalidRecord] of invalidRecords.entries()) {
      responseRecord = invalidRecord;
      let rejection;
      try {
        await getMemberAttendanceHistory('GYM-1234', { fresh: true });
      } catch (error) {
        rejection = error;
      }
      assert.equal(
        rejection instanceof ApiError && rejection.code === 'INVALID_ATTENDANCE_RESPONSE',
        true,
        `Expected malformed attendance record at case ${index}: ${JSON.stringify(invalidRecord)}`,
      );
    }
  });

  await withHttpGet(async () => [
    attendanceDto,
    attendanceDto,
  ], async () => {
    await assert.rejects(
      () => getMemberAttendanceHistory('GYM-1234', { fresh: true }),
      (error) => error.code === 'INVALID_ATTENDANCE_RESPONSE',
    );
  });
});

test('daily attendance reads use the exact date route and validate backend DTO plus display fields', async () => {
  await withHttpGet(async (path) => {
    assert.equal(path, '/attendance?date=2026-06-15');
    return [{
      ...attendanceDto,
      visitDate: '2026-06-15',
      memberName: 'Server Member',
      memberIdLabel: 'GYM-1234',
    }];
  }, async () => {
    const records = await getAttendanceByDateServer('2026-06-15', { fresh: true });
    assert.equal(records[0].memberName, 'Server Member');
    assert.equal(records[0].memberIdLabel, 'GYM-1234');
  });

  await withHttpGet(async () => [{
    ...attendanceDto,
    memberName: 'Server Member',
  }], async () => {
    await assert.rejects(
      () => getAttendanceByDateServer('2026-06-15', { fresh: true }),
      (error) => error.code === 'INVALID_ATTENDANCE_RESPONSE',
    );
  });
});

test('attendance history forced refresh replaces pending reads and session errors map safely', async () => {
  let releaseInitial;
  let releaseFresh;
  let requests = 0;
  await withHttpGet(async () => {
    requests += 1;
    return new Promise((resolve) => {
      if (requests === 1) {
        releaseInitial = () => resolve([attendanceDto]);
      } else {
        releaseFresh = () => resolve([openAttendanceDto]);
      }
    });
  }, async () => {
    const initial = getMemberAttendanceHistory('GYM-1234');
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    const fresh = getMemberAttendanceHistory('GYM-1234', { fresh: true });
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    const sharedFresh = getMemberAttendanceHistory('GYM-1234');
    assert.equal(requests, 2);
    releaseFresh();
    assert.deepEqual(await fresh, [openAttendanceDto]);
    assert.deepEqual(await sharedFresh, [openAttendanceDto]);
    releaseInitial();
    assert.deepEqual(await initial, [attendanceDto]);
  });

  assert.equal(
    memberAttendanceHistoryErrorKey(new ApiError('private', { status: 401, code: 'SESSION_INVALID' })),
    'memberAttendanceHistory.errors.sessionExpired',
  );
  assert.equal(
    memberAttendanceHistoryErrorKey(new ApiError('private', { code: 'NETWORK_ERROR' })),
    'memberAttendanceHistory.errors.network',
  );
});

test('concurrent identical Member reads share one in-flight request', async () => {
  let releaseRequest;
  let requestCount = 0;
  await withHttpGet(async () => {
    requestCount += 1;
    return new Promise((resolve) => {
      releaseRequest = () => resolve({
        members: [memberDto],
        pageSize: 25,
        nextCursor: null,
        previousCursor: null,
      });
    });
  }, async () => {
    const first = listMembers();
    const second = listMembers();
    await new Promise((resolve) => globalThis.setTimeout(resolve, 0));
    assert.equal(requestCount, 1);
    releaseRequest();
    assert.deepEqual(await Promise.all([first, second]), [
      {
        members: [memberDto],
        pageSize: 25,
        nextCursor: null,
        previousCursor: null,
      },
      {
        members: [memberDto],
        pageSize: 25,
        nextCursor: null,
        previousCursor: null,
      },
    ]);
  });
});

test('Member read failures are propagated without localStorage fallback', async () => {
  let localStorageReads = 0;
  const originalStorage = globalThis.localStorage;
  globalThis.localStorage = {
    getItem() {
      localStorageReads += 1;
      return JSON.stringify([{ ...memberDto, fullName: 'Stale local member' }]);
    },
  };
  try {
    await withHttpGet(async () => {
      throw new ApiError('Internal detail must not be shown.', {
        status: 503,
        code: 'SERVICE_UNAVAILABLE',
      });
    }, async () => {
      await assert.rejects(
        () => listMembers(),
        (error) => error.code === 'SERVICE_UNAVAILABLE',
      );
    });
    assert.equal(localStorageReads, 0);
  } finally {
    if (originalStorage === undefined) delete globalThis.localStorage;
    else globalThis.localStorage = originalStorage;
  }
});

test('invalid Member response shapes fail explicitly', async () => {
  await withHttpGet(async () => ({
    members: [{ ...memberDto, memberId: undefined }],
    pageSize: 25,
    nextCursor: null,
    previousCursor: null,
  }), async () => {
    await assert.rejects(
      () => listMembers(),
      (error) => error instanceof ApiError && error.code === 'INVALID_MEMBER_RESPONSE',
    );
  });
});

test('Member presentation maps only established status/date rules and converts cents to ETB', () => {
  const presentation = toMemberPresentation(memberDto);
  assert.equal(presentation.status, 'expired');
  assert.ok(presentation.daysLeft < 0);
  assert.equal(presentation.balanceDue, 123.45);
  assert.equal(presentation._id, undefined);
});

test('Member read errors map to safe localized keys without exposing backend messages', () => {
  assert.equal(memberReadErrorKey({ status: 404 }), 'memberRead.errors.notFound');
  assert.equal(memberReadErrorKey({ status: 401 }), 'memberRead.errors.sessionExpired');
  assert.equal(memberReadErrorKey({ code: 'NETWORK_ERROR' }), 'memberRead.errors.network');
  assert.equal(memberReadErrorKey({ message: 'database internals' }), 'memberRead.errors.generic');
});

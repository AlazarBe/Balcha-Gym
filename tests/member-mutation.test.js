import test from 'node:test';
import assert from 'node:assert/strict';
import { ApiError, httpClient } from '../src/api/httpClient.js';
import {
  REGISTRATION_PLAN_PRICES_CENTS,
  calculateRegistrationCentsPreview,
  archiveMemberServer,
  etbToCents,
  formatCentsAsEtb,
  freezeMemberServer,
  generateIdempotencyKey,
  memberContactErrorKey,
  memberArchiveErrorKey,
  memberFreezeErrorKey,
  memberRegistrationErrorKey,
  normalizeRegistrationPhotoUrl,
  registerMember,
  renewMemberServer,
  subscribeToMemberPaymentUpdates,
  reconcileMemberArchiveServer,
  restoreMemberServer,
  unfreezeMemberServer,
  updateMemberContact,
} from '../src/api/memberMutationService.js';
import {
  getRegistrationAttemptState,
  resetRegistrationAttemptStore,
  updateRegistrationAttemptState,
} from '../src/utils/registrationAttemptStore.js';

const memberDto = {
  memberId: 'GYM-1234',
  memberVersion: 3,
  fullName: 'Updated Member',
  phone: '0922222222',
  photoUrl: 'https://images.example.test/member.jpg',
  address: 'Addis Ababa',
  emergencyContact: '0900111222',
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

async function withHttpPatch(mockPatch, callback) {
  const originalPatch = httpClient.patch;
  httpClient.patch = mockPatch;
  try {
    await callback();
  } finally {
    httpClient.patch = originalPatch;
  }
}

test('contact update sends only supported fields with CSRF and returns the confirmed Member DTO', async () => {
  await withHttpPatch(async (path, body, options) => {
    assert.equal(path, '/members/GYM-1234/contact');
    assert.deepEqual(body, {
      fullName: 'Updated Member',
      phone: '0922222222',
      photoUrl: 'https://images.example.test/member.jpg',
      address: 'Addis Ababa',
      emergencyContact: '0900111222',
    });
    assert.deepEqual(options, { requireCsrf: true });
    return memberDto;
  }, async () => {
    const result = await updateMemberContact('GYM-1234', {
      fullName: 'Updated Member',
      phone: '0922222222',
      photoUrl: 'https://images.example.test/member.jpg',
      address: 'Addis Ababa',
      emergencyContact: '0900111222',
    });
    assert.deepEqual(result, memberDto);
  });
});

test('nullable photo URLs are passed through as null to clear a photo', async () => {
  await withHttpPatch(async (_path, body) => {
    assert.deepEqual(body, { photoUrl: null });
    return memberDto;
  }, async () => {
    await updateMemberContact('GYM-1234', { photoUrl: null });
  });
});

test('unsupported fields and base64 photos are rejected before the request', async () => {
  let requestCount = 0;
  await withHttpPatch(async () => {
    requestCount += 1;
    return memberDto;
  }, async () => {
    await assert.rejects(
      () => updateMemberContact('GYM-1234', { fullName: 'Name', plan: 'yearly' }),
      (error) => error.code === 'UNSUPPORTED_MEMBER_CONTACT_FIELD',
    );
    await assert.rejects(
      () => updateMemberContact('GYM-1234', {
        photoUrl: ' data:image/png;base64,private-image ',
      }),
      (error) => error.code === 'MEMBER_PHOTO_URL_REQUIRED',
    );
  });
  assert.equal(requestCount, 0);
});

test('contact errors map to safe UI keys without exposing backend messages', () => {
  assert.equal(
    memberContactErrorKey(new ApiError('private validation detail', {
      status: 400,
      code: 'VALIDATION_ERROR',
    })),
    'memberContact.errors.validation',
  );
  assert.equal(
    memberContactErrorKey(new ApiError('private duplicate detail', {
      status: 409,
      code: 'MEMBER_PHONE_CONFLICT',
    })),
    'memberContact.errors.phoneConflict',
  );
  assert.equal(
    memberContactErrorKey(new ApiError('private internal detail', {
      status: 503,
      code: 'INTERNAL_ERROR',
    })),
    'memberContact.errors.generic',
  );
});

test('archive errors map authorization, conflict, and uncertain outcomes safely', () => {
  assert.equal(
    memberArchiveErrorKey(new ApiError('private auth detail', { status: 403, code: 'NOT_AUTHORIZED' })),
    'memberArchive.errors.forbidden',
  );
  assert.equal(
    memberArchiveErrorKey(new ApiError('private conflict detail', {
      status: 409,
      code: 'MEMBER_ALREADY_ARCHIVED',
    })),
    'memberArchive.errors.conflict',
  );
  assert.equal(
    memberArchiveErrorKey(new ApiError('private timeout detail', { code: 'REQUEST_TIMEOUT' })),
    'memberArchive.errors.uncertain',
  );
});

const registeredPaymentDto = {
  id: '667000000000000000000001',
  amountCents: 80_000,
  method: 'cash',
  coversUntil: '2026-12-31',
  isPartial: false,
  isInstallment: false,
  balanceDueCents: 0,
  priorUnpaidPreservedCents: 0,
  createdAt: '2026-06-16T00:01:00.000Z',
};

const archiveActor = { id: 'owner-1', name: 'Owner One', role: 'owner' };
const archivedMemberDto = {
  ...memberDto,
  memberVersion: 4,
  isArchived: true,
  archivedAt: '2026-06-16T00:01:00.000Z',
  archiveDateKey: '2026-06-16',
  archiveReason: 'Member request',
  archivedBy: archiveActor,
  archiveHistory: [{
    id: 'arch-1',
    action: 'archived',
    at: '2026-06-16T00:01:00.000Z',
    dateKey: '2026-06-16',
    by: archiveActor,
    reason: 'Member request',
  }],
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

async function withHttpPostAndGet(mockPost, mockGet, callback) {
  const originalPost = httpClient.post;
  const originalGet = httpClient.get;
  httpClient.post = mockPost;
  httpClient.get = mockGet;
  try {
    await callback();
  } finally {
    httpClient.post = originalPost;
    httpClient.get = originalGet;
  }
}

test('freezeMemberServer posts the backend request and validates the confirmed frozen Member', async () => {
  const frozenMember = {
    ...memberDto,
    isFrozen: true,
    freezeState: {
      frozenAt: '2026-06-15T10:00:00.000Z',
      frozenBy: null,
      frozenDateKey: '2026-06-15',
      originalExpiryDate: memberDto.expiryDate,
      reason: 'Travel',
    },
  };
  await withHttpPost(async (path, body, options) => {
    assert.equal(path, '/members/GYM-1234/freeze');
    assert.deepEqual(body, { reason: 'Travel', date: '2026-06-15' });
    assert.deepEqual(options, { requireCsrf: true, timeout: 30_000 });
    return frozenMember;
  }, async () => {
    assert.deepEqual(
      await freezeMemberServer('GYM-1234', {
        reason: ' Travel ',
        date: '2026-06-15',
      }),
      frozenMember,
    );
  });
});

test('unfreezeMemberServer validates the backend-confirmed expiry and history result', async () => {
  const unfrozenMember = {
    ...memberDto,
    expiryDate: '2026-07-18',
    isFrozen: false,
    freezeState: null,
    freezeHistory: [{
      id: 'frz-history-1',
      frozenAt: '2026-06-15T10:00:00.000Z',
      frozenDateKey: '2026-06-15',
      frozenBy: null,
      reason: 'Travel',
      unfrozenAt: '2026-06-18T10:00:00.000Z',
      unfrozenDateKey: '2026-06-18',
      unfrozenBy: null,
      daysExtended: 3,
      previousExpiryDate: '2026-07-15',
      newExpiryDate: '2026-07-18',
      closedOnArchive: false,
      recoveredFromMalformedState: false,
      requiresFreezeReview: false,
      recoveryNote: null,
    }],
  };
  await withHttpPost(async (path, body, options) => {
    assert.equal(path, '/members/GYM-1234/unfreeze');
    assert.deepEqual(body, { date: '2026-06-18' });
    assert.deepEqual(options, { requireCsrf: true, timeout: 30_000 });
    return unfrozenMember;
  }, async () => {
    assert.deepEqual(
      await unfreezeMemberServer('GYM-1234', { date: '2026-06-18' }),
      unfrozenMember,
    );
  });
});

test('archiveMemberServer uses the public Member ID and verifies server archive metadata', async () => {
  const previousMember = {
    ...memberDto,
    isArchived: false,
    archiveHistory: [],
  };
  await withHttpPostAndGet(async (path, body, options) => {
    assert.equal(path, '/members/GYM-1234/archive');
    assert.deepEqual(body, { reason: 'Member request' });
    assert.deepEqual(options, { requireCsrf: true, timeout: 30_000 });
    return {
      memberId: '667000000000000000000001',
      publicMemberId: 'GYM-1234',
      isArchived: true,
      archiveDateKey: '2026-06-16',
      memberVersion: 4,
      releasedSlots: 0,
    };
  }, async (path) => {
    assert.equal(path, '/members/GYM-1234');
    return archivedMemberDto;
  }, async () => {
    assert.deepEqual(
      await archiveMemberServer('GYM-1234', {
        reason: 'Member request',
        previousMember,
      }),
      archivedMemberDto,
    );
  });
});

test('restoreMemberServer sends the empty backend payload and preserves expiry and history', async () => {
  const previousMember = {
    ...archivedMemberDto,
    archiveHistory: archivedMemberDto.archiveHistory,
  };
  const restoredMember = {
    ...memberDto,
    memberVersion: 5,
    expiryDate: previousMember.expiryDate,
    isArchived: false,
    archivedAt: null,
    archiveDateKey: null,
    archiveReason: null,
    archivedBy: null,
    archiveHistory: [{
      id: 'rest-1',
      action: 'restored',
      at: '2026-06-17T00:01:00.000Z',
      dateKey: '2026-06-17',
      by: archiveActor,
      reason: previousMember.archiveReason,
    }, ...previousMember.archiveHistory],
  };
  await withHttpPost(async (path, body, options) => {
    assert.equal(path, '/members/GYM-1234/restore');
    assert.deepEqual(body, {});
    assert.deepEqual(options, { requireCsrf: true, timeout: 30_000 });
    return restoredMember;
  }, async () => {
    assert.deepEqual(
      await restoreMemberServer('GYM-1234', previousMember),
      restoredMember,
    );
  });
});

test('archive confirmation rejects malformed metadata and reconciliation only accepts a newer matching state', async () => {
  const previousMember = {
    ...memberDto,
    isArchived: false,
    archiveHistory: [],
  };
  const malformedResponse = {
    ...archivedMemberDto,
    archiveHistory: [],
  };
  await withHttpPostAndGet(async () => ({
    memberId: '667000000000000000000001',
    publicMemberId: 'GYM-1234',
    isArchived: true,
    archiveDateKey: '2026-06-16',
    memberVersion: 4,
    releasedSlots: 0,
  }), async () => malformedResponse, async () => {
    await assert.rejects(
      () => archiveMemberServer('GYM-1234', {
        reason: 'Member request',
        previousMember,
      }),
      (error) => error.code === 'INVALID_MEMBER_RESPONSE',
    );
  });

  await withHttpPostAndGet(async () => {}, async () => archivedMemberDto, async () => {
    assert.equal(
      await reconcileMemberArchiveServer('GYM-1234', {
        operation: 'archive',
        previousMember,
        reason: 'Member request',
      }),
      archivedMemberDto,
    );
  });
});

test('freeze mutations reject invalid input and malformed or mismatched response DTOs', async () => {
  let requestCount = 0;
  await withHttpPost(async () => {
    requestCount += 1;
    return { ...memberDto, memberId: 'GYM-9999', isFrozen: true };
  }, async () => {
    await assert.rejects(
      () => freezeMemberServer('GYM-1234', { reason: 'Travel', date: '2026-02-30' }),
      (error) => error.code === 'INVALID_MEMBER_FREEZE_INPUT',
    );
    await assert.rejects(
      () => freezeMemberServer('GYM-1234', { reason: 'Travel', actor: { id: 'forged' } }),
      (error) => error.code === 'INVALID_MEMBER_FREEZE_INPUT',
    );
    await assert.rejects(
      () => freezeMemberServer('GYM-1234', { reason: 'Travel', date: '2026-06-15' }),
      (error) => error.code === 'INVALID_MEMBER_RESPONSE',
    );
  });
  assert.equal(requestCount, 1);
});

test('freeze mutation prevents concurrent requests for the same Member and releases the lock on failure', async () => {
  let rejectPending;
  let requestCount = 0;
  await withHttpPost(() => {
    requestCount += 1;
    if (requestCount > 1) {
      return Promise.reject(new ApiError('network', { code: 'NETWORK_ERROR' }));
    }
    return new Promise((_resolve, reject) => {
      rejectPending = reject;
    });
  }, async () => {
    const pending = freezeMemberServer('GYM-1234', {
      reason: 'Travel',
      date: '2026-06-15',
    });
    await assert.rejects(
      () => freezeMemberServer('GYM-1234', {
        reason: 'Travel',
        date: '2026-06-15',
      }),
      (error) => error.code === 'MEMBER_FREEZE_REQUEST_IN_PROGRESS',
    );
    rejectPending(new ApiError('network', { code: 'NETWORK_ERROR' }));
    await assert.rejects(pending, (error) => error.code === 'NETWORK_ERROR');
    await assert.rejects(
      () => freezeMemberServer('GYM-1234', {
        reason: 'Travel',
        date: '2026-06-15',
      }),
      (error) => error.code === 'NETWORK_ERROR',
    );
  });
  assert.equal(requestCount, 2);
});

test('freeze errors map authentication, validation, network, and duplicate states safely', () => {
  assert.equal(
    memberFreezeErrorKey(new ApiError('private auth detail', { status: 401, code: 'SESSION_INVALID' })),
    'memberFreeze.errors.sessionExpired',
  );
  assert.equal(
    memberFreezeErrorKey(new ApiError('private input detail', { status: 400, code: 'VALIDATION_ERROR' })),
    'memberFreeze.errors.validation',
  );
  assert.equal(
    memberFreezeErrorKey(new ApiError('private network detail', { code: 'REQUEST_TIMEOUT' })),
    'memberFreeze.errors.network',
  );
  assert.equal(
    memberFreezeErrorKey(new ApiError('private pending detail', {
      code: 'MEMBER_FREEZE_REQUEST_IN_PROGRESS',
    })),
    'memberFreeze.errors.inProgress',
  );
  assert.equal(
    memberFreezeErrorKey(new ApiError('private conflict detail', {
      status: 409,
      code: 'MEMBER_ALREADY_FROZEN',
    })),
    'memberFreeze.errors.conflict',
  );
});

test('etbToCents converts decimal strings exactly without floating-point errors', () => {
  assert.equal(etbToCents('800'), 80_000);
  assert.equal(etbToCents('500.5'), 50_050);
  assert.equal(etbToCents('500.50'), 50_050);
  assert.equal(etbToCents('19.99'), 1_999);
  assert.equal(etbToCents('2500.01'), 250_001);
  assert.equal(formatCentsAsEtb(750_000), '7500');
  assert.equal(formatCentsAsEtb(749_950), '7499.50');

  for (const invalid of ['', ' ', '0', '-10', '500.123', '1e3', 'NaN', 'abc', 800, null]) {
    assert.throws(
      () => etbToCents(invalid),
      (error) => error.code === 'INVALID_REGISTRATION_AMOUNT',
    );
  }
});

test('calculateRegistrationCentsPreview matches backend date-only and partial yearly math', () => {
  assert.deepEqual(
    calculateRegistrationCentsPreview({ plan: 'monthly', joinDate: '2026-01-31', amountText: '800' }),
    { amountCents: 80_000, expiryDate: '2026-02-28', balanceDueCents: 0, isPartial: false },
  );
  assert.deepEqual(
    calculateRegistrationCentsPreview({ plan: 'yearly', joinDate: '2026-06-15', amountText: '2500.50' }),
    { amountCents: 250_050, expiryDate: '2026-10-07', balanceDueCents: 549_950, isPartial: true },
  );
});

test('normalizeRegistrationPhotoUrl allows HTTP(S) or empty/null and rejects data or invalid URLs with INVALID_MEMBER_PHOTO_URL', () => {
  assert.equal(normalizeRegistrationPhotoUrl(null), null);
  assert.equal(normalizeRegistrationPhotoUrl('   '), null);
  assert.equal(
    normalizeRegistrationPhotoUrl(' https://images.example.test/avatar.png '),
    'https://images.example.test/avatar.png',
  );

  for (const badUrl of [
    'data:image/png;base64,abc',
    'ftp://images.example.test/avatar.png',
    'not-a-url',
    `https://example.test/${'a'.repeat(2040)}`,
  ]) {
    assert.throws(
      () => normalizeRegistrationPhotoUrl(badUrl),
      (error) => error.code === 'INVALID_MEMBER_PHOTO_URL',
    );
  }
});

test('registerMember sends allowed fields, CSRF, and UUIDv4 Idempotency-Key and validates member + payment DTOs', async () => {
  const key = generateIdempotencyKey();
  assert.match(key, /^[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}$/i);

  const serverMember = {
    ...memberDto,
    fullName: 'Abel Tesfaye',
    phone: '0911223344',
    photoUrl: null,
    address: 'Bole, Addis Ababa',
    emergencyContact: '0900112233',
    plan: 'monthly',
    joinDate: '2026-06-15',
    expiryDate: '2026-07-15',
    balanceDueCents: 0,
  };
  const serverPayment = { ...registeredPaymentDto, coversUntil: '2026-07-15' };
  const paymentUpdates = [];
  const unsubscribe = subscribeToMemberPaymentUpdates((memberId) => paymentUpdates.push(memberId));

  try {
    await withHttpPost(async (path, body, options) => {
    assert.equal(path, '/members');
    assert.deepEqual(body, {
      fullName: 'Abel Tesfaye',
      phone: '0911223344',
      photoUrl: null,
      address: 'Bole, Addis Ababa',
      emergencyContact: '0900112233',
      plan: 'monthly',
      joinDate: '2026-06-15',
      amountCents: 80_000,
      method: 'mobile_money',
    });
    assert.equal(Object.hasOwn(body, 'memberId'), false);
    assert.equal(Object.hasOwn(body, '_id'), false);
    assert.deepEqual(options, {
      requireCsrf: true,
      timeout: 30_000,
      headers: { 'Idempotency-Key': key },
    });
    return { member: serverMember, payment: serverPayment };
    }, async () => {
      const result = await registerMember({
      fullName: ' Abel Tesfaye ',
      phone: '+251 911 223 344',
      photoUrl: '  ',
      address: ' Bole, Addis Ababa ',
      emergencyContact: ' 0900112233 ',
      plan: 'monthly',
      joinDate: '2026-06-15',
      amountCents: 80_000,
      method: 'mobile_money',
    }, { idempotencyKey: key });
      assert.deepEqual(result, { member: serverMember, payment: serverPayment });
    });
  } finally {
    unsubscribe();
  }
  assert.deepEqual(paymentUpdates, ['GYM-1234']);
});

test('registerMember accepts legitimate freeze nulls and complete freeze-history DTO entries', async () => {
  const key = generateIdempotencyKey();
  const freezeHistoryEntry = {
    id: 'frz-history-1',
    frozenAt: '2026-06-15T10:00:00.000Z',
    frozenDateKey: '2026-06-15',
    frozenBy: null,
    reason: 'Travel',
    unfrozenAt: null,
    unfrozenDateKey: null,
    unfrozenBy: null,
    daysExtended: 0,
    previousExpiryDate: '2026-07-15',
    newExpiryDate: '2026-07-15',
    closedOnArchive: false,
    recoveredFromMalformedState: false,
    requiresFreezeReview: false,
    recoveryNote: null,
  };
  const serverMember = {
    ...memberDto,
    memberId: 'GYM-1234',
    isFrozen: true,
    freezeState: {
      frozenAt: '2026-06-15T10:00:00.000Z',
      frozenBy: null,
      frozenDateKey: '2026-06-15',
      originalExpiryDate: '2026-07-15',
      reason: 'Travel',
    },
    freezeHistory: [freezeHistoryEntry],
  };
  await withHttpPost(async () => ({
    member: serverMember,
    payment: registeredPaymentDto,
  }), async () => {
    const result = await registerMember({
      fullName: 'Freeze DTO Member',
      phone: '0911223344',
      photoUrl: null,
      address: '',
      emergencyContact: '',
      plan: 'monthly',
      joinDate: '2026-06-15',
      amountCents: 80_000,
      method: 'cash',
    }, { idempotencyKey: key });
    assert.equal(result.member.freezeState.frozenBy, null);
    assert.deepEqual(result.member.freezeHistory, [freezeHistoryEntry]);
  });
});

test('timeout followed by retry reuses exact key and payload', async () => {
  const key = '123e4567-e89b-42d3-a456-426614174000';
  const payload = {
    fullName: 'Retry Timeout Member',
    phone: '0911223344',
    photoUrl: null,
    address: '',
    emergencyContact: '',
    plan: 'monthly',
    joinDate: '2026-06-15',
    amountCents: 80_000,
    method: 'cash',
  };
  const requests = [];
  await withHttpPost(async (path, body, options) => {
    requests.push({ path, body, options });
    if (requests.length === 1) {
      throw new ApiError('timeout', { code: 'REQUEST_TIMEOUT' });
    }
    return {
      member: {
        ...memberDto,
        memberId: 'GYM-1234',
        fullName: payload.fullName,
        phone: payload.phone,
        plan: payload.plan,
        joinDate: payload.joinDate,
        expiryDate: '2026-07-15',
        balanceDueCents: 0,
      },
      payment: {
        ...registeredPaymentDto,
        coversUntil: '2026-07-15',
      },
    };
  }, async () => {
    await assert.rejects(
      () => registerMember(payload, { idempotencyKey: key }),
      (error) => error.code === 'REQUEST_TIMEOUT',
    );
    await registerMember(payload, { idempotencyKey: key });
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
});

test('registerMember rejects missing or malformed authoritative Member DTO fields', async () => {
  const key = generateIdempotencyKey();
  const valid = {
    fullName: 'DTO Member',
    phone: '0911223344',
    photoUrl: null,
    address: '',
    emergencyContact: '',
    plan: 'monthly',
    joinDate: '2026-06-15',
    amountCents: 80_000,
    method: 'cash',
  };

  for (const malformedMember of [
    { ...memberDto, memberId: '' },
    { ...memberDto, memberId: 'NOT-A-GYM-ID' },
    { ...memberDto, memberVersion: -1 },
    { ...memberDto, fullName: '' },
    { ...memberDto, historicalUnpaidDebtCents: -1 },
    { ...memberDto, freezeHistory: null },
    { ...memberDto, freezeState: [] },
    {
      ...memberDto,
      freezeState: {
        frozenAt: '2026-06-15T10:00:00.000Z',
        frozenDateKey: '2026-06-15',
        frozenBy: { id: 'staff-1', name: 'Staff', role: 'owner', extra: true },
        reason: 'Travel',
        originalExpiryDate: '2026-07-15',
      },
    },
    {
      ...memberDto,
      freezeHistory: [{
        id: 'history-1',
        daysExtended: -1,
      }],
    },
  ]) {
    await withHttpPost(async () => ({
      member: malformedMember,
      payment: registeredPaymentDto,
    }), async () => {
      await assert.rejects(
        () => registerMember(valid, { idempotencyKey: key }),
        (error) => error.code === 'INVALID_MEMBER_RESPONSE',
      );
    });
  }
});

test('registerMember rejects malformed initial Payment and plan inconsistencies', async () => {
  const key = generateIdempotencyKey();
  const valid = {
    fullName: 'Payment DTO Member',
    phone: '0911223344',
    photoUrl: null,
    address: '',
    emergencyContact: '',
    plan: 'monthly',
    joinDate: '2026-06-15',
    amountCents: 80_000,
    method: 'cash',
  };
  const validMember = {
    ...memberDto,
    memberId: 'GYM-1234',
    plan: 'monthly',
    joinDate: '2026-06-15',
    expiryDate: '2026-07-15',
    balanceDueCents: 0,
  };

  for (const malformedPayment of [
    { ...registeredPaymentDto, isPartial: true },
    { ...registeredPaymentDto, isInstallment: true },
    { ...registeredPaymentDto, priorUnpaidPreservedCents: 10 },
    { ...registeredPaymentDto, amountCents: 79_999 },
    { ...registeredPaymentDto, coversUntil: '2026-08-15' },
  ]) {
    await withHttpPost(async () => ({
      member: validMember,
      payment: malformedPayment,
    }), async () => {
      await assert.rejects(
        () => registerMember(valid, { idempotencyKey: key }),
        (error) => error.code === 'INVALID_MEMBER_RESPONSE',
      );
    });
  }
});

test('renewMemberServer sends public Member ID, cents, CSRF, and UUIDv4 key and validates renewal DTOs', async () => {
  const key = generateIdempotencyKey();
  const previousMember = { ...memberDto, expiryDate: '2026-06-15' };
  const serverMember = {
    ...memberDto,
    memberId: 'GYM-1234',
    plan: 'yearly',
    joinDate: '2026-01-01',
    expiryDate: '2026-10-07',
    balanceDueCents: 549_950,
  };
  const serverPayment = {
    ...registeredPaymentDto,
    id: '667000000000000000000002',
    amountCents: 250_050,
    method: 'mobile_money',
    coversUntil: '2026-10-07',
    isPartial: true,
    isInstallment: false,
    balanceDueCents: 549_950,
    priorUnpaidPreservedCents: 0,
  };
  const paymentUpdates = [];
  const unsubscribe = subscribeToMemberPaymentUpdates((memberId) => paymentUpdates.push(memberId));
  try {
    await withHttpPost(async (path, body, options) => {
    assert.equal(path, '/members/GYM-1234/renew');
    assert.deepEqual(body, {
      plan: 'yearly',
      amountCents: 250_050,
      method: 'mobile_money',
    });
    assert.deepEqual(options, {
      requireCsrf: true,
      timeout: 30_000,
      headers: { 'Idempotency-Key': key },
    });
    return {
      businessDate: '2026-06-15',
      member: serverMember,
      payment: serverPayment,
    };
    }, async () => {
      const result = await renewMemberServer('GYM-1234', {
      plan: 'yearly',
      amountCents: 250_050,
      method: 'mobile_money',
    }, { idempotencyKey: key, previousMember });
      assert.deepEqual(result, {
      businessDate: '2026-06-15',
      member: serverMember,
      payment: serverPayment,
      });
    });
  } finally {
    unsubscribe();
  }
  assert.deepEqual(paymentUpdates, ['GYM-1234']);
});

test('renewal DTO validation enforces backend financial rules using businessDate, not Payment.createdAt', async () => {
  const key = generateIdempotencyKey();
  const makePrevious = (plan, balanceDueCents) => ({
    ...memberDto,
    plan,
    balanceDueCents,
  });
  const expectedExpiryDate = (plan, amountCents, previous, isInstallment) => {
    if (isInstallment) return previous.expiryDate;
    const operationDate = new Date('2026-06-15T00:00:00.000Z');
    const base = new Date(`${previous.expiryDate}T00:00:00.000Z`);
    const daysOverdue = (
      Date.UTC(operationDate.getUTCFullYear(), operationDate.getUTCMonth(), operationDate.getUTCDate())
      - base.getTime()
    ) / 86_400_000;
    if (daysOverdue > 3) {
      base.setTime(Date.UTC(
        operationDate.getUTCFullYear(),
        operationDate.getUTCMonth(),
        operationDate.getUTCDate(),
      ));
    }
    if (plan === 'monthly' || plan === 'quarterly') {
      const monthOffset = plan === 'monthly' ? 1 : 3;
      const targetMonth = base.getUTCMonth() + monthOffset;
      const lastDay = new Date(Date.UTC(base.getUTCFullYear(), targetMonth + 1, 0)).getUTCDate();
      base.setUTCDate(Math.min(base.getUTCDate(), lastDay));
      base.setUTCMonth(targetMonth);
      return base.toISOString().slice(0, 10);
    }
    const coverageDays = Number((365n * BigInt(amountCents) + 400_000n) / 800_000n);
    base.setUTCDate(base.getUTCDate() + coverageDays);
    return base.toISOString().slice(0, 10);
  };
  const makeResponse = ({
    plan,
    amountCents,
    previous,
    isInstallment = false,
    priorUnpaidPreservedCents = isInstallment ? 0 : previous.balanceDueCents,
    expiryDate = expectedExpiryDate(plan, amountCents, previous, isInstallment),
    method = 'cash',
  }) => {
    const balanceDueCents = isInstallment
      ? previous.balanceDueCents - amountCents
      : plan === 'yearly'
        ? REGISTRATION_PLAN_PRICES_CENTS.yearly - amountCents
        : 0;
    return {
      businessDate: '2026-06-15',
      member: {
        ...memberDto,
        plan,
        expiryDate,
        balanceDueCents,
        historicalUnpaidDebtCents: previous.historicalUnpaidDebtCents
          + (isInstallment ? 0 : previous.balanceDueCents),
      },
      payment: {
        ...registeredPaymentDto,
        amountCents,
        method,
        coversUntil: expiryDate,
        isPartial: balanceDueCents > 0,
        isInstallment,
        balanceDueCents,
        priorUnpaidPreservedCents,
      },
    };
  };
  const cases = [
    {
      label: 'monthly fixed price and preserved prior balance',
      renewal: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
      previous: makePrevious('monthly', 12_345),
      response: makeResponse({
        plan: 'monthly',
        amountCents: 80_000,
        previous: makePrevious('monthly', 12_345),
      }),
    },
    {
      label: 'quarterly fixed price',
      renewal: { plan: 'quarterly', amountCents: 220_000, method: 'mobile_money' },
      previous: makePrevious('monthly', 0),
      response: makeResponse({
        plan: 'quarterly',
        amountCents: 220_000,
        previous: makePrevious('monthly', 0),
        method: 'mobile_money',
      }),
    },
    {
      label: 'yearly minimum partial payment',
      renewal: { plan: 'yearly', amountCents: 50_000, method: 'cash' },
      previous: makePrevious('monthly', 8_765),
      response: makeResponse({
        plan: 'yearly',
        amountCents: 50_000,
        previous: makePrevious('monthly', 8_765),
      }),
    },
    {
      label: 'yearly full payment boundary',
      renewal: { plan: 'yearly', amountCents: 800_000, method: 'other' },
      previous: makePrevious('quarterly', 0),
      response: makeResponse({
        plan: 'yearly',
        amountCents: 800_000,
        previous: makePrevious('quarterly', 0),
        method: 'other',
      }),
    },
    {
      label: 'yearly installment at the full remaining balance boundary',
      renewal: { plan: 'yearly', amountCents: 30_000, method: 'cash' },
      previous: { ...makePrevious('yearly', 30_000), expiryDate: '2026-06-12' },
      response: makeResponse({
        plan: 'yearly',
        amountCents: 30_000,
        previous: { ...makePrevious('yearly', 30_000), expiryDate: '2026-06-12' },
        isInstallment: true,
      }),
    },
  ];

  for (const { label, renewal, previous, response } of cases) {
    await withHttpPost(async () => response, async () => {
      const result = await renewMemberServer('GYM-1234', renewal, {
        idempotencyKey: key,
        previousMember: previous,
      });
      assert.equal(result.payment.amountCents, renewal.amountCents, label);
      assert.equal(result.member.plan, renewal.plan, label);
      assert.equal(result.businessDate, '2026-06-15', label);
    });
  }

  const previous = {
    ...makePrevious('yearly', 120_000),
    expiryDate: '2026-06-12',
  };
  const validInstallment = makeResponse({
    plan: 'yearly',
    amountCents: 50_000,
    previous,
    isInstallment: true,
  });
  const invalidResponses = [
    {
      renewal: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
      previous: makePrevious('monthly', 0),
      response: makeResponse({
        plan: 'monthly',
        amountCents: 80_000,
        previous: makePrevious('monthly', 0),
      }),
      mutate: (result) => { result.payment.amountCents -= 1; },
    },
    {
      renewal: { plan: 'quarterly', amountCents: 220_000, method: 'cash' },
      previous: makePrevious('monthly', 0),
      response: makeResponse({
        plan: 'quarterly',
        amountCents: 220_000,
        previous: makePrevious('monthly', 0),
      }),
      mutate: (result) => { result.member.plan = 'monthly'; },
    },
    {
      renewal: { plan: 'yearly', amountCents: 50_000, method: 'cash' },
      previous: makePrevious('monthly', 0),
      response: makeResponse({
        plan: 'yearly',
        amountCents: 50_000,
        previous: makePrevious('monthly', 0),
      }),
      mutate: (result) => { result.payment.balanceDueCents -= 1; },
    },
    {
      renewal: { plan: 'yearly', amountCents: 50_000, method: 'cash' },
      previous: makePrevious('monthly', 0),
      response: makeResponse({
        plan: 'yearly',
        amountCents: 50_000,
        previous: makePrevious('monthly', 0),
      }),
      mutate: (result) => { result.payment.method = 'other'; },
    },
    {
      renewal: { plan: 'yearly', amountCents: 50_000, method: 'cash' },
      previous: makePrevious('monthly', 0),
      response: {
        member: { ...validInstallment.member },
        payment: { ...validInstallment.payment },
      },
      mutate: (result) => { result.payment.isInstallment = true; },
    },
    {
      renewal: { plan: 'yearly', amountCents: 50_000, method: 'cash' },
      previous,
      response: {
        member: { ...validInstallment.member },
        payment: { ...validInstallment.payment },
      },
      mutate: (result) => { result.payment.priorUnpaidPreservedCents = 1; },
    },
    {
      renewal: { plan: 'yearly', amountCents: 50_000, method: 'cash' },
      previous,
      response: {
        member: { ...validInstallment.member },
        payment: { ...validInstallment.payment },
      },
      mutate: (result) => { result.payment.balanceDueCents = 69_999; },
    },
    {
      renewal: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
      previous: makePrevious('monthly', 10_000),
      response: makeResponse({
        plan: 'monthly',
        amountCents: 80_000,
        previous: makePrevious('monthly', 10_000),
      }),
      mutate: (result) => { result.member.historicalUnpaidDebtCents = 0; },
    },
  ];
  for (const invalid of invalidResponses) {
    invalid.mutate(invalid.response);
    await withHttpPost(async () => invalid.response, async () => {
      await assert.rejects(
        () => renewMemberServer('GYM-1234', invalid.renewal, {
          idempotencyKey: key,
          previousMember: invalid.previous,
        }),
        (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
      );
    });
  }

  await withHttpPost(async () => validInstallment, async () => {
    await assert.rejects(
      () => renewMemberServer('GYM-1234', {
        plan: 'yearly',
        amountCents: 50_001,
        method: 'cash',
      }, {
        idempotencyKey: key,
        previousMember: makePrevious('monthly', 120_000),
      }),
      (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
    );
  });

  await withHttpPost(async () => validInstallment, async () => {
    await assert.rejects(
      () => renewMemberServer('GYM-1234', {
        plan: 'yearly',
        amountCents: 50_001,
        method: 'cash',
      }, {
        idempotencyKey: key,
        previousMember: previous,
      }),
      (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
    );
  });
});

test('renewal validation matches Addis installment boundaries and overdue debt rollover', async () => {
  const key = generateIdempotencyKey();
  const scenarios = [
    {
      label: 'expiry today',
      previousExpiry: '2026-06-15',
      installment: true,
      expiryDate: '2026-06-15',
      balanceDueCents: 70_000,
      historicalUnpaidDebtCents: 30_000,
      priorUnpaidPreservedCents: 0,
    },
    {
      label: 'three days overdue',
      previousExpiry: '2026-06-12',
      installment: true,
      expiryDate: '2026-06-12',
      balanceDueCents: 70_000,
      historicalUnpaidDebtCents: 30_000,
      priorUnpaidPreservedCents: 0,
    },
    {
      label: 'four days overdue',
      previousExpiry: '2026-06-11',
      installment: false,
      expiryDate: '2026-07-08',
      balanceDueCents: 750_000,
      historicalUnpaidDebtCents: 150_000,
      priorUnpaidPreservedCents: 120_000,
    },
    {
      label: 'expiry still in the future',
      previousExpiry: '2026-06-16',
      installment: false,
      expiryDate: '2026-07-09',
      balanceDueCents: 750_000,
      historicalUnpaidDebtCents: 150_000,
      priorUnpaidPreservedCents: 120_000,
    },
  ];

  for (const scenario of scenarios) {
    const previousMember = {
      ...memberDto,
      plan: 'yearly',
      expiryDate: scenario.previousExpiry,
      balanceDueCents: 120_000,
      historicalUnpaidDebtCents: 30_000,
    };
    const response = {
      businessDate: '2026-06-15',
      member: {
        ...memberDto,
        plan: 'yearly',
        expiryDate: scenario.expiryDate,
        balanceDueCents: scenario.balanceDueCents,
        historicalUnpaidDebtCents: scenario.historicalUnpaidDebtCents,
      },
      payment: {
        ...registeredPaymentDto,
        amountCents: 50_000,
        coversUntil: scenario.expiryDate,
        isPartial: true,
        isInstallment: scenario.installment,
        balanceDueCents: scenario.balanceDueCents,
        priorUnpaidPreservedCents: scenario.priorUnpaidPreservedCents,
      },
    };

    await withHttpPost(async () => response, async () => {
      const result = await renewMemberServer('GYM-1234', {
        plan: 'yearly',
        amountCents: 50_000,
        method: 'cash',
      }, { idempotencyKey: key, previousMember });
      assert.equal(result.payment.isInstallment, scenario.installment, scenario.label);
      assert.equal(result.member.expiryDate, scenario.expiryDate, scenario.label);
      assert.equal(
        result.member.historicalUnpaidDebtCents,
        scenario.historicalUnpaidDebtCents,
        scenario.label,
      );
    });
  }

  const outOfWindowInstallment = {
    businessDate: '2026-06-15',
    member: {
      ...memberDto,
      plan: 'yearly',
      expiryDate: '2026-06-11',
      balanceDueCents: 70_000,
      historicalUnpaidDebtCents: 30_000,
    },
    payment: {
      ...registeredPaymentDto,
      amountCents: 50_000,
      coversUntil: '2026-06-11',
      isPartial: true,
      isInstallment: true,
      balanceDueCents: 70_000,
      priorUnpaidPreservedCents: 0,
    },
  };
  await withHttpPost(async () => outOfWindowInstallment, async () => {
    await assert.rejects(
      () => renewMemberServer('GYM-1234', {
        plan: 'yearly',
        amountCents: 50_000,
        method: 'cash',
      }, {
        idempotencyKey: key,
        previousMember: {
          ...memberDto,
          plan: 'yearly',
          expiryDate: '2026-06-11',
          balanceDueCents: 120_000,
          historicalUnpaidDebtCents: 30_000,
        },
      }),
      (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
    );
  });

  const previousMember = {
    ...memberDto,
    expiryDate: '2026-06-15',
    balanceDueCents: 0,
  };
  const malformedCoverage = {
    businessDate: '2026-06-15',
    member: {
      ...memberDto,
      plan: 'monthly',
      expiryDate: '2026-09-15',
      balanceDueCents: 0,
    },
    payment: {
      ...registeredPaymentDto,
      coversUntil: '2026-09-15',
    },
  };
  await withHttpPost(async () => malformedCoverage, async () => {
    await assert.rejects(
      () => renewMemberServer('GYM-1234', {
        plan: 'monthly',
        amountCents: 80_000,
        method: 'cash',
      }, { idempotencyKey: key, previousMember }),
      (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
    );
  });
});

test('renewal DTO requires a valid businessDate and accepts Payment creation after Addis midnight', async () => {
  const key = generateIdempotencyKey();
  const previousMember = {
    ...memberDto,
    plan: 'yearly',
    expiryDate: '2026-06-12',
    balanceDueCents: 120_000,
  };
  const validResponse = {
    businessDate: '2026-06-15',
    member: {
      ...memberDto,
      plan: 'yearly',
      expiryDate: '2026-06-12',
      balanceDueCents: 70_000,
    },
    payment: {
      ...registeredPaymentDto,
      amountCents: 50_000,
      coversUntil: '2026-06-12',
      isPartial: true,
      isInstallment: true,
      balanceDueCents: 70_000,
      priorUnpaidPreservedCents: 0,
    },
  };
  const renewal = { plan: 'yearly', amountCents: 50_000, method: 'cash' };

  await withHttpPost(async () => validResponse, async () => {
    const result = await renewMemberServer('GYM-1234', renewal, {
      idempotencyKey: key,
      previousMember,
    });
    assert.equal(result.businessDate, '2026-06-15');
    assert.equal(result.payment.createdAt, registeredPaymentDto.createdAt);
    assert.equal(result.payment.isInstallment, true);
  });

  for (const businessDate of [undefined, '2026-6-15', '2026-02-30', '2026-06-15T00:00:00Z']) {
    const malformedResponse = structuredClone(validResponse);
    if (businessDate === undefined) delete malformedResponse.businessDate;
    else malformedResponse.businessDate = businessDate;
    await withHttpPost(async () => malformedResponse, async () => {
      await assert.rejects(
        () => renewMemberServer('GYM-1234', renewal, {
          idempotencyKey: key,
          previousMember,
        }),
        (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
      );
    });
  }
});

test('renewMemberServer rejects malformed renewal DTOs and unsupported fields', async () => {
  const key = generateIdempotencyKey();
  let requestCount = 0;
  await withHttpPost(async () => {
    requestCount += 1;
    return {
      businessDate: '2026-06-15',
      member: { ...memberDto, memberId: 'GYM-1234' },
      payment: { ...registeredPaymentDto, id: 'not-an-object-id' },
    };
  }, async () => {
    await assert.rejects(
      () => renewMemberServer('GYM-1234', {
        plan: 'monthly',
        amountCents: 80_000,
        memberId: 'GYM-9999',
      }, { idempotencyKey: key, previousMember: memberDto }),
      (error) => error.code === 'INVALID_RENEWAL_INPUT',
    );
    await assert.rejects(
      () => renewMemberServer('GYM-1234', {
        plan: 'monthly',
        amountCents: 80_000,
        method: 'cash',
      }, { idempotencyKey: key, previousMember: memberDto }),
      (error) => error.code === 'INVALID_RENEWAL_RESPONSE',
    );
  });
  assert.equal(requestCount, 1);
});

test('renewMemberServer timeout retry can reuse the exact key and payload', async () => {
  const key = '123e4567-e89b-42d3-a456-426614174000';
  const payload = { plan: 'monthly', amountCents: 80_000, method: 'cash' };
  const previousMember = { ...memberDto, expiryDate: '2026-06-15' };
  const requests = [];
  await withHttpPost(async (path, body, options) => {
    requests.push({ path, body, options });
    if (requests.length === 1) throw new ApiError('timeout', { code: 'REQUEST_TIMEOUT' });
    return {
      businessDate: '2026-06-15',
      member: {
        ...memberDto,
        memberId: 'GYM-1234',
        plan: 'monthly',
        expiryDate: '2026-07-15',
        balanceDueCents: 0,
      },
      payment: {
        ...registeredPaymentDto,
        coversUntil: '2026-07-15',
      },
    };
  }, async () => {
    await assert.rejects(
      () => renewMemberServer('GYM-1234', payload, {
        idempotencyKey: key,
        previousMember,
      }),
      (error) => error.code === 'REQUEST_TIMEOUT',
    );
    const result = await renewMemberServer('GYM-1234', payload, {
      idempotencyKey: key,
      previousMember,
    });
    assert.equal(result.businessDate, '2026-06-15');
  });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[0], requests[1]);
});

test('registerMember rejects invalid inputs, base64 photos, bad keys, and malformed payment DTOs', async () => {
  let postCount = 0;
  await withHttpPost(async () => {
    postCount += 1;
    return {
      member: { ...memberDto, joinDate: '2026-06-15', expiryDate: '2026-07-15', balanceDueCents: 0 },
      payment: { id: 'p-1', amountCents: 80_000 },
    };
  }, async () => {
    const valid = {
      fullName: 'Abel Tesfaye',
      phone: '0911223344',
      photoUrl: null,
      address: '',
      emergencyContact: '',
      plan: 'monthly',
      joinDate: '2026-06-15',
      amountCents: 80_000,
      method: 'cash',
    };
    const key = generateIdempotencyKey();

    await assert.rejects(
      () => registerMember(valid, { idempotencyKey: 'not-a-uuid' }),
      (error) => error.code === 'INVALID_IDEMPOTENCY_KEY',
    );
    await assert.rejects(
      () => registerMember({ ...valid, photoUrl: 'data:image/jpeg;base64,abc' }, { idempotencyKey: key }),
      (error) => error.code === 'INVALID_MEMBER_PHOTO_URL',
    );
    await assert.rejects(
      () => registerMember({ ...valid, phone: 'abc0911223344' }, { idempotencyKey: key }),
      (error) => error.code === 'INVALID_MEMBER_PHONE',
    );
    await assert.rejects(
      () => registerMember({ ...valid, memberId: 'GYM-9999' }, { idempotencyKey: key }),
      (error) => error.code === 'INVALID_REGISTRATION_INPUT',
    );
    assert.equal(postCount, 0);

    await assert.rejects(
      () => registerMember(valid, { idempotencyKey: key }),
      (error) => error.code === 'INVALID_MEMBER_RESPONSE',
    );
    assert.equal(postCount, 1);
  });
});

test('registration attempt state remains in memory and preserves key, payload, and edited-form identity', () => {
  resetRegistrationAttemptStore();
  const form = {
    fullName: 'Navigation Member',
    phone: '0912345678',
    plan: 'monthly',
    joinDate: '2026-06-15',
    amount: '800',
  };
  const attempt = {
    idempotencyKey: '123e4567-e89b-42d3-a456-426614174000',
    payloadSignature: JSON.stringify({ fullName: form.fullName, phone: form.phone }),
    conflictLocked: false,
  };
  updateRegistrationAttemptState({ form, attempt, submitting: false, error: 'memberRegister.errors.network' });

  const restored = getRegistrationAttemptState();
  assert.deepEqual(restored.form, form);
  assert.equal(restored.attempt.idempotencyKey, attempt.idempotencyKey);
  assert.equal(restored.attempt.payloadSignature, attempt.payloadSignature);

  updateRegistrationAttemptState({
    form: { ...form, fullName: 'Edited Member' },
    newAttemptRequired: true,
  });
  assert.equal(getRegistrationAttemptState().attempt.idempotencyKey, attempt.idempotencyKey);
  assert.equal(getRegistrationAttemptState().newAttemptRequired, true);
  resetRegistrationAttemptStore();
});

test('registration errors map to safe UI keys without exposing backend messages', () => {
  assert.equal(
    memberRegistrationErrorKey(new ApiError('x', { code: 'INVALID_MEMBER_PHOTO_URL' })),
    'memberRegister.errors.photoUrl',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('private phone conflict', { status: 409, code: 'MEMBER_PHONE_CONFLICT' })),
    'memberRegister.errors.phoneConflict',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('private idempotency conflict', { status: 409, code: 'IDEMPOTENCY_CONFLICT' })),
    'memberRegister.errors.idempotencyConflict',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('session invalid', { status: 401, code: 'SESSION_INVALID' })),
    'memberRegister.errors.sessionExpired',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('forbidden', { status: 403, code: 'NOT_AUTHORIZED' })),
    'memberRegister.errors.forbidden',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('network', { code: 'NETWORK_ERROR' })),
    'memberRegister.errors.network',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('counter unavailable', { status: 503, code: 'MEMBER_COUNTER_UNAVAILABLE' })),
    'memberRegister.errors.serviceUnavailable',
  );
  assert.equal(
    memberRegistrationErrorKey(new ApiError('server failure', { status: 500, code: 'INTERNAL_ERROR' })),
    'memberRegister.errors.generic',
  );
});

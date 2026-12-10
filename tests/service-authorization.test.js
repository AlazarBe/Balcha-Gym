import { beforeEach, describe, it } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, value) => store.set(key, String(value)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const {
  archiveMember,
  createMember,
  renewMember,
  restoreMember,
  scanMember,
  getPaymentsForMember,
} = await import('../src/api/client.js');

const OWNER = {
  id: 'auth-owner',
  name: 'Synthetic Owner',
  phone: '0900000001',
  role: 'admin',
  status: 'active',
};
const RECEPTIONIST = {
  id: 'auth-receptionist',
  name: 'Synthetic Receptionist',
  phone: '0900000002',
  role: 'front_desk',
  status: 'active',
};
const DEACTIVATED = {
  id: 'auth-deactivated',
  name: 'Synthetic Deactivated Staff',
  phone: '0900000003',
  role: 'front_desk',
  status: 'deactivated',
};
const BUSINESS_KEYS = [
  'balcha_gym_members',
  'balcha_gym_payments',
  'balcha_gym_attendance',
  'balcha_gym_lockers',
];

function setStaffDb() {
  localStorage.setItem(
    'balcha_staff_db',
    JSON.stringify([OWNER, RECEPTIONIST, DEACTIVATED]),
  );
}

function setSession(staff) {
  if (staff) {
    localStorage.setItem('balcha_auth_user', JSON.stringify({
      id: staff.id,
      token: `balcha-session-${staff.id}-synthetic-token`,
    }));
  } else {
    localStorage.removeItem('balcha_auth_user');
  }
}

function setRawSession(raw) {
  localStorage.setItem('balcha_auth_user', raw);
}

function seedCollections({ members = [], payments = [], attendance = [], lockers = [] } = {}) {
  localStorage.setItem('balcha_gym_members', JSON.stringify(members));
  localStorage.setItem('balcha_gym_payments', JSON.stringify(payments));
  localStorage.setItem('balcha_gym_attendance', JSON.stringify(attendance));
  localStorage.setItem('balcha_gym_lockers', JSON.stringify(lockers));
}

function snapshotBusinessData() {
  return Object.fromEntries(
    BUSINESS_KEYS.map((key) => [key, localStorage.getItem(key)]),
  );
}

function makeMember(id, overrides = {}) {
  return {
    _id: id,
    memberId: `GYM-${id}`,
    fullName: `Synthetic ${id}`,
    phone: `09000000${String(id).slice(-2).padStart(2, '0')}`,
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: '2026-06-20',
    balanceDue: 0,
    balanceVersion: 1,
    isFrozen: false,
    freezeState: null,
    freezeHistory: [],
    isArchived: false,
    archiveHistory: [],
    ...overrides,
  };
}

function registrationData(phone = '0912345701', overrides = {}) {
  return {
    fullName: 'Synthetic Authorized Registration',
    phone,
    plan: 'monthly',
    joinDate: '2026-06-15',
    amount: 800,
    method: 'cash',
    ...overrides,
  };
}

function invalidSessions() {
  return [
    ['missing', () => setSession(null)],
    ['malformed', () => setRawSession('{invalid-json')],
    ['unknown', () => setRawSession(JSON.stringify({ id: 'unknown-staff' }))],
    ['deactivated', () => setSession(DEACTIVATED)],
  ];
}

describe('Authoritative stored-session authorization for member services', () => {
  beforeEach(() => {
    store.clear();
    setStaffDb();
    seedCollections();
  });

  it('rejects unauthenticated and invalid-session check-ins without attendance writes', async (t) => {
    const member = makeMember('scan-invalid', { expiryDate: '2099-01-01' });
    seedCollections({ members: [member] });

    for (const [label, applySession] of invalidSessions()) {
      await t.test(label, async () => {
        applySession();
        const before = snapshotBusinessData();
        await assert.rejects(
          scanMember(member.memberId, { forceAllow: true, actor: OWNER }),
          /authentication required/i,
        );
        assert.deepEqual(snapshotBusinessData(), before);
      });
    }

    for (const forgedActor of [OWNER, RECEPTIONIST]) {
      setSession(null);
      const before = snapshotBusinessData();
      await assert.rejects(
        scanMember(member.memberId, { actor: forgedActor }),
        /authentication required/i,
      );
      assert.deepEqual(snapshotBusinessData(), before);
    }
  });

  it('attributes successful check-ins to the stored Owner or Receptionist, not the supplied actor', async (t) => {
    t.mock.timers.enable({
      apis: ['Date'],
      now: new Date(2026, 5, 15, 6, 0),
    });
    const ownerMember = makeMember('scan-owner', { expiryDate: '2099-01-01' });
    const receptionistMember = makeMember('scan-receptionist', {
      expiryDate: '2099-01-01',
      phone: '0900000004',
    });
    seedCollections({ members: [ownerMember, receptionistMember] });

    setSession(OWNER);
    const ownerScan = await scanMember(ownerMember.memberId, {
      forceAllow: true,
      actor: RECEPTIONIST,
    });
    assert.equal(ownerScan.blocked, false);
    assert.deepEqual(ownerScan.attendance.checkedInBy, {
      id: OWNER.id,
      name: OWNER.name,
      role: OWNER.role,
    });

    setSession(RECEPTIONIST);
    const receptionistScan = await scanMember(receptionistMember.memberId, {
      actor: OWNER,
    });
    assert.equal(receptionistScan.blocked, false);
    assert.deepEqual(receptionistScan.attendance.checkedInBy, {
      id: RECEPTIONIST.id,
      name: RECEPTIONIST.name,
      role: RECEPTIONIST.role,
    });
    assert.equal(
      JSON.parse(localStorage.getItem('balcha_gym_attendance')).length,
      2,
    );
  });

  it('rejects registration for invalid sessions and preserves member/payment storage', async () => {
    for (const [label, applySession] of invalidSessions()) {
      await tTestAuthorizationFailure(label, applySession, async (actor) => {
        await createMember(registrationData('0912345702', { actor }));
      });
    }
    for (const forgedActor of [OWNER, RECEPTIONIST]) {
      await tTestAuthorizationFailure(
        'forged actor',
        () => setSession(null),
        async () => createMember(registrationData('0912345703', { actor: forgedActor })),
      );
    }
  });

  it('keeps Owner and Receptionist registration, record linking, and duplicate prevention intact', async () => {
    for (const [index, staff] of [OWNER, RECEPTIONIST].entries()) {
      setSession(staff);
      const beforeMembers = JSON.parse(localStorage.getItem('balcha_gym_members'));
      const beforePayments = JSON.parse(localStorage.getItem('balcha_gym_payments'));
      const created = await createMember(registrationData(
        `091234571${index}`,
        { actor: staff === OWNER ? RECEPTIONIST : OWNER },
      ));
      const members = JSON.parse(localStorage.getItem('balcha_gym_members'));
      const payments = JSON.parse(localStorage.getItem('balcha_gym_payments'));
      assert.equal(members.length, beforeMembers.length + 1);
      assert.equal(payments.length, beforePayments.length + 1);
      assert.equal(payments[0].member, created._id);
      assert.equal(payments[0].amount, 800);

      const beforeDuplicate = snapshotBusinessData();
      await assert.rejects(
        createMember(registrationData(`091234571${index}`, { actor: OWNER })),
        /already registered/i,
      );
      assert.deepEqual(snapshotBusinessData(), beforeDuplicate);
    }
  });

  it('rejects renewal for invalid sessions without changing member or payment history', async () => {
    const member = makeMember('renew-invalid');
    const payment = {
      _id: 'payment-renew-invalid',
      member: member._id,
      amount: 800,
      coversUntil: member.expiryDate,
      balanceDue: 0,
    };
    seedCollections({ members: [member], payments: [payment] });

    for (const [label, applySession] of invalidSessions()) {
      await tTestAuthorizationFailure(label, applySession, async (actor) => {
        await renewMember(member._id, {
          plan: 'monthly',
          amount: 800,
          method: 'cash',
          actor,
        });
      });
    }
    for (const forgedActor of [OWNER, RECEPTIONIST]) {
      await tTestAuthorizationFailure(
        'forged actor',
        () => setSession(null),
        async () => renewMember(member._id, {
          plan: 'monthly',
          amount: 800,
          method: 'cash',
          actor: forgedActor,
        }),
      );
    }
  });

  it('keeps Owner and Receptionist renewal expiry and payment behavior intact', async (t) => {
    t.mock.timers.enable({
      apis: ['Date'],
      now: new Date(2026, 5, 15, 6, 0),
    });
    const ownerMember = makeMember('renew-owner');
    const receptionistMember = makeMember('renew-receptionist', {
      phone: '0900000005',
    });
    seedCollections({ members: [ownerMember, receptionistMember] });

    for (const [staff, member] of [
      [OWNER, ownerMember],
      [RECEPTIONIST, receptionistMember],
    ]) {
      setSession(staff);
      const result = await renewMember(member._id, {
        plan: 'monthly',
        amount: 800,
        method: 'cash',
        actor: staff === OWNER ? RECEPTIONIST : OWNER,
      });
      assert.equal(result.member.expiryDate, '2026-07-20');
      assert.equal(result.payment.member, member._id);
      assert.equal(result.payment.amount, 800);
      assert.equal(
        JSON.parse(localStorage.getItem('balcha_gym_members'))
          .find(({ _id }) => _id === member._id).expiryDate,
        '2026-07-20',
      );
    }
    assert.equal(JSON.parse(localStorage.getItem('balcha_gym_payments')).length, 2);
  });

  it('rejects archive for invalid sessions without touching member, payment, or locker records', async () => {
    const member = makeMember('archive-invalid');
    seedCollections({
      members: [member],
      payments: [{ _id: 'payment-archive-invalid', member: member._id, amount: 800 }],
      lockers: [{ id: 'locker-archive-invalid', number: 1, slots: [member._id, null] }],
    });

    for (const [label, applySession] of invalidSessions()) {
      await tTestAuthorizationFailure(label, applySession, async (actor) => {
        await archiveMember(member._id, {
          reason: 'Synthetic rejection case',
          actor,
        });
      });
    }
    for (const forgedActor of [OWNER, RECEPTIONIST]) {
      await tTestAuthorizationFailure(
        'forged actor',
        () => setSession(null),
        async () => archiveMember(member._id, {
          reason: 'Synthetic rejection case',
          actor: forgedActor,
        }),
      );
    }

    setSession(RECEPTIONIST);
    const beforeReceptionistArchive = snapshotBusinessData();
    await assert.rejects(
      archiveMember(member._id, { reason: 'Receptionist attempt', actor: OWNER }),
      /owner authorization required/i,
    );
    assert.deepEqual(snapshotBusinessData(), beforeReceptionistArchive);
  });

  it('allows stored Owner archive/restore and preserves financial and locker behavior', async () => {
    const member = makeMember('archive-owner');
    const payment = {
      _id: 'payment-archive-owner',
      member: member._id,
      amount: 500,
      balanceDue: 300,
    };
    const locker = {
      id: 'locker-archive-owner',
      number: 1,
      slots: [member._id, null],
    };
    seedCollections({
      members: [member],
      payments: [payment],
      lockers: [locker],
      attendance: [{ _id: 'attendance-archive-owner', member: member._id }],
    });
    setSession(OWNER);

    const archived = await archiveMember(member._id, {
      reason: 'Synthetic owner archive',
      date: '2026-06-15',
      actor: RECEPTIONIST,
    });
    assert.equal(archived.member.isArchived, true);
    assert.deepEqual(archived.member.archivedBy, {
      id: OWNER.id,
      name: OWNER.name,
      role: OWNER.role,
    });
    assert.deepEqual(
      JSON.parse(localStorage.getItem('balcha_gym_lockers'))[0].slots,
      [null, null],
    );
    assert.deepEqual(
      JSON.parse(localStorage.getItem('balcha_gym_payments')),
      [payment],
    );

    const restored = await restoreMember(member._id, {
      reason: 'Synthetic owner restore',
      date: '2026-06-16',
      actor: RECEPTIONIST,
    });
    assert.equal(restored.isArchived, false);
    assert.equal(restored.expiryDate, member.expiryDate);
    assert.deepEqual(
      JSON.parse(localStorage.getItem('balcha_gym_payments')),
      [payment],
    );
    assert.deepEqual(
      JSON.parse(localStorage.getItem('balcha_gym_lockers'))[0].slots,
      [null, null],
    );
  });

  it('requires a stored Owner session to restore an archived member', async () => {
    const member = makeMember('restore-invalid', { isArchived: true });
    seedCollections({
      members: [member],
      payments: [{ _id: 'payment-restore-invalid', member: member._id, amount: 800 }],
    });

    for (const [label, applySession] of invalidSessions()) {
      await tTestAuthorizationFailure(label, applySession, async (actor) => {
        await restoreMember(member._id, {
          reason: 'Synthetic rejection case',
          actor,
        });
      });
    }

    setSession(RECEPTIONIST);
    const before = snapshotBusinessData();
    await assert.rejects(
      restoreMember(member._id, { reason: 'Receptionist attempt', actor: OWNER }),
      /owner authorization required/i,
    );
    assert.deepEqual(snapshotBusinessData(), before);
  });

  it('requires an active stored staff session to read member payment history', async () => {
    const member = makeMember('payment-history');
    const payment = { _id: 'payment-history-1', member: member._id, amount: 800 };
    seedCollections({ members: [member], payments: [payment] });

    for (const [label, applySession] of invalidSessions()) {
      await applySession();
      await assert.rejects(
        getPaymentsForMember(member._id, OWNER),
        /authentication required/i,
        label,
      );
    }

    setSession(OWNER);
    assert.deepEqual(await getPaymentsForMember(member._id, RECEPTIONIST), [payment]);

    setSession(RECEPTIONIST);
    assert.deepEqual(await getPaymentsForMember(member._id, OWNER), [payment]);
  });
});

async function tTestAuthorizationFailure(label, applySession, operation) {
  await applySession();
  const before = snapshotBusinessData();
  await assert.rejects(operation(OWNER), /authentication required/i, label);
  assert.deepEqual(snapshotBusinessData(), before, label);
}

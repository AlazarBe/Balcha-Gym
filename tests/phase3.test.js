import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, val) => store.set(key, String(val)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const { DEFAULT_STAFF } = await import('../src/mock/data.js');
const { toPublicStaffRecord, toPublicStaffUser } = await import('../src/utils/staffPublicView.js');
const apiClient = await import('../src/api/client.js');
const {
  getStaffList,
  getAuthenticatedActor,
  validateSessionUser,
  authenticateStaff,
  logoutStaff,
  addStaffMember,
  toggleStaffMemberStatus,
  updateStaffMemberRole,
  deleteStaffMember,
  getMembers,
  getFinancialSummary,
  getAllPayments,
  getPendingSmsMembers,
  autoDispatchSmsReminders,
  sendSmsNotification,
  getSmsLogs,
} = apiClient;
const { exportMembersToCsv, exportPaymentsToCsv } = await import('../src/utils/exportCsv.js');

const OWNER = { id: 'staff-1', name: 'Balcha (Owner)', role: 'admin', status: 'active' };
const RECEPTIONIST = { id: 'staff-2', name: 'Selam Tesfaye', role: 'front_desk', status: 'active' };
const SPOOFED_RECEPTIONIST = { id: 'staff-2', name: 'Selam Tesfaye', role: 'admin', status: 'active' };
const DEACTIVATED_ACTOR = { id: 'staff-9', name: 'Fired Worker', role: 'admin', status: 'deactivated' };

function assertStaffResponseIsSanitized(response) {
  const serialized = JSON.stringify(response).toLowerCase();
  assert.equal(serialized.includes('"password"'), false);
  assert.equal(serialized.includes('"token"'), false);
  assert.equal(serialized.includes('"passwordhash"'), false);
  assert.equal('sessionUser' in response, false);
}

describe('Phase 3 — Authentication & Permissions Integrity', () => {
  beforeEach(() => {
    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
  });

  it('1. P3-01: Requires exact normalized phone or exact unique name and rejects partial/ambiguous/wrong credentials', () => {
    const storedOwner = DEFAULT_STAFF.find(({ id }) => id === OWNER.id);
    assert.throws(
      () => authenticateStaff(storedOwner.phone, 'attacker-chosen', [
        { ...storedOwner, password: 'attacker-chosen' },
      ]),
      /invalid/i,
    );
    assert.equal(globalThis.localStorage.getItem('balcha_auth_user'), null);

    // Exact canonical phone succeeds
    const ownerSession = authenticateStaff('0911000000', 'admin');
    assert.equal(ownerSession.id, 'staff-1');
    assert.equal(ownerSession.role, 'admin');

    // Normalized Ethiopian phone formats succeed
    const normalizedPlus = authenticateStaff('+251911112233', 'desk');
    assert.equal(normalizedPlus.id, 'staff-2');
    assert.equal(normalizedPlus.role, 'front_desk');

    const normalizedDashes = authenticateStaff('0911-112-233', 'desk');
    assert.equal(normalizedDashes.id, 'staff-2');

    // Exact unique name (case-insensitive) succeeds
    const exactName = authenticateStaff('  selam tesfaye  ', 'desk');
    assert.equal(exactName.id, 'staff-2');

    // Substring / partial name matches must be rejected
    assert.throws(() => authenticateStaff('Balcha', 'admin'), /invalid/i);
    assert.throws(() => authenticateStaff('Owner', 'admin'), /invalid/i);
    assert.throws(() => authenticateStaff('Selam', 'desk'), /invalid/i);
    assert.throws(() => authenticateStaff('a', 'admin'), /invalid/i);

    // Partial / similar phones must be rejected
    assert.throws(() => authenticateStaff('091100000', 'admin'), /invalid/i);
    assert.throws(() => authenticateStaff('0911000001', 'admin'), /invalid/i);
    assert.throws(() => authenticateStaff('0911', 'admin'), /invalid/i);

    // Incomplete or wrong passwords must be rejected
    assert.throws(() => authenticateStaff('', 'admin'), /invalid/i);
    assert.throws(() => authenticateStaff('0911000000', ''), /invalid/i);
    assert.throws(() => authenticateStaff('0911000000', 'desk'), /invalid/i);
    assert.throws(() => authenticateStaff('0911112233', 'admin'), /invalid/i);

    // Ambiguous name cannot use one account password to log into another
    const staffDb = structuredClone(DEFAULT_STAFF);
    staffDb.push({
      id: 'staff-dup',
      name: 'Dawit Mekonnen',
      phone: '0944556677',
      password: 'other-password',
      role: 'front_desk',
      status: 'active',
    });
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(staffDb));
    assert.throws(() => authenticateStaff('Dawit Mekonnen', 'desk'), /ambiguous/i);

    // Deactivated account must be rejected even with exact valid credentials
    const deactivatedDb = staffDb.map((s) => (s.id === 'staff-2' ? { ...s, status: 'deactivated' } : s));
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(deactivatedDb));
    assert.throws(() => authenticateStaff('0911112233', 'desk'), /revoked|deactivated/i);
  });

  it('P3-STAFF-READ: Keeps credential records private and restricts sanitized staff reads to the stored Owner', () => {
    assert.equal(Object.hasOwn(apiClient, 'getStaffDb'), false);
    assert.throws(() => getStaffList(OWNER), /authentication required/i);

    const secretFields = {
      ...DEFAULT_STAFF[0],
      passwordHash: 'secret-hash',
      token: 'secret-token',
      sessionToken: 'secret-session-token',
    };
    assert.deepEqual(toPublicStaffRecord(secretFields), {
      id: secretFields.id,
      name: secretFields.name,
      phone: secretFields.phone,
      role: secretFields.role,
      status: secretFields.status,
      createdAt: secretFields.createdAt,
    });
    assert.deepEqual(toPublicStaffUser(secretFields), {
      id: secretFields.id,
      name: secretFields.name,
      phone: secretFields.phone,
      role: secretFields.role,
      status: secretFields.status,
    });

    authenticateStaff('0911112233', 'desk');
    assert.throws(() => getStaffList(OWNER), /owner authorization required/i);
    logoutStaff();

    globalThis.localStorage.setItem('balcha_auth_user', '{malformed');
    assert.throws(() => getStaffList(OWNER), /authentication required/i);
    assert.equal(validateSessionUser(), null);

    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify({
      id: 'unknown-staff',
      token: 'balcha-session-unknown-staff-token',
      role: 'admin',
    }));
    assert.throws(() => getStaffList(OWNER), /authentication required/i);

    const deactivatedList = DEFAULT_STAFF.map((staff) =>
      staff.id === OWNER.id ? { ...staff, status: 'deactivated' } : staff
    );
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(deactivatedList));
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify({
      id: OWNER.id,
      token: 'balcha-session-staff-1-stale',
      role: 'admin',
    }));
    assert.throws(() => getStaffList(OWNER), /authentication required/i);

    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    authenticateStaff('0911000000', 'admin');
    const safeStaff = getStaffList({ id: 'forged', role: 'front_desk' });
    assert.equal(safeStaff.length, DEFAULT_STAFF.length);
    for (const staff of safeStaff) {
      assert.deepEqual(Object.keys(staff).sort(), ['createdAt', 'id', 'name', 'phone', 'role', 'status'].sort());
      assert.equal('password' in staff, false);
      assert.equal('token' in staff, false);
    }
  });

  it('2. P3-02: Validates sessions against authoritative staff DB, rejects tampered/deactivated sessions, and clears on logout', () => {
    // Missing or malformed session
    assert.equal(validateSessionUser(), null);
    globalThis.localStorage.setItem('balcha_auth_user', '{invalid-json');
    assert.equal(validateSessionUser(), null);
    assert.equal(globalThis.localStorage.getItem('balcha_auth_user'), null);

    // Unknown staff ID rejected
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify({ id: 'staff-999', role: 'admin' }));
    assert.equal(validateSessionUser(), null);

    // An ID-only session is not an authenticated session.
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify({ id: 'staff-1', role: 'admin' }));
    assert.equal(validateSessionUser(), null);
    assert.equal(globalThis.localStorage.getItem('balcha_auth_user'), null);

    // Caller-supplied role is overridden by the authoritative staff DB role.
    const receptionistSession = authenticateStaff('0911112233', 'desk');
    globalThis.localStorage.setItem(
      'balcha_auth_user',
      JSON.stringify({ ...receptionistSession, role: 'admin' })
    );
    const validatedReceptionist = validateSessionUser();
    assert.equal(validatedReceptionist.role, 'front_desk');
    assert.equal(getAuthenticatedActor().role, 'front_desk');

    // Valid login + logout clears session
    authenticateStaff('0911000000', 'admin');
    assert.equal(validateSessionUser()?.id, 'staff-1');
    logoutStaff();
    assert.equal(globalThis.localStorage.getItem('balcha_auth_user'), null);
    assert.equal(validateSessionUser(), null);

    // Existing Receptionist session is invalidated when its account is deactivated by an Owner.
    const staleReceptionistSession = authenticateStaff('0911112233', 'desk');
    assert.equal(validateSessionUser()?.id, 'staff-2');
    authenticateStaff('0911000000', 'admin');
    toggleStaffMemberStatus('staff-2');
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify(staleReceptionistSession));
    assert.equal(validateSessionUser(), null);
    assert.equal(getAuthenticatedActor(), null);
  });

  it('3. P3-03: Protects the last active Owner from deactivation, deletion, and role demotion', () => {
    authenticateStaff('0911000000', 'admin');
    // Cannot deactivate, delete, or demote when only one active Owner remains
    assert.throws(
      () => toggleStaffMemberStatus('staff-1', OWNER),
      /last active owner/i
    );
    assert.throws(
      () => deleteStaffMember('staff-1', OWNER),
      /last active owner/i
    );
    assert.throws(
      () => updateStaffMemberRole('staff-1', 'front_desk', OWNER),
      /last active owner/i
    );

    // Add a second active Owner -> now Owner management actions on one Owner are allowed
    const { staff: secondOwner } = addStaffMember(
      { name: 'Second Owner', phone: '+251933445566', password: 'owner2', role: 'admin' },
      OWNER
    );
    assert.equal(secondOwner.phone, '0933445566');
    assert.equal(secondOwner.role, 'admin');

    // Cannot add duplicate normalized phone
    assert.throws(
      () => addStaffMember({ name: 'Dup Phone', phone: '0933445566', password: 'pw', role: 'front_desk' }, OWNER),
      /already exists/i
    );

    // Allowed: demote second Owner while staff-1 remains active Owner
    const demoted = updateStaffMemberRole(secondOwner.id, 'front_desk', OWNER);
    assert.equal(demoted.staff.role, 'front_desk');
    // Now staff-1 is last active Owner again -> protected
    assert.throws(() => updateStaffMemberRole('staff-1', 'front_desk', OWNER), /last active owner/i);

    // Promote secondOwner back -> allowed to deactivate or delete staff-1 now
    updateStaffMemberRole(secondOwner.id, 'admin', OWNER);
    const deactivatedOwner = toggleStaffMemberStatus('staff-1', OWNER);
    assert.equal(deactivatedOwner.staff.status, 'deactivated');

    // secondOwner is now the sole active Owner -> protected from deactivation, demotion, or deletion
    authenticateStaff(secondOwner.phone, 'owner2');
    assert.throws(
      () => toggleStaffMemberStatus(secondOwner.id, secondOwner),
      /last active owner/i
    );
    assert.throws(
      () => updateStaffMemberRole(secondOwner.id, 'front_desk', secondOwner),
      /last active owner/i
    );
    assert.throws(
      () => deleteStaffMember(secondOwner.id, secondOwner),
      /last active owner/i
    );

    // Deleting the already-deactivated former Owner succeeds because active secondOwner remains
    const deletedRes = deleteStaffMember('staff-1', secondOwner);
    assert.ok(!deletedRes.staffList.some((s) => s.id === 'staff-1'));
  });

  it('4. Staff management service layer enforces Owner authorization and defeats role spoofing', () => {
    const unauthorizedMutations = [
      () => addStaffMember({ name: 'Rogue', phone: '0955667788', password: 'pw', role: 'admin' }, OWNER),
      () => toggleStaffMemberStatus('staff-3', OWNER),
      () => updateStaffMemberRole('staff-3', 'admin', OWNER),
      () => deleteStaffMember('staff-3', OWNER),
    ];
    for (const mutate of unauthorizedMutations) {
      assert.throws(mutate, /authentication required/i);
    }

    authenticateStaff('0911112233', 'desk');
    const staffBefore = globalThis.localStorage.getItem('balcha_staff_db');
    for (const badActor of [OWNER, SPOOFED_RECEPTIONIST, DEACTIVATED_ACTOR]) {
      assert.throws(
        () => addStaffMember({ name: 'Rogue', phone: '0955667788', password: 'pw', role: 'admin' }, badActor),
        /owner authorization required/i
      );
      assert.throws(() => toggleStaffMemberStatus('staff-3', badActor), /owner authorization required/i);
      assert.throws(() => updateStaffMemberRole('staff-3', 'admin', badActor), /owner authorization required/i);
      assert.throws(() => deleteStaffMember('staff-3', badActor), /owner authorization required/i);
    }
    assert.equal(globalThis.localStorage.getItem('balcha_staff_db'), staffBefore);

    // A validated Owner session can manage front-desk accounts despite forged actor arguments.
    authenticateStaff('0911000000', 'admin');
    const createdResponse = addStaffMember(
      { name: 'Marta Girma', phone: '0955667788', password: 'desk2', role: 'front_desk' },
      OWNER
    );
    assertStaffResponseIsSanitized(createdResponse);
    const { staff: created } = createdResponse;
    const toggled = toggleStaffMemberStatus(created.id, OWNER);
    assertStaffResponseIsSanitized(toggled);
    assert.equal(toggled.staff.status, 'deactivated');
    const reactivated = toggleStaffMemberStatus(created.id, OWNER);
    assertStaffResponseIsSanitized(reactivated);
    assert.equal(reactivated.staff.status, 'active');
    const promoted = updateStaffMemberRole(created.id, 'admin', OWNER);
    assertStaffResponseIsSanitized(promoted);
    assert.equal(promoted.staff.role, 'admin');
    const removed = deleteStaffMember(created.id, OWNER);
    assertStaffResponseIsSanitized(removed);
    assert.ok(!removed.staffList.some((s) => s.id === created.id));
  });

  it('5. Member & payment CSV exports require verified Owner and reject Receptionist, spoofed, or unauthenticated callers', async () => {
    authenticateStaff('0911000000', 'admin');
    const members = await getMembers();
    assert.ok(members.length > 0);

    globalThis.localStorage.removeItem('balcha_auth_user');
    await assert.rejects(getMembers(), /authentication required/i);
    await assert.rejects(getFinancialSummary(), /authentication required/i);
    await assert.rejects(getAllPayments(), /authentication required/i);
    assert.throws(() => exportMembersToCsv(members, 'all'), /authentication required/i);

    // Receptionist cannot retrieve financial reports or export even while supplying a forged Owner.
    authenticateStaff('0911112233', 'desk');
    await assert.rejects(getFinancialSummary(), /owner authorization required/i);
    await assert.rejects(getAllPayments(), /owner authorization required/i);
    assert.throws(() => exportMembersToCsv(members, 'all', OWNER), /owner authorization required/i);
    assert.throws(() => exportPaymentsToCsv([], OWNER), /owner authorization required/i);

    // Authenticated Owner export succeeds and preserves filtered rows & CSV content
    authenticateStaff('0911000000', 'admin');
    const payments = await getAllPayments();
    assert.ok(payments.length > 0);
    assert.ok((await getFinancialSummary()).totalTransactions > 0);
    const activeMembers = await getMembers({ status: 'active' });
    const exported = exportMembersToCsv(activeMembers, 'active');
    assert.ok(exported.fileName.startsWith('BalchaGym_Members_active_'));
    assert.equal(exported.rowCount, activeMembers.length);
    assert.ok(exported.csvContent.includes('"Member ID","Full Name","Phone"'));

    const exportedPayments = exportPaymentsToCsv(payments, OWNER);
    assert.equal(exportedPayments.rowCount, payments.length);
  });

  it('6. Bulk SMS dispatch is Owner-only while single-member SMS stays permitted for active Receptionist and Owner', async () => {
    authenticateStaff('0911000000', 'admin');
    const pending = await getPendingSmsMembers();
    assert.ok(pending.length > 0);

    // Caller-supplied actor fields cannot replace the stored session.
    globalThis.localStorage.removeItem('balcha_auth_user');
    await assert.rejects(autoDispatchSmsReminders('en'), /authentication required/i);
    await assert.rejects(autoDispatchSmsReminders('en', RECEPTIONIST), /authentication required/i);
    await assert.rejects(autoDispatchSmsReminders({ lang: 'am', actor: SPOOFED_RECEPTIONIST }), /authentication required/i);
    await assert.rejects(autoDispatchSmsReminders('en', DEACTIVATED_ACTOR), /authentication required/i);
    authenticateStaff('0911000000', 'admin');
    assert.equal((await getSmsLogs()).length, 0);

    // Single-member SMS still fails without an active stored session.
    globalThis.localStorage.removeItem('balcha_auth_user');
    await assert.rejects(sendSmsNotification('m1', 'Hello'), /authentication required/i);
    await assert.rejects(sendSmsNotification('m1', 'Hello', DEACTIVATED_ACTOR), /authentication required/i);
    authenticateStaff('0911112233', 'desk');
    await assert.rejects(
      autoDispatchSmsReminders({ lang: 'en', actor: OWNER }),
      /owner authorization required/i
    );
    const deskSingleLog = await sendSmsNotification('m2', 'Reminder from front desk', OWNER);
    assert.equal(deskSingleLog.type, 'Desk Portal Dispatch');

    // Authenticated Owner bulk dispatch succeeds for remaining pending members
    authenticateStaff('0911000000', 'admin');
    const bulkResult = await autoDispatchSmsReminders('en', RECEPTIONIST);
    assert.ok(bulkResult.sentCount > 0);
    assert.ok(bulkResult.newLogs.every((l) => l.type === 'Automated Expiry Dispatch'));
  });
});

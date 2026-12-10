import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, val) => store.set(key, String(val)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const { DEFAULT_STAFF } = await import('../src/mock/data.js');
const { authenticateStaff } = await import('../src/api/client.js');
const {
  escapeCsvCell,
  exportAttendanceToCsv,
  exportMembersToCsv,
  exportPaymentsToCsv,
} = await import('../src/utils/exportCsv.js');

const OWNER = { id: 'staff-1', name: 'Balcha (Owner)', role: 'admin', status: 'active' };
const RECEPTIONIST = { id: 'staff-2', name: 'Selam Tesfaye', role: 'front_desk', status: 'active' };

describe('Phase 6 — Cleanup, Security & Performance', () => {
  beforeEach(() => {
    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
  });

  it('1. P6-01: CSV escaping preserves ordinary values and escapes formula injection', () => {
    assert.equal(escapeCsvCell('Abel Tesfaye'), '"Abel Tesfaye"');
    assert.equal(escapeCsvCell('0911111111'), '"0911111111"');
    assert.equal(escapeCsvCell(800), '"800"');
    assert.equal(escapeCsvCell(-125), '"-125"');
    assert.equal(escapeCsvCell('-125'), '"-125"');

    assert.equal(escapeCsvCell('=SUM(A1:A2)'), '"\'=SUM(A1:A2)"');
    assert.equal(escapeCsvCell('+SUM(A1:A2)'), '"\'+SUM(A1:A2)"');
    assert.equal(escapeCsvCell('@SUM(A1:A2)'), '"\'@SUM(A1:A2)"');
    assert.equal(escapeCsvCell('  =HYPERLINK("x")'), '"\'  =HYPERLINK(""x"")"');
    assert.equal(escapeCsvCell('\t+cmd'), '"\'\t+cmd"');
    assert.equal(escapeCsvCell('\u0000-10'), '"\'\u0000-10"');
    assert.equal(escapeCsvCell('\u00a0=SUM(A1)'), '"\'\u00a0=SUM(A1)"');
    assert.equal(escapeCsvCell('\ufeff@cmd'), '"\'\ufeff@cmd"');
    assert.equal(escapeCsvCell('\u0085+cmd'), '"\'\u0085+cmd"');
    assert.equal(escapeCsvCell('\u009f-10'), '"\'\u009f-10"');
    assert.equal(escapeCsvCell('\u2003-125'), '"\'\u2003-125"');
  });

  it('2. P6-02: CSV escaping handles commas, quotes, and line breaks', () => {
    assert.equal(escapeCsvCell('Girma, Abel'), '"Girma, Abel"');
    assert.equal(escapeCsvCell('The "Manager"'), '"The ""Manager"""');
    assert.equal(escapeCsvCell('Line one\nLine two'), '"Line one\nLine two"');
  });

  it('3. P6-03: Member and payment exports remain Owner-only and store data unchanged', () => {
    const members = [{
      memberId: 'GYM-TEST',
      fullName: '=SUM(A1)',
      phone: '0911111111',
      plan: 'monthly',
      joinDate: '2026-01-10',
      expiryDate: '2026-12-10',
      daysLeft: 2,
      status: 'active',
      emergencyContact: 'A, "B"',
    }];
    const payments = [{ _id: 'p1', amount: 800 }];

    assert.throws(() => exportMembersToCsv(members, 'All', OWNER), /authentication required/i);
    assert.throws(() => exportPaymentsToCsv(payments, OWNER), /authentication required/i);

    authenticateStaff('0911112233', 'desk');
    const staffBefore = globalThis.localStorage.getItem('balcha_staff_db');
    assert.throws(
      () => exportMembersToCsv(members, 'All', OWNER),
      /owner authorization required/i
    );
    assert.throws(
      () => exportPaymentsToCsv(payments, OWNER),
      /owner authorization required/i
    );
    assert.equal(globalThis.localStorage.getItem('balcha_staff_db'), staffBefore);

    authenticateStaff('0911000000', 'admin');
    const memberExport = exportMembersToCsv(members, 'All', OWNER);
    assert.match(memberExport.csvContent, /'=SUM\(A1\)/);
    assert.equal(members[0].fullName, '=SUM(A1)');

    const paymentExport = exportPaymentsToCsv([{
      _id: 'p-test',
      memberIdLabel: 'GYM-TEST',
      memberName: '@cmd',
      amount: -50,
      method: 'cash',
      coversUntil: null,
      isPartial: false,
      balanceDue: -50,
      createdAt: null,
    }], OWNER);
    assert.match(paymentExport.csvContent, /'@cmd/);
    assert.match(paymentExport.csvContent, /"-50"/);
  });

  it('V-P6-07: Attendance CSV export requires an active stored staff session', () => {
    const records = [{
      date: '2026-06-15',
      memberIdLabel: 'GYM-SENSITIVE',
      memberName: 'Synthetic Attendance',
      plan: 'monthly',
      checkIn: '2026-06-15T04:00:00.000Z',
      checkOut: null,
    }];

    globalThis.localStorage.removeItem('balcha_auth_user');
    assert.throws(
      () => exportAttendanceToCsv(records, '2026-06-15', OWNER),
      /authentication required/i,
    );

    globalThis.localStorage.setItem('balcha_auth_user', '{malformed');
    assert.throws(
      () => exportAttendanceToCsv(records, '2026-06-15', OWNER),
      /authentication required/i,
    );

    globalThis.localStorage.setItem(
      'balcha_auth_user',
      JSON.stringify({ id: 'staff-999', token: 'balcha-session-staff-999-test' }),
    );
    assert.throws(
      () => exportAttendanceToCsv(records, '2026-06-15', OWNER),
      /authentication required/i,
    );

    const staff = JSON.parse(globalThis.localStorage.getItem('balcha_staff_db'));
    staff.find((member) => member.id === RECEPTIONIST.id).status = 'deactivated';
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(staff));
    globalThis.localStorage.setItem(
      'balcha_auth_user',
      JSON.stringify({
        id: RECEPTIONIST.id,
        token: `balcha-session-${RECEPTIONIST.id}-test-token`,
      }),
    );
    assert.throws(
      () => exportAttendanceToCsv(records, '2026-06-15', OWNER),
      /authentication required/i,
    );

    globalThis.localStorage.setItem(
      'balcha_staff_db',
      JSON.stringify(structuredClone(DEFAULT_STAFF)),
    );
    authenticateStaff('0911000000', 'admin');
    assert.doesNotThrow(
      () => exportAttendanceToCsv(records, '2026-06-15', RECEPTIONIST),
    );

    authenticateStaff('0911112233', 'desk');
    assert.doesNotThrow(
      () => exportAttendanceToCsv(records, '2026-06-15', OWNER),
    );
  });

  it('4. P6-04: Main routes use lazy loading and the existing Suspense fallback', () => {
    const appSource = fs.readFileSync(new URL('../src/App.jsx', import.meta.url), 'utf8');
    assert.match(appSource, /lazy\(\s*\(\)\s*=>\s*import\('\.\/pages\/Dashboard'\)/);
    assert.match(appSource, /lazy\(\s*\(\)\s*=>\s*import\('\.\/pages\/MemberProfile'\)/);
    assert.match(appSource, /<Suspense fallback=\{<RouteLoadingFallback \/>\}>/);
    assert.match(appSource, /requiredRole="admin"/);
    assert.match(appSource, /<Navigation key=\{pathname\}/);
    assert.match(appSource, /function AppRoutes\(\)/);
  });

  it('5. P6-05: Locker loads use latest-request sequencing and unmount protection', () => {
    const lockersSource = fs.readFileSync(new URL('../src/pages/Lockers.jsx', import.meta.url), 'utf8');
    assert.match(lockersSource, /loadRequestRef/);
    assert.match(lockersSource, /mountedRef/);
    assert.match(lockersSource, /requestId === loadRequestRef\.current/);
    assert.match(lockersSource, /mountedRef\.current = false/);
  });

  it('6. P6-06: Vite configuration includes clear chunk splitting', () => {
    const viteConfig = fs.readFileSync(new URL('../vite.config.js', import.meta.url), 'utf8');
    assert.match(viteConfig, /manualChunks/);
    assert.match(viteConfig, /scanner/);
    assert.match(viteConfig, /i18n/);
  });
});

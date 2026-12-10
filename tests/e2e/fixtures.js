import { test as base, expect } from '@playwright/test';

const TEST_ORIGIN = 'http://127.0.0.1:4174';

function dateKeyAfterDays(days) {
  const date = new Date();
  date.setDate(date.getDate() + days);
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  return `${year}-${month}-${day}`;
}

export const TEST_STAFF = [
  {
    id: 'e2e-owner',
    name: 'E2E Artificial Owner',
    phone: '0900000001',
    password: 'e2e-only-owner',
    role: 'admin',
    status: 'active',
    createdAt: '2026-01-01',
  },
  {
    id: 'e2e-reception',
    name: 'E2E Artificial Receptionist',
    phone: '0900000002',
    password: 'e2e-only-desk',
    username: 'e2e-desk',
    role: 'front_desk',
    status: 'active',
    createdAt: '2026-01-01',
  },
  {
    id: 'e2e-shared-name-one',
    name: 'E2E Shared Name',
    phone: '0900000003',
    password: 'e2e-only-shared-one',
    role: 'front_desk',
    status: 'active',
    createdAt: '2026-01-01',
  },
  {
    id: 'e2e-shared-name-two',
    name: 'E2E Shared Name',
    phone: '0900000004',
    password: 'e2e-only-shared-two',
    role: 'front_desk',
    status: 'active',
    createdAt: '2026-01-01',
  },
  {
    id: 'e2e-deactivated',
    name: 'E2E Deactivated Staff',
    phone: '0900000005',
    password: 'e2e-only-disabled',
    role: 'front_desk',
    status: 'deactivated',
    createdAt: '2026-01-01',
  },
];

export const TEST_MEMBERS = [
  {
    _id: 'e2e-member-1',
    memberId: 'E2E-0001',
    fullName: 'E2E Artificial Member',
    phone: '0900000011',
    plan: 'monthly',
    joinDate: '2026-01-01',
    expiryDate: dateKeyAfterDays(5),
  },
];

export function installTestIsolation(context, { marker = 'default' } = {}) {
  return context.addInitScript(({ origin, staff, members, markerName }) => {
    if (location.origin !== origin) return;
    if (localStorage.getItem('e2e_fixture_initialized') === 'true') return;

    localStorage.clear();

    localStorage.setItem('balcha_staff_db', JSON.stringify(staff));
    localStorage.setItem('balcha_auth_user', 'null');
    localStorage.setItem('balcha_gym_members', JSON.stringify(members));
    localStorage.setItem('balcha_gym_attendance', '[]');
    localStorage.setItem('balcha_gym_payments', '[]');
    localStorage.setItem('balcha_gym_lockers', JSON.stringify([
      { id: 'e2e-locker-1', number: 1, capacity: 4, slots: [null, null, null, null] },
    ]));
    localStorage.setItem('balcha_gym_sms_logs', '[]');
    localStorage.setItem('balcha_gym_theme', 'dark');
    localStorage.setItem('i18nextLng', 'en');
    localStorage.setItem('balcha_gym_schema_version', '4');
    localStorage.setItem('balcha_gym_migration_v4_summary', JSON.stringify({
      schemaVersion: '4',
      alreadyMigrated: true,
      emptyStore: false,
      backupKey: null,
      migrated: 0,
      unchanged: 0,
      flagged: 0,
      malformedKeys: [],
      byCollection: {},
      flaggedDetails: [],
      migratedAt: '2026-01-01T00:00:00.000Z',
      e2eMarker: markerName,
    }));
    localStorage.setItem('e2e_isolation_marker', markerName);
    localStorage.setItem('e2e_fixture_initialized', 'true');
  }, {
    origin: TEST_ORIGIN,
    staff: TEST_STAFF,
    members: TEST_MEMBERS,
    markerName: marker,
  });
}

export async function blockExternalNavigation(context) {
  await context.route(/^https?:\/\/(?!127\.0\.0\.1:4174(?:\/|$)).*$/, (route) => route.abort());
  await context.route(/^sms:/i, (route) => route.abort());
}

export const test = base.extend({
  context: async ({ browser, contextOptions }, runFixture) => {
    const context = await browser.newContext(contextOptions);
    await installTestIsolation(context);
    await blockExternalNavigation(context);
    await runFixture(context);
    await context.close();
  },
});

export { expect };

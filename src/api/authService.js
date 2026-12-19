import { httpClient } from './httpClient.js';

export function mapBackendRole(role) {
  if (role === 'owner') return 'admin';
  if (role === 'receptionist') return 'front_desk';
  return null;
}

export function toFrontendStaff(staff) {
  if (!staff || typeof staff !== 'object') return null;
  const role = mapBackendRole(staff.role);
  if (!role) return null;
  return {
    id: staff.id,
    name: staff.name,
    phone: staff.phone,
    role,
    status: staff.status,
  };
}

export async function loginStaff(identifier, password) {
  const data = await httpClient.post('/auth/login', {
    identifier,
    password,
  });
  return {
    staff: toFrontendStaff(data?.staff),
    csrfToken: data?.csrfToken || null,
  };
}

export async function restoreSession() {
  const data = await httpClient.get('/auth/session');
  return {
    staff: toFrontendStaff(data?.staff),
    session: data?.session || null,
    csrfToken: data?.csrfToken || null,
  };
}

export async function logoutStaffSession() {
  await httpClient.post('/auth/logout', {}, { requireCsrf: true });
}

export async function logoutAllStaffSessions() {
  await httpClient.post('/auth/logout-all', {}, { requireCsrf: true });
}

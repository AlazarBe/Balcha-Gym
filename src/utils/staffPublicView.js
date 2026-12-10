export function toPublicStaffRecord(staff) {
  const { id, name, phone, role, status, createdAt } = staff;
  return { id, name, phone, role, status, createdAt };
}

export function toPublicStaffUser(user) {
  if (!user) return null;
  const { id, name, phone, role, status } = user;
  return { id, name, phone, role, status };
}

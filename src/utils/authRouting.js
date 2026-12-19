export function canAccessProtectedRoute(user, requiredRole = null) {
  if (!user || (user.status && user.status !== 'active')) return false;
  if (requiredRole && user.role !== requiredRole) return false;
  return true;
}

export function isSessionInvalidError(error) {
  return error?.status === 401 || error?.code === 'SESSION_INVALID';
}

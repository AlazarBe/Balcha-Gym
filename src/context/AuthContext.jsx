// src/context/AuthContext.jsx
import { useState, useEffect } from 'react';
import { AuthContext } from './authContext';
import {
  ensureStaffDbInitialized,
  getStaffList,
  validateSessionUser,
  authenticateStaff,
  logoutStaff,
  addStaffMember,
  toggleStaffMemberStatus,
  updateStaffMemberRole,
  deleteStaffMember,
} from '../api/client.js';
import { subscribeToStorageKeys } from '../utils/storageSync.js';
import { toPublicStaffUser } from '../utils/staffPublicView.js';

export function AuthProvider({ children }) {
  // Load staff database from localStorage (seeding only when absent)
  // Load current logged in user, validated against authoritative staff database
  const [user, setUser] = useState(() => {
    ensureStaffDbInitialized();
    return toPublicStaffUser(validateSessionUser());
  });
  const [staffList, setStaffList] = useState(() => {
    const activeUser = validateSessionUser();
    return activeUser?.role === 'admin' ? getStaffList(activeUser) : [];
  });

  // Subscribe to cross-tab staff DB & auth session updates without writing back loops
  useEffect(() => {
    return subscribeToStorageKeys(['balcha_staff_db', 'balcha_auth_user'], () => {
      const activeUser = validateSessionUser();
      setUser(toPublicStaffUser(activeUser));
      setStaffList(activeUser?.role === 'admin' ? getStaffList(activeUser) : []);
    });
  }, []);

  const authenticatedUser = user ? validateSessionUser() : null;

  function login(phone, password) {
    const sessionUser = authenticateStaff(phone, password);
    setUser(toPublicStaffUser(sessionUser));
    setStaffList(sessionUser.role === 'admin' ? getStaffList() : []);
    return toPublicStaffUser(sessionUser);
  }

  function logout() {
    logoutStaff();
    setUser(null);
    setStaffList([]);
  }

  // Owner action: Add new worker
  function addStaff({ name, phone, password, role = 'front_desk' }) {
    const result = addStaffMember({ name, phone, password, role }, authenticatedUser);
    setStaffList(result.staffList);
    return result.staff;
  }

  // Owner action: Fire / Deactivate or Reactivate worker
  function toggleStaffStatus(staffId) {
    const result = toggleStaffMemberStatus(staffId, authenticatedUser);
    const activeUser = validateSessionUser();
    setUser(toPublicStaffUser(activeUser));
    setStaffList(activeUser?.role === 'admin' ? result.staffList : []);
    return result.staff;
  }

  // Owner action: Change worker role (enforces last active Owner protection)
  function updateStaffRole(staffId, nextRole) {
    const result = updateStaffMemberRole(staffId, nextRole, authenticatedUser);
    const activeUser = validateSessionUser();
    setUser(toPublicStaffUser(activeUser));
    setStaffList(activeUser?.role === 'admin' ? result.staffList : []);
    return result.staff;
  }

  // Owner action: Delete worker permanently
  function deleteStaff(staffId) {
    const result = deleteStaffMember(staffId, authenticatedUser);
    const activeUser = validateSessionUser();
    setUser(toPublicStaffUser(activeUser));
    setStaffList(activeUser?.role === 'admin' ? result.staffList : []);
  }

  return (
    <AuthContext.Provider
      value={{
        user: toPublicStaffUser(authenticatedUser),
        staffList,
        login,
        logout,
        addStaff,
        toggleStaffStatus,
        updateStaffRole,
        deleteStaff,
        isOwner: authenticatedUser?.role === 'admin',
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}
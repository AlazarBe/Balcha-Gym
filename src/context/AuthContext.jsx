import { useEffect, useRef, useState } from 'react';
import { AuthContext } from './authContext';
import {
  getStaffList,
  addStaffMember,
  toggleStaffMemberStatus,
  updateStaffMemberRole,
  deleteStaffMember,
  setLegacyServerAuthenticatedActor,
} from '../api/client.js';
import {
  loginStaff,
  logoutStaffSession,
  logoutAllStaffSessions,
  restoreSession,
} from '../api/authService.js';
import { isSessionInvalidError } from '../utils/authRouting.js';
import {
  clearCsrfToken,
  setCsrfToken,
  subscribeToSessionInvalidation,
} from '../api/httpClient.js';
import {
  createAuthOperationGuard,
  createCrossTabAuthInvalidation,
  shouldClearAuthAfterFailedLogin,
} from '../utils/authLifecycle.js';
import {
  resetRegistrationAttemptStore,
  resetRegistrationAttemptStoreIfUnauthenticated,
} from '../utils/registrationAttemptStore.js';
import { resetRenewalAttemptStore } from '../utils/renewalAttemptStore.js';

let sharedRestorePromise = null;

function staffIdentity(staff) {
  return staff?.id || staff?.phone || staff?.name || null;
}

function hasStaffIdentityChanged(previousStaff, nextStaff) {
  const previousIdentity = staffIdentity(previousStaff);
  const nextIdentity = staffIdentity(nextStaff);
  return Boolean(nextIdentity && previousIdentity !== nextIdentity);
}

function resetRegistrationAttemptForIdentityChange(previousStaff, nextStaff) {
  if (hasStaffIdentityChanged(previousStaff, nextStaff)) resetRegistrationAttemptStore();
}

function resetRenewalAttemptForIdentityChange(previousStaff, nextStaff) {
  if (hasStaffIdentityChanged(previousStaff, nextStaff)) resetRenewalAttemptStore();
}

function resetAttemptsForIdentityChange(previousStaff, nextStaff) {
  resetRegistrationAttemptForIdentityChange(previousStaff, nextStaff);
  resetRenewalAttemptForIdentityChange(previousStaff, nextStaff);
}

export function AuthProvider({ children }) {
  const [user, setUser] = useState(null);
  const [staffList, setStaffList] = useState([]);
  const [initializing, setInitializing] = useState(true);
  const [initializationError, setInitializationError] = useState(null);
  const mountedRef = useRef(false);
  const operationGuardRef = useRef(createAuthOperationGuard());
  const crossTabInvalidationRef = useRef(null);
  const authenticatedUserRef = useRef(null);

  function beginAuthOperation() {
    return operationGuardRef.current.begin();
  }

  function clearAuthenticatedState() {
    resetRegistrationAttemptStore();
    resetRenewalAttemptStore();
    setUser(null);
    setStaffList([]);
    setInitializing(false);
    authenticatedUserRef.current = null;
    setLegacyServerAuthenticatedActor(null);
    clearCsrfToken();
  }


  useEffect(() => {
    mountedRef.current = true;
    let fallbackStorage;
    try {
      fallbackStorage = globalThis.localStorage;
    } catch {
      fallbackStorage = null;
    }
    let fallbackBroadcastChannelConstructor;
    try {
      fallbackBroadcastChannelConstructor = globalThis.BroadcastChannel;
    } catch {
      fallbackBroadcastChannelConstructor = undefined;
    }
    crossTabInvalidationRef.current = createCrossTabAuthInvalidation({
      BroadcastChannelConstructor: fallbackBroadcastChannelConstructor,
      storage: fallbackStorage,
      windowObject: globalThis,
      onInvalidate: () => {
        operationGuardRef.current.invalidate();
        clearAuthenticatedState();
      },
    });

    const unsubscribeSessionInvalidation = subscribeToSessionInvalidation(() => {
      operationGuardRef.current.invalidate();
      clearAuthenticatedState();
      crossTabInvalidationRef.current?.broadcast();
    });

    const restoreOperation = beginAuthOperation();
    if (!sharedRestorePromise) {
      sharedRestorePromise = restoreSession()
        .finally(() => {
          sharedRestorePromise = null;
        });
    }

    sharedRestorePromise
      .then((restored) => {
        if (!mountedRef.current || !operationGuardRef.current.isCurrent(restoreOperation)) return;
        const frontendUser = restored.staff;
        if (!frontendUser) {
          resetRegistrationAttemptStoreIfUnauthenticated(frontendUser);
          resetRenewalAttemptStore();
          setUser(null);
          setStaffList([]);
          setInitializing(false);
          authenticatedUserRef.current = null;
          setLegacyServerAuthenticatedActor(null);
          clearCsrfToken();
          setInitializationError(null);
          return;
        }
        setCsrfToken(restored.csrfToken);
        resetAttemptsForIdentityChange(authenticatedUserRef.current, frontendUser);
        setUser(frontendUser);
        authenticatedUserRef.current = frontendUser;
        setLegacyServerAuthenticatedActor(frontendUser);
        setStaffList(frontendUser?.role === 'admin' ? getStaffList(frontendUser) : []);
        setInitializationError(null);
      })
      .catch((error) => {
        if (!mountedRef.current || !operationGuardRef.current.isCurrent(restoreOperation)) return;
        if (isSessionInvalidError(error)) {
          clearAuthenticatedState();
          setInitializationError(null);
        } else {
          setInitializationError(error);
        }
      })
      .finally(() => {
        if (mountedRef.current && operationGuardRef.current.isCurrent(restoreOperation)) {
          setInitializing(false);
        }
      });

    return () => {
      mountedRef.current = false;
      unsubscribeSessionInvalidation();
      crossTabInvalidationRef.current?.dispose();
      crossTabInvalidationRef.current = null;
    };
  }, []);

  async function login(phone, password) {
    const loginOperation = beginAuthOperation();
    try {
      const result = await loginStaff(phone, password);
      if (!operationGuardRef.current.isCurrent(loginOperation)) return null;
      if (!result.staff) {
        throw new Error('The server returned an invalid staff role.');
      }
      setCsrfToken(result.csrfToken);
      resetAttemptsForIdentityChange(authenticatedUserRef.current, result.staff);
      setUser(result.staff);
      authenticatedUserRef.current = result.staff;
      setLegacyServerAuthenticatedActor(result.staff);
      setStaffList(result.staff.role === 'admin' ? getStaffList(result.staff) : []);
      setInitializationError(null);
      return result.staff;
    } catch (error) {
      if (shouldClearAuthAfterFailedLogin({
        hasAuthenticatedUser: Boolean(authenticatedUserRef.current),
        isCurrentOperation: operationGuardRef.current.isCurrent(loginOperation),
      })) clearAuthenticatedState();
      throw error;
    } finally {
      if (mountedRef.current && operationGuardRef.current.isCurrent(loginOperation)) {
        setInitializing(false);
      }
    }
  }

  async function logout() {
    const logoutOperation = beginAuthOperation();
    try {
      await logoutStaffSession();
      if (!operationGuardRef.current.isCurrent(logoutOperation)) return;
      clearAuthenticatedState();
      crossTabInvalidationRef.current?.broadcast();
    } catch (error) {
      if (
        operationGuardRef.current.isCurrent(logoutOperation)
        && isSessionInvalidError(error)
      ) {
        clearAuthenticatedState();
        crossTabInvalidationRef.current?.broadcast();
      }
      throw error;
    } finally {
      if (mountedRef.current && operationGuardRef.current.isCurrent(logoutOperation)) {
        setInitializing(false);
      }
    }
  }

  async function logoutAll() {
    const logoutOperation = beginAuthOperation();
    try {
      await logoutAllStaffSessions();
      if (!operationGuardRef.current.isCurrent(logoutOperation)) return;
      clearAuthenticatedState();
      crossTabInvalidationRef.current?.broadcast();
    } catch (error) {
      if (
        operationGuardRef.current.isCurrent(logoutOperation)
        && isSessionInvalidError(error)
      ) {
        clearAuthenticatedState();
        crossTabInvalidationRef.current?.broadcast();
      }
      throw error;
    } finally {
      if (mountedRef.current && operationGuardRef.current.isCurrent(logoutOperation)) {
        setInitializing(false);
      }
    }
  }

  function addStaff({ name, phone, password, role = 'front_desk' }) {
    const result = addStaffMember({ name, phone, password, role }, user);
    setStaffList(result.staffList);
    return result.staff;
  }

  function toggleStaffStatus(staffId) {
    const result = toggleStaffMemberStatus(staffId, user);
    setStaffList(result.staffList);
    return result.staff;
  }

  function updateStaffRole(staffId, nextRole) {
    const result = updateStaffMemberRole(staffId, nextRole, user);
    setStaffList(result.staffList);
    return result.staff;
  }

  function deleteStaff(staffId) {
    const result = deleteStaffMember(staffId, user);
    setStaffList(result.staffList);
  }

  return (
    <AuthContext.Provider
      value={{
        user,
        staffList,
        initializing,
        initializationError,
        login,
        logout,
        logoutAll,
        addStaff,
        toggleStaffStatus,
        updateStaffRole,
        deleteStaff,
        isOwner: user?.role === 'admin',
      }}
    >
      {children}
    </AuthContext.Provider>
  );
}

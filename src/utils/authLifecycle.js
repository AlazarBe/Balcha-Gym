export function createAuthOperationGuard() {
  let generation = 0;
  return {
    begin() {
      generation += 1;
      return generation;
    },
    isCurrent(operation) {
      return generation === operation;
    },
    invalidate() {
      generation += 1;
      return generation;
    },
  };
}

export function shouldClearAuthAfterFailedLogin({
  hasAuthenticatedUser,
  isCurrentOperation,
}) {
  return Boolean(isCurrentOperation) && !hasAuthenticatedUser;
}

export const AUTH_INVALIDATION_STORAGE_KEY = 'balcha_auth_invalidation';
export const AUTH_INVALIDATION_TYPE = 'balcha-auth-invalidated';
export const AUTH_INVALIDATION_VERSION = 1;

let invalidationNonceCounter = 0;

function createInvalidationNonce() {
  invalidationNonceCounter += 1;
  return `${Date.now().toString(36)}-${invalidationNonceCounter.toString(36)}`;
}

export function createAuthInvalidationSignal() {
  return {
    type: AUTH_INVALIDATION_TYPE,
    version: AUTH_INVALIDATION_VERSION,
    nonce: createInvalidationNonce(),
  };
}

export function isValidAuthInvalidationSignal(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (
    keys.length !== 3
    || keys.join(',') !== 'nonce,type,version'
  ) return false;
  return value.type === AUTH_INVALIDATION_TYPE
    && value.version === AUTH_INVALIDATION_VERSION
    && typeof value.nonce === 'string'
    && value.nonce.length >= 3
    && value.nonce.length <= 128;
}

export function isValidAuthInvalidationChannelMessage(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const keys = Object.keys(value).sort();
  if (keys.length !== 2 || keys.join(',') !== 'type,version') return false;
  return value.type === AUTH_INVALIDATION_TYPE
    && value.version === AUTH_INVALIDATION_VERSION;
}

export function isValidAuthInvalidationStorageEvent(event, {
  storage,
  storageKey = AUTH_INVALIDATION_STORAGE_KEY,
} = {}) {
  if (!event || event.key !== storageKey) return false;
  if (event.storageArea && storage && event.storageArea !== storage) return false;
  if (typeof event.newValue !== 'string') return false;
  try {
    return isValidAuthInvalidationSignal(JSON.parse(event.newValue));
  } catch {
    return false;
  }
}

export function createCrossTabAuthInvalidation({
  onInvalidate,
  BroadcastChannelConstructor = globalThis.BroadcastChannel,
  storage,
  windowObject = globalThis,
} = {}) {
  let channel = null;
  let listening = true;

  try {
    if (typeof BroadcastChannelConstructor === 'function') {
      channel = new BroadcastChannelConstructor('balcha-gym-auth');
      channel.onmessage = (event) => {
        if (!isValidAuthInvalidationChannelMessage(event?.data)) return;
        if (typeof onInvalidate === 'function') onInvalidate();
      };
    }
  } catch {
    channel = null;
  }

  const storageListener = (event) => {
    if (!listening) return;
    if (!isValidAuthInvalidationStorageEvent(event, { storage })) return;
    if (typeof onInvalidate === 'function') onInvalidate();
  };

  try {
    windowObject?.addEventListener?.('storage', storageListener);
  } catch {
    // Storage fallback is unavailable in environments without window events.
  }

  return {
    broadcast() {
      try {
        channel?.postMessage({
          type: AUTH_INVALIDATION_TYPE,
          version: AUTH_INVALIDATION_VERSION,
        });
      } catch {
        // Storage fallback remains available.
      }

      try {
        if (storage) {
          storage.setItem(
            AUTH_INVALIDATION_STORAGE_KEY,
            JSON.stringify(createAuthInvalidationSignal()),
          );
        }
      } catch {
        // LocalStorage may be unavailable or denied.
      }
    },
    dispose() {
      listening = false;
      try {
        windowObject?.removeEventListener?.('storage', storageListener);
      } catch {
        // Cleanup is best-effort.
      }
      try {
        channel?.close();
      } catch {
        // Cleanup is best-effort.
      }
      channel = null;
    },
  };
}

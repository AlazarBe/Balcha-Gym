// src/utils/storageSync.js

/**
 * Subscribe to cross-tab localStorage updates for one or more keys without
 * creating write loops back to localStorage.
 */
export function subscribeToStorageKeys(keys, onExternalChange, targetWindow = typeof window !== 'undefined' ? window : null) {
  if (!targetWindow || typeof targetWindow.addEventListener !== 'function' || typeof onExternalChange !== 'function') {
    return () => {};
  }

  const watched = new Set(Array.isArray(keys) ? keys : [keys]);

  function handleStorage(event) {
    // event.key === null fires on localStorage.clear()
    if (!event || event.key === null || watched.has(event.key)) {
      onExternalChange(event || null);
    }
  }

  targetWindow.addEventListener('storage', handleStorage);
  return () => {
    targetWindow.removeEventListener('storage', handleStorage);
  };
}

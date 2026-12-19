const listeners = new Set();

let state = {
  form: null,
  attempt: null,
  createdMember: null,
  submitting: false,
  conflictLocked: false,
  newAttemptRequired: false,
  error: null,
  generation: 0,
};

export function getRegistrationAttemptState() {
  return state;
}

export function updateRegistrationAttemptState(update) {
  state = typeof update === 'function' ? update(state) : { ...state, ...update };
  for (const listener of listeners) listener(state);
  return state;
}

export function subscribeToRegistrationAttempt(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetRegistrationAttemptStore() {
  state = {
    form: null,
    attempt: null,
    createdMember: null,
    submitting: false,
    conflictLocked: false,
    newAttemptRequired: false,
    error: null,
    generation: state.generation + 1,
  };
  for (const listener of listeners) listener(state);
  return state;
}

export function resetRegistrationAttemptStoreIfUnauthenticated(staff) {
  if (!staff) return resetRegistrationAttemptStore();
  return state;
}

const listeners = new Set();
const attemptsByScope = new Map();
let activeScopeKey = null;
let generation = 0;

function scopeKey(memberId, staffIdentity) {
  return JSON.stringify([memberId, staffIdentity]);
}

function createInitialState(memberId = null, staffIdentity = null, stateGeneration = generation) {
  return {
    memberId,
    staffIdentity,
    payload: null,
    payloadSignature: null,
    previousMemberSnapshot: null,
    attempt: null,
    completed: null,
    conflictLocked: false,
    newAttemptRequired: false,
    canStartNewAttempt: false,
    submitting: false,
    error: null,
    result: null,
    generation: stateGeneration,
  };
}

function notify(state) {
  for (const listener of listeners) listener(state);
}

function normalizeScope(memberId, staffIdentity) {
  return {
    memberId: typeof memberId === 'string' ? memberId : null,
    staffIdentity: typeof staffIdentity === 'string' ? staffIdentity : null,
  };
}

export function getRenewalAttemptState(memberId, staffIdentity) {
  if (memberId === undefined && staffIdentity === undefined) {
    return activeScopeKey
      ? attemptsByScope.get(activeScopeKey) || createInitialState()
      : createInitialState();
  }
  const scope = normalizeScope(memberId, staffIdentity);
  return attemptsByScope.get(scopeKey(scope.memberId, scope.staffIdentity))
    || createInitialState(scope.memberId, scope.staffIdentity);
}

export function updateRenewalAttemptState(update, targetScope) {
  const scope = normalizeScope(
    targetScope?.memberId,
    targetScope?.staffIdentity,
  );
  const current = getRenewalAttemptState(scope.memberId, scope.staffIdentity);
  const nextState = typeof update === 'function' ? update(current) : { ...current, ...update };
  const resolvedScope = normalizeScope(
    nextState.memberId ?? current.memberId,
    nextState.staffIdentity ?? current.staffIdentity,
  );
  const key = scopeKey(resolvedScope.memberId, resolvedScope.staffIdentity);
  const scopedState = {
    ...nextState,
    ...resolvedScope,
    previousMemberSnapshot: nextState.previousMemberSnapshot
      ? Object.freeze({ ...nextState.previousMemberSnapshot })
      : null,
  };
  generation = Math.max(generation, scopedState.generation);
  attemptsByScope.set(key, scopedState);
  activeScopeKey = key;
  notify(scopedState);
  return scopedState;
}

export function completeRenewalAttempt({
  memberId,
  staffIdentity,
  generation: expectedGeneration,
  idempotencyKey,
  payloadSignature,
  result,
}) {
  const current = getRenewalAttemptState(memberId, staffIdentity);
  if (
    current.generation !== expectedGeneration
    || current.attempt?.idempotencyKey !== idempotencyKey
    || current.payloadSignature !== payloadSignature
    || current.submitting !== true
  ) {
    return false;
  }
  updateRenewalAttemptState({
    ...current,
    completed: Object.freeze({ idempotencyKey, payloadSignature }),
    submitting: false,
    error: null,
    result,
  }, { memberId, staffIdentity });
  return true;
}

export function startNewRenewalAttempt({ memberId, staffIdentity }) {
  const current = getRenewalAttemptState(memberId, staffIdentity);
  if (
    current.submitting
    || (!current.completed && !current.canStartNewAttempt)
  ) {
    return false;
  }
  generation += 1;
  const nextState = createInitialState(memberId, staffIdentity, generation);
  const key = scopeKey(memberId, staffIdentity);
  attemptsByScope.set(key, nextState);
  activeScopeKey = key;
  notify(nextState);
  return true;
}

export function subscribeToRenewalAttempt(listener) {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function resetRenewalAttemptStore() {
  attemptsByScope.clear();
  activeScopeKey = null;
  generation += 1;
  const resetState = createInitialState();
  notify(resetState);
  return resetState;
}

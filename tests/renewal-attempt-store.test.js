import test from 'node:test';
import assert from 'node:assert/strict';
import {
  completeRenewalAttempt,
  getRenewalAttemptState,
  resetRenewalAttemptStore,
  startNewRenewalAttempt,
  updateRenewalAttemptState,
} from '../src/utils/renewalAttemptStore.js';

const memberId = 'GYM-1234';
const staffIdentity = 'staff-owner';
const idempotencyKey = '123e4567-e89b-42d3-a456-426614174000';
const payloadSignature = '{"plan":"monthly","amountCents":80000,"method":"cash"}';

function seedAttempt(overrides = {}) {
  return updateRenewalAttemptState({
    memberId,
    staffIdentity,
    payload: { plan: 'monthly', amountCents: 80_000, method: 'cash' },
    payloadSignature,
    previousMemberSnapshot: {
      memberId,
      plan: 'monthly',
      expiryDate: '2026-06-15',
      balanceDueCents: 0,
      historicalUnpaidDebtCents: 0,
    },
    attempt: { idempotencyKey, payloadSignature },
    submitting: true,
    ...overrides,
  });
}

test('completed renewal is immutable to stale or wrong-identity completions', () => {
  resetRenewalAttemptStore();
  const attempt = seedAttempt();
  const completed = completeRenewalAttempt({
    memberId,
    staffIdentity,
    generation: attempt.generation,
    idempotencyKey,
    payloadSignature,
    result: 'confirmed',
  });

  assert.equal(completed, true);
  assert.deepEqual(getRenewalAttemptState().completed, {
    idempotencyKey,
    payloadSignature,
  });
  assert.equal(getRenewalAttemptState().submitting, false);
  assert.equal(Object.isFrozen(getRenewalAttemptState().previousMemberSnapshot), true);

  assert.equal(completeRenewalAttempt({
    memberId,
    staffIdentity: 'different-staff',
    generation: attempt.generation,
    idempotencyKey,
    payloadSignature,
    result: 'stale',
  }), false);
  assert.equal(completeRenewalAttempt({
    memberId,
    staffIdentity,
    generation: attempt.generation - 1,
    idempotencyKey,
    payloadSignature,
    result: 'stale',
  }), false);
  assert.equal(getRenewalAttemptState().result, 'confirmed');
});

test('completed state is isolated by Member and authenticated staff identity', () => {
  resetRenewalAttemptStore();
  const first = seedAttempt();
  completeRenewalAttempt({
    memberId,
    staffIdentity,
    generation: first.generation,
    idempotencyKey,
    payloadSignature,
    result: 'first Member confirmed',
  });

  const secondMemberId = 'GYM-5678';
  const secondStaffIdentity = 'staff-reception';
  const secondKey = '123e4567-e89b-42d3-a456-426614174001';
  const secondSignature = '{"plan":"quarterly","amountCents":220000,"method":"cash"}';
  const second = updateRenewalAttemptState({
    memberId: secondMemberId,
    staffIdentity: secondStaffIdentity,
    payloadSignature: secondSignature,
    attempt: { idempotencyKey: secondKey, payloadSignature: secondSignature },
    submitting: true,
    result: null,
  });
  completeRenewalAttempt({
    memberId: secondMemberId,
    staffIdentity: secondStaffIdentity,
    generation: second.generation,
    idempotencyKey: secondKey,
    payloadSignature: secondSignature,
    result: 'second Member confirmed',
  });

  assert.equal(
    getRenewalAttemptState(memberId, staffIdentity).result,
    'first Member confirmed',
  );
  assert.equal(
    getRenewalAttemptState(secondMemberId, secondStaffIdentity).result,
    'second Member confirmed',
  );
  assert.equal(getRenewalAttemptState(secondMemberId, staffIdentity).completed, null);
});

test('a new logical renewal requires explicit start and cannot replace an uncertain attempt', () => {
  resetRenewalAttemptStore();
  seedAttempt();

  assert.equal(startNewRenewalAttempt({ memberId, staffIdentity }), false);
  assert.equal(getRenewalAttemptState().attempt.idempotencyKey, idempotencyKey);

  const completedState = getRenewalAttemptState();
  completeRenewalAttempt({
    memberId,
    staffIdentity,
    generation: completedState.generation,
    idempotencyKey,
    payloadSignature,
    result: 'confirmed',
  });
  const completedGeneration = getRenewalAttemptState().generation;

  assert.equal(startNewRenewalAttempt({ memberId, staffIdentity: 'different-staff' }), false);
  assert.equal(startNewRenewalAttempt({ memberId, staffIdentity }), true);
  assert.equal(getRenewalAttemptState().memberId, memberId);
  assert.equal(getRenewalAttemptState().staffIdentity, staffIdentity);
  assert.equal(getRenewalAttemptState().attempt, null);
  assert.equal(getRenewalAttemptState().completed, null);
  assert.equal(getRenewalAttemptState().generation, completedGeneration + 1);
});

test('a definitively rejected attempt can be abandoned only with an explicit start', () => {
  resetRenewalAttemptStore();
  seedAttempt({
    submitting: false,
    canStartNewAttempt: true,
    newAttemptRequired: true,
  });

  assert.equal(startNewRenewalAttempt({ memberId, staffIdentity }), true);
  assert.equal(getRenewalAttemptState().attempt, null);
  assert.equal(getRenewalAttemptState().payload, null);
});

test('authentication reset clears pending and completed attempt data', () => {
  resetRenewalAttemptStore();
  seedAttempt();
  const pendingReset = resetRenewalAttemptStore();
  assert.equal(pendingReset.attempt, null);
  assert.equal(pendingReset.previousMemberSnapshot, null);

  const attempt = seedAttempt();
  completeRenewalAttempt({
    memberId,
    staffIdentity,
    generation: attempt.generation,
    idempotencyKey,
    payloadSignature,
    result: 'confirmed',
  });
  const generation = getRenewalAttemptState().generation;

  const reset = resetRenewalAttemptStore();
  assert.equal(reset.memberId, null);
  assert.equal(reset.staffIdentity, null);
  assert.equal(reset.attempt, null);
  assert.equal(reset.completed, null);
  assert.equal(reset.previousMemberSnapshot, null);
  assert.equal(reset.generation, generation + 1);
});

// src/utils/calculateNewExpiry.js
import { addDays, addMonths, differenceInCalendarDays } from 'date-fns';
import { toLocalStartOfDay } from './dateUtils.js';

export const PLAN_PRICES = {
  monthly: 800,
  quarterly: 2200,
  yearly: 8000,
};

export const GRACE_DAYS = 3;
export const MIN_YEARLY_PARTIAL = 500;

const VALID_PLANS = new Set(Object.keys(PLAN_PRICES));

/**
 * Determine whether a renewal is an installment against an active/grace yearly cycle
 * or a brand-new billing cycle.
 */
export function getRenewalContext({ member, targetPlan, today = new Date() }) {
  if (!member) {
    throw new Error('Member is required for renewal calculation.');
  }

  const plan = targetPlan || member.plan;
  const todayDay = toLocalStartOfDay(today);
  const oldDay = toLocalStartOfDay(member.expiryDate);
  const daysOverdue = differenceInCalendarDays(todayDay, oldDay);
  const isExpiredBeyondGrace = daysOverdue > GRACE_DAYS;

  const currentBalanceDue =
    typeof member.balanceDue === 'number' && Number.isFinite(member.balanceDue)
      ? Math.max(0, member.balanceDue)
      : 0;

  const isInstallment =
    plan === 'yearly' &&
    member.plan === 'yearly' &&
    currentBalanceDue > 0 &&
    !isExpiredBeyondGrace;

  const priorUnpaidBalance =
    !isInstallment && currentBalanceDue > 0 ? currentBalanceDue : 0;

  return {
    plan,
    daysOverdue,
    isExpiredBeyondGrace,
    currentBalanceDue,
    isInstallment,
    priorUnpaidBalance,
  };
}

/**
 * Return valid min/max payment bounds for a plan (distinguishing new cycle vs installment).
 */
export function getPaymentBounds({ plan, existingBalanceDue = 0, isInstallment = false }) {
  if (!VALID_PLANS.has(plan)) {
    throw new Error(`Unknown plan: ${plan}`);
  }

  if (plan !== 'yearly') {
    const fixedPrice = PLAN_PRICES[plan];
    return { min: fixedPrice, max: fixedPrice };
  }

  if (isInstallment && existingBalanceDue > 0) {
    return {
      min: Math.min(MIN_YEARLY_PARTIAL, existingBalanceDue),
      max: existingBalanceDue,
    };
  }

  return {
    min: MIN_YEARLY_PARTIAL,
    max: PLAN_PRICES.yearly,
  };
}

/**
 * Validate payment plan and amount in service layer and UI previews.
 */
export function validatePaymentInput({
  plan,
  amount,
  existingBalanceDue = 0,
  isInstallment = false,
}) {
  if (!VALID_PLANS.has(plan)) {
    throw new Error(`Unknown plan: ${plan}`);
  }

  if (amount === '' || amount === null || amount === undefined || typeof amount === 'boolean') {
    throw new Error('Payment amount is required.');
  }

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error('Payment amount must be a positive number.');
  }

  const { min, max } = getPaymentBounds({ plan, existingBalanceDue, isInstallment });

  if (plan !== 'yearly') {
    if (numericAmount !== PLAN_PRICES[plan]) {
      throw new Error(
        `${plan} plan requires exact payment of ${PLAN_PRICES[plan]} ETB (received ${numericAmount} ETB).`
      );
    }
    return numericAmount;
  }

  if (numericAmount < min) {
    throw new Error(`Yearly plan requires at least ${min} ETB (received ${numericAmount} ETB).`);
  }

  if (numericAmount > max) {
    if (isInstallment) {
      throw new Error(
        `Installment payment (${numericAmount} ETB) exceeds remaining balance of ${max} ETB.`
      );
    }
    throw new Error(
      `Yearly payment (${numericAmount} ETB) exceeds maximum plan price of ${max} ETB.`
    );
  }

  return numericAmount;
}

/**
 * Calculate remaining balance due for a yearly payment (new cycle or installment settlement).
 */
export function calculateYearlyBalance({
  amount,
  existingBalanceDue = 0,
  isInstallment = false,
}) {
  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    return isInstallment ? Math.max(0, existingBalanceDue) : PLAN_PRICES.yearly;
  }

  if (isInstallment) {
    return Math.max(0, Number((existingBalanceDue - numericAmount).toFixed(2)));
  }

  return Math.max(0, Number((PLAN_PRICES.yearly - numericAmount).toFixed(2)));
}

/**
 * Single source of truth for expiry math.
 * - Active (daysOverdue <= 0): extends from oldExpiryDate (preserves remaining paid days).
 * - Grace period (1 <= daysOverdue <= 3): backdates from oldExpiryDate (approved policy).
 * - Expired beyond grace (daysOverdue > 3): starts from today.
 */
export function calculateNewExpiry({ plan, oldExpiryDate, amount, today = new Date() }) {
  if (!VALID_PLANS.has(plan)) {
    throw new Error(`Unknown plan: ${plan}`);
  }

  const numericAmount = Number(amount);
  if (!Number.isFinite(numericAmount) || numericAmount <= 0) {
    throw new Error('Payment amount must be a positive number.');
  }

  const todayDay = toLocalStartOfDay(today);
  const oldDay = toLocalStartOfDay(oldExpiryDate);
  const daysOverdue = differenceInCalendarDays(todayDay, oldDay);

  const base = daysOverdue <= GRACE_DAYS ? oldDay : todayDay;

  if (plan === 'monthly') return addMonths(base, 1);
  if (plan === 'quarterly') return addMonths(base, 3);

  const daysPurchased = Math.round((numericAmount / PLAN_PRICES.yearly) * 365);
  return addDays(base, daysPurchased);
}

/**
 * Shared calculation for registration preview and createMember.
 */
export function calculateRegistrationSummary({ plan, joinDate, amount }) {
  const validAmount = validatePaymentInput({ plan, amount, isInstallment: false });
  const joinDay = toLocalStartOfDay(joinDate);
  const expiryDate = calculateNewExpiry({
    plan,
    oldExpiryDate: joinDay,
    amount: validAmount,
    today: joinDay,
  });

  const balanceDue =
    plan === 'yearly'
      ? calculateYearlyBalance({ amount: validAmount, isInstallment: false })
      : 0;

  return {
    amount: validAmount,
    joinDate: joinDay,
    expiryDate,
    balanceDue,
    isPartial: balanceDue > 0,
  };
}

/**
 * Shared calculation for renewal preview and renewMember.
 */
export function calculateRenewalSummary({ member, plan, amount, today = new Date() }) {
  const ctx = getRenewalContext({ member, targetPlan: plan, today });
  const validAmount = validatePaymentInput({
    plan: ctx.plan,
    amount,
    existingBalanceDue: ctx.currentBalanceDue,
    isInstallment: ctx.isInstallment,
  });

  const newExpiry = calculateNewExpiry({
    plan: ctx.plan,
    oldExpiryDate: member.expiryDate,
    amount: validAmount,
    today,
  });

  const newBalanceDue =
    ctx.plan === 'yearly'
      ? calculateYearlyBalance({
          amount: validAmount,
          existingBalanceDue: ctx.currentBalanceDue,
          isInstallment: ctx.isInstallment,
        })
      : 0;

  return {
    ...ctx,
    amount: validAmount,
    newExpiry,
    newBalanceDue,
    isPartial: newBalanceDue > 0,
  };
}

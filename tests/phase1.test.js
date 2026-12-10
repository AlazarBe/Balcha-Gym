import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { addDays, addMonths, differenceInCalendarDays, subDays } from 'date-fns';

// In-memory localStorage mock for isolated Node testing
const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, val) => store.set(key, String(val)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const {
  PLAN_PRICES,
  calculateNewExpiry,
  calculateRegistrationSummary,
  calculateRenewalSummary,
  validatePaymentInput,
} = await import('../src/utils/calculateNewExpiry.js');
const { toLocalDateKey, tryToLocalDateKey, parseLocalDate, toLocalStartOfDay } = await import('../src/utils/dateUtils.js');
const { normalizeEthiopianPhone, isValidEthiopianPhone } = await import('../src/utils/phoneUtils.js');
const {
  createMember,
  renewMember,
  resolveMemberFinancialReview,
  authenticateStaff,
  getMemberById,
  getPaymentsForMember,
  getFinancialSummary,
  resolveAuthoritativeMemberBalance,
} = await import('../src/api/client.js');

describe('Phase 1 — Financial & Membership Calculation Integrity', () => {
  beforeEach(() => {
    store.clear();
    globalThis.localStorage.setItem('balcha_auth_user', JSON.stringify({
      id: 'staff-1',
      token: 'balcha-session-staff-1-test-token',
    }));
  });

  it('1. Active renewal preserves remaining paid membership days', () => {
    const today = toLocalStartOfDay(new Date(2026, 11, 4));
    const oldExpiry = addDays(today, 20);
    const nextMonthly = calculateNewExpiry({
      plan: 'monthly',
      oldExpiryDate: oldExpiry,
      amount: PLAN_PRICES.monthly,
      today,
    });
    assert.equal(
      toLocalDateKey(nextMonthly),
      toLocalDateKey(addMonths(oldExpiry, 1))
    );
    assert.ok(differenceInCalendarDays(nextMonthly, today) >= 50);

    const nextYearly = calculateNewExpiry({
      plan: 'yearly',
      oldExpiryDate: oldExpiry,
      amount: PLAN_PRICES.yearly,
      today,
    });
    assert.equal(
      differenceInCalendarDays(nextYearly, today),
      385
    );
  });

  it('2. Grace-period renewal (1-3 days overdue) retains expiry-based backdating', () => {
    const today = toLocalStartOfDay(new Date(2026, 11, 4));
    const graceExpiry = subDays(today, 2);
    const nextExpiry = calculateNewExpiry({
      plan: 'monthly',
      oldExpiryDate: graceExpiry,
      amount: PLAN_PRICES.monthly,
      today,
    });
    assert.equal(
      toLocalDateKey(nextExpiry),
      toLocalDateKey(addMonths(graceExpiry, 1))
    );
  });

  it('3. Renewal more than 3 days overdue starts from today', () => {
    const today = toLocalStartOfDay(new Date(2026, 11, 4));
    const expiredExpiry = subDays(today, 15);
    const nextExpiry = calculateNewExpiry({
      plan: 'monthly',
      oldExpiryDate: expiredExpiry,
      amount: PLAN_PRICES.monthly,
      today,
    });
    assert.equal(
      toLocalDateKey(nextExpiry),
      toLocalDateKey(addMonths(today, 1))
    );
  });

  it('4. Partial yearly payment calculates accurate balance regardless of joinDate tenure', async () => {
    const created = await createMember({
      fullName: 'Partial Yearly Member',
      phone: '0988111111',
      plan: 'yearly',
      joinDate: toLocalDateKey(),
      amount: 4000,
      method: 'cash',
    });
    assert.equal(created.balanceDue, 4000);

    // Long-tenured expired member m4 (joined 400 days ago) renewing yearly with 1000 ETB
    const renewedM4 = await renewMember('m4', {
      plan: 'yearly',
      amount: 1000,
      method: 'cash',
    });
    assert.equal(renewedM4.member.balanceDue, 7000);
    assert.equal(renewedM4.payment.balanceDue, 7000);
    assert.equal(renewedM4.payment.isPartial, true);
  });

  it('5 & 6. Installment payments reduce outstanding balance and full settlement clears it to zero', async () => {
    // m5 initially has 3000 ETB balanceDue from p2 (5000 paid of 8000)
    const m5Before = await getMemberById('m5');
    assert.equal(m5Before.balanceDue, 3000);

    // First partial installment: 1500 ETB -> remaining 1500 ETB
    const part1 = await renewMember('m5', {
      plan: 'yearly',
      amount: 1500,
      method: 'mobile_money',
    });
    assert.equal(part1.member.balanceDue, 1500);
    assert.equal(part1.payment.isInstallment, true);
    assert.equal(part1.payment.isPartial, true);

    // Second installment: 1200 ETB -> remaining 300 ETB (< 500)
    const part2 = await renewMember('m5', {
      plan: 'yearly',
      amount: 1200,
      method: 'cash',
    });
    assert.equal(part2.member.balanceDue, 300);

    // Final settlement of 300 ETB (< 500 minimum for new cycles, allowed for remaining balance!)
    const finalSettlement = await renewMember('m5', {
      plan: 'yearly',
      amount: 300,
      method: 'cash',
    });
    assert.equal(finalSettlement.member.balanceDue, 0);
    assert.equal(finalSettlement.payment.balanceDue, 0);
    assert.equal(finalSettlement.payment.isPartial, false);
  });

  it('7. Returning after previous yearly prorated cycle expired beyond 3-day grace starts new cycle and preserves historical debt', async () => {
    const expiredJoin = toLocalDateKey(subDays(new Date(), 100));
    // Paid 1000 ETB -> ~46 days covered -> expired ~54 days ago (> 3 day grace)
    const member = await createMember({
      fullName: 'Expired Partial Member',
      phone: '0988222222',
      plan: 'yearly',
      joinDate: expiredJoin,
      amount: 1000,
      method: 'cash',
    });
    assert.equal(member.balanceDue, 7000);

    // Returns today and pays 2000 ETB on yearly -> new cycle (8000 - 2000 = 6000), old 7000 preserved
    const renewed = await renewMember(member._id, {
      plan: 'yearly',
      amount: 2000,
      method: 'cash',
    });
    assert.equal(renewed.member.balanceDue, 6000);
    assert.equal(renewed.payment.isInstallment, false);
    assert.equal(renewed.payment.priorUnpaidPreserved, 7000);
    assert.equal(renewed.member.historicalUnpaidDebt, 7000);

    const payments = await getPaymentsForMember(member._id);
    assert.equal(payments.length, 2);
    assert.equal(payments[1].balanceDue, 7000); // historical record untouched
  });

  it('8. Rejects negative, zero, NaN, Infinity, underpaid, overpaid, and invalid plan payments', async () => {
    const invalidInputs = [-100, 0, NaN, Infinity, '', null, undefined];
    for (const bad of invalidInputs) {
      assert.throws(() => validatePaymentInput({ plan: 'monthly', amount: bad }));
      assert.throws(() => validatePaymentInput({ plan: 'yearly', amount: bad }));
    }

    // Fixed plan underpayment & overpayment
    await assert.rejects(
      createMember({
        fullName: 'Underpaid Monthly',
        phone: '0988333331',
        plan: 'monthly',
        joinDate: toLocalDateKey(),
        amount: 799,
        method: 'cash',
      })
    );
    await assert.rejects(
      createMember({
        fullName: 'Overpaid Monthly',
        phone: '0988333332',
        plan: 'monthly',
        joinDate: toLocalDateKey(),
        amount: 1600,
        method: 'cash',
      })
    );
    await assert.rejects(
      renewMember('m1', { plan: 'quarterly', amount: 2500, method: 'cash' })
    );

    // Yearly below 500 or above 8000
    await assert.rejects(
      createMember({
        fullName: 'Under Min Yearly',
        phone: '0988333333',
        plan: 'yearly',
        joinDate: toLocalDateKey(),
        amount: 499,
        method: 'cash',
      })
    );
    await assert.rejects(
      createMember({
        fullName: 'Over Max Yearly',
        phone: '0988333334',
        plan: 'yearly',
        joinDate: toLocalDateKey(),
        amount: 8500,
        method: 'cash',
      })
    );

    // Installment exceeding remaining balance (m5 owes 3000)
    await assert.rejects(
      renewMember('m5', { plan: 'yearly', amount: 3500, method: 'cash' })
    );
  });

  it('9. Normalizes Ethiopian mobile numbers and rejects equivalent duplicate phone formats', async () => {
    assert.equal(normalizeEthiopianPhone('0911-111-111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('+251911111111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('+251 91 111 1111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('251911111111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('00251911111111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('911111111'), '0911111111');
    assert.equal(isValidEthiopianPhone('0712345678'), true);
    assert.equal(isValidEthiopianPhone('12345'), false);

    // m1 already has '0911111111'
    for (const dupPhone of ['0911-111-111', '+251911111111', '251911111111', '0911111111']) {
      await assert.rejects(
        createMember({
          fullName: 'Duplicate Phone',
          phone: dupPhone,
          plan: 'monthly',
          joinDate: toLocalDateKey(),
          amount: 800,
          method: 'cash',
        }),
        /already registered/i
      );
    }
  });

  it('10. Registration preview matches saved member & payment balance and expiry', async () => {
    const joinDate = toLocalDateKey();
    const preview = calculateRegistrationSummary({
      plan: 'yearly',
      joinDate,
      amount: 4000,
    });
    const saved = await createMember({
      fullName: 'Preview Match Member',
      phone: '+251988444444',
      plan: 'yearly',
      joinDate,
      amount: 4000,
      method: 'cash',
    });

    assert.equal(saved.phone, '0988444444');
    assert.equal(saved.balanceDue, preview.balanceDue);
    assert.equal(toLocalDateKey(saved.expiryDate), toLocalDateKey(preview.expiryDate));
  });

  it('11. Renewal preview matches saved member & payment balance and expiry', async () => {
    const m5 = await getMemberById('m5');
    const preview = calculateRenewalSummary({
      member: m5,
      plan: 'yearly',
      amount: 2000,
      today: new Date(),
    });
    const saved = await renewMember('m5', {
      plan: 'yearly',
      amount: 2000,
      method: 'cash',
    });

    assert.equal(saved.member.balanceDue, preview.newBalanceDue);
    assert.equal(saved.payment.balanceDue, preview.newBalanceDue);
    assert.equal(
      toLocalDateKey(saved.member.expiryDate),
      toLocalDateKey(preview.newExpiry)
    );
  });

  it('12. Financial summary uses authoritative member balances, separates archived receivables, and flags uncertain legacy records', async () => {
    // Seed an archived member with unpaid balance + active partial member
    const activePartial = await createMember({
      fullName: 'Active Partial',
      phone: '0988555551',
      plan: 'yearly',
      joinDate: toLocalDateKey(),
      amount: 5000,
      method: 'cash',
    });

    const members = JSON.parse(globalThis.localStorage.getItem('balcha_gym_members'));
    members.push({
      _id: 'm_arch_1',
      memberId: 'GYM-0999',
      fullName: 'Archived Debtor',
      phone: '0988555552',
      plan: 'yearly',
      joinDate: toLocalDateKey(),
      expiryDate: toLocalDateKey(addDays(new Date(), 100)),
      balanceDue: 2500,
      balanceVersion: 1,
      isArchived: true,
    });
    globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify(members));

    // m5 has 3000 + activePartial has 3000 => activeBalanceDue = 6000; archivedBalanceDue = 2500
    const finBefore = await getFinancialSummary();
    assert.equal(finBefore.activeBalanceDue, 6000);
    assert.equal(finBefore.totalBalanceDue, 6000);
    assert.equal(finBefore.archivedBalanceDue, 2500);
    // m4 (yearly with 0 payments) is flagged for manual review without inventing balance
    assert.ok(finBefore.manualReviewMembers.some((r) => r._id === 'm4'));

    // Pay 2000 toward activePartial -> activeBalanceDue decreases by 2000 (not increased!)
    await renewMember(activePartial._id, {
      plan: 'yearly',
      amount: 2000,
      method: 'cash',
    });
    const finAfter = await getFinancialSummary();
    assert.equal(finAfter.activeBalanceDue, 4000);
    assert.equal(finAfter.archivedBalanceDue, 2500);
  });

  it('13. Preserves existing historical payment/member records and maintains Ethiopian UTC+3 local date consistency', async () => {
    // Pre-populate legacy localStorage data (no balanceVersion, legacy payment records)
    const legacyMembers = [
      {
        _id: 'legacy_1',
        memberId: 'GYM-0101',
        fullName: 'Legacy Yearly Multi',
        phone: '0912345678',
        plan: 'yearly',
        joinDate: '2025-01-01T00:00:00.000Z',
        expiryDate: '2026-12-30',
      },
    ];
    const legacyPayments = [
      { _id: 'lp2', member: 'legacy_1', amount: 1000, method: 'cash', balanceDue: 0, isPartial: false, createdAt: '2026-06-01T10:00:00.000Z' },
      { _id: 'lp1', member: 'legacy_1', amount: 4000, method: 'cash', balanceDue: 4000, isPartial: true, createdAt: '2025-01-01T10:00:00.000Z' },
    ];
    globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify(legacyMembers));
    globalThis.localStorage.setItem('balcha_gym_payments', JSON.stringify(legacyPayments));

    const loaded = await getMemberById('legacy_1');
    assert.equal(loaded.needsFinancialReview, true);

    // Ensure localStorage legacy records were NOT cleared or overwritten on read
    const rawMembers = JSON.parse(globalThis.localStorage.getItem('balcha_gym_members'));
    const rawPayments = JSON.parse(globalThis.localStorage.getItem('balcha_gym_payments'));
    assert.equal(rawMembers.length, 1);
    assert.equal(rawPayments.length, 2);

    // Ethiopian UTC+3 local date check (01:00 AM UTC+3 == 22:00Z previous day)
    const addis1am = new Date('2026-12-03T01:00:00+03:00');
    assert.equal(toLocalDateKey(addis1am), '2026-12-03');
    const parsedDateOnly = parseLocalDate('2026-12-03');
    assert.equal(toLocalDateKey(parsedDateOnly), '2026-12-03');

    // Pure balance resolver check
    const resolved = resolveAuthoritativeMemberBalance(legacyMembers[0], legacyPayments);
    assert.equal(resolved.needsFinancialReview, true);
  });

  it('14. V-P1-01: Handles null, undefined, empty, and invalid payment.createdAt safely without altering records', async () => {
    assert.equal(tryToLocalDateKey(null), null);
    assert.equal(tryToLocalDateKey(undefined), null);
    assert.equal(tryToLocalDateKey(''), null);
    assert.equal(tryToLocalDateKey('not-a-date'), null);

    const todayValid = new Date('2026-12-04T01:30:00+03:00');
    assert.equal(tryToLocalDateKey(todayValid), '2026-12-04');

    const payments = [
      { _id: 'p_valid', member: 'm1', amount: 800, method: 'cash', balanceDue: 0, createdAt: new Date() },
      { _id: 'p_null', member: 'm1', amount: 500, method: 'cash', balanceDue: 0, createdAt: null },
      { _id: 'p_undef', member: 'm1', amount: 300, method: 'cash', balanceDue: 0 },
      { _id: 'p_empty', member: 'm1', amount: 200, method: 'cash', balanceDue: 0, createdAt: '' },
      { _id: 'p_bad', member: 'm1', amount: 100, method: 'cash', balanceDue: 0, createdAt: 'invalid-date' },
    ];
    globalThis.localStorage.setItem('balcha_gym_payments', JSON.stringify(payments));

    const summary = await getFinancialSummary();
    assert.equal(summary.todayRevenue, 800);
    assert.equal(summary.totalRevenue, 1900);
    assert.equal(summary.invalidDatePaymentsCount, 4);

    // Ensure original records in localStorage were not modified or deleted
    const storedAfter = JSON.parse(globalThis.localStorage.getItem('balcha_gym_payments'));
    assert.equal(storedAfter.length, 5);
    assert.equal(storedAfter.find((p) => p._id === 'p_null').createdAt, null);
    assert.equal(storedAfter.find((p) => p._id === 'p_bad').createdAt, 'invalid-date');
  });

  it('15. V-P1-03: Splits active vs archived receivables and active vs archived historical unpaid debt without double counting', async () => {
    const members = [
      {
        _id: 'm_act',
        memberId: 'GYM-0201',
        fullName: 'Active Debtor',
        phone: '0988666661',
        plan: 'yearly',
        joinDate: toLocalDateKey(),
        expiryDate: toLocalDateKey(addDays(new Date(), 100)),
        balanceDue: 3000,
        historicalUnpaidDebt: 1200,
        balanceVersion: 1,
        isArchived: false,
      },
      {
        _id: 'm_arch',
        memberId: 'GYM-0202',
        fullName: 'Archived Debtor',
        phone: '0988666662',
        plan: 'yearly',
        joinDate: toLocalDateKey(),
        expiryDate: toLocalDateKey(addDays(new Date(), 50)),
        balanceDue: 2500,
        historicalUnpaidDebt: 800,
        balanceVersion: 1,
        isArchived: true,
      },
      {
        _id: 'm_rev',
        memberId: 'GYM-0203',
        fullName: 'Review Needed',
        phone: '0988666663',
        plan: 'yearly',
        joinDate: '2025-01-01',
        expiryDate: '2026-01-01',
      },
    ];
    globalThis.localStorage.setItem('balcha_gym_members', JSON.stringify(members));
    globalThis.localStorage.setItem('balcha_gym_payments', JSON.stringify([]));

    const summary = await getFinancialSummary();
    assert.equal(summary.activeBalanceDue, 3000);
    assert.equal(summary.totalBalanceDue, 3000);
    assert.equal(summary.archivedBalanceDue, 2500);
    assert.equal(summary.activeHistoricalUnpaidDebt, 1200);
    assert.equal(summary.archivedHistoricalUnpaidDebt, 800);
    assert.equal(summary.historicalUnpaidDebt, 2000);
    assert.equal(summary.manualReviewMembers.length, 1);
    assert.equal(summary.manualReviewMembers[0].memberId, 'GYM-0203');
  });

  it('16. V-P1-04: Preserves unresolved legacy financial-review flags across renewal until explicitly resolved by owner', async () => {
    // m4 is a legacy yearly member with 0 historical payments (needsFinancialReview: true)
    const m4Before = await getMemberById('m4');
    assert.equal(m4Before.needsFinancialReview, true);

    const renewed = await renewMember('m4', {
      plan: 'yearly',
      amount: 1000,
      method: 'cash',
    });
    assert.equal(renewed.member.balanceDue, 7000);
    assert.equal(renewed.member.balanceVersion, 1);

    const m4AfterRenew = await getMemberById('m4');
    assert.equal(m4AfterRenew.needsFinancialReview, true);

    const summaryAfterRenew = await getFinancialSummary();
    assert.ok(summaryAfterRenew.manualReviewMembers.some((r) => r._id === 'm4'));

    // Receptionist cannot clear financial review flag
    authenticateStaff('0911112233', 'desk');
    await assert.rejects(
      resolveMemberFinancialReview('m4', {
        note: 'Attempt by front desk',
        actor: { id: 'staff-2', name: 'Selam', role: 'front_desk' },
      }),
      /owner authorization required/i
    );

    // Empty note rejected
    authenticateStaff('0911000000', 'admin');
    await assert.rejects(
      resolveMemberFinancialReview('m4', {
        note: '   ',
        actor: { id: 'staff-1', name: 'Balcha', role: 'admin' },
      }),
      /resolution note is required/i
    );

    // Explicit owner resolution clears flag without inventing payments or altering balanceDue
    authenticateStaff('0911000000', 'admin');
    const paymentsBefore = await getPaymentsForMember('m4');
    const resolved = await resolveMemberFinancialReview('m4', {
      note: 'Verified paper receipt archive with owner',
      actor: { id: 'staff-1', name: 'Balcha (Owner)', role: 'admin' },
    });
    assert.equal(resolved.needsFinancialReview, false);
    assert.equal(resolved.balanceDue, 7000);

    const paymentsAfter = await getPaymentsForMember('m4');
    assert.equal(paymentsAfter.length, paymentsBefore.length);

    const summaryAfterResolve = await getFinancialSummary();
    assert.ok(!summaryAfterResolve.manualReviewMembers.some((r) => r._id === 'm4'));
  });
});

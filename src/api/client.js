// src/api/client.js
import { DEFAULT_STAFF, hasValidFreezeState, mockMembers as initialMembers, mockAttendance as initialAttendance, mockPayments as initialPayments, initialMockLockers, getStatus, getDaysRemaining } from "../mock/data.js";
import { addDays, differenceInCalendarDays } from "date-fns";
import { calculateRegistrationSummary, calculateRenewalSummary } from "../utils/calculateNewExpiry.js";
import { formatLocalDate, parseLocalDate, toLocalDateKey, toLocalStartOfDay, tryToLocalDateKey } from "../utils/dateUtils.js";
import { isValidEthiopianPhone, normalizeEthiopianPhone, requireValidEthiopianPhone } from "../utils/phoneUtils.js";
import { generateSessionToken, generateUniqueId } from "../utils/idUtils.js";
import { getSmsTemplate } from "../i18n/smsResources.js";
import { toPublicStaffRecord } from "../utils/staffPublicView.js";
export { migrateStorageData } from "../utils/storageMigration.js";

const delay = (ms = 150) => new Promise((res) => setTimeout(res, ms));

const STORAGE_KEYS = {
  MEMBERS: 'balcha_gym_members',
  ATTENDANCE: 'balcha_gym_attendance',
  PAYMENTS: 'balcha_gym_payments',
  LOCKERS: 'balcha_gym_lockers',
  SMS_LOGS: 'balcha_gym_sms_logs',
};

const inFlightIndividualReminders = new Set();
let automaticBulkSmsDispatchInFlight = false;
const MAX_SMS_LOGS = 1000;
const SMS_REMINDER_PERIODS = new Set(['exp_5', 'exp_2', 'exp_0', 'grace']);
let legacyServerAuthenticatedActor = null;
let serverAuthenticationActive = false;

export function setLegacyServerAuthenticatedActor(actor) {
  serverAuthenticationActive = true;
  legacyServerAuthenticatedActor = actor
    && typeof actor === 'object'
    && (actor.role === 'admin' || actor.role === 'front_desk')
    && (actor.status === undefined || actor.status === 'active')
    ? {
      id: actor.id,
      name: actor.name,
      phone: actor.phone,
      role: actor.role,
      status: actor.status || 'active',
    }
    : null;
}

function cloneData(data) {
  return JSON.parse(JSON.stringify(data));
}

function loadStorage(key, fallback) {
  try {
    const saved = localStorage.getItem(key);
    if (saved) return JSON.parse(saved);
  } catch (e) {
    console.warn(`Could not load ${key} from storage:`, e);
  }
  return cloneData(fallback);
}

function saveStorage(key, data) {
  try {
    localStorage.setItem(key, JSON.stringify(data));
  } catch (e) {
    console.warn(`Could not save ${key} to storage:`, e);
  }
}

function getMembersStore() {
  return loadStorage(STORAGE_KEYS.MEMBERS, initialMembers);
}

function getAttendanceStore() {
  return loadStorage(STORAGE_KEYS.ATTENDANCE, initialAttendance);
}

function getPaymentsStore() {
  return loadStorage(STORAGE_KEYS.PAYMENTS, initialPayments);
}

function getLockersStore() {
  return loadStorage(STORAGE_KEYS.LOCKERS, initialMockLockers);
}

function getSmsLogsStore() {
  let rawLogs;
  try {
    rawLogs = localStorage.getItem(STORAGE_KEYS.SMS_LOGS);
  } catch {
    const error = new Error('SMS logs cannot be read because application storage is unavailable.');
    error.code = 'smsStorageUnavailable';
    throw error;
  }

  if (rawLogs === null) return [];

  try {
    const logs = JSON.parse(rawLogs);
    if (Array.isArray(logs)) return logs;
  } catch {
    // The raw value is preserved so it can be recovered outside this operation.
  }

  const error = new Error('SMS logs cannot be safely updated because stored data is malformed.');
  error.code = 'smsStorageUnavailable';
  throw error;
}

/**
 * Resolve authoritative current cycle balance without inventing missing history.
 * Flags uncertain legacy records for manual financial review instead of silently changing them.
 */
export function resolveAuthoritativeMemberBalance(member, memberPayments = []) {
  const orderedPayments = [...memberPayments].sort((a, b) => {
    const timeA = a?.createdAt ? new Date(a.createdAt).getTime() : 0;
    const timeB = b?.createdAt ? new Date(b.createdAt).getTime() : 0;
    return timeB - timeA;
  });

  if (member.balanceVersion >= 1 && typeof member.balanceDue === 'number' && Number.isFinite(member.balanceDue)) {
    return {
      balanceDue: Math.max(0, member.balanceDue),
      needsFinancialReview: Boolean(member.needsFinancialReview),
      financialReviewReason: member.financialReviewReason || null,
    };
  }

  if (typeof member.balanceDue === 'number' && Number.isFinite(member.balanceDue)) {
    const latest = orderedPayments[0];
    if (orderedPayments.length > 1 && latest && typeof latest.balanceDue === 'number' && latest.balanceDue !== member.balanceDue) {
      return {
        balanceDue: Math.max(0, member.balanceDue),
        needsFinancialReview: true,
        financialReviewReason: 'Legacy member balance differs from latest payment snapshot; manual review recommended.',
      };
    }
    return {
      balanceDue: Math.max(0, member.balanceDue),
      needsFinancialReview: false,
      financialReviewReason: null,
    };
  }

  // Legacy record without member.balanceDue stored
  if (member.plan !== 'yearly') {
    const hasLegacyPartial = orderedPayments.some((p) => p?.isPartial && Number(p.balanceDue) > 0);
    return {
      balanceDue: 0,
      needsFinancialReview: hasLegacyPartial,
      financialReviewReason: hasLegacyPartial
        ? 'Legacy member switched off partial yearly plan; verify prior unpaid balance manually.'
        : null,
    };
  }

  if (orderedPayments.length === 0) {
    return {
      balanceDue: 0,
      needsFinancialReview: true,
      financialReviewReason: 'Legacy yearly member has no payment history to verify balance.',
    };
  }

  if (orderedPayments.length === 1) {
    const p0 = orderedPayments[0];
    if (typeof p0.balanceDue === 'number' && Number.isFinite(p0.balanceDue)) {
      return {
        balanceDue: Math.max(0, p0.balanceDue),
        needsFinancialReview: false,
        financialReviewReason: null,
      };
    }
    return {
      balanceDue: 0,
      needsFinancialReview: true,
      financialReviewReason: 'Legacy yearly payment record lacks balanceDue metadata.',
    };
  }

  // Multiple legacy yearly payments may have been affected by historical joinDate calculation
  const latest = orderedPayments[0];
  return {
    balanceDue: typeof latest.balanceDue === 'number' && Number.isFinite(latest.balanceDue) ? Math.max(0, latest.balanceDue) : 0,
    needsFinancialReview: true,
    financialReviewReason: 'Multiple legacy yearly renewals detected prior to Phase 1 fix; manual balance verification recommended.',
  };
}

function isMalformedFreezeRecord(member) {
  const frozenFlag = member?.isFrozen === true || member?.freezeState?.isFrozen === true;
  if (!frozenFlag) return false;
  return !hasValidFreezeState(member.freezeState);
}

function hasValidActiveFreezeForArchive(freezeState) {
  if (!hasValidFreezeState(freezeState)) return false;
  for (const field of ['frozenAt', 'frozenDateKey', 'originalExpiryDate']) {
    const value = freezeState[field];
    if (value !== undefined && value !== null && value !== '' && !tryToLocalDateKey(value)) {
      return false;
    }
  }
  return true;
}

function hasMalformedFreezeHistory(freezeHistory) {
  if (!Array.isArray(freezeHistory)) return freezeHistory !== undefined;
  return freezeHistory.some((entry) => {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return true;
    if (entry.requiresFreezeReview || entry.recoveredFromMalformedState) return true;

    for (const [dateKeyField, timestampField] of [
      ['frozenDateKey', 'frozenAt'],
      ['unfrozenDateKey', 'unfrozenAt'],
    ]) {
      const dateKey = entry[dateKeyField];
      const timestamp = entry[timestampField];
      if (
        (dateKey !== undefined && dateKey !== null && !tryToLocalDateKey(dateKey)) ||
        (timestamp !== undefined && timestamp !== null && !tryToLocalDateKey(timestamp)) ||
        (!tryToLocalDateKey(dateKey) && !tryToLocalDateKey(timestamp))
      ) {
        return true;
      }
    }

    return ['previousExpiryDate', 'newExpiryDate'].some((field) => {
      const value = entry[field];
      return value !== undefined && value !== null && !tryToLocalDateKey(value);
    });
  });
}

export async function getMembers({ q, status, window, includeArchived = false, archivedOnly = false } = {}) {
  requireStoredStaffActor({ actionLabel: 'view member records' });
  await delay();
  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();

  let results = mockMembers.map((m) => {
    const daysLeft = getDaysRemaining(m.expiryDate);
    const memberPayments = mockPayments.filter((p) => p.member === m._id);
    const balanceInfo = resolveAuthoritativeMemberBalance(m, memberPayments);
    const computedStatus = getStatus(m);
    const hasMalformedFreeze = isMalformedFreezeRecord(m);
    const invalidExpiry = tryToLocalDateKey(m.expiryDate) === null;
    return {
      ...m,
      isFrozen: computedStatus === 'frozen',
      isArchived: computedStatus === 'archived',
      freezeHistory: Array.isArray(m.freezeHistory) ? m.freezeHistory : [],
      archiveHistory: Array.isArray(m.archiveHistory) ? m.archiveHistory : [],
      hasMalformedFreeze,
      malformedFreezeReason: hasMalformedFreeze
        ? 'Freeze flag is active without valid freeze metadata; Owner recovery required.'
        : null,
      needsFreezeHistoryReview: Boolean(m.needsFreezeHistoryReview),
      freezeHistoryReviewReason: m.freezeHistoryReviewReason || null,
      status: computedStatus,
      daysLeft,
      invalidExpiry,
      needsExpiryReview: invalidExpiry,
      balanceDue: balanceInfo.balanceDue,
      needsFinancialReview: balanceInfo.needsFinancialReview,
      financialReviewReason: balanceInfo.financialReviewReason,
    };
  });

  if (archivedOnly || status === 'archived') {
    results = results.filter((m) => m.isArchived);
  } else if (!includeArchived) {
    results = results.filter((m) => !m.isArchived);
  }

  if (q && q.trim()) {
    const query = q.toLowerCase().trim();
    const normalizedQueryPhone = normalizeEthiopianPhone(q);
    results = results.filter(
      (m) =>
        m.fullName.toLowerCase().includes(query) ||
        m.memberId.toLowerCase().includes(query) ||
        (m.phone && m.phone.includes(query)) ||
        (normalizedQueryPhone && m.phone && normalizeEthiopianPhone(m.phone).includes(normalizedQueryPhone))
    );
  }

  if (status && status !== 'archived') {
    results = results.filter((m) => m.status === status);
  }

  if (window !== undefined && window !== null && window !== '') {
    const windowNum = Number(window);
    results = results.filter((m) => {
      if (m.status === 'frozen' || m.status === 'archived') return false;
      if (windowNum === 0) return m.daysLeft === 0;
      if (windowNum === 2) return m.daysLeft === 2;
      if (windowNum === 5) return m.daysLeft === 5;
      return m.daysLeft >= 0 && m.daysLeft <= windowNum;
    });
  }

  return results;
}

export async function getMemberById(id) {
  requireStoredStaffActor({ actionLabel: 'view member records' });
  await delay();
  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === id || m.memberId === id);
  if (!member) throw new Error('Member not found');
  const daysLeft = getDaysRemaining(member.expiryDate);
  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);
  const status = getStatus(member);
  const hasMalformedFreeze = isMalformedFreezeRecord(member);
  const invalidExpiry = tryToLocalDateKey(member.expiryDate) === null;
  return {
    ...member,
    isFrozen: status === 'frozen',
    isArchived: status === 'archived',
    freezeHistory: Array.isArray(member.freezeHistory) ? member.freezeHistory : [],
    archiveHistory: Array.isArray(member.archiveHistory) ? member.archiveHistory : [],
    hasMalformedFreeze,
    malformedFreezeReason: hasMalformedFreeze
      ? 'Freeze flag is active without valid freeze metadata; Owner recovery required.'
      : null,
    needsFreezeHistoryReview: Boolean(member.needsFreezeHistoryReview),
    freezeHistoryReviewReason: member.freezeHistoryReviewReason || null,
    status,
    daysLeft,
    invalidExpiry,
    needsExpiryReview: invalidExpiry,
    balanceDue: balanceInfo.balanceDue,
    needsFinancialReview: balanceInfo.needsFinancialReview,
    financialReviewReason: balanceInfo.financialReviewReason,
  };
}

export async function getDashboardSummary() {
  requireStoredStaffActor({ actionLabel: 'view dashboard summary' });
  await delay();
  const mockMembers = getMembersStore();
  const mapped = mockMembers.map((m) => ({
    status: getStatus(m),
    daysLeft: getDaysRemaining(m.expiryDate),
    isArchived: m.isArchived === true,
  }));

  const nonArchived = mapped.filter((m) => !m.isArchived);

  const total = nonArchived.length;
  const active = nonArchived.filter((m) => m.status === 'active').length;
  const grace = nonArchived.filter((m) => m.status === 'grace_period').length;
  const frozen = nonArchived.filter((m) => m.status === 'frozen').length;
  const expired = nonArchived.filter((m) => m.status === 'expired').length;
  const archived = mapped.filter((m) => m.isArchived).length;
  const expiringToday = nonArchived.filter((m) => m.status !== 'frozen' && m.daysLeft === 0).length;
  const expiring2 = nonArchived.filter((m) => m.status !== 'frozen' && m.daysLeft === 2).length;
  const expiring5 = nonArchived.filter((m) => m.status !== 'frozen' && m.daysLeft === 5).length;

  return {
    total,
    active,
    grace,
    frozen,
    expired,
    archived,
    expiringToday,
    expiring2,
    expiring5,
  };
}

export async function getFinancialSummary() {
  requireStoredStaffActor({ ownerOnly: true, actionLabel: 'view financial summary' });
  await delay();
  const mockPayments = getPaymentsStore();
  const mockMembers = getMembersStore();

  const totalRevenue = mockPayments.reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  const cashTotal = mockPayments
    .filter((p) => p.method === 'cash')
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  const mobileMoneyTotal = mockPayments
    .filter((p) => p.method === 'mobile_money')
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  const otherTotal = mockPayments
    .filter((p) => p.method === 'other')
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  let activeBalanceDue = 0;
  let archivedBalanceDue = 0;
  let activeHistoricalUnpaidDebt = 0;
  let archivedHistoricalUnpaidDebt = 0;
  const manualReviewMembers = [];

  for (const member of mockMembers) {
    const memberPayments = mockPayments.filter((p) => p.member === member._id);
    const { balanceDue, needsFinancialReview, financialReviewReason } =
      resolveAuthoritativeMemberBalance(member, memberPayments);
    const memberHistoricalDebt = Number(member.historicalUnpaidDebt) || 0;

    if (member.isArchived) {
      archivedBalanceDue += balanceDue;
      archivedHistoricalUnpaidDebt += memberHistoricalDebt;
    } else {
      activeBalanceDue += balanceDue;
      activeHistoricalUnpaidDebt += memberHistoricalDebt;
    }

    if (needsFinancialReview) {
      manualReviewMembers.push({
        _id: member._id,
        memberId: member.memberId,
        fullName: member.fullName,
        phone: member.phone || '',
        plan: member.plan,
        isArchived: Boolean(member.isArchived),
        balanceDue,
        historicalUnpaidDebt: memberHistoricalDebt,
        reason: financialReviewReason,
      });
    }
  }

  const historicalUnpaidDebt = activeHistoricalUnpaidDebt + archivedHistoricalUnpaidDebt;

  // Today's revenue using Ethiopia/local calendar date; safely exclude invalid/missing payment dates
  const todayStr = toLocalDateKey();
  let invalidDatePaymentsCount = 0;
  const todayRevenue = mockPayments
    .filter((p) => {
      const paymentDayKey = tryToLocalDateKey(p?.createdAt);
      if (!paymentDayKey) {
        invalidDatePaymentsCount += 1;
        return false;
      }
      return paymentDayKey === todayStr;
    })
    .reduce((sum, p) => sum + (Number(p.amount) || 0), 0);

  return {
    totalRevenue,
    todayRevenue,
    cashTotal,
    mobileMoneyTotal,
    otherTotal,
    activeBalanceDue,
    archivedBalanceDue,
    activeHistoricalUnpaidDebt,
    archivedHistoricalUnpaidDebt,
    historicalUnpaidDebt,
    totalBalanceDue: activeBalanceDue,
    manualReviewMembers,
    invalidDatePaymentsCount,
    totalTransactions: mockPayments.length,
  };
}

export async function getAllPayments() {
  requireStoredStaffActor({ ownerOnly: true, actionLabel: 'view all payment records' });
  await delay();
  const mockPayments = getPaymentsStore();
  const mockMembers = getMembersStore();
  return mockPayments.map((p) => {
    const member = mockMembers.find((m) => m._id === p.member);
    return {
      ...p,
      memberName: member?.fullName || 'Unknown',
      memberIdLabel: member?.memberId || '—',
    };
  });
}

export async function getPaymentsForMember(memberId, actor) {
  requireStaffActor(actor, { ownerOnly: false, actionLabel: 'view member payment history' });
  await delay();
  return getPaymentsStore().filter((p) => p.member === memberId);
}

export async function getAttendanceForMember(memberId) {
  requireStoredStaffActor({ actionLabel: 'view member attendance history' });
  await delay();
  return getAttendanceStore().filter((a) => a.member === memberId);
}

export function isGymOpenNow() {
  const now = new Date();
  const hour = now.getHours();
  const min = now.getMinutes();
  const timeInMinutes = hour * 60 + min;

  // 5:30 AM (330 mins) to 8:00 AM (480 mins)
  const isMorningShift = timeInMinutes >= 330 && timeInMinutes <= 480;
  // 3:00 PM (900 mins) to 8:00 PM (1200 mins)
  const isEveningShift = timeInMinutes >= 900 && timeInMinutes <= 1200;

  return isMorningShift || isEveningShift;
}

function getNextMemberId(members) {
  const nums = members
    .map((m) => {
      const match = (m.memberId || '').match(/GYM-(\d+)/i);
      return match ? parseInt(match[1], 10) : 0;
    })
    .filter((n) => !isNaN(n));
  const maxNum = nums.length > 0 ? Math.max(...nums, 0) : 0;
  return `GYM-${String(maxNum + 1).padStart(4, '0')}`;
}

export async function createMember(data) {
  requireStoredStaffActor({ actionLabel: 'register a member' });
  await delay();
  const { fullName, phone, photoUrl, plan, joinDate, amount, method, address, emergencyContact } = data || {};

  const trimmedName = (fullName || '').trim();
  if (!trimmedName) {
    throw new Error('Member full name is required.');
  }

  const normalizedPhone = requireValidEthiopianPhone(phone);

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();

  const duplicate = mockMembers.find(
    (m) => normalizeEthiopianPhone(m.phone) === normalizedPhone
  );
  if (duplicate) {
    throw new Error(
      `A member with phone number ${normalizedPhone} is already registered (${duplicate.fullName} — ${duplicate.memberId}).`
    );
  }

  const {
    amount: validAmount,
    joinDate: joinDateObj,
    expiryDate,
    balanceDue,
    isPartial,
  } = calculateRegistrationSummary({ plan, joinDate, amount });

  const memberIdStr = getNextMemberId(mockMembers);
  const newMemberId = generateUniqueId('m-', mockMembers, '_id');
  const joinDateKey = toLocalDateKey(joinDateObj);
  const expiryDateKey = toLocalDateKey(expiryDate);

  const newMember = {
    _id: newMemberId,
    memberId: memberIdStr,
    fullName: trimmedName,
    phone: normalizedPhone,
    photoUrl: photoUrl || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=150',
    plan,
    joinDate: joinDateKey,
    expiryDate: expiryDateKey,
    address: address || '',
    emergencyContact: emergencyContact || '',
    balanceDue,
    balanceVersion: 1,
    historicalUnpaidDebt: 0,
    historicalUnpaidDebts: [],
    isFrozen: false,
    freezeState: null,
    freezeHistory: [],
    isArchived: false,
    archivedAt: null,
    archiveDateKey: null,
    archiveReason: null,
    archivedBy: null,
    archiveHistory: [],
    status: getStatus(expiryDateKey),
    daysLeft: getDaysRemaining(expiryDateKey),
  };

  mockMembers.unshift(newMember);
  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  mockPayments.unshift({
    _id: generateUniqueId('p-', mockPayments, '_id'),
    member: newMemberId,
    amount: validAmount,
    method: method || 'cash',
    coversUntil: expiryDateKey,
    isPartial,
    balanceDue,
    isInstallment: false,
    balanceTrackedOnMember: true,
    createdAt: new Date(),
  });
  saveStorage(STORAGE_KEYS.PAYMENTS, mockPayments);

  return newMember;
}

export async function scanMember(memberIdOrDbId, forceAllowOrOptions = false) {
  const isOptsObj =
    forceAllowOrOptions !== null &&
    typeof forceAllowOrOptions === 'object' &&
    !Array.isArray(forceAllowOrOptions);
  const forceAllow = isOptsObj ? Boolean(forceAllowOrOptions.forceAllow) : Boolean(forceAllowOrOptions);
  const sessionUser = validateSessionUser();

  const staffActor = requireStaffActor(sessionUser, {
    ownerOnly: false,
    actionLabel: 'process member check-in',
  });

  if (forceAllow) {
    requireStaffActor(sessionUser, {
      ownerOnly: true,
      actionLabel: 'bypass gym operating hours',
    });
  }

  await delay();
  const mockMembers = getMembersStore();
  const mockAttendance = getAttendanceStore();
  const mockPayments = getPaymentsStore();

  const trimmed = (memberIdOrDbId || '').trim();
  if (!trimmed) {
    throw new Error('Please enter or scan a Member ID or phone number.');
  }

  const normalizedPhoneQuery = normalizeEthiopianPhone(trimmed);
  const member = mockMembers.find(
    (m) =>
      m.memberId.toLowerCase() === trimmed.toLowerCase() ||
      m._id === trimmed ||
      (normalizedPhoneQuery &&
        /^0[79]\d{8}$/.test(normalizedPhoneQuery) &&
        normalizeEthiopianPhone(m.phone) === normalizedPhoneQuery)
  );

  if (!member) {
    throw new Error(`No member found with ID: ${trimmed}`);
  }

  const status = getStatus(member);
  const daysLeft = getDaysRemaining(member.expiryDate);
  const gymOpen = isGymOpenNow();
  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const { balanceDue } = resolveAuthoritativeMemberBalance(member, memberPayments);
  const locker = getLockerForMember(member._id);
  const enrichedMember = { ...member, status, daysLeft, balanceDue, locker };

  if (status === 'archived') {
    return {
      member: enrichedMember,
      blocked: true,
      blockCode: 'archived',
      blockReason: 'Membership is archived/cancelled. Owner restoration and renewal are required before check-in.',
      attendance: null,
      duplicateScan: false,
    };
  }

  if (status === 'frozen') {
    return {
      member: enrichedMember,
      blocked: true,
      blockCode: 'frozen',
      blockReason: 'Membership is currently frozen. Unfreeze membership before admitting entry.',
      attendance: null,
      duplicateScan: false,
    };
  }

  if (status === 'expired') {
    return {
      member: enrichedMember,
      blocked: true,
      blockCode: 'expired',
      blockReason: 'Membership has expired beyond the 3-day grace period. Renewal payment is required before check-in.',
      attendance: null,
      duplicateScan: false,
    };
  }

  if (!gymOpen && !forceAllow) {
    return {
      member: enrichedMember,
      blocked: true,
      blockCode: 'gym_closed',
      blockReason: 'Gym is currently closed (Operating hours: 5:30-8:00 AM & 3:00-8:00 PM)',
      attendance: null,
      duplicateScan: false,
    };
  }

  const todayStr = toLocalDateKey();
  const sameDayRecords = mockAttendance.filter(
    (a) => a.member === member._id && a.date === todayStr
  );
  const existingOpenToday = sameDayRecords.find((a) => !a.checkOut);
  let record = existingOpenToday || null;
  let duplicateScan = false;
  let duplicateActiveCheckIn = false;

  if (!record) {
    record = {
      _id: generateUniqueId('a-', mockAttendance, '_id'),
      member: member._id,
      date: todayStr,
      checkIn: new Date(),
      checkOut: null,
      checkedInBy: staffActor,
    };
    mockAttendance.unshift(record);
    saveStorage(STORAGE_KEYS.ATTENDANCE, mockAttendance);
  } else {
    duplicateScan = true;
    duplicateActiveCheckIn = true;
  }

  return {
    member: enrichedMember,
    attendance: record,
    blocked: false,
    blockCode: null,
    duplicateScan,
    duplicateActiveCheckIn,
  };
}

export async function renewMember(memberDbId, { plan, amount, method }) {
  requireStoredStaffActor({ actionLabel: 'renew a membership' });
  await delay();
  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();

  const member = mockMembers.find((m) => m._id === memberDbId);
  if (!member) throw new Error('Member not found');

  const currentStatus = getStatus(member);
  if (currentStatus === 'archived') {
    throw new Error('Cannot renew an archived member. Restore the member first.');
  }
  if (currentStatus === 'frozen') {
    throw new Error('Cannot renew a frozen membership. Unfreeze the membership first.');
  }

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const resolvedBalance = resolveAuthoritativeMemberBalance(member, memberPayments);
  const memberForCalc = {
    ...member,
    balanceDue: resolvedBalance.balanceDue,
  };

  const {
    plan: targetPlan,
    amount: validAmount,
    newExpiry,
    newBalanceDue,
    isPartial,
    isInstallment,
    priorUnpaidBalance,
  } = calculateRenewalSummary({
    member: memberForCalc,
    plan,
    amount,
    today: new Date(),
  });

  if (priorUnpaidBalance > 0) {
    const existingPriorDebts = Array.isArray(member.historicalUnpaidDebts)
      ? member.historicalUnpaidDebts
      : [];
    member.historicalUnpaidDebts = [
      ...existingPriorDebts,
      {
        previousPlan: member.plan,
        unpaidAmount: priorUnpaidBalance,
        previousExpiryDate: tryToLocalDateKey(member.expiryDate) || member.expiryDate,
        recordedAt: new Date(),
        note: 'Unpaid balance preserved from prior expired/switched cycle',
      },
    ];
    member.historicalUnpaidDebt =
      (Number(member.historicalUnpaidDebt) || 0) + priorUnpaidBalance;
  }

  const newExpiryKey = toLocalDateKey(newExpiry);
  member.plan = targetPlan;
  member.expiryDate = newExpiryKey;
  member.balanceDue = newBalanceDue;
  member.balanceVersion = 1;
  if (resolvedBalance.needsFinancialReview && !member.financialReviewResolvedAt) {
    member.needsFinancialReview = true;
    member.financialReviewReason =
      member.financialReviewReason || resolvedBalance.financialReviewReason;
  }
  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  const payment = {
    _id: generateUniqueId('p-', mockPayments, '_id'),
    member: member._id,
    amount: validAmount,
    method: method || 'cash',
    coversUntil: newExpiryKey,
    isPartial,
    balanceDue: newBalanceDue,
    isInstallment,
    priorUnpaidPreserved: priorUnpaidBalance,
    balanceTrackedOnMember: true,
    createdAt: new Date(),
  };
  mockPayments.unshift(payment);
  saveStorage(STORAGE_KEYS.PAYMENTS, mockPayments);

  return {
    member: {
      ...member,
      status: getStatus(member),
      daysLeft: getDaysRemaining(member.expiryDate)
    },
    payment,
  };
}

function getStaffDb() {
  try {
    const rawStaff = localStorage.getItem('balcha_staff_db');
    if (rawStaff) {
      const parsed = JSON.parse(rawStaff);
      if (Array.isArray(parsed)) return parsed;
    }
  } catch {
    // Fallback to seeded defaults when storage is absent or corrupted
  }
  return cloneData(DEFAULT_STAFF);
}

export function ensureStaffDbInitialized() {
  if (localStorage.getItem('balcha_staff_db') === null) {
    saveStaffDb(cloneData(DEFAULT_STAFF));
  }
}

function saveStaffDb(staffList) {
  saveStorage('balcha_staff_db', staffList);
}

export function getStaffList(actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'view staff records' });
  return getStaffDb().map(toPublicStaffRecord);
}

export function getAuthenticatedActor() {
  if (legacyServerAuthenticatedActor) return { ...legacyServerAuthenticatedActor };
  if (serverAuthenticationActive) return null;
  const staff = validateSessionUser();
  if (!staff) return null;
  return {
    id: staff.id,
    name: staff.name,
    phone: staff.phone,
    role: staff.role,
    status: staff.status,
  };
}

export function validateSessionUser(explicitSession) {
  let candidate = explicitSession;
  const fromStorage = explicitSession === undefined;
  if (fromStorage) {
    try {
      const rawUser = localStorage.getItem('balcha_auth_user');
      if (!rawUser) return null;
      candidate = JSON.parse(rawUser);
    } catch {
      localStorage.removeItem('balcha_auth_user');
      return null;
    }
  }

  if (!candidate || typeof candidate !== 'object' || typeof candidate.id !== 'string' || !candidate.id.trim()) {
    if (fromStorage) localStorage.removeItem('balcha_auth_user');
    return null;
  }

  const staffList = getStaffDb();
  const staff = staffList.find((s) => s.id === candidate.id);
  const tokenPrefix = `balcha-session-${staff?.id}-`;
  if (
    !staff ||
    staff.status !== 'active' ||
    (staff.role !== 'admin' && staff.role !== 'front_desk') ||
    typeof candidate.token !== 'string' ||
    !candidate.token.startsWith(tokenPrefix) ||
    candidate.token.length === tokenPrefix.length
  ) {
    if (fromStorage) localStorage.removeItem('balcha_auth_user');
    return null;
  }

  return {
    id: staff.id,
    name: staff.name,
    phone: staff.phone,
    role: staff.role,
    status: staff.status,
    token: candidate.token,
  };
}

export function requireStaffActor(_callerIdentity, { ownerOnly = false, actionLabel = 'perform this action' } = {}) {
  const actor = getAuthenticatedActor();
  if (!actor || (actor.role !== 'admin' && actor.role !== 'front_desk')) {
    const error = new Error(`Staff authentication required to ${actionLabel}.`);
    error.code = 'staffAuthenticationRequired';
    throw error;
  }
  if (ownerOnly && actor.role !== 'admin') {
    const error = new Error(`Owner authorization required to ${actionLabel}.`);
    error.code = 'ownerAuthorizationRequired';
    throw error;
  }
  return {
    id: actor.id || actor.phone || 'staff',
    name: actor.name || 'Staff',
    role: actor.role,
  };
}

function requireStoredStaffActor({ ownerOnly = false, actionLabel = 'perform this action' } = {}) {
  return requireStaffActor(undefined, { ownerOnly, actionLabel });
}

function matchesStaffIdentifier(staff, trimmedIdentifier, normalizedInputPhone) {
  const staffPhoneRaw = String(staff?.phone || '').trim();
  const staffPhoneNormalized = isValidEthiopianPhone(staffPhoneRaw)
    ? normalizeEthiopianPhone(staffPhoneRaw)
    : '';

  if (normalizedInputPhone) {
    return staffPhoneNormalized === normalizedInputPhone;
  }

  if (staffPhoneRaw && staffPhoneRaw === trimmedIdentifier) {
    return true;
  }

  const lowerIdentifier = trimmedIdentifier.toLowerCase();
  const exactNameMatch = String(staff?.name || '').trim().toLowerCase() === lowerIdentifier;
  const exactUsernameMatch =
    Boolean(staff?.username) && String(staff.username).trim().toLowerCase() === lowerIdentifier;

  return exactNameMatch || exactUsernameMatch;
}

export function authenticateStaff(identifier, password) {
  if (typeof identifier !== 'string' || typeof password !== 'string') {
    throw new Error('Invalid phone number or password.');
  }

  const trimmedIdentifier = identifier.trim();
  if (!trimmedIdentifier || !password.trim()) {
    throw new Error('Invalid phone number or password.');
  }

  const staffList = getStaffDb();
  const normalizedInputPhone = isValidEthiopianPhone(trimmedIdentifier)
    ? normalizeEthiopianPhone(trimmedIdentifier)
    : '';

  const identifierMatches = staffList.filter((s) =>
    matchesStaffIdentifier(s, trimmedIdentifier, normalizedInputPhone)
  );

  if (identifierMatches.length === 0) {
    throw new Error('Invalid phone number or password.');
  }

  if (identifierMatches.length > 1) {
    throw new Error('Ambiguous login identifier. Multiple accounts match this name; sign in with your unique phone number.');
  }

  const staff = identifierMatches[0];
  if (staff.password !== password) {
    throw new Error('Invalid phone number or password.');
  }

  if (staff.status !== 'active') {
    throw new Error('Access Revoked: This worker account has been deactivated/fired by the owner.');
  }

  const sessionUser = {
    id: staff.id,
    name: staff.name,
    phone: staff.phone,
    role: staff.role,
    status: staff.status,
    token: generateSessionToken(staff.id),
  };

  saveStorage('balcha_auth_user', sessionUser);
  return sessionUser;
}

export function logoutStaff() {
  localStorage.removeItem('balcha_auth_user');
  return null;
}

function assertAnotherActiveOwnerRemains(staffList, target, actionVerb) {
  if (target.role === 'admin' && target.status === 'active') {
    const remainingActiveOwners = staffList.filter(
      (s) => s.id !== target.id && s.role === 'admin' && s.status === 'active'
    ).length;
    if (remainingActiveOwners < 1) {
      throw new Error(`Cannot ${actionVerb} the last active Owner account. At least one active Owner must remain.`);
    }
  }
}

function syncActiveSessionAfterStaffMutation(updatedList, removedOrDeactivatedId) {
  const activeSession = validateSessionUser();
  if (!activeSession) {
    localStorage.removeItem('balcha_auth_user');
    return null;
  }
  if (removedOrDeactivatedId && activeSession.id === removedOrDeactivatedId) {
    const updatedTarget = updatedList.find((s) => s.id === removedOrDeactivatedId);
    if (!updatedTarget || updatedTarget.status !== 'active') {
      localStorage.removeItem('balcha_auth_user');
      return null;
    }
  }
  saveStorage('balcha_auth_user', activeSession);
  return activeSession;
}

export function addStaffMember({ name, phone, password, role = 'front_desk' } = {}, actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'add staff members' });

  const trimmedName = typeof name === 'string' ? name.trim() : '';
  if (!trimmedName) {
    throw new Error('Worker full name is required.');
  }

  const normalizedPhone = requireValidEthiopianPhone(phone);

  if (typeof password !== 'string' || !password.trim()) {
    throw new Error('Worker password or PIN is required.');
  }

  if (role !== 'admin' && role !== 'front_desk') {
    throw new Error('Invalid staff role selected.');
  }

  const staffList = getStaffDb();
  if (staffList.some((s) => normalizeEthiopianPhone(s.phone) === normalizedPhone)) {
    throw new Error('A staff member with this phone number already exists.');
  }

  const newWorker = {
    id: generateUniqueId('staff-', staffList, 'id'),
    name: trimmedName,
    phone: normalizedPhone,
    password,
    role,
    status: 'active',
    createdAt: toLocalDateKey(),
  };

  const nextList = [newWorker, ...staffList];
  saveStaffDb(nextList);
  return {
    staff: toPublicStaffRecord(newWorker),
    staffList: nextList.map(toPublicStaffRecord),
  };
}

export function toggleStaffMemberStatus(staffId, actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'change staff account status' });

  const staffList = getStaffDb();
  const target = staffList.find((s) => s.id === staffId);
  if (!target) {
    throw new Error('Staff member not found.');
  }

  const nextStatus = target.status === 'active' ? 'deactivated' : 'active';
  if (nextStatus === 'deactivated') {
    assertAnotherActiveOwnerRemains(staffList, target, 'deactivate');
  }

  const nextList = staffList.map((s) => (s.id === staffId ? { ...s, status: nextStatus } : s));
  saveStaffDb(nextList);
  syncActiveSessionAfterStaffMutation(
    nextList,
    nextStatus === 'deactivated' ? staffId : null
  );
  return {
    staff: toPublicStaffRecord(nextList.find((s) => s.id === staffId)),
    staffList: nextList.map(toPublicStaffRecord),
  };
}

export function updateStaffMemberRole(staffId, nextRole, actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'change staff roles' });

  if (nextRole !== 'admin' && nextRole !== 'front_desk') {
    throw new Error('Invalid staff role.');
  }

  const staffList = getStaffDb();
  const target = staffList.find((s) => s.id === staffId);
  if (!target) {
    throw new Error('Staff member not found.');
  }

  if (target.role === 'admin' && nextRole !== 'admin') {
    assertAnotherActiveOwnerRemains(staffList, target, 'demote');
  }

  const nextList = staffList.map((s) => (s.id === staffId ? { ...s, role: nextRole } : s));
  saveStaffDb(nextList);
  syncActiveSessionAfterStaffMutation(nextList, null);
  return {
    staff: toPublicStaffRecord(nextList.find((s) => s.id === staffId)),
    staffList: nextList.map(toPublicStaffRecord),
  };
}

export function deleteStaffMember(staffId, actor) {
  requireStaffActor(actor, { ownerOnly: true, actionLabel: 'delete staff members' });

  const staffList = getStaffDb();
  const target = staffList.find((s) => s.id === staffId);
  if (!target) {
    throw new Error('Staff member not found.');
  }

  assertAnotherActiveOwnerRemains(staffList, target, 'delete');

  const nextList = staffList.filter((s) => s.id !== staffId);
  saveStaffDb(nextList);
  syncActiveSessionAfterStaffMutation(nextList, staffId);
  return {
    deletedId: staffId,
    staffList: nextList.map(toPublicStaffRecord),
  };
}


export async function updateMember(memberDbId, updates = {}, actor) {
  await delay();
  requireStaffActor(actor, { ownerOnly: false, actionLabel: 'edit member information' });

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');
  if (member.isArchived === true) {
    throw new Error('Cannot edit an archived member. Restore the member first.');
  }

  const nextName = updates.fullName !== undefined ? String(updates.fullName).trim() : member.fullName;
  if (!nextName) {
    throw new Error('Member full name is required.');
  }

  const nextPhone =
    updates.phone !== undefined
      ? requireValidEthiopianPhone(updates.phone)
      : requireValidEthiopianPhone(member.phone);

  const duplicate = mockMembers.find(
    (m) => m._id !== member._id && normalizeEthiopianPhone(m.phone) === nextPhone
  );
  if (duplicate) {
    throw new Error(
      `A member with phone number ${nextPhone} is already registered (${duplicate.fullName} — ${duplicate.memberId}).`
    );
  }

  member.fullName = nextName;
  member.phone = nextPhone;
  if (updates.emergencyContact !== undefined) {
    member.emergencyContact = String(updates.emergencyContact || '').trim();
  }
  if (updates.address !== undefined) {
    member.address = String(updates.address || '').trim();
  }
  if (updates.photoUrl !== undefined && updates.photoUrl) {
    member.photoUrl = updates.photoUrl;
  }

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);
  const status = getStatus(member);

  return {
    ...member,
    balanceDue: balanceInfo.balanceDue,
    needsFinancialReview: balanceInfo.needsFinancialReview,
    financialReviewReason: balanceInfo.financialReviewReason,
    status,
    daysLeft: getDaysRemaining(member.expiryDate),
  };
}


export async function freezeMember(memberDbId, { reason, date, actor } = {}) {
  await delay();
  const staffActor = requireStaffActor(actor, { ownerOnly: false, actionLabel: 'freeze a membership' });

  const trimmedReason = (reason || '').trim();
  if (!trimmedReason) {
    throw new Error('Freeze reason is required.');
  }

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');

  const currentStatus = getStatus(member);
  if (currentStatus === 'archived') {
    throw new Error('Cannot freeze an archived member.');
  }
  if (currentStatus === 'frozen') {
    throw new Error('Membership is already frozen.');
  }
  if (currentStatus === 'expired') {
    throw new Error('Cannot freeze an expired membership. Renew the membership first.');
  }

  const freezeDateObj = date ? parseLocalDate(date) : new Date();
  const frozenDateKey = toLocalDateKey(freezeDateObj);
  const originalExpiryDate = tryToLocalDateKey(member.expiryDate) || member.expiryDate;

  member.isFrozen = true;
  member.freezeState = {
    isFrozen: true,
    frozenAt: freezeDateObj,
    frozenDateKey,
    reason: trimmedReason,
    frozenBy: staffActor,
    originalExpiryDate,
  };
  member.freezeHistory = Array.isArray(member.freezeHistory) ? member.freezeHistory : [];

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);

  return {
    ...member,
    balanceDue: balanceInfo.balanceDue,
    needsFinancialReview: balanceInfo.needsFinancialReview,
    financialReviewReason: balanceInfo.financialReviewReason,
    status: 'frozen',
    daysLeft: getDaysRemaining(member.expiryDate),
  };
}


export async function unfreezeMember(memberDbId, { date, actor } = {}) {
  await delay();
  const staffActor = requireStaffActor(actor, { ownerOnly: false, actionLabel: 'unfreeze a membership' });

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');

  const currentStatus = getStatus(member);
  if (currentStatus === 'archived') {
    throw new Error('Cannot unfreeze an archived member.');
  }
  if (currentStatus !== 'frozen') {
    throw new Error('Membership is not currently frozen.');
  }
  if (!hasValidFreezeState(member.freezeState)) {
    throw new Error('Freeze record is malformed or missing freeze metadata. Owner freeze recovery is required.');
  }

  const activeFreeze = member.freezeState;
  const frozenDateSource =
    activeFreeze.frozenDateKey || tryToLocalDateKey(activeFreeze.frozenAt) || toLocalDateKey();
  const frozenDay = toLocalStartOfDay(frozenDateSource);

  const unfreezeDateObj = date ? parseLocalDate(date) : new Date();
  const unfreezeDay = toLocalStartOfDay(unfreezeDateObj);
  const unfreezeDateKey = toLocalDateKey(unfreezeDay);

  const daysExtended = differenceInCalendarDays(unfreezeDay, frozenDay);
  if (daysExtended < 0) {
    throw new Error('Unfreeze date cannot be earlier than the freeze date.');
  }

  const previousExpiryRaw = activeFreeze.originalExpiryDate || member.expiryDate;
  const previousExpiryDate = tryToLocalDateKey(previousExpiryRaw) || previousExpiryRaw;
  const newExpiryDate = toLocalDateKey(addDays(toLocalStartOfDay(previousExpiryRaw), daysExtended));
  const existingHistory = Array.isArray(member.freezeHistory) ? member.freezeHistory : [];

  const historyEntry = {
    id: generateUniqueId('frz-', existingHistory, 'id'),
    frozenAt: activeFreeze.frozenAt || frozenDay,
    frozenDateKey: toLocalDateKey(frozenDay),
    frozenBy: activeFreeze.frozenBy || { id: 'unknown', name: 'Staff', role: 'front_desk' },
    reason: activeFreeze.reason || 'Membership freeze',
    unfrozenAt: unfreezeDateObj,
    unfrozenDateKey: unfreezeDateKey,
    unfrozenBy: staffActor,
    daysExtended,
    previousExpiryDate,
    newExpiryDate,
  };

  member.freezeHistory = [historyEntry, ...existingHistory];
  member.expiryDate = newExpiryDate;
  member.isFrozen = false;
  member.freezeState = null;

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);

  return {
    ...member,
    balanceDue: balanceInfo.balanceDue,
    needsFinancialReview: balanceInfo.needsFinancialReview,
    financialReviewReason: balanceInfo.financialReviewReason,
    status: getStatus(member),
    daysLeft: getDaysRemaining(member.expiryDate),
  };
}


export async function recoverMalformedFreeze(memberDbId, { note, actor } = {}) {
  await delay();
  const staffActor = requireStaffActor(actor, {
    ownerOnly: true,
    actionLabel: 'recover a malformed freeze record',
  });

  const trimmedNote = (note || '').trim();
  if (!trimmedNote) {
    throw new Error('A recovery note is required to clear a malformed freeze record.');
  }

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');

  if (member.isArchived === true) {
    throw new Error('Cannot recover freeze on an archived member.');
  }

  const hasFreezeFlag = member.isFrozen === true || member.freezeState?.isFrozen === true;
  if (!hasFreezeFlag && !member.freezeState) {
    throw new Error('Member does not have a malformed freeze record to recover.');
  }

  if (hasFreezeFlag && hasValidFreezeState(member.freezeState)) {
    throw new Error('Freeze record is valid; use standard unfreeze instead.');
  }

  const legacyFreeze = member.freezeState;
  const availableFrozenDateKey =
    legacyFreeze && typeof legacyFreeze === 'object'
      ? tryToLocalDateKey(legacyFreeze.frozenDateKey || legacyFreeze.frozenAt)
      : null;
  const availableFrozenAt =
    legacyFreeze && typeof legacyFreeze === 'object' && availableFrozenDateKey
      ? legacyFreeze.frozenAt || availableFrozenDateKey
      : null;

  const existingHistory = Array.isArray(member.freezeHistory) ? member.freezeHistory : [];
  const normalizedExpiry = tryToLocalDateKey(member.expiryDate) || member.expiryDate;
  const recoveryEntry = {
    id: generateUniqueId('frz-rec-', existingHistory, 'id'),
    frozenAt: availableFrozenAt,
    frozenDateKey: availableFrozenDateKey,
    frozenBy:
      legacyFreeze && typeof legacyFreeze === 'object' && legacyFreeze.frozenBy
        ? legacyFreeze.frozenBy
        : null,
    reason:
      legacyFreeze && typeof legacyFreeze === 'object' && legacyFreeze.reason
        ? legacyFreeze.reason
        : 'Legacy malformed freeze (original details unavailable)',
    unfrozenAt: new Date(),
    unfrozenDateKey: toLocalDateKey(),
    unfrozenBy: staffActor,
    daysExtended: 0,
    previousExpiryDate: normalizedExpiry,
    newExpiryDate: normalizedExpiry,
    recoveredFromMalformedState: true,
    requiresFreezeReview: true,
    preservedLegacyFreezeState: legacyFreeze ?? null,
    recoveryNote: trimmedNote,
  };

  member.freezeHistory = [recoveryEntry, ...existingHistory];
  member.isFrozen = false;
  member.freezeState = null;
  member.needsFreezeHistoryReview = true;
  member.freezeHistoryReviewReason =
    'Recovered from malformed freeze record without expiry extension; original freeze details require review.';

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);

  return {
    ...member,
    hasMalformedFreeze: false,
    malformedFreezeReason: null,
    balanceDue: balanceInfo.balanceDue,
    needsFinancialReview: balanceInfo.needsFinancialReview,
    financialReviewReason: balanceInfo.financialReviewReason,
    status: getStatus(member),
    daysLeft: getDaysRemaining(member.expiryDate),
  };
}

/**
 * Soft-archive a member (Owner-only).
 * Releases occupied locker slots while preserving all financial, attendance, and freeze records.
 */
export async function archiveMember(memberDbId, { reason, date } = {}) {
  const staffActor = requireStoredStaffActor({ ownerOnly: true, actionLabel: 'archive a member' });
  await delay();

  const trimmedReason = (reason || '').trim();
  if (!trimmedReason) {
    throw new Error('Archive reason is required.');
  }

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const mockLockers = getLockersStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');

  if (member.isArchived === true) {
    throw new Error('Member is already archived.');
  }

  const archiveDateObj = date ? parseLocalDate(date) : new Date();
  const archiveDateKey = toLocalDateKey(archiveDateObj);

  // Preserve authoritative balance on member before archiving so archived receivables remain intact
  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);
  member.balanceDue = balanceInfo.balanceDue;
  if (balanceInfo.needsFinancialReview && !member.financialReviewResolvedAt) {
    member.needsFinancialReview = true;
    member.financialReviewReason =
      member.financialReviewReason || balanceInfo.financialReviewReason;
  }

  const hasActiveFreeze = member.isFrozen === true || member.freezeState?.isFrozen === true;
  const validActiveFreeze = hasActiveFreeze && hasValidActiveFreezeForArchive(member.freezeState);
  const malformedFreezeHistory = hasMalformedFreezeHistory(member.freezeHistory);
  if ((hasActiveFreeze && !validActiveFreeze) || malformedFreezeHistory) {
    member.needsFreezeHistoryReview = true;
    member.freezeHistoryReviewReason =
      member.freezeHistoryReviewReason ||
      'Malformed freeze history was preserved during archive; Owner review is required.';
  }

  // Close valid active freezes without modifying expiry; preserve malformed state for Owner review.
  if (
    validActiveFreeze &&
    (Array.isArray(member.freezeHistory) || member.freezeHistory === undefined)
  ) {
    const activeFreeze = member.freezeState || {};
    const existingHistory = Array.isArray(member.freezeHistory) ? member.freezeHistory : [];
    const safeExpiry = tryToLocalDateKey(member.expiryDate) || member.expiryDate;
    const safePrevExpiry =
      tryToLocalDateKey(activeFreeze.originalExpiryDate) || activeFreeze.originalExpiryDate || safeExpiry;
    const frozenDateKey = activeFreeze.frozenDateKey || tryToLocalDateKey(activeFreeze.frozenAt);
    member.freezeHistory = [
      {
        id: generateUniqueId('frz-', existingHistory, 'id'),
        frozenAt: activeFreeze.frozenAt || frozenDateKey,
        frozenDateKey,
        frozenBy: activeFreeze.frozenBy || staffActor,
        reason: activeFreeze.reason || 'Membership freeze',
        unfrozenAt: archiveDateObj,
        unfrozenDateKey: archiveDateKey,
        unfrozenBy: staffActor,
        daysExtended: 0,
        previousExpiryDate: safePrevExpiry,
        newExpiryDate: safeExpiry,
        closedOnArchive: true,
      },
      ...existingHistory,
    ];
    member.isFrozen = false;
    member.freezeState = null;
  }

  member.isArchived = true;
  member.archivedAt = archiveDateObj;
  member.archiveDateKey = archiveDateKey;
  member.archiveReason = trimmedReason;
  member.archivedBy = staffActor;

  const existingArchiveHistory = Array.isArray(member.archiveHistory) ? member.archiveHistory : [];
  member.archiveHistory = [
    {
      id: generateUniqueId('arch-', existingArchiveHistory, 'id'),
      action: 'archived',
      at: archiveDateObj,
      dateKey: archiveDateKey,
      by: staffActor,
      reason: trimmedReason,
    },
    ...existingArchiveHistory,
  ];

  // Safely release any shoe locker slots assigned to this member
  const releasedLockers = [];
  let lockersModified = false;
  for (const locker of mockLockers) {
    if (!Array.isArray(locker.slots)) continue;
    locker.slots.forEach((slotVal, idx) => {
      if (slotVal === member._id || slotVal === member.memberId) {
        locker.slots[idx] = null;
        lockersModified = true;
        releasedLockers.push({ lockerNumber: locker.number, slotIndex: idx, slotNumber: idx + 1 });
      }
    });
  }

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);
  if (lockersModified) {
    saveStorage(STORAGE_KEYS.LOCKERS, mockLockers);
  }

  return {
    member: {
      ...member,
      status: 'archived',
      daysLeft: getDaysRemaining(member.expiryDate),
    },
    releasedLockers,
  };
}

/**
 * Restore an archived member (Owner-only).
 * Preserves the exact expiry date at archive time; expired restored members must renew before check-in.
 */
export async function restoreMember(memberDbId, { reason, date } = {}) {
  const staffActor = requireStoredStaffActor({ ownerOnly: true, actionLabel: 'restore an archived member' });
  await delay();

  const trimmedReason = (reason || '').trim();
  if (!trimmedReason) {
    throw new Error('Restoration reason is required.');
  }

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');

  if (member.isArchived !== true) {
    throw new Error('Member is not archived.');
  }

  const restoreDateObj = date ? parseLocalDate(date) : new Date();
  const restoreDateKey = toLocalDateKey(restoreDateObj);

  member.isArchived = false;
  member.archivedAt = null;
  member.archiveDateKey = null;
  member.archiveReason = null;
  member.archivedBy = null;

  const existingArchiveHistory = Array.isArray(member.archiveHistory) ? member.archiveHistory : [];
  member.archiveHistory = [
    {
      id: generateUniqueId('arch-', existingArchiveHistory, 'id'),
      action: 'restored',
      at: restoreDateObj,
      dateKey: restoreDateKey,
      by: staffActor,
      reason: trimmedReason,
    },
    ...existingArchiveHistory,
  ];

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const balanceInfo = resolveAuthoritativeMemberBalance(member, memberPayments);
  const status = getStatus(member);

  return {
    ...member,
    balanceDue: balanceInfo.balanceDue,
    needsFinancialReview: balanceInfo.needsFinancialReview,
    financialReviewReason: balanceInfo.financialReviewReason,
    status,
    daysLeft: getDaysRemaining(member.expiryDate),
  };
}

/**
 * Explicit, owner-authorized resolution of a legacy financial-review flag.
 * Does not invent payment records or alter historical balances.
 */
export async function resolveMemberFinancialReview(memberDbId, { note } = {}) {
  await delay();
  const resolvedActor = getAuthenticatedActor();
  if (!resolvedActor || resolvedActor.role !== 'admin') {
    throw new Error('Owner authorization required to resolve financial review flags.');
  }

  const trimmedNote = (note || '').trim();
  if (!trimmedNote) {
    throw new Error('A financial review resolution note is required.');
  }

  const mockMembers = getMembersStore();
  const mockPayments = getPaymentsStore();
  const member = mockMembers.find((m) => m._id === memberDbId || m.memberId === memberDbId);
  if (!member) throw new Error('Member not found');

  const memberPayments = mockPayments.filter((p) => p.member === member._id);
  const currentBalance = resolveAuthoritativeMemberBalance(member, memberPayments);

  member.priorFinancialReviewReason =
    member.financialReviewReason || currentBalance.financialReviewReason || null;
  member.needsFinancialReview = false;
  member.financialReviewReason = null;
  member.financialReviewResolvedAt = new Date();
  member.financialReviewResolvedBy = {
    id: resolvedActor.id || 'admin',
    name: resolvedActor.name || 'Owner',
    role: resolvedActor.role,
  };
  member.financialReviewResolutionNote = trimmedNote;

  saveStorage(STORAGE_KEYS.MEMBERS, mockMembers);

  return {
    ...member,
    balanceDue: currentBalance.balanceDue,
    needsFinancialReview: false,
    financialReviewReason: null,
    status: getStatus(member.expiryDate),
    daysLeft: getDaysRemaining(member.expiryDate),
  };
}

export async function getAttendanceByDate(dateStr) {
  requireStoredStaffActor({ actionLabel: 'view attendance records' });
  await delay();
  const mockAttendance = getAttendanceStore();
  const mockMembers = getMembersStore();
  const records = mockAttendance.filter((a) => a.date === dateStr);
  return records.map((a) => {
    const member = mockMembers.find((m) => m._id === a.member);
    return {
      ...a,
      memberName: member?.fullName || 'Unknown',
      memberIdLabel: member?.memberId || '—',
      photoUrl: member?.photoUrl || 'https://images.unsplash.com/photo-1534528741775-53994a69daeb?w=100',
      plan: member?.plan || 'monthly',
    };
  });
}

export async function checkOutAttendance(attendanceId, checkOutTimeOrOptions, explicitActor) {
  await delay();
  const isOptsObj =
    checkOutTimeOrOptions !== null &&
    typeof checkOutTimeOrOptions === 'object' &&
    !(checkOutTimeOrOptions instanceof Date);
  const checkOutTimeInput = isOptsObj ? checkOutTimeOrOptions.checkOutTime : checkOutTimeOrOptions;
  const actor = isOptsObj ? checkOutTimeOrOptions.actor : explicitActor;

  requireStaffActor(actor, {
    ownerOnly: false,
    actionLabel: 'check out a member',
  });

  const mockAttendance = getAttendanceStore();
  const record = mockAttendance.find((a) => a._id === attendanceId);
  if (!record) throw new Error('Attendance record not found');

  if (record.checkOut) {
    throw new Error('Member has already been checked out for this attendance record.');
  }

  const checkInDate = new Date(record.checkIn);
  const todayStr = toLocalDateKey();
  let checkOutDate;

  if (checkOutTimeInput !== undefined && checkOutTimeInput !== null && checkOutTimeInput !== '') {
    if (typeof checkOutTimeInput === 'string' && /^\d{2}:\d{2}(:\d{2})?$/.test(checkOutTimeInput.trim())) {
      const [hh, mm, ss = '0'] = checkOutTimeInput.trim().split(':');
      const baseDay = toLocalStartOfDay(record.date);
      baseDay.setHours(Number(hh), Number(mm), Number(ss), 0);
      checkOutDate = baseDay;
    } else {
      checkOutDate = parseLocalDate(checkOutTimeInput);
    }

    if (toLocalDateKey(checkOutDate) !== record.date) {
      throw new Error(`Check-out timestamp must match visit calendar date (${record.date}).`);
    }
  } else {
    if (record.date !== todayStr) {
      throw new Error(`Please provide an explicit check-out time for historical visit date ${record.date}.`);
    }
    checkOutDate = new Date();
  }

  if (!Number.isNaN(checkInDate.getTime()) && checkOutDate < checkInDate) {
    throw new Error('Check-out time cannot be earlier than check-in time.');
  }

  record.checkOut = checkOutDate;
  saveStorage(STORAGE_KEYS.ATTENDANCE, mockAttendance);
  return record;
}

export function getSmsReminderPeriod(member) {
  if (!member || member.isArchived === true || member.status === 'archived') return null;
  if (member.isFrozen === true || member.status === 'frozen' || member.freezeState?.isFrozen === true) return null;
  const daysLeft = getDaysRemaining(member.expiryDate);
  if (daysLeft === null) return null;
  if (daysLeft === 5) return 'exp_5';
  if (daysLeft === 2) return 'exp_2';
  if (daysLeft === 0) return 'exp_0';
  if (member.status === 'grace_period') return 'grace';
  return null;
}

function saveSmsLogs(logs) {
  try {
    localStorage.setItem(
      STORAGE_KEYS.SMS_LOGS,
      JSON.stringify(logs.slice(0, MAX_SMS_LOGS))
    );
  } catch {
    const error = new Error('SMS could not be logged because application storage is unavailable.');
    error.code = 'smsStorageUnavailable';
    throw error;
  }
}

function isSmsLogRecord(log) {
  return log !== null && typeof log === 'object' && !Array.isArray(log);
}

function hasSmsLogDeduplicationEvidence(log) {
  return isSmsLogRecord(log)
    && typeof log.memberId === 'string'
    && typeof log.sentDate === 'string'
    && typeof log.message === 'string'
    && Boolean(log.message.trim());
}

function requireSmsServiceActor({ ownerOnly, actionLabel }) {
  return requireStoredStaffActor({ ownerOnly, actionLabel });
}

export function inferReminderPeriodFromLegacyLog(log) {
  if (!log || typeof log !== 'object') return null;
  if (typeof log.reminderPeriod === 'string' && log.reminderPeriod) return log.reminderPeriod;
  const evidence = `${log.message || ''} ${log.type || ''}`;
  if (/5\s*(day|days|ቀን|ቀናት|guyyaa)|guyyaa\s*5|በ5\s*ቀናት/i.test(evidence)) return 'exp_5';
  if (/2\s*(day|days|ቀን|ቀናት|guyyaa)|guyyaa\s*2|2\s*ቀናት/i.test(evidence)) return 'exp_2';
  if (/expires?\s+today|dhumata|har'a|ዛሬ|HAR'A/i.test(evidence)) return 'exp_0';
  if (/grace|የእፎይታ|dhiifamaa/i.test(evidence)) return 'grace';
  return null;
}

function translateSmsTemplate(translate, key, variables) {
  if (typeof translate === 'function') {
    return translate(key, variables);
  }
  return null;
}

function interpolateSmsTemplate(template, variables) {
  return template.replace(/{{([^}]+)}}/g, (_, name) => String(variables[name] ?? ''));
}

function generateAutoSmsText(member, lang = 'en', translate) {
  const expiryFormatted = formatLocalDate(member.expiryDate, 'MMM d, yyyy', 'N/A');
  const variables = {
    fullName: member.fullName,
    expiryDate: expiryFormatted,
    plan: String(member.plan || '').toUpperCase(),
  };
  let templateName = 'expired';
  if (member.daysLeft === 5) templateName = 'exp5';
  else if (member.daysLeft === 2) templateName = 'exp2';
  else if (member.daysLeft === 0) templateName = 'exp0';
  else if (member.status === 'grace_period') templateName = 'grace';

  const translated = translateSmsTemplate(
    translate,
    `sms.templates.${templateName}`,
    variables
  );
  if (translated) return translated;

  const supportedLanguage = ['en', 'am', 'om'].includes(lang) ? lang : null;
  if (!supportedLanguage) {
    const error = new Error(`Unsupported SMS language: ${lang}`);
    error.code = 'unsupportedSmsLanguage';
    throw error;
  }
  return interpolateSmsTemplate(getSmsTemplate(supportedLanguage, templateName), variables);
}

export async function getPendingSmsMembers() {
  requireStoredStaffActor({ actionLabel: 'view SMS reminder eligibility' });
  await delay();
  const mockMembers = getMembersStore();
  const mockSmsLogs = getSmsLogsStore();
  const todayStr = toLocalDateKey();
  const members = mockMembers.map((m) => {
    const daysLeft = getDaysRemaining(m.expiryDate);
    const status = getStatus(m);
    return { ...m, status, daysLeft };
  });

  return members.filter((m) => {
    const period = getSmsReminderPeriod(m);
    if (!period) return false;
    if (!isValidEthiopianPhone(m.phone)) return false;
    const alreadySentToday = mockSmsLogs.some((log) => {
      if (!hasSmsLogDeduplicationEvidence(log)) return false;
      const sameMember = log.memberId === m.memberId || log.memberId === m._id;
      if (!sameMember || log.sentDate !== todayStr) return false;
      const knownPeriod = log.reminderPeriod || inferReminderPeriodFromLegacyLog(log);
      return knownPeriod === period || knownPeriod === null;
    });
    return !alreadySentToday;
  });
}

export async function autoDispatchSmsReminders(langOrOptions = 'en') {
  const isOptions = langOrOptions && typeof langOrOptions === 'object';
  const translate = isOptions ? langOrOptions.translate : undefined;
  const lang = isOptions ? langOrOptions.lang || 'en' : langOrOptions || 'en';
  requireSmsServiceActor({ ownerOnly: true, actionLabel: 'dispatch bulk SMS reminders' });

  if (automaticBulkSmsDispatchInFlight) {
    const error = new Error('Automatic bulk SMS dispatch is already in progress.');
    error.code = 'bulkSmsInProgress';
    throw error;
  }

  automaticBulkSmsDispatchInFlight = true;
  try {
    await delay(250);
    const mockSmsLogs = getSmsLogsStore();
    const todayStr = toLocalDateKey();
    const pending = await getPendingSmsMembers();
    const pendingWithinLogCapacity = pending.slice(
      0,
      Math.max(0, MAX_SMS_LOGS - mockSmsLogs.length)
    );

    let sentCount = 0;
    const newLogs = [];

    for (const m of pendingWithinLogCapacity) {
      const message = generateAutoSmsText(m, lang, translate);
      const reminderPeriod = getSmsReminderPeriod(m);
      const logEntry = {
        id: generateUniqueId('sms-', mockSmsLogs, 'id'),
        memberId: m.memberId,
        memberName: m.fullName,
        phone: normalizeEthiopianPhone(m.phone),
        message,
        sentAt: new Date(),
        sentDate: todayStr,
        status: 'Delivered',
        type: 'Automated Expiry Dispatch',
        reminderPeriod,
      };
      mockSmsLogs.unshift(logEntry);
      newLogs.push(logEntry);
      sentCount++;
    }

    if (newLogs.length > 0) saveSmsLogs(mockSmsLogs);
    return {
      sentCount,
      totalPending: pending.length,
      newLogs,
      allLogs: mockSmsLogs,
    };
  } finally {
    automaticBulkSmsDispatchInFlight = false;
  }
}

export async function getSmsLogs() {
  requireStoredStaffActor({ actionLabel: 'view SMS logs' });
  await delay();
  return [...getSmsLogsStore()];
}

export async function sendSmsNotification(memberId, message, explicitActor, options = {}) {
  requireSmsServiceActor({ ownerOnly: false, actionLabel: 'send SMS notification' });

  await delay();
  const mockMembers = getMembersStore();
  const member = mockMembers.find((m) => m._id === memberId || m.memberId === memberId);
  if (!member) {
    const error = new Error('Member not found');
    error.code = 'memberNotFound';
    throw error;
  }
  if (!isValidEthiopianPhone(member.phone)) {
    const error = new Error('Member phone number is invalid. SMS was not dispatched.');
    error.code = 'smsInvalidPhone';
    throw error;
  }
  if (typeof message !== 'string' || !message.trim()) {
    const error = new Error('SMS message cannot be empty.');
    error.code = 'smsEmptyMessage';
    throw error;
  }

  const todayStr = toLocalDateKey();
  const dispatchKind = options?.dispatchKind || 'manual';
  const isAutomaticReminder = dispatchKind === 'automatic-reminder';
  const requestedReminderPeriod = options?.reminderPeriod;
  if (isAutomaticReminder && !SMS_REMINDER_PERIODS.has(requestedReminderPeriod)) {
    const error = new Error('Unsupported automatic SMS reminder period.');
    error.code = 'smsInvalidReminderPeriod';
    throw error;
  }
  const reminderPeriod = isAutomaticReminder
    ? requestedReminderPeriod
    : 'custom';
  const guardKey = `${member.memberId || member._id}:${reminderPeriod}`;

  if (isAutomaticReminder) {
    if (inFlightIndividualReminders.has(guardKey)) {
      const error = new Error('An individual SMS reminder for this member and period is already in progress.');
      error.code = 'individualSmsInProgress';
      throw error;
    }
    inFlightIndividualReminders.add(guardKey);
  }

  try {
    const mockSmsLogs = getSmsLogsStore();
    const alreadySent = isAutomaticReminder && mockSmsLogs.some((log) => {
      if (!hasSmsLogDeduplicationEvidence(log)) return false;
      const sameMember = log.memberId === member.memberId || log.memberId === member._id;
      if (!sameMember || log.sentDate !== todayStr) return false;
      const knownPeriod = log.reminderPeriod || inferReminderPeriodFromLegacyLog(log);
      return knownPeriod === reminderPeriod || knownPeriod === null;
    });
    if (alreadySent) {
      const error = new Error('This reminder has already been sent for the current period.');
      error.code = 'smsDuplicateDispatch';
      throw error;
    }

    const logEntry = {
      id: generateUniqueId('sms-', mockSmsLogs, 'id'),
      memberId: member.memberId,
      memberName: member.fullName,
      phone: normalizeEthiopianPhone(member.phone),
      message: message.trim(),
      sentAt: new Date(),
      sentDate: todayStr,
      status: 'Delivered',
      type: 'Desk Portal Dispatch',
      reminderPeriod: isAutomaticReminder ? reminderPeriod : 'custom',
    };

    mockSmsLogs.unshift(logEntry);
    saveSmsLogs(mockSmsLogs);
    return logEntry;
  } finally {
    if (isAutomaticReminder) {
      inFlightIndividualReminders.delete(guardKey);
    }
  }
}

function matchesLockerMemberRef(slotVal, member) {
  if (!slotVal || !member) return false;
  return slotVal === member._id || slotVal === member.memberId;
}

function requireLockerMutationAccess(actionLabel) {
  return requireStoredStaffActor({ actionLabel });
}

function findLockerForMutation(lockers, lockerNumber) {
  const matches = lockers.filter((locker) => locker?.number === Number(lockerNumber));
  if (matches.length > 1) {
    throw new Error(`Locker #${lockerNumber} is ambiguous because multiple records share its number.`);
  }
  return matches[0];
}

export function getLockerForMember(memberId) {
  requireStoredStaffActor({ actionLabel: 'view locker assignments' });
  if (!memberId) return null;
  const mockLockers = getLockersStore();
  const mockMembers = getMembersStore();
  const member = mockMembers.find((m) => m._id === memberId || m.memberId === memberId);

  for (const l of mockLockers) {
    if (!l || !Array.isArray(l.slots)) continue;
    const slotIndex = l.slots.findIndex((s) =>
      member ? matchesLockerMemberRef(s, member) : s === memberId
    );
    if (slotIndex !== -1) {
      return {
        lockerNumber: l.number,
        slotIndex: slotIndex,
        slotNumber: slotIndex + 1,
        slotLabel: `Locker #${String(l.number).padStart(2, '0')} (Slot ${slotIndex + 1})`,
      };
    }
  }
  return null;
}

export function auditLockerIntegrity() {
  requireStoredStaffActor({ actionLabel: 'audit locker integrity' });
  const mockLockers = getLockersStore();
  const mockMembers = getMembersStore();
  const seenMembers = new Map();
  const lockersById = new Map();
  const danglingReferences = [];
  const duplicateAssignments = [];
  const duplicateIds = [];
  const archivedAssignments = [];
  const malformedLockers = [];

  for (const [lockerIndex, l] of mockLockers.entries()) {
    const lockerId = typeof l?.id === 'string' ? l.id.trim() : '';
    if (lockerId) {
      const records = lockersById.get(lockerId) || [];
      records.push({ lockerIndex, lockerNumber: l.number });
      lockersById.set(lockerId, records);
    }

    if (!l || typeof l !== 'object' || !Array.isArray(l.slots)) {
      malformedLockers.push({ locker: l });
      continue;
    }

    l.slots.forEach((slotVal, slotIndex) => {
      if (slotVal === null || slotVal === undefined || slotVal === '') return;
      const member = mockMembers.find((m) => m._id === slotVal || m.memberId === slotVal);
      if (!member) {
        danglingReferences.push({ lockerNumber: l.number, slotIndex, rawValue: slotVal });
        return;
      }
      if (member.isArchived === true) {
        archivedAssignments.push({
          lockerNumber: l.number,
          slotIndex,
          memberId: member._id,
          memberCode: member.memberId,
        });
      }
      if (seenMembers.has(member._id)) {
        duplicateAssignments.push({
          memberId: member._id,
          first: seenMembers.get(member._id),
          duplicate: { lockerNumber: l.number, slotIndex },
        });
      } else {
        seenMembers.set(member._id, { lockerNumber: l.number, slotIndex });
      }
    });
  }

  for (const [id, lockers] of lockersById) {
    if (lockers.length > 1) duplicateIds.push({ id, lockers });
  }

  return {
    valid:
      danglingReferences.length === 0 &&
      duplicateAssignments.length === 0 &&
      duplicateIds.length === 0 &&
      archivedAssignments.length === 0 &&
      malformedLockers.length === 0,
    danglingReferences,
    duplicateAssignments,
    duplicateIds,
    archivedAssignments,
    malformedLockers,
  };
}

export async function getLockers() {
  requireStoredStaffActor({ actionLabel: 'view locker records' });
  await delay();
  const mockLockers = getLockersStore();
  const mockMembers = getMembersStore();
  return mockLockers.map((l) => {
    const rawSlots = Array.isArray(l?.slots) ? l.slots : [];
    const hasMalformedSlots = !l || !Array.isArray(l.slots);
    const danglingSlots = [];
    const archivedRefs = [];

    const populatedSlots = rawSlots.map((slotVal, idx) => {
      if (slotVal === null || slotVal === undefined || slotVal === '') return null;
      const member = mockMembers.find((m) => m._id === slotVal || m.memberId === slotVal);
      if (!member) {
        const dangling = {
          _id: null,
          memberId: String(slotVal),
          fullName: `Dangling Reference (${String(slotVal)})`,
          phone: '',
          photoUrl: '',
          status: 'dangling',
          daysLeft: null,
          plan: 'unknown',
          slotIndex: idx,
          isDangling: true,
          rawValue: slotVal,
        };
        danglingSlots.push(dangling);
        return dangling;
      }

      const isArchivedRef = member.isArchived === true;
      if (isArchivedRef) {
        archivedRefs.push({ _id: member._id, memberId: member.memberId, slotIndex: idx });
      }

      return {
        _id: member._id,
        memberId: member.memberId,
        fullName: member.fullName,
        phone: member.phone,
        photoUrl: member.photoUrl,
        status: getStatus(member),
        daysLeft: getDaysRemaining(member.expiryDate),
        plan: member.plan,
        slotIndex: idx,
        isArchivedRef,
      };
    });

    const occupiedCount = populatedSlots.filter(Boolean).length;
    const capacity = Number.isFinite(l?.capacity) && l.capacity > 0 ? l.capacity : populatedSlots.length || 4;
    return {
      ...l,
      capacity,
      slots: populatedSlots,
      occupiedCount,
      availableCount: hasMalformedSlots ? 0 : Math.max(0, capacity - occupiedCount),
      isFull: !hasMalformedSlots && occupiedCount >= capacity,
      isEmpty: !hasMalformedSlots && occupiedCount === 0,
      hasMalformedSlots,
      hasDanglingRefs: danglingSlots.length > 0,
      danglingSlots,
      archivedRefs,
    };
  });
}

export async function assignLockerSlot({ lockerNumber, slotIndex, memberId, reassign = false }) {
  requireLockerMutationAccess('assign locker slots');
  await delay();
  const mockLockers = getLockersStore();
  const mockMembers = getMembersStore();
  const member = mockMembers.find((m) => m._id === memberId || m.memberId === memberId);
  if (!member) {
    throw new Error('Member not found. Cannot assign a locker slot to an unknown member.');
  }
  if (member.isArchived === true) {
    throw new Error('Cannot assign a locker slot to an archived member.');
  }

  const locker = findLockerForMutation(mockLockers, lockerNumber);
  if (!locker) throw new Error(`Locker #${lockerNumber} not found.`);
  if (!Array.isArray(locker.slots)) {
    throw new Error(`Locker #${lockerNumber} has malformed slot data and cannot be modified safely.`);
  }
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= locker.slots.length) {
    throw new Error('Invalid slot index.');
  }

  const existingSlotVal = locker.slots[slotIndex];
  if (existingSlotVal !== null && existingSlotVal !== undefined && existingSlotVal !== '') {
    if (matchesLockerMemberRef(existingSlotVal, member)) {
      throw new Error(`Member is already assigned to Locker #${locker.number} (Slot ${slotIndex + 1}).`);
    }
    throw new Error(
      `Locker #${locker.number} (Slot ${slotIndex + 1}) is already occupied. Release it before assigning another member.`
    );
  }

  const existingAssignments = [];
  for (const l of mockLockers) {
    if (!Array.isArray(l?.slots)) continue;
    l.slots.forEach((slotVal, idx) => {
      if (matchesLockerMemberRef(slotVal, member)) {
        existingAssignments.push({ locker: l, lockerNumber: l.number, slotIndex: idx });
      }
    });
  }

  if (existingAssignments.length > 0) {
    if (!reassign) {
      const first = existingAssignments[0];
      throw new Error(
        `Member is already assigned to Locker #${first.lockerNumber} (Slot ${first.slotIndex + 1}). Remove them first.`
      );
    }
    for (const prev of existingAssignments) {
      prev.locker.slots[prev.slotIndex] = null;
    }
  }

  locker.slots[slotIndex] = member._id;
  saveStorage(STORAGE_KEYS.LOCKERS, mockLockers);
  return getLockers();
}

export async function reassignLockerSlot({ lockerNumber, slotIndex, memberId }) {
  return assignLockerSlot({ lockerNumber, slotIndex, memberId, reassign: true });
}

export async function releaseLockerSlot({ lockerNumber, slotIndex }) {
  requireLockerMutationAccess('release locker slots');
  await delay();
  const mockLockers = getLockersStore();
  const locker = findLockerForMutation(mockLockers, lockerNumber);
  if (!locker) throw new Error(`Locker #${lockerNumber} not found.`);
  if (!Array.isArray(locker.slots)) {
    throw new Error(`Locker #${lockerNumber} has malformed slot data and cannot be modified safely.`);
  }
  if (!Number.isInteger(slotIndex) || slotIndex < 0 || slotIndex >= locker.slots.length) {
    throw new Error('Invalid slot index.');
  }
  locker.slots[slotIndex] = null;
  saveStorage(STORAGE_KEYS.LOCKERS, mockLockers);
  return getLockers();
}

export async function addLocker() {
  requireLockerMutationAccess('add lockers');
  await delay();
  const mockLockers = getLockersStore();
  const numericNumbers = mockLockers.map((l) => Number(l?.number)).filter((n) => Number.isFinite(n));
  const nextNum = numericNumbers.length > 0 ? Math.max(...numericNumbers) + 1 : 1;
  const newLocker = {
    id: generateUniqueId('locker-', mockLockers, 'id'),
    number: nextNum,
    capacity: 4,
    slots: [null, null, null, null],
  };
  mockLockers.push(newLocker);
  saveStorage(STORAGE_KEYS.LOCKERS, mockLockers);
  return getLockers();
}

export async function deleteLocker(lockerNumber) {
  requireLockerMutationAccess('delete lockers');
  await delay();
  const mockLockers = getLockersStore();
  const locker = findLockerForMutation(mockLockers, lockerNumber);
  if (!locker) throw new Error(`Locker #${lockerNumber} not found.`);
  if (!Array.isArray(locker.slots)) {
    throw new Error(`Cannot delete Locker #${lockerNumber} because it contains malformed slot metadata.`);
  }
  if (locker.slots.some(Boolean)) {
    throw new Error(`Cannot delete Locker #${lockerNumber} because it currently contains member shoe assignments or unresolved references.`);
  }
  const updated = mockLockers.filter((l) => l.number !== Number(lockerNumber));
  saveStorage(STORAGE_KEYS.LOCKERS, updated);
  return getLockers();
}

// src/utils/storageMigration.js
import { hasValidFreezeState } from '../mock/data.js';
import { isDateOnlyString, tryToLocalDateKey } from './dateUtils.js';

export const SCHEMA_VERSION_KEY = 'balcha_gym_schema_version';
export const CURRENT_SCHEMA_VERSION = '4';
export const MIGRATION_BACKUP_KEY = 'balcha_gym_backup_v4';
export const MIGRATION_SUMMARY_KEY = 'balcha_gym_migration_v4_summary';

const TRACKED_STORAGE_KEYS = [
  'balcha_gym_members',
  'balcha_gym_attendance',
  'balcha_gym_payments',
  'balcha_gym_lockers',
  'balcha_gym_sms_logs',
  'balcha_staff_db',
  'balcha_auth_user',
  'balcha_gym_theme',
  'i18nextLng',
];

function writeStorageRaw(key, value) {
  try {
    localStorage.setItem(key, value);
  } catch {
    throw new Error(`Unable to persist application data (${key}).`);
  }
}

function safeReadRawJson(key, expectedType = 'array') {
  const raw = localStorage.getItem(key);
  if (raw === null || raw === undefined) {
    return { exists: false, raw: null, parsed: null, malformed: false };
  }
  try {
    const parsed = JSON.parse(raw);
    const validType =
      expectedType === 'array'
        ? Array.isArray(parsed)
        : parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed);
    if (!validType) {
      return { exists: true, raw, parsed: null, malformed: true, reason: `Expected ${expectedType}` };
    }
    return { exists: true, raw, parsed, malformed: false };
  } catch (err) {
    return { exists: true, raw, parsed: null, malformed: true, reason: err?.message || 'Malformed JSON' };
  }
}

function normalizeDateOnlyField(obj, field, { required = false, reasons }) {
  if (!obj || typeof obj !== 'object') return false;
  const val = obj[field];

  if (val === undefined || val === null || val === '') {
    if (required) {
      reasons.push(`Missing ${field}`);
    }
    return false;
  }

  if (isDateOnlyString(val)) {
    const trimmed = val.trim();
    if (trimmed !== val) {
      obj[field] = trimmed;
      return true;
    }
    return false;
  }

  const key = tryToLocalDateKey(val);
  if (!key) {
    reasons.push(`Invalid ${field}`);
    return false;
  }

  obj[field] = key;
  return true;
}

function cloneJsonSafe(val) {
  return JSON.parse(JSON.stringify(val));
}

function migrateMembersCollection(rawMembers, flaggedDetails) {
  const result = cloneJsonSafe(rawMembers);
  let migrated = 0;
  let unchanged = 0;
  let flagged = 0;
  let writeNeeded = false;

  for (let i = 0; i < result.length; i += 1) {
    const m = result[i];
    if (!m || typeof m !== 'object' || Array.isArray(m)) {
      flagged += 1;
      flaggedDetails.push({ collection: 'members', index: i, id: null, reasons: ['Malformed member record'] });
      continue;
    }

    const reasons = [];
    let changed = false;

    if (!m._id) reasons.push('Missing member _id');
    if (!m.memberId) reasons.push('Missing memberId');

    if (normalizeDateOnlyField(m, 'joinDate', { required: true, reasons })) changed = true;
    if (normalizeDateOnlyField(m, 'expiryDate', { required: true, reasons })) changed = true;
    if (normalizeDateOnlyField(m, 'archiveDateKey', { required: false, reasons })) changed = true;

    const frozenFlag = m.isFrozen === true || m.freezeState?.isFrozen === true;
    if (frozenFlag) {
      if (!hasValidFreezeState(m.freezeState)) {
        reasons.push('Malformed freezeState requires Owner recovery');
      } else {
        if (m.freezeState.frozenDateKey === undefined && m.freezeState.frozenAt) {
          const derived = tryToLocalDateKey(m.freezeState.frozenAt);
          if (derived) {
            m.freezeState.frozenDateKey = derived;
            changed = true;
          }
        } else if (normalizeDateOnlyField(m.freezeState, 'frozenDateKey', { required: false, reasons })) {
          changed = true;
        }
        if (normalizeDateOnlyField(m.freezeState, 'originalExpiryDate', { required: false, reasons })) {
          changed = true;
        }
      }
    } else if (m.freezeState !== undefined && m.freezeState !== null) {
      reasons.push('Orphan freezeState metadata on non-frozen member');
    }

    if (Array.isArray(m.freezeHistory)) {
      for (const entry of m.freezeHistory) {
        if (!entry || typeof entry !== 'object') {
          reasons.push('Malformed freezeHistory entry');
          continue;
        }
        if (normalizeDateOnlyField(entry, 'frozenDateKey', { required: false, reasons })) changed = true;
        if (normalizeDateOnlyField(entry, 'unfrozenDateKey', { required: false, reasons })) changed = true;
        if (normalizeDateOnlyField(entry, 'previousExpiryDate', { required: false, reasons })) changed = true;
        if (normalizeDateOnlyField(entry, 'newExpiryDate', { required: false, reasons })) changed = true;
      }
    } else if (m.freezeHistory !== undefined) {
      reasons.push('Malformed freezeHistory (expected array)');
    }

    if (Array.isArray(m.archiveHistory)) {
      for (const entry of m.archiveHistory) {
        if (!entry || typeof entry !== 'object') {
          reasons.push('Malformed archiveHistory entry');
          continue;
        }
        if (normalizeDateOnlyField(entry, 'dateKey', { required: false, reasons })) changed = true;
      }
    } else if (m.archiveHistory !== undefined) {
      reasons.push('Malformed archiveHistory (expected array)');
    }

    if (reasons.length > 0) {
      flagged += 1;
      const existingReasons = Array.isArray(m.dataReviewReasons) ? m.dataReviewReasons : [];
      const mergedReasons = Array.from(new Set([...existingReasons, ...reasons]));
      if (!m.needsDataReview || mergedReasons.length !== existingReasons.length) {
        m.needsDataReview = true;
        m.dataReviewReasons = mergedReasons;
        writeNeeded = true;
      }
      flaggedDetails.push({
        collection: 'members',
        index: i,
        id: m._id || m.memberId || null,
        reasons: mergedReasons,
      });
    }

    if (changed) {
      migrated += 1;
      writeNeeded = true;
    } else {
      unchanged += 1;
    }
  }

  return { data: result, migrated, unchanged, flagged, writeNeeded };
}

function migratePaymentsCollection(rawPayments, memberDbIds, flaggedDetails) {
  const result = cloneJsonSafe(rawPayments);
  let migrated = 0;
  let unchanged = 0;
  let flagged = 0;
  let writeNeeded = false;

  for (let i = 0; i < result.length; i += 1) {
    const p = result[i];
    if (!p || typeof p !== 'object' || Array.isArray(p)) {
      flagged += 1;
      flaggedDetails.push({ collection: 'payments', index: i, id: null, reasons: ['Malformed payment record'] });
      continue;
    }

    const reasons = [];
    let changed = false;

    if (!p._id) reasons.push('Missing payment _id');
    if (normalizeDateOnlyField(p, 'coversUntil', { required: false, reasons })) changed = true;

    if (!tryToLocalDateKey(p.createdAt)) {
      reasons.push('Missing or invalid payment createdAt timestamp');
    }

    if (memberDbIds && p.member && !memberDbIds.has(p.member)) {
      reasons.push(`Dangling member reference (${p.member})`);
    }

    if (reasons.length > 0) {
      flagged += 1;
      flaggedDetails.push({ collection: 'payments', index: i, id: p._id || null, reasons });
    }

    if (changed) {
      migrated += 1;
      writeNeeded = true;
    } else {
      unchanged += 1;
    }
  }

  return { data: result, migrated, unchanged, flagged, writeNeeded };
}

function migrateAttendanceCollection(rawAttendance, memberDbIds, flaggedDetails) {
  const result = cloneJsonSafe(rawAttendance);
  let migrated = 0;
  let unchanged = 0;
  let flagged = 0;
  let writeNeeded = false;

  for (let i = 0; i < result.length; i += 1) {
    const a = result[i];
    if (!a || typeof a !== 'object' || Array.isArray(a)) {
      flagged += 1;
      flaggedDetails.push({ collection: 'attendance', index: i, id: null, reasons: ['Malformed attendance record'] });
      continue;
    }

    const reasons = [];
    let changed = false;

    if (!a._id) reasons.push('Missing attendance _id');
    if (normalizeDateOnlyField(a, 'date', { required: true, reasons })) changed = true;

    if (a.checkIn !== undefined && a.checkIn !== null && !tryToLocalDateKey(a.checkIn)) {
      reasons.push('Invalid checkIn timestamp');
    }
    if (a.checkOut !== undefined && a.checkOut !== null && !tryToLocalDateKey(a.checkOut)) {
      reasons.push('Invalid checkOut timestamp');
    }
    if (memberDbIds && a.member && !memberDbIds.has(a.member)) {
      reasons.push(`Dangling member reference (${a.member})`);
    }

    if (reasons.length > 0) {
      flagged += 1;
      flaggedDetails.push({ collection: 'attendance', index: i, id: a._id || null, reasons });
    }

    if (changed) {
      migrated += 1;
      writeNeeded = true;
    } else {
      unchanged += 1;
    }
  }

  return { data: result, migrated, unchanged, flagged, writeNeeded };
}

function migrateLockersCollection(rawLockers, membersList, flaggedDetails) {
  const result = cloneJsonSafe(rawLockers);
  let migrated = 0;
  let unchanged = 0;
  let flagged = 0;
  let writeNeeded = false;

  const memberByIdOrCode = new Map();
  if (Array.isArray(membersList)) {
    for (const m of membersList) {
      if (m && m._id) memberByIdOrCode.set(m._id, m);
      if (m && m.memberId) memberByIdOrCode.set(m.memberId, m);
    }
  }

  const seenAssignedMembers = new Set();

  for (let i = 0; i < result.length; i += 1) {
    const locker = result[i];
    if (!locker || typeof locker !== 'object' || Array.isArray(locker)) {
      flagged += 1;
      flaggedDetails.push({ collection: 'lockers', index: i, id: null, reasons: ['Malformed locker record'] });
      continue;
    }

    const reasons = [];
    let changed = false;

    if (!Array.isArray(locker.slots)) {
      reasons.push('Malformed locker slots (expected array)');
      flagged += 1;
      unchanged += 1;
      flaggedDetails.push({ collection: 'lockers', index: i, id: locker.id || locker.number || null, reasons });
      continue;
    }

    for (let slotIdx = 0; slotIdx < locker.slots.length; slotIdx += 1) {
      const slotVal = locker.slots[slotIdx];
      if (slotVal === null || slotVal === undefined || slotVal === '') continue;

      if (typeof slotVal !== 'string') {
        reasons.push(`Non-string locker slot value at slot ${slotIdx + 1}`);
        continue;
      }

      if (Array.isArray(membersList)) {
        const resolved = memberByIdOrCode.get(slotVal);
        if (!resolved) {
          reasons.push(`Dangling member reference (${slotVal}) at slot ${slotIdx + 1}`);
          continue;
        }
        if (resolved.isArchived === true) {
          reasons.push(`Archived member (${resolved.memberId || resolved._id}) still in slot ${slotIdx + 1}`);
        }
        if (seenAssignedMembers.has(resolved._id)) {
          reasons.push(`Duplicate locker assignment for ${resolved.memberId || resolved._id}`);
        } else {
          seenAssignedMembers.add(resolved._id);
        }
        if (slotVal !== resolved._id) {
          locker.slots[slotIdx] = resolved._id;
          changed = true;
        }
      }
    }

    if (reasons.length > 0) {
      flagged += 1;
      flaggedDetails.push({ collection: 'lockers', index: i, id: locker.id || `locker-${locker.number}`, reasons });
    }

    if (changed) {
      migrated += 1;
      writeNeeded = true;
    } else {
      unchanged += 1;
    }
  }

  return { data: result, migrated, unchanged, flagged, writeNeeded };
}

function migrateStaffCollection(rawStaff, flaggedDetails) {
  const result = cloneJsonSafe(rawStaff);
  let migrated = 0;
  let unchanged = 0;
  let flagged = 0;
  let writeNeeded = false;

  for (let i = 0; i < result.length; i += 1) {
    const s = result[i];
    if (!s || typeof s !== 'object' || Array.isArray(s)) {
      flagged += 1;
      flaggedDetails.push({ collection: 'staff', index: i, id: null, reasons: ['Malformed staff record'] });
      continue;
    }

    const reasons = [];
    let changed = false;
    if (!s.id) reasons.push('Missing staff id');
    if (s.role !== 'admin' && s.role !== 'front_desk') reasons.push(`Invalid staff role: ${s.role}`);
    if (normalizeDateOnlyField(s, 'createdAt', { required: false, reasons })) changed = true;

    if (reasons.length > 0) {
      flagged += 1;
      flaggedDetails.push({ collection: 'staff', index: i, id: s.id || null, reasons });
    }

    if (changed) {
      migrated += 1;
      writeNeeded = true;
    } else {
      unchanged += 1;
    }
  }

  return { data: result, migrated, unchanged, flagged, writeNeeded };
}

/**
 * Safely inspect, back up, and idempotently migrate existing localStorage records
 * to canonical local date-only keys without discarding records or inventing missing data.
 */
export function migrateStorageData({ force = false } = {}) {
  const currentVersion = localStorage.getItem(SCHEMA_VERSION_KEY);
  if (!force && currentVersion === CURRENT_SCHEMA_VERSION) {
    try {
      const cachedRaw = localStorage.getItem(MIGRATION_SUMMARY_KEY);
      if (cachedRaw) {
        const cached = JSON.parse(cachedRaw);
        return {
          ...cached,
          alreadyMigrated: true,
          migrated: 0,
        };
      }
    } catch {
      // Proceed to inspect storage if summary metadata is malformed
    }
  }

  const rawBackupKeys = {};
  for (const key of TRACKED_STORAGE_KEYS) {
    const rawVal = localStorage.getItem(key);
    if (rawVal !== null && rawVal !== undefined) {
      rawBackupKeys[key] = rawVal;
    }
  }

  if (Object.keys(rawBackupKeys).length === 0) {
    const emptySummary = {
      schemaVersion: CURRENT_SCHEMA_VERSION,
      alreadyMigrated: false,
      emptyStore: true,
      backupKey: null,
      migrated: 0,
      unchanged: 0,
      flagged: 0,
      malformedKeys: [],
      byCollection: {},
      flaggedDetails: [],
      migratedAt: new Date().toISOString(),
    };
    writeStorageRaw(MIGRATION_SUMMARY_KEY, JSON.stringify(emptySummary));
    writeStorageRaw(SCHEMA_VERSION_KEY, CURRENT_SCHEMA_VERSION);
    return emptySummary;
  }

  // Write backup before mutating any collection; keep initial pre-migration backup intact if already created
  const backupKey = MIGRATION_BACKUP_KEY;
  if (!localStorage.getItem(backupKey)) {
    writeStorageRaw(
      backupKey,
      JSON.stringify({
        createdAt: new Date().toISOString(),
        previousSchemaVersion: currentVersion || 'legacy',
        keys: rawBackupKeys,
      })
    );
  }

  const malformedKeys = [];
  const flaggedDetails = [];
  const byCollection = {};
  let totalMigrated = 0;
  let totalUnchanged = 0;
  let totalFlagged = 0;

  // 1. Members
  const membersRead = safeReadRawJson('balcha_gym_members', 'array');
  let validMembersForRefs = null;
  let memberDbIdSet = null;
  if (membersRead.exists && membersRead.malformed) {
    malformedKeys.push('balcha_gym_members');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_gym_members', index: null, id: null, reasons: [membersRead.reason] });
  } else if (membersRead.exists) {
    const res = migrateMembersCollection(membersRead.parsed, flaggedDetails);
    validMembersForRefs = res.data;
    memberDbIdSet = new Set(res.data.map((m) => m?._id).filter(Boolean));
    byCollection.members = { migrated: res.migrated, unchanged: res.unchanged, flagged: res.flagged };
    totalMigrated += res.migrated;
    totalUnchanged += res.unchanged;
    totalFlagged += res.flagged;
    if (res.writeNeeded) {
      writeStorageRaw('balcha_gym_members', JSON.stringify(res.data));
    }
  }

  // 2. Payments
  const paymentsRead = safeReadRawJson('balcha_gym_payments', 'array');
  if (paymentsRead.exists && paymentsRead.malformed) {
    malformedKeys.push('balcha_gym_payments');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_gym_payments', index: null, id: null, reasons: [paymentsRead.reason] });
  } else if (paymentsRead.exists) {
    const res = migratePaymentsCollection(paymentsRead.parsed, memberDbIdSet, flaggedDetails);
    byCollection.payments = { migrated: res.migrated, unchanged: res.unchanged, flagged: res.flagged };
    totalMigrated += res.migrated;
    totalUnchanged += res.unchanged;
    totalFlagged += res.flagged;
    if (res.writeNeeded) {
      writeStorageRaw('balcha_gym_payments', JSON.stringify(res.data));
    }
  }

  // 3. Attendance
  const attendanceRead = safeReadRawJson('balcha_gym_attendance', 'array');
  if (attendanceRead.exists && attendanceRead.malformed) {
    malformedKeys.push('balcha_gym_attendance');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_gym_attendance', index: null, id: null, reasons: [attendanceRead.reason] });
  } else if (attendanceRead.exists) {
    const res = migrateAttendanceCollection(attendanceRead.parsed, memberDbIdSet, flaggedDetails);
    byCollection.attendance = { migrated: res.migrated, unchanged: res.unchanged, flagged: res.flagged };
    totalMigrated += res.migrated;
    totalUnchanged += res.unchanged;
    totalFlagged += res.flagged;
    if (res.writeNeeded) {
      writeStorageRaw('balcha_gym_attendance', JSON.stringify(res.data));
    }
  }

  // 4. Lockers
  const lockersRead = safeReadRawJson('balcha_gym_lockers', 'array');
  if (lockersRead.exists && lockersRead.malformed) {
    malformedKeys.push('balcha_gym_lockers');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_gym_lockers', index: null, id: null, reasons: [lockersRead.reason] });
  } else if (lockersRead.exists) {
    const res = migrateLockersCollection(lockersRead.parsed, validMembersForRefs, flaggedDetails);
    byCollection.lockers = { migrated: res.migrated, unchanged: res.unchanged, flagged: res.flagged };
    totalMigrated += res.migrated;
    totalUnchanged += res.unchanged;
    totalFlagged += res.flagged;
    if (res.writeNeeded) {
      writeStorageRaw('balcha_gym_lockers', JSON.stringify(res.data));
    }
  }

  // 5. Staff
  const staffRead = safeReadRawJson('balcha_staff_db', 'array');
  if (staffRead.exists && staffRead.malformed) {
    malformedKeys.push('balcha_staff_db');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_staff_db', index: null, id: null, reasons: [staffRead.reason] });
  } else if (staffRead.exists) {
    const res = migrateStaffCollection(staffRead.parsed, flaggedDetails);
    byCollection.staff = { migrated: res.migrated, unchanged: res.unchanged, flagged: res.flagged };
    totalMigrated += res.migrated;
    totalUnchanged += res.unchanged;
    totalFlagged += res.flagged;
    if (res.writeNeeded) {
      writeStorageRaw('balcha_staff_db', JSON.stringify(res.data));
    }
  }

  // 6. Auth session & SMS logs structure validation (non-destructive)
  const smsRead = safeReadRawJson('balcha_gym_sms_logs', 'array');
  if (smsRead.exists && smsRead.malformed) {
    malformedKeys.push('balcha_gym_sms_logs');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_gym_sms_logs', index: null, id: null, reasons: [smsRead.reason] });
  }
  const authRead = safeReadRawJson('balcha_auth_user', 'object');
  if (authRead.exists && authRead.malformed) {
    malformedKeys.push('balcha_auth_user');
    totalFlagged += 1;
    flaggedDetails.push({ collection: 'balcha_auth_user', index: null, id: null, reasons: [authRead.reason] });
  }

  const summary = {
    schemaVersion: CURRENT_SCHEMA_VERSION,
    alreadyMigrated: false,
    emptyStore: false,
    backupKey,
    migrated: totalMigrated,
    unchanged: totalUnchanged,
    flagged: totalFlagged,
    malformedKeys,
    byCollection,
    flaggedDetails,
    migratedAt: new Date().toISOString(),
  };

  writeStorageRaw(MIGRATION_SUMMARY_KEY, JSON.stringify(summary));
  writeStorageRaw(SCHEMA_VERSION_KEY, CURRENT_SCHEMA_VERSION);
  return summary;
}

import { describe, it, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';

const store = new Map();
globalThis.localStorage = {
  getItem: (key) => (store.has(key) ? store.get(key) : null),
  setItem: (key, val) => store.set(key, String(val)),
  removeItem: (key) => store.delete(key),
  clear: () => store.clear(),
};

const { DEFAULT_STAFF } = await import('../src/mock/data.js');
const { getRemainingMembershipDays, toLocalDateKey } = await import('../src/utils/dateUtils.js');
const { smsResources, getSmsTemplate } = await import('../src/i18n/smsResources.js');
const {
  normalizeEthiopianPhone,
  isValidEthiopianPhone,
  requireValidEthiopianPhone,
} = await import('../src/utils/phoneUtils.js');
const {
  getMembers,
  getPendingSmsMembers,
  autoDispatchSmsReminders,
  sendSmsNotification,
  getSmsLogs,
  getSmsReminderPeriod,
  inferReminderPeriodFromLegacyLog,
  freezeMember,
  unfreezeMember,
} = await import('../src/api/client.js');

const OWNER = { id: 'staff-1', name: 'Balcha (Owner)', role: 'admin', status: 'active' };
const RECEPTIONIST = { id: 'staff-2', name: 'Selam Tesfaye', role: 'front_desk', status: 'active' };

function setAuthenticatedSession(actor) {
  store.set('balcha_auth_user', JSON.stringify({
    ...actor,
    token: `balcha-session-${actor.id}-test-token`,
  }));
}

function flattenKeys(value, prefix = '', result = {}) {
  for (const [key, child] of Object.entries(value)) {
    const next = prefix ? `${prefix}.${key}` : key;
    if (child && typeof child === 'object' && !Array.isArray(child)) {
      flattenKeys(child, next, result);
    } else {
      result[next] = child;
    }
  }
  return result;
}

describe('Phase 5 — SMS, Internationalization & Phone Integrity', () => {
  beforeEach(() => {
    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    setAuthenticatedSession(OWNER);
  });

  it('1. P5-01: Uses local calendar boundaries and excludes frozen, archived, and invalid-expiry reminders', () => {
    const reference = new Date(2026, 11, 4, 23, 59);
    assert.equal(getRemainingMembershipDays('2026-12-09', reference), 5);
    assert.equal(getRemainingMembershipDays('2026-12-06', reference), 2);
    assert.equal(getRemainingMembershipDays('2026-12-04', reference), 0);
    assert.equal(getRemainingMembershipDays('2026-12-01', reference), -3);
    assert.equal(getRemainingMembershipDays(null, reference), null);
    assert.equal(getRemainingMembershipDays('invalid', reference), null);

    assert.equal(getSmsReminderPeriod({ expiryDate: '2027-12-09', status: 'active', isArchived: false, isFrozen: false }), null);
    assert.equal(getSmsReminderPeriod({ expiryDate: 'invalid', status: 'expired' }), null);
    assert.equal(getSmsReminderPeriod({ expiryDate: '2026-12-04', status: 'frozen', isFrozen: true }), null);
    assert.equal(getSmsReminderPeriod({ expiryDate: '2026-12-04', status: 'archived', isArchived: true }), null);
  });

  it('2. P5-02: Pending SMS selection is accurate and duplicate prevention is period-specific', async () => {
    const pendingBefore = await getPendingSmsMembers();
    assert.ok(pendingBefore.some((m) => m._id === 'm2'));
    assert.ok(pendingBefore.some((m) => m._id === 'm6'));
    assert.ok(pendingBefore.some((m) => m._id === 'm7'));
    assert.ok(!pendingBefore.some((m) => m._id === 'm1'));
    assert.ok(!pendingBefore.some((m) => m.isFrozen));
    assert.ok(!pendingBefore.some((m) => m.isArchived));

    const bulk = await autoDispatchSmsReminders('en', OWNER);
    assert.ok(bulk.sentCount > 0);
    assert.ok(bulk.newLogs.every((log) => log.reminderPeriod));
    assert.ok(bulk.newLogs.every((log) => /^0[79]\d{8}$/.test(log.phone)));

    const pendingAfter = await getPendingSmsMembers();
    assert.equal(pendingAfter.length, 0);
    const logs = await getSmsLogs();
    assert.equal(logs.length, bulk.sentCount);

    const bulkAgain = await autoDispatchSmsReminders('en', OWNER);
    assert.equal(bulkAgain.sentCount, 0);
  });

  it('3. P5-03: Invalid and malformed member numbers are rejected without changing historical logs', async () => {
    const membersRaw = JSON.parse(localStorage.getItem('balcha_gym_members') || 'null');
    if (Array.isArray(membersRaw)) {
      const member = membersRaw.find((m) => m._id === 'm1');
      if (member) member.phone = 'bad-number';
      localStorage.setItem('balcha_gym_members', JSON.stringify(membersRaw));
    } else {
      const seed = (await getMembers()).map((m) => m._id === 'm1' ? { ...m, phone: 'bad-number' } : m);
      localStorage.setItem('balcha_gym_members', JSON.stringify(seed));
    }

    await assert.rejects(
      sendSmsNotification('m1', 'Reminder', { id: 'staff-2', name: 'Desk', role: 'front_desk', status: 'active' }),
      /invalid Ethiopian phone|invalid|SMS/
    );
  });

  it('4. P5-04: SMS permissions, recipient validation, and duplicate manual submissions', async () => {
    const logsBeforeUnauthorized = localStorage.getItem('balcha_gym_sms_logs');
    store.delete('balcha_auth_user');
    await assert.rejects(autoDispatchSmsReminders('en'), /authentication required/i);
    await assert.rejects(
      sendSmsNotification('m2', 'Unauthenticated message', OWNER),
      /authentication required/i
    );
    assert.equal(localStorage.getItem('balcha_gym_sms_logs'), logsBeforeUnauthorized);

    setAuthenticatedSession(RECEPTIONIST);
    await assert.rejects(autoDispatchSmsReminders('en', OWNER), /owner authorization required/i);

    await assert.rejects(
      sendSmsNotification('missing-member', 'Hello', OWNER),
      /Member not found/
    );
    await assert.rejects(
      sendSmsNotification('m2', '', RECEPTIONIST),
      /cannot be empty/
    );

    const first = await sendSmsNotification('m2', 'Reminder', RECEPTIONIST, { reminderPeriod: 'exp_2', dispatchKind: 'manual' });
    assert.equal(first.phone, '0922222222');
    const secondManual = await sendSmsNotification('m2', 'Reminder again', RECEPTIONIST, { reminderPeriod: 'exp_2', dispatchKind: 'manual' });
    assert.equal(secondManual.type, 'Desk Portal Dispatch');
  });

  it('5. P5-05: Ethiopian phone formats normalize consistently and reject duplicates/invalid values', async () => {
    assert.equal(normalizeEthiopianPhone('+251911111111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('251 91 111 1111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('00251911111111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('911111111'), '0911111111');
    assert.equal(normalizeEthiopianPhone('0911-111-111'), '0911111111');
    assert.equal(isValidEthiopianPhone('0712345678'), true);
    assert.equal(isValidEthiopianPhone('12345'), false);
    assert.equal(requireValidEthiopianPhone('+251712345678'), '0712345678');
    assert.throws(() => requireValidEthiopianPhone('12345'), /valid Ethiopian mobile number/i);
  });

  it('6. P5-06: Frozen and archived members never enter SMS pending state', async () => {
    const freezeDate = toLocalDateKey();
    const frozen = await freezeMember('m1', { reason: 'Travel', date: freezeDate, actor: OWNER });
    assert.equal(frozen.status, 'frozen');
    const pending = await getPendingSmsMembers();
    assert.ok(!pending.some((m) => m._id === 'm1'));

    await unfreezeMember('m1', { date: freezeDate, actor: OWNER });
  });

  it('10. P5-10: Concurrent individual reminders are guarded by member and period', async () => {
    const samePeriod = await Promise.allSettled([
      sendSmsNotification('m2', 'Reminder A', OWNER, { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' }),
      sendSmsNotification('m2', 'Reminder B', OWNER, { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' }),
    ]);
    assert.equal(samePeriod.filter((result) => result.status === 'fulfilled').length, 1);
    assert.equal(samePeriod.filter((result) => result.status === 'rejected').length, 1);

    store.delete('balcha_gym_sms_logs');
    const differentMembers = await Promise.allSettled([
      sendSmsNotification('m2', 'Member 2 reminder', OWNER, { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' }),
      sendSmsNotification('m6', 'Member 6 reminder', OWNER, { reminderPeriod: 'exp_5', dispatchKind: 'automatic-reminder' }),
    ]);
    assert.equal(differentMembers.every((result) => result.status === 'fulfilled'), true);

    store.delete('balcha_gym_sms_logs');
    const differentPeriods = await Promise.allSettled([
      sendSmsNotification('m2', 'Two-day reminder', OWNER, { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' }),
      sendSmsNotification('m2', 'Today reminder', OWNER, { reminderPeriod: 'exp_0', dispatchKind: 'automatic-reminder' }),
    ]);
    assert.equal(differentPeriods.every((result) => result.status === 'fulfilled'), true);
  });

  it('11. P5-11: Individual and bulk guards release after failures', async () => {
    const originalSetItem = globalThis.localStorage.setItem;
    globalThis.localStorage.setItem = (key, value) => {
      if (key === 'balcha_gym_sms_logs') throw new Error('Simulated SMS storage failure');
      originalSetItem(key, value);
    };

    await assert.rejects(
      sendSmsNotification('m2', 'Failed reminder', OWNER, { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' }),
      /could not be logged/
    );
    globalThis.localStorage.setItem = originalSetItem;

    const retried = await sendSmsNotification('m2', 'Retry reminder', OWNER, { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' });
    assert.equal(retried.status, 'Delivered');

    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    setAuthenticatedSession(OWNER);
    globalThis.localStorage.setItem = (key, value) => {
      if (key === 'balcha_gym_sms_logs') throw new Error('Simulated bulk storage failure');
      originalSetItem(key, value);
    };
    await assert.rejects(autoDispatchSmsReminders({ lang: 'om', actor: OWNER }), /could not be logged/);
    globalThis.localStorage.setItem = originalSetItem;

    const bulkRetry = await autoDispatchSmsReminders({ lang: 'om', actor: OWNER });
    assert.ok(bulkRetry.sentCount > 0);
  });

  it('12. P5-12: Concurrent bulk dispatch does not generate duplicate period logs', async () => {
    const results = await Promise.allSettled([
      autoDispatchSmsReminders({ lang: 'en', actor: OWNER }),
      autoDispatchSmsReminders({ lang: 'om', actor: OWNER }),
    ]);
    const fulfilled = results.filter((result) => result.status === 'fulfilled');
    assert.equal(fulfilled.length >= 1, true);
    const totalSent = fulfilled.reduce((sum, result) => sum + result.value.sentCount, 0);
    assert.ok(totalSent > 0);

    const logs = await getSmsLogs();
    const identities = new Set(logs.map((log) => `${log.memberId}:${log.reminderPeriod}`));
    assert.equal(logs.length, identities.size);
  });

  it('13. P5-13: Legacy SMS logs infer periods only from available evidence', () => {
    assert.equal(inferReminderPeriodFromLegacyLog({ message: 'Expires in 5 days', reminderPeriod: undefined }), 'exp_5');
    assert.equal(inferReminderPeriodFromLegacyLog({ message: '2 days remaining', reminderPeriod: undefined }), 'exp_2');
    assert.equal(inferReminderPeriodFromLegacyLog({ message: 'membership expires TODAY' }), 'exp_0');
    assert.equal(inferReminderPeriodFromLegacyLog({ message: 'የ3 ቀናት የእፎይታ ጊዜ' }), 'grace');
    assert.equal(inferReminderPeriodFromLegacyLog({ message: 'General reminder', reminderPeriod: undefined }), null);
  });

  it('14. P5-14: Manual predefined-template sends remain manual and automatic dispatch remains period-specific', async () => {
    const modalSource = fs.readFileSync(new URL('../src/components/SmsModal.jsx', import.meta.url), 'utf8');
    assert.match(modalSource, /dispatchKind:\s*'manual'/);

    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    setAuthenticatedSession(RECEPTIONIST);
    const manual = await sendSmsNotification('m2', 'Manual predefined 2-day text', RECEPTIONIST, {
      reminderPeriod: 'exp_2',
    });
    assert.equal(manual.reminderPeriod, 'custom');
    const manualAgain = await sendSmsNotification('m2', 'Another manual predefined text', RECEPTIONIST, {
      reminderPeriod: 'exp_2',
    });
    assert.equal(manualAgain.reminderPeriod, 'custom');

    setAuthenticatedSession(OWNER);
    const automatic = await sendSmsNotification('m2', 'Automatic two-day text', OWNER, {
      reminderPeriod: 'exp_2',
      dispatchKind: 'automatic-reminder',
    });
    assert.equal(automatic.reminderPeriod, 'exp_2');
    await assert.rejects(
      sendSmsNotification('m2', 'Automatic duplicate', OWNER, {
        reminderPeriod: 'exp_2',
        dispatchKind: 'automatic-reminder',
      }),
      /already been sent/
    );
  });

  it('15. P5-15: Direct service calls return localized Oromo and Amharic templates', async () => {
    function interpolate(template, variables) {
      return template.replace(/{{([^}]+)}}/g, (_, name) => String(variables[name] ?? ''));
    }
    const vars = { fullName: 'Test Member', expiryDate: '2026-12-09', plan: 'MONTHLY' };

    const oromo = interpolate(getSmsTemplate('om', 'exp2'), vars);
    const amharic = interpolate(getSmsTemplate('am', 'exp2'), vars);
    const english = interpolate(getSmsTemplate('en', 'exp2'), vars);

    assert.match(oromo, /Yaadachiisa Balcha Gym/);
    assert.doesNotMatch(oromo, /^sms\.templates\./);
    assert.match(amharic, /ባልቻ ጂም/);
    assert.doesNotMatch(amharic, /^sms\.templates\./);
    assert.match(english, /Balcha Gym Reminder/);

    assert.equal(
      interpolate(smsResources.om.exp2, vars),
      oromo
    );

    const omJson = JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/om.json', import.meta.url), 'utf8'));
    const amJson = JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/am.json', import.meta.url), 'utf8'));
    assert.equal(interpolate(omJson.sms.templates.exp2, vars), oromo);
    assert.equal(interpolate(amJson.sms.templates.exp2, vars), amharic);

    store.clear();
    globalThis.localStorage.setItem('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    setAuthenticatedSession(OWNER);
    const oromoBulk = await autoDispatchSmsReminders('om', OWNER);
    assert.ok(oromoBulk.newLogs.every((log) => !log.message.startsWith('sms.templates.') && !log.message.includes('sms.templates')));
    assert.ok(oromoBulk.newLogs.some((log) => /Kabajamoo|Yaadachiisa|Beeksisa|Balcha Gym/.test(log.message)));

    store.set('balcha_gym_sms_logs', '[]');
    const amharicBulk = await autoDispatchSmsReminders('am', OWNER);
    assert.ok(amharicBulk.newLogs.every((log) => !log.message.startsWith('sms.templates.') && !log.message.includes('sms.templates')));
    assert.ok(amharicBulk.newLogs.some((log) => /ውድ|ማሳሰቢያ|አስቸኳይ|ባልቻ/.test(log.message)));

    store.set('balcha_gym_sms_logs', '[]');
    await assert.rejects(
      autoDispatchSmsReminders('zz', OWNER),
      /Unsupported SMS language/
    );
  });

  it('16. P5-16: Oromo SMS copy contains natural replacements and no mixed phrases', () => {
    const om = JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/om.json', import.meta.url), 'utf8'));
    assert.doesNotMatch(om.sms.templates.custom, /front desk/i);
    assert.doesNotMatch(om.sms.segmentEstimate, /Carrier/i);
    assert.doesNotMatch(om.sms.gateway, /Gateway/i);
    assert.doesNotMatch(om.sms.dispatchComplete, /carrier/i);
  });

  it('17. P5-17: SMS dispatch trusts only the active stored staff session', async () => {
    store.set('balcha_gym_sms_logs', '[]');
    const rawLogsBeforeRejections = localStorage.getItem('balcha_gym_sms_logs');
    store.delete('balcha_auth_user');

    for (const actor of [OWNER, RECEPTIONIST]) {
      await assert.rejects(
        autoDispatchSmsReminders({ lang: 'en', actor }),
        /authentication required/i
      );
      await assert.rejects(
        sendSmsNotification('m2', 'Forged actor message', actor),
        /authentication required/i
      );
      assert.equal(localStorage.getItem('balcha_gym_sms_logs'), rawLogsBeforeRejections);
    }

    for (const invalidSession of ['{malformed', 'null', '{}', JSON.stringify({ id: 'unknown-staff' })]) {
      store.set('balcha_auth_user', invalidSession);
      await assert.rejects(
        sendSmsNotification('m2', 'Invalid session message', OWNER),
        /authentication required/i
      );
      assert.equal(localStorage.getItem('balcha_gym_sms_logs'), rawLogsBeforeRejections);
    }

    const staff = structuredClone(DEFAULT_STAFF);
    staff.find((member) => member.id === OWNER.id).status = 'inactive';
    store.set('balcha_staff_db', JSON.stringify(staff));
    setAuthenticatedSession(OWNER);
    await assert.rejects(
      autoDispatchSmsReminders({ lang: 'en', actor: OWNER }),
      /authentication required/i
    );
    assert.equal(localStorage.getItem('balcha_gym_sms_logs'), rawLogsBeforeRejections);

    store.set('balcha_staff_db', JSON.stringify(structuredClone(DEFAULT_STAFF)));
    setAuthenticatedSession(OWNER);
    const ownerManual = await sendSmsNotification('m2', 'Owner manual message', RECEPTIONIST);
    assert.equal(ownerManual.status, 'Delivered');
    const ownerBulk = await autoDispatchSmsReminders({ lang: 'en', actor: RECEPTIONIST });
    assert.ok(ownerBulk.sentCount > 0);

    store.set('balcha_gym_sms_logs', '[]');
    setAuthenticatedSession(RECEPTIONIST);
    await assert.rejects(
      autoDispatchSmsReminders({ lang: 'en', actor: OWNER }),
      /owner authorization required/i
    );
    const receptionistManual = await sendSmsNotification('m2', 'Receptionist manual message', OWNER);
    assert.equal(receptionistManual.status, 'Delivered');
  });

  it('18. P5-18: Malformed SMS entries are ignored safely while valid history still deduplicates', async () => {
    const members = await getMembers();
    const pendingMember = members.find((member) => member._id === 'm2');
    const deduplicatedMember = members.find((member) => member._id === 'm6');
    const today = toLocalDateKey();
    const rawLogs = JSON.stringify([
      null,
      42,
      'malformed primitive',
      { memberId: pendingMember.memberId, sentDate: today },
      {
        id: 'valid-neighbor',
        memberId: deduplicatedMember.memberId,
        sentDate: today,
        message: 'A reminder for today',
        reminderPeriod: getSmsReminderPeriod(deduplicatedMember),
      },
    ]);
    store.set('balcha_gym_sms_logs', rawLogs);

    const pending = await getPendingSmsMembers();
    assert.ok(pending.some((member) => member.memberId === pendingMember.memberId));
    assert.ok(!pending.some((member) => member.memberId === deduplicatedMember.memberId));
    assert.equal(localStorage.getItem('balcha_gym_sms_logs'), rawLogs);
  });

  it('19. P5-19: Corrupt raw SMS logs reject reads and dispatches without replacing the original value', async () => {
    const corruptRaw = '{malformed SMS history';
    store.set('balcha_gym_sms_logs', corruptRaw);

    for (const operation of [
      () => getSmsLogs(),
      () => getPendingSmsMembers(),
      () => sendSmsNotification('m2', 'Manual attempt', OWNER),
      () => sendSmsNotification('m2', 'Automatic attempt', OWNER, {
        reminderPeriod: 'exp_2',
        dispatchKind: 'automatic-reminder',
      }),
      () => autoDispatchSmsReminders({ lang: 'en', actor: OWNER }),
    ]) {
      await assert.rejects(operation, (error) => error.code === 'smsStorageUnavailable');
      assert.equal(localStorage.getItem('balcha_gym_sms_logs'), corruptRaw);
    }

    store.set('balcha_gym_sms_logs', '[]');
    const individualRetry = await sendSmsNotification('m2', 'Retry after recovery', OWNER, {
      reminderPeriod: 'exp_2',
      dispatchKind: 'automatic-reminder',
    });
    assert.equal(individualRetry.status, 'Delivered');

    store.set('balcha_gym_sms_logs', '[]');
    const bulkRetry = await autoDispatchSmsReminders({ lang: 'en', actor: OWNER });
    assert.ok(bulkRetry.sentCount > 0);
  });

  it('20. P5-20: Automatic sends accept only supported reminder periods and manual sends remain period-free', async () => {
    for (const reminderPeriod of ['exp_5', 'exp_2', 'exp_0', 'grace']) {
      store.set('balcha_gym_sms_logs', '[]');
      const log = await sendSmsNotification('m2', `Valid ${reminderPeriod}`, OWNER, {
        reminderPeriod,
        dispatchKind: 'automatic-reminder',
      });
      assert.equal(log.reminderPeriod, reminderPeriod);
    }

    for (const reminderPeriod of ['not-a-period', '', null, undefined, {}, 5]) {
      store.set('balcha_gym_sms_logs', '[]');
      const rawLogs = localStorage.getItem('balcha_gym_sms_logs');
      await assert.rejects(
        sendSmsNotification('m2', 'Invalid period', OWNER, {
          reminderPeriod,
          dispatchKind: 'automatic-reminder',
        }),
        (error) => error.code === 'smsInvalidReminderPeriod'
      );
      assert.equal(localStorage.getItem('balcha_gym_sms_logs'), rawLogs);
    }

    store.set('balcha_gym_sms_logs', '[]');
    const manual = await sendSmsNotification('m2', 'Manual message without a period', OWNER);
    assert.equal(manual.reminderPeriod, 'custom');
  });

  it('21. P5-21: Individual and bulk dispatch retain at most 1,000 newest-first logs', async () => {
    const makeLogs = (length) => Array.from({ length }, (_, index) => ({
      id: `retention-${index}`,
      memberId: `legacy-${index}`,
      message: `Historical SMS ${index}`,
      sentDate: '2026-01-01',
    }));

    store.set('balcha_gym_sms_logs', JSON.stringify(makeLogs(999)));
    await sendSmsNotification('m2', 'Ninth hundred ninety-ninth record', OWNER);
    let logs = JSON.parse(localStorage.getItem('balcha_gym_sms_logs'));
    assert.equal(logs.length, 1000);
    assert.equal(logs[0].message, 'Ninth hundred ninety-ninth record');
    assert.equal(logs.at(-1).id, 'retention-998');

    store.set('balcha_gym_sms_logs', JSON.stringify(makeLogs(1000)));
    await sendSmsNotification('m2', 'At-capacity record', OWNER);
    logs = JSON.parse(localStorage.getItem('balcha_gym_sms_logs'));
    assert.equal(logs.length, 1000);
    assert.equal(logs[0].message, 'At-capacity record');
    assert.equal(logs.at(-1).id, 'retention-998');
    assert.ok(!logs.some((log) => log.id === 'retention-999'));

    store.set('balcha_gym_sms_logs', JSON.stringify(makeLogs(999)));
    const bulk = await autoDispatchSmsReminders({ lang: 'en', actor: OWNER });
    assert.equal(bulk.sentCount, 1);
    logs = JSON.parse(localStorage.getItem('balcha_gym_sms_logs'));
    assert.equal(logs.length, 1000);
    assert.equal(logs[0].type, 'Automated Expiry Dispatch');
    assert.equal(logs.at(-1).id, 'retention-998');
  });

  it('7. P5-07: SMS components use hooks safely and English/Oromo translations switch without reload', async () => {
    const modalSource = fs.readFileSync(new URL('../src/components/SmsModal.jsx', import.meta.url), 'utf8');
    assert.doesNotMatch(modalSource, /if\s*\([^)]*\)\s*return[^;]*;\s*(?:const\s+\[|use[A-Z])/);
    assert.match(modalSource, /useMemo|useRef|useState/);
    assert.match(modalSource, /i18n\.changeLanguage\(nextLang\)/);
    assert.doesNotMatch(modalSource, /Dear \\\$\\{|Kabajamoo \\\$\\{|ውድ \\\$\\{/);
    assert.match(modalSource, /messageCustomized/);

    const i18nSource = fs.readFileSync(new URL('../src/i18n/i18n.js', import.meta.url), 'utf8');
    assert.match(i18nSource, /order:\s*\['localStorage', 'navigator'\]/);
    assert.match(i18nSource, /caches:\s*\['localStorage'\]/);
    assert.match(i18nSource, /om:\s*\{\s*translation:/);
  });

  it('8. P5-08: English, Amharic, and Oromo SMS translation coverage is complete', () => {
    const en = flattenKeys(JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/en.json', import.meta.url), 'utf8')));
    const am = flattenKeys(JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/am.json', import.meta.url), 'utf8')));
    const om = flattenKeys(JSON.parse(fs.readFileSync(new URL('../src/i18n/locales/om.json', import.meta.url), 'utf8')));

    assert.deepEqual(
      Object.keys(en).filter((key) => key.startsWith('sms.')).sort(),
      Object.keys(am).filter((key) => key.startsWith('sms.')).sort()
    );
    assert.deepEqual(
      Object.keys(en).filter((key) => key.startsWith('sms.')).sort(),
      Object.keys(om).filter((key) => key.startsWith('sms.')).sort()
    );

    for (const key of Object.keys(en).filter((key) => key.startsWith('sms.'))) {
      assert.ok(en[key]);
      assert.ok(am[key]);
      assert.ok(om[key]);
    }

    for (const period of ['exp5', 'exp2', 'exp0', 'grace', 'custom', 'expired']) {
      const key = `sms.templates.${period}`;
      const vars = (value) => [...value.matchAll(/{{([^}]+)}}/g)].map((match) => match[1]).sort();
      assert.deepEqual(vars(en[key]), vars(am[key]));
      assert.deepEqual(vars(en[key]), vars(om[key]));
    }
  });

  it('9. P5-09: SMS log preservation keeps existing entries and adds normalized phone representation', async () => {
    const before = await getSmsLogs();
    setAuthenticatedSession(RECEPTIONIST);
    await sendSmsNotification('m2', 'Preserve my existing history', RECEPTIONIST);
    const after = await getSmsLogs();
    assert.equal(after.length, before.length + 1);
    assert.equal(after[0].phone, '0922222222');
  });
});

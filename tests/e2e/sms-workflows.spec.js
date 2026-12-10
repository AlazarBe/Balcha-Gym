import { expect, test } from './fixtures.js';

const CONTROLLED_NOW = new Date('2026-12-04T09:00:00.000Z');
const STORAGE_KEYS = [
  'balcha_gym_members',
  'balcha_gym_payments',
  'balcha_gym_attendance',
  'balcha_gym_lockers',
  'balcha_gym_sms_logs',
  'balcha_staff_db',
];

function makeMember(id, {
  fullName = `E2E SMS Member ${id}`,
  phone = '0900000011',
  expiryDate,
  isFrozen = false,
  isArchived = false,
  plan = 'monthly',
} = {}) {
  return {
    _id: `e2e-sms-${id}`,
    memberId: `E2E-SMS-${id}`,
    fullName,
    phone,
    plan,
    joinDate: '2026-01-01',
    expiryDate,
    address: '',
    emergencyContact: '',
    balanceDue: 0,
    balanceVersion: 1,
    historicalUnpaidDebt: 0,
    historicalUnpaidDebts: [],
    isFrozen,
    freezeState: null,
    freezeHistory: [],
    isArchived,
    archiveHistory: [],
  };
}

async function initializeSmsData(page, { members, logs = [] }) {
  await page.clock.install({ time: CONTROLLED_NOW });
  await page.goto('/login');
  const dateKeys = await page.evaluate(() => {
    const makeKey = (offset) => {
      const date = new Date();
      date.setHours(0, 0, 0, 0);
      date.setDate(date.getDate() + offset);
      return [
        date.getFullYear(),
        String(date.getMonth() + 1).padStart(2, '0'),
        String(date.getDate()).padStart(2, '0'),
      ].join('-');
    };
    return {
      today: makeKey(0),
      inFiveDays: makeKey(5),
      inTwoDays: makeKey(2),
      threeDaysOverdue: makeKey(-3),
      fourDaysOverdue: makeKey(-4),
      yesterday: makeKey(-1),
    };
  });
  await page.evaluate(({ memberRecords, logRecords }) => {
    localStorage.setItem('balcha_gym_members', JSON.stringify(memberRecords));
    localStorage.setItem('balcha_gym_payments', '[]');
    localStorage.setItem('balcha_gym_attendance', '[]');
    localStorage.setItem('balcha_gym_lockers', '[]');
    localStorage.setItem('balcha_gym_sms_logs', JSON.stringify(logRecords));
  }, { memberRecords: members, logRecords: logs });
  return dateKeys;
}

async function login(page, role = 'owner') {
  const credentials = role === 'receptionist'
    ? { phone: '0900000002', password: 'e2e-only-desk' }
    : { phone: '0900000001', password: 'e2e-only-owner' };
  await page.getByPlaceholder('e.g. 0911000000').fill(credentials.phone);
  await page.locator('input[type="password"]').fill(credentials.password);
  await page.getByRole('button', { name: 'Authenticate & Enter' }).click();
  await expect(page).not.toHaveURL(/\/login$/);
}

function memberRow(page, member) {
  return page.getByRole('row').filter({ hasText: member.fullName });
}

async function storageSnapshot(page) {
  return page.evaluate((keys) => Object.fromEntries(
    keys.map((key) => [key, localStorage.getItem(key)]),
  ), STORAGE_KEYS);
}

async function invokeServices(page, calls) {
  return page.evaluate(async (serviceCalls) => {
    const api = await import('/src/api/client.js');
    const results = [];
    for (const { method, args } of serviceCalls) {
      try {
        results.push({ method, value: await api[method](...args), error: null });
      } catch (error) {
        results.push({ method, value: null, error: error.message, code: error.code });
      }
    }
    return results;
  }, calls);
}

test.describe('SMS reminders in isolated browser storage', () => {
  test('Owner bulk dispatch observes local-date eligibility, exclusions, normalized phones, and refresh dedupe', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const members = [
      makeMember('exp5', { phone: '+251900000011', expiryDate: dates.inFiveDays }),
      makeMember('exp2', { phone: '0900000012', expiryDate: dates.inTwoDays }),
      makeMember('exp0', { phone: '0900000013', expiryDate: dates.today }),
      makeMember('grace', { phone: '0900000014', expiryDate: dates.threeDaysOverdue }),
      makeMember('same-phone', { phone: '0900000011', expiryDate: dates.inFiveDays }),
      makeMember('frozen', { phone: '0900000015', expiryDate: dates.inFiveDays, isFrozen: true }),
      makeMember('archived', { phone: '0900000016', expiryDate: dates.inFiveDays, isArchived: true }),
      makeMember('expired', { phone: '0900000017', expiryDate: dates.fourDaysOverdue }),
      makeMember('invalid-expiry', { phone: '0900000018', expiryDate: 'not-a-date' }),
      makeMember('missing-phone', { phone: null, expiryDate: dates.inFiveDays }),
      makeMember('invalid-phone', { phone: '12345', expiryDate: dates.inFiveDays }),
    ];
    await page.evaluate((records) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify(records));
    }, members);
    const before = await storageSnapshot(page);
    await login(page);

    const pendingMemberIds = await page.evaluate(async () => {
      const { getPendingSmsMembers } = await import('/src/api/client.js');
      return (await getPendingSmsMembers()).map((member) => member.memberId).sort();
    });
    expect(pendingMemberIds).toEqual([
      'E2E-SMS-exp0',
      'E2E-SMS-exp2',
      'E2E-SMS-exp5',
      'E2E-SMS-grace',
      'E2E-SMS-same-phone',
    ]);
    await expect(page.getByRole('button', { name: /Auto-Send All/ })).toBeVisible();
    await page.getByRole('button', { name: /Auto-Send All/ }).click();
    await expect(page.getByText(/Automated carrier dispatch complete! Sent 5 SMS reminders successfully/))
      .toBeVisible();

    const logs = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs);
    expect(logs).toHaveLength(5);
    expect(new Set(logs.map((log) => log.id)).size).toBe(5);
    const expected = new Map([
      ['E2E-SMS-exp5', { period: 'exp_5', phone: '0900000011', message: 'Dec 9, 2026' }],
      ['E2E-SMS-exp2', { period: 'exp_2', phone: '0900000012', message: 'MONTHLY' }],
      ['E2E-SMS-exp0', { period: 'exp_0', phone: '0900000013', message: 'TODAY' }],
      ['E2E-SMS-grace', { period: 'grace', phone: '0900000014', message: '3-day grace period' }],
      ['E2E-SMS-same-phone', { period: 'exp_5', phone: '0900000011', message: 'Dec 9, 2026' }],
    ]);
    for (const log of logs) {
      const match = expected.get(log.memberId);
      expect(match).toBeDefined();
      expect(log.reminderPeriod).toBe(match.period);
      expect(log.phone).toBe(match.phone);
      expect(log.message).toContain(match.message);
      expect(log.sentDate).toBe(dates.today);
      expect(Number.isNaN(Date.parse(log.sentAt))).toBe(false);
      expect(log.type).toBe('Automated Expiry Dispatch');
      expect(log.status).toBe('Delivered');
    }
    const sentMemberIds = new Set(logs.map((log) => log.memberId));
    for (const excludedId of ['frozen', 'archived', 'expired', 'invalid-expiry', 'missing-phone', 'invalid-phone']) {
      expect(sentMemberIds.has(`E2E-SMS-${excludedId}`)).toBe(false);
    }
    expect((await storageSnapshot(page)).balcha_gym_members).toBe(before.balcha_gym_members);

    await page.reload();
    await expect(page.getByText('All active member reminders are up to date for today.')).toBeVisible();
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)).toHaveLength(5);
    expect((await storageSnapshot(page)).balcha_gym_members).toBe(before.balcha_gym_members);
  });

  test('Legacy logs block conservatively for today, while prior-day and different-period logs do not', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const members = [
      makeMember('period-evidence', { phone: '0900000021', expiryDate: dates.inFiveDays }),
      makeMember('unknown-today', { phone: '0900000022', expiryDate: dates.inTwoDays }),
      makeMember('unknown-yesterday', { phone: '0900000023', expiryDate: dates.inFiveDays }),
      makeMember('different-period', { phone: '0900000024', expiryDate: dates.inFiveDays }),
    ];
    const logs = [
      {
        id: 'legacy-exp5',
        memberId: members[0].memberId,
        message: 'Membership expires in 5 days',
        sentDate: dates.today,
      },
      {
        id: 'legacy-unknown-today',
        memberId: members[1].memberId,
        message: 'General desk message',
        sentDate: dates.today,
      },
      {
        id: 'legacy-unknown-yesterday',
        memberId: members[2].memberId,
        message: 'General desk message',
        sentDate: dates.yesterday,
      },
      {
        id: 'legacy-different-period',
        memberId: members[3].memberId,
        message: 'Two day reminder',
        reminderPeriod: 'exp_2',
        sentDate: dates.today,
      },
    ];
    await page.evaluate(({ memberRecords, logRecords }) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify(memberRecords));
      localStorage.setItem('balcha_gym_sms_logs', JSON.stringify(logRecords));
    }, { memberRecords: members, logRecords: logs });
    await login(page);

    await expect(page.getByRole('button', { name: 'Auto-Send All (2)' })).toBeVisible();
    await page.getByRole('button', { name: 'Auto-Send All (2)' }).click();
    await expect(page.getByText(/Automated carrier dispatch complete! Sent 2 SMS reminders successfully/))
      .toBeVisible();

    const persistedLogs = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs);
    expect(persistedLogs).toHaveLength(6);
    expect(persistedLogs.map((log) => log.memberId)).toEqual(expect.arrayContaining([
      members[2].memberId,
      members[3].memberId,
    ]));
    expect(persistedLogs.some((log) => log.memberId === members[0].memberId
      && log.id !== 'legacy-exp5')).toBe(false);
    expect(persistedLogs.some((log) => log.memberId === members[1].memberId
      && log.id !== 'legacy-unknown-today')).toBe(false);
    expect(persistedLogs.filter((log) => log.id.startsWith('legacy-'))).toEqual(logs);
  });

  test('Owner manual composer localizes templates, preserves edits, and persists the simulated send', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const member = makeMember('manual-owner', { expiryDate: dates.inFiveDays });
    await page.evaluate((record) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify([record]));
    }, member);
    const before = await storageSnapshot(page);
    await login(page);
    await memberRow(page, member).getByRole('button', { name: 'SMS' }).click();

    const message = page.locator('textarea');
    await expect(message).toHaveValue(/E2E SMS Member manual-owner/);
    await expect(message).toHaveValue(/Dec 9, 2026/);
    await page.getByRole('button', { name: 'Oromoo' }).click();
    await expect(message).toHaveValue(/Kabajamoo/);
    await page.getByRole('button', { name: 'አማርኛ' }).click();
    await expect(message).toHaveValue(/ውድ/);

    const customizedMessage = 'Custom E2E reminder — keep this text unchanged';
    await message.fill(customizedMessage);
    await page.getByRole('button', { name: 'Oromoo' }).click();
    await expect(message).toHaveValue(customizedMessage);
    const localizedFailure = await page.evaluate(async () => {
      const { default: i18n } = await import('/src/i18n/i18n.js');
      return i18n.t('sms.dispatchFailed', { error: 'SYNTHETIC' });
    });
    expect(localizedFailure).toContain('Ergaan SMS hin milkoofne: SYNTHETIC');
    await page.getByRole('button', { name: 'Amma SMS Ergi' }).click();

    await expect.poll(async () => JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs).length)
      .toBe(1);
    const log = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)[0];
    expect(log.memberId).toBe(member.memberId);
    expect(log.memberName).toBe(member.fullName);
    expect(log.phone).toBe('0900000011');
    expect(log.message).toBe(customizedMessage);
    expect(log.type).toBe('Desk Portal Dispatch');
    expect(log.reminderPeriod).toBe('custom');
    expect(log.sentDate).toBe(dates.today);
    expect(Number.isNaN(Date.parse(log.sentAt))).toBe(false);
    expect((await storageSnapshot(page)).balcha_gym_members).toBe(before.balcha_gym_members);
    expect((await storageSnapshot(page)).balcha_gym_payments).toBe(before.balcha_gym_payments);
    expect((await storageSnapshot(page)).balcha_gym_attendance).toBe(before.balcha_gym_attendance);
    expect((await storageSnapshot(page)).balcha_gym_lockers).toBe(before.balcha_gym_lockers);
    expect(log).not.toHaveProperty('dispatchKind');
    expect(log).not.toHaveProperty('staffId');

    await page.reload();
    await page.getByRole('button', { name: /SMS Logs|Galmee SMS/ }).click();
    await expect(page.getByText(customizedMessage, { exact: true })).toBeVisible();
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)).toHaveLength(1);
  });

  test('Receptionist can manually send; rapid duplicate clicks create one simulated log', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const member = makeMember('manual-desk', { expiryDate: dates.inTwoDays });
    await page.evaluate((record) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify([record]));
    }, member);
    await login(page, 'receptionist');

    await expect(page.getByText('Owner-Only Bulk Dispatch', { exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: /Auto-Send All/ })).toHaveCount(0);
    await memberRow(page, member).getByRole('button', { name: 'SMS' }).click();
    const message = page.locator('textarea');
    await expect(message).toHaveValue(/only 2 days left/);
    await page.getByRole('button', { name: 'Send SMS Now' }).evaluate((button) => {
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
      button.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    });

    await expect.poll(async () => JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs).length)
      .toBe(1);
    const log = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)[0];
    expect(log.memberId).toBe(member.memberId);
    expect(log.type).toBe('Desk Portal Dispatch');
    expect(log.reminderPeriod).toBe('custom');
    expect(log.phone).toBe('0900000011');
    expect(log.sentDate).toBe(dates.today);
  });

  test('SMS services authorize only the active stored session, preserving Owner and Receptionist permissions', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const member = makeMember('auth', { expiryDate: dates.inFiveDays });
    await page.evaluate((record) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify([record]));
    }, member);
    const before = await storageSnapshot(page);

    const forgedOwner = { id: 'e2e-owner', name: 'Forged owner', role: 'admin' };
    const forgedReceptionist = { id: 'e2e-reception', name: 'Forged desk', role: 'front_desk' };
    const rejected = await invokeServices(page, [
      { method: 'autoDispatchSmsReminders', args: ['en'] },
      {
        method: 'autoDispatchSmsReminders',
        args: ['en', forgedReceptionist],
      },
      {
        method: 'autoDispatchSmsReminders',
        args: ['en', forgedOwner],
      },
      {
        method: 'sendSmsNotification',
        args: [member._id, 'Forged Owner message', forgedOwner],
      },
      {
        method: 'sendSmsNotification',
        args: [member._id, 'Forged Receptionist message', forgedReceptionist],
      },
    ]);
    expect(rejected.map((result) => result.error)).toEqual([
      expect.stringMatching(/authentication required/i),
      expect.stringMatching(/authentication required/i),
      expect.stringMatching(/authentication required/i),
      expect.stringMatching(/authentication required/i),
      expect.stringMatching(/authentication required/i),
    ]);
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(before.balcha_gym_sms_logs);

    await login(page);
    const forgedBulk = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: ['en', forgedReceptionist],
    }]);
    expect(forgedBulk[0].error).toBeNull();
    expect(forgedBulk[0].value.sentCount).toBe(1);
    const forgedManual = await invokeServices(page, [{
      method: 'sendSmsNotification',
      args: [member._id, 'Owner session manual message', forgedReceptionist],
    }]);
    expect(forgedManual[0].error).toBeNull();
    expect(await page.evaluate(() => JSON.parse(localStorage.getItem('balcha_auth_user')).id))
      .toBe('e2e-owner');

    const logs = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs);
    expect(logs).toHaveLength(2);
    expect(logs.some((log) => log.message === 'Owner session manual message')).toBe(true);
    expect(logs.every((log) => log.id)).toBe(true);

    await page.evaluate(() => localStorage.removeItem('balcha_auth_user'));
    await page.goto('/login');
    await login(page, 'receptionist');
    const receptionistBulk = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: ['en', forgedOwner],
    }]);
    expect(receptionistBulk[0].error).toMatch(/owner authorization required/i);
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(JSON.stringify(logs));

    const receptionistManual = await invokeServices(page, [{
      method: 'sendSmsNotification',
      args: [member._id, 'Receptionist session manual message', forgedOwner],
    }]);
    expect(receptionistManual[0].error).toBeNull();
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)).toHaveLength(3);
  });

  test('Same-context bulk and automatic individual guards prevent concurrent duplicates and release after storage failure', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const member = makeMember('concurrent', { expiryDate: dates.inTwoDays });
    await page.evaluate((record) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify([record]));
    }, member);
    await login(page);

    const bulkConcurrency = await page.evaluate(async () => {
      const api = await import('/src/api/client.js');
      const actor = JSON.parse(localStorage.getItem('balcha_auth_user'));
      const results = await Promise.allSettled([
        api.autoDispatchSmsReminders({ lang: 'en', actor }),
        api.autoDispatchSmsReminders({ lang: 'om', actor }),
      ]);
      return results.map((result) => result.status === 'fulfilled'
        ? { status: result.status, sentCount: result.value.sentCount }
        : { status: result.status, error: result.reason.message });
    });
    expect(bulkConcurrency.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(bulkConcurrency.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)).toHaveLength(1);

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    const individualConcurrency = await page.evaluate(async (memberId) => {
      const api = await import('/src/api/client.js');
      const actor = JSON.parse(localStorage.getItem('balcha_auth_user'));
      const options = { reminderPeriod: 'exp_2', dispatchKind: 'automatic-reminder' };
      const results = await Promise.allSettled([
        api.sendSmsNotification(memberId, 'Automated individual message', actor, options),
        api.sendSmsNotification(memberId, 'Duplicate individual message', actor, options),
      ]);
      return results.map((result) => result.status === 'fulfilled'
        ? { status: result.status }
        : { status: result.status, error: result.reason.message });
    }, member._id);
    expect(individualConcurrency.filter((result) => result.status === 'fulfilled')).toHaveLength(1);
    expect(individualConcurrency.filter((result) => result.status === 'rejected')).toHaveLength(1);
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)).toHaveLength(1);

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    const failedWrite = await page.evaluate(async () => {
      const api = await import('/src/api/client.js');
      const actor = JSON.parse(localStorage.getItem('balcha_auth_user'));
      const originalSetItem = localStorage.setItem;
      localStorage.setItem = (key, value) => {
        if (key === 'balcha_gym_sms_logs') throw new Error('Synthetic storage failure');
        return originalSetItem.call(localStorage, key, value);
      };
      try {
        await api.autoDispatchSmsReminders({ lang: 'en', actor });
        return { error: null };
      } catch (error) {
        return { error: error.message, code: error.code };
      } finally {
        localStorage.setItem = originalSetItem;
      }
    });
    expect(failedWrite.error).toMatch(/could not be logged/i);
    expect(failedWrite.code).toBe('smsStorageUnavailable');

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    const retry = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: ['en', JSON.parse(await page.evaluate(() => localStorage.getItem('balcha_auth_user')))],
    }]);
    expect(retry[0].error).toBeNull();
    expect(retry[0].value.sentCount).toBe(1);
    expect(JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs)).toHaveLength(1);
  });

  test('Invalid dispatch inputs and reminder periods reject without writes; supported periods remain valid', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const validMember = makeMember('invalid-tests', { expiryDate: dates.inFiveDays });
    const invalidPhoneMember = makeMember('bad-phone', {
      phone: 'bad-phone',
      expiryDate: dates.inFiveDays,
    });
    await page.evaluate((records) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify(records));
    }, [validMember, invalidPhoneMember]);
    await login(page);
    const actor = await page.evaluate(() => JSON.parse(localStorage.getItem('balcha_auth_user')));

    const before = await storageSnapshot(page);
    const invalidResults = await invokeServices(page, [
      {
        method: 'sendSmsNotification',
        args: ['missing-member', 'Message', actor],
      },
      {
        method: 'sendSmsNotification',
        args: [invalidPhoneMember._id, 'Message', actor],
      },
      {
        method: 'sendSmsNotification',
        args: [validMember._id, '', actor],
      },
    ]);
    expect(invalidResults.map((result) => result.error)).toEqual([
      'Member not found',
      expect.stringMatching(/phone number is invalid/i),
      expect.stringMatching(/cannot be empty/i),
    ]);
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(before.balcha_gym_sms_logs);

    const invalidPeriods = ['not-a-period', '', null, {}, 5];
    const invalidPeriodResults = await invokeServices(page, invalidPeriods.map((reminderPeriod) => ({
      method: 'sendSmsNotification',
      args: [
        validMember._id,
        'Invalid reminder period',
        actor,
        { reminderPeriod, dispatchKind: 'automatic-reminder' },
      ],
    })));
    const missingPeriod = await invokeServices(page, [{
      method: 'sendSmsNotification',
      args: [validMember._id, 'Missing reminder period', actor, {
        dispatchKind: 'automatic-reminder',
      }],
    }]);
    expect(invalidPeriodResults.map((result) => result.code))
      .toEqual(invalidPeriods.map(() => 'smsInvalidReminderPeriod'));
    expect(missingPeriod[0].code).toBe('smsInvalidReminderPeriod');
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(before.balcha_gym_sms_logs);

    const supportedPeriods = await invokeServices(page, ['exp_5', 'exp_2', 'exp_0', 'grace'].map((reminderPeriod) => ({
      method: 'sendSmsNotification',
      args: [
        validMember._id,
        `Supported ${reminderPeriod}`,
        actor,
        { reminderPeriod, dispatchKind: 'automatic-reminder' },
      ],
    })));
    expect(supportedPeriods.map((result) => result.error)).toEqual([null, null, null, null]);
    expect(supportedPeriods.map((result) => result.value.reminderPeriod))
      .toEqual(['exp_5', 'exp_2', 'exp_0', 'grace']);

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    const beforeUnsupportedLanguage = await storageSnapshot(page);
    const unsupportedLanguage = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: ['zz', actor],
    }]);
    expect(unsupportedLanguage[0].error).toMatch(/unsupported SMS language/i);
    expect((await storageSnapshot(page)).balcha_gym_sms_logs)
      .toBe(beforeUnsupportedLanguage.balcha_gym_sms_logs);
    const validRetry = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: ['en', actor],
    }]);
    expect(validRetry[0].error).toBeNull();
    expect(validRetry[0].value.sentCount).toBe(1);
  });

  test('Malformed logs remain recoverable, malformed entries do not disrupt dedupe, and dispatch retains 1,000 logs', async ({ page }) => {
    const dates = await initializeSmsData(page, { members: [] });
    const member = makeMember('malformed-storage', { expiryDate: dates.inFiveDays });
    const neighbor = makeMember('malformed-neighbor', {
      expiryDate: dates.inTwoDays,
      phone: '0900000022',
    });
    await page.evaluate(({ records, date }) => {
      localStorage.setItem('balcha_gym_members', JSON.stringify(records));
      localStorage.setItem('balcha_gym_sms_logs', '{malformed legacy logs');
      localStorage.setItem('e2e_sms_today', date);
    }, { records: [member, neighbor], date: dates.today });
    await login(page);
    await expect(page.getByRole('alert')).toContainText('SMS could not be saved because application storage is unavailable.');

    const corruptRaw = (await storageSnapshot(page)).balcha_gym_sms_logs;
    const readMalformed = await invokeServices(page, [{
      method: 'getSmsLogs',
      args: [],
    }]);
    expect(readMalformed[0].code).toBe('smsStorageUnavailable');
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(corruptRaw);

    const actor = await page.evaluate(() => JSON.parse(localStorage.getItem('balcha_auth_user')));
    for (const method of ['sendSmsNotification', 'autoDispatchSmsReminders']) {
      const args = method === 'sendSmsNotification'
        ? [member._id, 'Blocked by corrupt logs', actor]
        : [{ lang: 'en', actor }];
      const rejected = await invokeServices(page, [{ method, args }]);
      expect(rejected[0].code).toBe('smsStorageUnavailable');
      expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(corruptRaw);
    }

    await page.evaluate(({ date, record }) => {
      localStorage.setItem('balcha_gym_sms_logs', JSON.stringify([
        null,
        42,
        'malformed primitive',
        { memberId: record.memberId, sentDate: date },
        {
          id: 'valid-neighbor-log',
          memberId: 'E2E-SMS-malformed-neighbor',
          sentDate: date,
          message: 'A reminder for today',
          reminderPeriod: 'exp_2',
        },
      ]));
    }, { date: dates.today, record: member });
    const malformedArrayRaw = (await storageSnapshot(page)).balcha_gym_sms_logs;
    const pendingWithMalformedEntries = await invokeServices(page, [{
      method: 'getPendingSmsMembers',
      args: [],
    }]);
    expect(pendingWithMalformedEntries[0].error).toBeNull();
    expect(pendingWithMalformedEntries[0].value.map((record) => record.memberId))
      .toContain(member.memberId);
    expect(pendingWithMalformedEntries[0].value.map((record) => record.memberId))
      .not.toContain(neighbor.memberId);
    expect((await storageSnapshot(page)).balcha_gym_sms_logs).toBe(malformedArrayRaw);

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    const individualRetry = await invokeServices(page, [{
      method: 'sendSmsNotification',
      args: [member._id, 'Recovered after storage correction', actor, {
        reminderPeriod: 'exp_5',
        dispatchKind: 'automatic-reminder',
      }],
    }]);
    expect(individualRetry[0].error).toBeNull();

    await page.evaluate(() => localStorage.setItem('balcha_gym_sms_logs', '[]'));
    const bulkRetry = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: [{ lang: 'en', actor }],
    }]);
    expect(bulkRetry[0].error).toBeNull();
    expect(bulkRetry[0].value.sentCount).toBe(2);

    const seedLogs = Array.from({ length: 999 }, (_, index) => ({
      id: `legacy-sms-${index}`,
      memberId: `legacy-member-${index}`,
      phone: '0900000099',
      message: `Synthetic historical log ${index}`,
      sentAt: `${dates.yesterday}T09:00:00.000Z`,
      sentDate: dates.yesterday,
      type: 'Desk Portal Dispatch',
      status: 'Delivered',
    }));
    await page.evaluate((logs) => {
      localStorage.setItem('balcha_gym_sms_logs', JSON.stringify(logs));
    }, seedLogs);
    const retentionSend = await invokeServices(page, [{
      method: 'sendSmsNotification',
      args: [member._id, 'Retention check', actor],
    }]);
    expect(retentionSend[0].error).toBeNull();
    const afterRetention = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs);
    expect(afterRetention).toHaveLength(1000);
    expect(afterRetention[0].message).toBe('Retention check');
    expect(afterRetention.at(-1).id).toBe('legacy-sms-998');

    const fullLogs = [...seedLogs, {
      id: 'legacy-sms-999',
      memberId: 'legacy-member-999',
      message: 'Oldest historical log',
      sentDate: dates.yesterday,
    }];
    await page.evaluate((logs) => {
      localStorage.setItem('balcha_gym_sms_logs', JSON.stringify(logs));
    }, fullLogs);
    const atCapacitySend = await invokeServices(page, [{
      method: 'sendSmsNotification',
      args: [member._id, 'At capacity retention check', actor],
    }]);
    expect(atCapacitySend[0].error).toBeNull();
    const atCapacityLogs = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs);
    expect(atCapacityLogs).toHaveLength(1000);
    expect(atCapacityLogs[0].message).toBe('At capacity retention check');
    expect(atCapacityLogs.at(-1).id).toBe('legacy-sms-998');
    expect(atCapacityLogs.some((log) => log.id === 'legacy-sms-999')).toBe(false);

    await page.evaluate((logs) => {
      localStorage.setItem('balcha_gym_sms_logs', JSON.stringify(logs.slice(0, 999)));
    }, fullLogs);
    const bulkRetention = await invokeServices(page, [{
      method: 'autoDispatchSmsReminders',
      args: [{ lang: 'en', actor }],
    }]);
    expect(bulkRetention[0].error).toBeNull();
    expect(bulkRetention[0].value.sentCount).toBe(1);
    const afterBulkRetention = JSON.parse((await storageSnapshot(page)).balcha_gym_sms_logs);
    expect(afterBulkRetention).toHaveLength(1000);
    expect(afterBulkRetention[0].type).toBe('Automated Expiry Dispatch');
    expect(afterBulkRetention.at(-1).id).toBe('legacy-sms-998');
  });
});

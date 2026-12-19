import { expect, test } from './fixtures.js';

const API_ORIGIN = 'http://127.0.0.1:5001';
const WEB_ORIGIN = 'http://127.0.0.1:4174';

const SERVER_MEMBER = {
  memberId: 'GYM-1234',
  memberVersion: 1,
  fullName: 'Server Member One',
  phone: '0912345678',
  photoUrl: null,
  address: '',
  emergencyContact: '',
  plan: 'monthly',
  joinDate: '2026-01-01',
  expiryDate: '2099-01-01',
  balanceDueCents: 0,
  historicalUnpaidDebtCents: 0,
  isArchived: false,
  isFrozen: false,
  freezeState: null,
  freezeHistory: [],
  hasMalformedFreeze: false,
  malformedFreezeReason: null,
  needsFreezeHistoryReview: false,
  freezeHistoryReviewReason: null,
};

function envelope(data) {
  return JSON.stringify({ status: 'ok', data });
}

const pendingDeferredResolvers = [];

function createDeferred() {
  let resolve;
  const promise = new Promise((res) => {
    resolve = res;
  });
  pendingDeferredResolvers.push(resolve);
  return { promise, resolve };
}

test.afterEach(() => {
  while (pendingDeferredResolvers.length > 0) {
    const resolve = pendingDeferredResolvers.pop();
    resolve();
  }
});

async function releaseAndSettlePatch(
  page,
  releasePatch,
  urlPath = '/api/members/GYM-1234/contact',
) {
  const patchResponse = page.waitForResponse((response) => (
    response.request().method() === 'PATCH'
    && new URL(response.url()).pathname === urlPath
  ));
  releasePatch();
  const response = await patchResponse;
  await response.finished();
  await page.evaluate(() => new Promise((resolve) => {
    Promise.resolve().then(() => {
      setTimeout(() => {
        requestAnimationFrame(() => {
          setTimeout(resolve, 0);
        });
      }, 0);
    });
  }));
}

async function setupContactPage(page, onContactUpdate, { withLegacyMember = true } = {}) {
  await page.route(`${API_ORIGIN}/api/**`, async (route) => {
    const request = route.request();
    const url = new URL(request.url());
    const corsHeaders = {
      'access-control-allow-origin': WEB_ORIGIN,
      'access-control-allow-credentials': 'true',
    };

    if (request.method() === 'OPTIONS') {
      await route.fulfill({
        status: 204,
        headers: {
          ...corsHeaders,
          'access-control-allow-methods': 'GET, POST, PATCH, DELETE, OPTIONS',
          'access-control-allow-headers': 'content-type, x-csrf-token',
        },
      });
      return;
    }

    if (url.pathname === '/api/auth/session') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({
          staff: {
            id: 'server-owner',
            name: 'Server Owner',
            phone: '0900000001',
            role: 'owner',
            status: 'active',
          },
          session: {},
          csrfToken: 'csrf-token-not-persisted',
        }),
      });
      return;
    }

    if (request.method() === 'GET' && url.pathname === '/api/members') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({
          members: [SERVER_MEMBER],
          pageSize: 25,
          nextCursor: null,
          previousCursor: null,
        }),
      });
      return;
    }

    if (request.method() === 'GET' && url.pathname === '/api/members/GYM-1234') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope(SERVER_MEMBER),
      });
      return;
    }

    if (request.method() === 'GET' && url.pathname === '/api/members/GYM-5678') {
      await route.fulfill({
        status: 200,
        headers: corsHeaders,
        contentType: 'application/json',
        body: envelope({ ...SERVER_MEMBER, memberId: 'GYM-5678', fullName: 'Server Member Two' }),
      });
      return;
    }

    if (
      request.method() === 'PATCH'
      && url.pathname === '/api/members/GYM-1234/contact'
    ) {
      await onContactUpdate(route, request.postDataJSON(), corsHeaders);
      return;
    }

    await route.fulfill({
      status: 404,
      headers: corsHeaders,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: { code: 'NOT_FOUND', message: 'Not found.' },
      }),
    });
  });

  await page.goto('/');
  if (withLegacyMember) {
    await page.evaluate(() => {
      const members = JSON.parse(localStorage.getItem('balcha_gym_members') || '[]');
      members[0].memberId = 'GYM-1234';
      members[0].fullName = 'Legacy Local Member';
      members[0].phone = '0911111111';
      localStorage.setItem('balcha_gym_members', JSON.stringify(members));
    });
  }
  await page.goto('/members/GYM-1234');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member One');
  await expect(page.getByRole('button', { name: 'Edit Contact' })).toBeVisible();
}

async function fillContactForm(page, { photoUrl = 'https://images.example.test/photo.jpg' } = {}) {
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await page.getByLabel('Full Name *').fill('Updated Server Member');
  await page.getByLabel('Phone *').fill('0922222222');
  await page.getByLabel('Photo URL').fill(photoUrl);
  await page.getByLabel('Address').fill('Addis Ababa');
  await page.getByLabel('Emergency Contact').fill('0900111222');
}

async function expectContactControlsDisabled(page, disabled) {
  const dialog = page.getByRole('dialog');
  const fields = [
    'Full Name *',
    'Phone *',
    'Photo URL',
    'Emergency Contact',
    'Address',
  ];

  for (const label of fields) {
    const field = page.getByLabel(label);
    if (disabled) {
      await expect(field).toBeDisabled();
    } else {
      await expect(field).toBeEnabled();
    }
  }

  const closeButton = dialog.getByRole('button', { name: 'Close' });
  const cancelButton = dialog.getByRole('button', { name: 'Cancel' });
  const saveButton = dialog.locator('button[type="submit"]');
  for (const button of [closeButton, cancelButton, saveButton]) {
    if (disabled) {
      await expect(button).toBeDisabled();
    } else {
      await expect(button).toBeEnabled();
    }
  }
}

async function navigateToMember(page, memberId) {
  await page.evaluate((nextMemberId) => {
    window.history.pushState({}, '', `/members/${nextMemberId}`);
    window.dispatchEvent(new PopStateEvent('popstate'));
  }, memberId);
  await expect(page).toHaveURL(new RegExp(`/members/${memberId}$`));
}

test('contact update uses supported fields, prevents duplicate submission, and shows server confirmation', async ({ page }) => {
  const patchBodies = [];
  const patchStarted = createDeferred();
  const releasePatch = createDeferred();
  await setupContactPage(page, async (route, body, headers) => {
    patchBodies.push(body);
    patchStarted.resolve();
    await releasePatch.promise;
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({
        ...SERVER_MEMBER,
        ...body,
        phone: '0922222222',
        memberVersion: 2,
      }),
    });
  });

  await fillContactForm(page);
  const form = page.locator('form').last();
  const fullNameInput = page.getByLabel('Full Name *');
  const editContactButton = page.getByRole('button', { name: 'Edit Contact' });
  await fullNameInput.focus();
  await fullNameInput.press('Enter');
  await patchStarted.promise;

  await expectContactControlsDisabled(page, true);
  await expect(editContactButton).toBeDisabled();

  await fullNameInput.focus();
  await page.keyboard.insertText('keyboard input must not change the submitted values');
  await page.keyboard.press('Backspace');
  await expect(fullNameInput).toHaveValue('Updated Server Member');

  await page.keyboard.press('Tab');
  await page.keyboard.press('Enter');
  await editContactButton.evaluate((button) => button.click());
  await expect(fullNameInput).toHaveValue('Updated Server Member');

  await form.evaluate((element) => element.requestSubmit());
  expect(patchBodies).toHaveLength(1);

  await releaseAndSettlePatch(page, releasePatch.resolve);

  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Updated Server Member');
  await expect(page.getByText('Contact details were confirmed by the server')).toBeVisible();
  await expect(editContactButton).toBeEnabled();

  expect(patchBodies).toHaveLength(1);
  expect(Object.keys(patchBodies[0]).sort()).toEqual([
    'address',
    'emergencyContact',
    'fullName',
    'phone',
    'photoUrl',
  ]);
  expect(patchBodies[0].photoUrl).toBe('https://images.example.test/photo.jpg');
  expect(patchBodies[0].phone).toBe('0922222222');
  expect(await page.evaluate(() => (
    JSON.parse(localStorage.getItem('balcha_gym_members'))[0].fullName
  ))).toBe('Legacy Local Member');

  await editContactButton.click();
  await expectContactControlsDisabled(page, false);
  await page.getByRole('button', { name: 'Cancel' }).click();

  await fillContactForm(page, { photoUrl: 'data:image/png;base64,not-uploaded' });
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByRole('alert')).toContainText('base64 image data is not supported');
  await expectContactControlsDisabled(page, false);
  expect(patchBodies).toHaveLength(1);
});

test('failed contact update preserves server-confirmed data and displays a safe error', async ({ page }) => {
  const patchStarted = createDeferred();
  const releasePatch = createDeferred();
  await setupContactPage(page, async (route, _body, headers) => {
    patchStarted.resolve();
    await releasePatch.promise;
    await route.fulfill({
      status: 409,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: {
          code: 'MEMBER_PHONE_CONFLICT',
          message: 'private backend implementation detail',
        },
      }),
    });
  });

  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await patchStarted.promise;
  await expectContactControlsDisabled(page, true);
  await expect(page.getByRole('button', { name: 'Edit Contact' })).toBeDisabled();
  await releaseAndSettlePatch(page, releasePatch.resolve);
  await expect(page.getByRole('alert')).toContainText('already assigned to another Member');
  await expectContactControlsDisabled(page, false);
  await expect(page.getByRole('button', { name: 'Edit Contact' })).toBeEnabled();
  await expect(page.getByText('private backend implementation detail')).toHaveCount(0);
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member One');
  await expect(page.getByLabel('Full Name *')).toHaveValue('Updated Server Member');
});

test('contact save confirmation does not leak across Member navigation', async ({ page }) => {
  await setupContactPage(page, async (route, body, headers) => {
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({ ...SERVER_MEMBER, ...body, memberVersion: 2 }),
    });
  });

  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByText('Contact details were confirmed by the server')).toBeVisible();

  await navigateToMember(page, 'GYM-5678');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member Two');
  await expect(page.getByText('Contact details were confirmed by the server')).toHaveCount(0);

  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expectContactControlsDisabled(page, false);
});

test('a stale contact response cannot overwrite a different Member profile or its messages', async ({ page }) => {
  const patchStarted = createDeferred();
  const releasePatch = createDeferred();
  await setupContactPage(page, async (route, body, headers) => {
    patchStarted.resolve();
    await releasePatch.promise;
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({ ...SERVER_MEMBER, ...body, fullName: 'Stale Updated Member' }),
    });
  });

  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await patchStarted.promise;
  await navigateToMember(page, 'GYM-5678');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member Two');
  await releaseAndSettlePatch(page, releasePatch.resolve);
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member Two');
  await expect(page.getByText('Stale Updated Member')).toHaveCount(0);
  await expect(page.getByText('Contact details were confirmed by the server')).toHaveCount(0);
});

test('an obsolete error response from A settling after navigating to B does not leak onto B', async ({ page }) => {
  const patchStarted = createDeferred();
  const releasePatch = createDeferred();
  await setupContactPage(page, async (route, _body, headers) => {
    patchStarted.resolve();
    await releasePatch.promise;
    await route.fulfill({
      status: 409,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: {
          code: 'MEMBER_PHONE_CONFLICT',
          message: 'private conflict error',
        },
      }),
    });
  });

  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await patchStarted.promise;
  await navigateToMember(page, 'GYM-5678');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member Two');

  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await expect(page.getByRole('dialog')).toBeVisible();
  await expectContactControlsDisabled(page, false);

  await releaseAndSettlePatch(page, releasePatch.resolve);

  await expect(page.getByRole('dialog')).toBeVisible();
  await expect(page.getByRole('alert')).toHaveCount(0);
  await expect(page.getByText('already assigned to another Member')).toHaveCount(0);
  await expectContactControlsDisabled(page, false);
});

test('returning to a Member with an obsolete pending update resets its contact editor', async ({ page }) => {
  const patchStarted = createDeferred();
  const releasePatch = createDeferred();
  await setupContactPage(page, async (route, body, headers) => {
    patchStarted.resolve();
    await releasePatch.promise;
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({ ...SERVER_MEMBER, ...body, fullName: 'Stale Updated Member' }),
    });
  });

  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await patchStarted.promise;
  await navigateToMember(page, 'GYM-5678');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member Two');

  await navigateToMember(page, 'GYM-1234');
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member One');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await page.getByRole('button', { name: 'Edit Contact' }).click();
  await expectContactControlsDisabled(page, false);

  await releaseAndSettlePatch(page, releasePatch.resolve);
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Server Member One');
  await expect(page.getByText('Stale Updated Member')).toHaveCount(0);
  await expect(page.getByText('Contact details were confirmed by the server')).toHaveCount(0);
  await expectContactControlsDisabled(page, false);
});

test('contact update 401 uses the existing session invalidation flow', async ({ page }) => {
  await setupContactPage(page, async (route, _body, headers) => {
    await route.fulfill({
      status: 401,
      headers,
      contentType: 'application/json',
      body: JSON.stringify({
        status: 'error',
        error: { code: 'SESSION_INVALID', message: 'Session is invalid or expired.' },
      }),
    });
  });

  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page).toHaveURL(`${WEB_ORIGIN}/login`);
  await expect(page.getByRole('heading', { name: 'Sign In to Station' })).toBeVisible();
});

test('server contact editing does not depend on a legacy local Member record', async ({ page }) => {
  await setupContactPage(page, async (route, body, headers) => {
    await route.fulfill({
      status: 200,
      headers,
      contentType: 'application/json',
      body: envelope({ ...SERVER_MEMBER, ...body, memberVersion: 2 }),
    });
  }, { withLegacyMember: false });

  await expect(page.getByText('matching legacy local record is unavailable')).toBeVisible();
  await fillContactForm(page);
  await page.getByRole('button', { name: 'Save Changes' }).click();
  await expect(page.getByRole('region', { name: 'Server-backed Member record' }))
    .toContainText('Updated Server Member');
  await expect(page.getByText('Contact details were confirmed by the server')).toBeVisible();
});

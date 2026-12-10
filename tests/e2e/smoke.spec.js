import {
  blockExternalNavigation,
  installTestIsolation,
  test,
  expect,
} from './fixtures.js';

test('application loads at the dedicated test origin', async ({ page }) => {
  await page.goto('/');
  await expect(page).toHaveURL(/http:\/\/127\.0\.0\.1:4174\/.*$/);
  await expect(page.locator('body')).toBeVisible();
});

test('startup completes without an uncaught browser error', async ({ page }) => {
  const pageErrors = [];
  page.on('pageerror', (error) => pageErrors.push(error.message));

  await page.goto('/');
  await expect(page.locator('body')).toBeVisible();
  await page.waitForTimeout(250);

  expect(pageErrors).toEqual([]);
});

test('login page renders', async ({ page }) => {
  await page.goto('/login');
  await expect(page).toHaveURL('http://127.0.0.1:4174/login');
  await expect(page.getByText(/sign in to station/i)).toBeVisible();
});

test('fresh context has isolated localStorage', async ({ page, context }) => {
  await page.goto('/');
  const staff = await page.evaluate(() => localStorage.getItem('balcha_staff_db'));
  const marker = await page.evaluate(() => {
    const summary = localStorage.getItem('balcha_gym_migration_v4_summary');
    return summary ? JSON.parse(summary).e2eMarker : null;
  });

  expect(staff).toContain('e2e-owner');
  expect(marker).toBe('default');
  expect(context).toBeTruthy();
});

test('closing a context does not affect another context localStorage', async ({ browser }) => {
  const first = await browser.newContext();
  const second = await browser.newContext();

  try {
    await installTestIsolation(first, { marker: 'first-context' });
    await installTestIsolation(second, { marker: 'second-context' });
    await blockExternalNavigation(first);
    await blockExternalNavigation(second);

    const firstPage = await first.newPage();
    const secondPage = await second.newPage();
    await firstPage.goto('http://127.0.0.1:4174/login');
    await secondPage.goto('http://127.0.0.1:4174/login');

    await expect(firstPage.evaluate(() => localStorage.getItem('e2e_isolation_marker'))).resolves.toBe('first-context');
    await expect(secondPage.evaluate(() => localStorage.getItem('e2e_isolation_marker'))).resolves.toBe('second-context');

    await first.close();
    await expect(secondPage.evaluate(() => localStorage.getItem('e2e_isolation_marker'))).resolves.toBe('second-context');
  } finally {
    await second.close();
  }
});

test('logged-out protected route redirects to login', async ({ page }) => {
  await page.goto('/scan');
  await expect(page).toHaveURL('http://127.0.0.1:4174/login');
  await expect(page.getByText(/sign in to station/i)).toBeVisible();
});

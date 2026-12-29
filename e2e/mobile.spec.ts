import { expect, test } from '@playwright/test';
import { DEV, fakePush, login, loginAs, openWorkspace } from './helpers';

// Runs on a Pixel 7 viewport, after the desktop tests have set up the data.
test.describe('on a phone', () => {
  test('pages fit the screen without sideways scrolling', async ({ page }) => {
    await loginAs(page, 'dev');
    for (const path of ['/clients', '/settings', '/account']) {
      await page.goto(path);
      await page.waitForLoadState('networkidle');
      const overflow = await page.evaluate(() => document.documentElement.scrollWidth - window.innerWidth);
      expect(overflow, path).toBeLessThanOrEqual(1);
    }
  });

  test('the navigation bar stays compact', async ({ page }) => {
    await loginAs(page, 'dev');
    await page.goto('/');
    const nav = await page.getByRole('navigation', { name: 'Main' }).boundingBox();
    expect(nav!.height).toBeLessThan(80);
    await expect(page.getByRole('heading', { name: /Welcome back/ })).toBeInViewport();
  });

  test('the workspace switches between Files, Code, Claude and Changes', async ({ page }) => {
    await loginAs(page, 'dev');
    await openWorkspace(page);
    const tabs = page.getByRole('navigation', { name: 'Workspace' });
    for (const name of ['Files', 'Code', 'Claude']) await expect(tabs.getByRole('button', { name })).toBeVisible();
    await expect(tabs.getByRole('button', { name: /Changes/ })).toBeVisible();

    // Claude is the first panel on a phone.
    await expect(page.locator('.chat textarea')).toBeVisible();

    await tabs.getByRole('button', { name: 'Files' }).click();
    await page.getByRole('button', { name: 'README.md' }).click();
    // Opening a file jumps to the editor.
    await expect(page.locator('.monaco-editor').first()).toContainText('Payment Service');

    await tabs.getByRole('button', { name: /Changes/ }).click();
    await expect(page.getByPlaceholder('Commit message')).toBeVisible();
  });

  test('tap targets in the tab bar are large enough', async ({ page }) => {
    await loginAs(page, 'dev');
    await openWorkspace(page);
    const box = await page.getByRole('navigation', { name: 'Workspace' }).getByRole('button', { name: 'Files' }).boundingBox();
    expect(box!.height).toBeGreaterThanOrEqual(44);
  });

  test('chat works on a phone', async ({ page }) => {
    await loginAs(page, 'dev');
    await openWorkspace(page);
    await page.getByRole('button', { name: 'New', exact: true }).click();
    await page.locator('.chat textarea').fill('Explain the retry logic');
    await page.getByRole('button', { name: 'Send' }).click();
    await expect(page.locator('.msg.plan')).toContainText('Raise MAX_RETRIES to 5');
  });

  test('a finished plan can be approved without scrolling', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await loginAs(page, 'dev');
    await openWorkspace(page);
    await page.getByRole('button', { name: 'New', exact: true }).tap();
    await page.locator('.chat textarea').fill(`Explain the retry logic, take your time. ${'Payments that time out are tried again too few times. '.repeat(8)}`);
    await page.getByRole('button', { name: 'Send' }).tap();
    // The message box is small while Claude works and grows back over the chat at the end.
    await expect(page.getByRole('button', { name: 'Stop' })).toBeVisible();
    await expect(page.locator('.chat textarea')).toBeHidden();
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Approve and execute' })).toBeEnabled();
    await expect(page.getByRole('button', { name: 'Approve and execute' })).toBeInViewport({ ratio: 1 });
  });

  test('a team run is readable on a phone', async ({ page }) => {
    await loginAs(page, 'dev');
    await openWorkspace(page);
    await page.getByLabel('Conversation', { exact: true }).selectOption({ label: 'Have the team raise the retry limit to 5' });
    const check = page.getByRole('region', { name: 'QA engineer: Test the retry change' });
    await expect(check).toContainText('FAIL: 1 of 1 tests failed.');
    const steps = check.getByRole('button', { name: /^QA engineer/ });
    expect((await steps.boundingBox())!.height).toBeGreaterThanOrEqual(44);
    await steps.tap();
    await expect(check.locator('.mate-log')).toContainText('node --test');
    const overflow = await page.locator('.chat-log').evaluate((el) => el.scrollWidth - el.clientWidth);
    expect(overflow).toBeLessThanOrEqual(1);
  });

  test('an approval is answered with one thumb on a small phone', async ({ page }) => {
    await page.setViewportSize({ width: 360, height: 640 });
    await loginAs(page, 'dev');
    await openWorkspace(page);
    await page.getByRole('button', { name: 'New', exact: true }).tap();
    await page.getByRole('radio', { name: 'Execute' }).tap();
    await page.locator('.chat textarea').fill('clean the build and retry');
    await page.getByRole('button', { name: 'Send' }).tap();

    const allow = page.getByRole('button', { name: 'Allow' });
    const reject = page.getByRole('button', { name: 'Reject' });
    for (const button of [allow, reject]) {
      await expect(button).toBeInViewport({ ratio: 1 });
      const box = (await button.boundingBox())!;
      expect(box.height).toBeGreaterThanOrEqual(44);
      expect(box.y).toBeGreaterThan(320); // the lower half of the screen
    }

    // Another tab says that an answer is needed.
    const tabs = page.getByRole('navigation', { name: 'Workspace' });
    await tabs.getByRole('button', { name: 'Files' }).tap();
    await tabs.getByRole('button', { name: 'Claude needs your approval' }).tap();
    await allow.tap();
    await expect(page.getByText('Cleaned the build folder.').last()).toBeVisible();
    await expect(tabs.getByRole('button', { name: 'Claude', exact: true })).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send' })).toBeInViewport({ ratio: 1 });
  });

  test('home lists what waits for an approval and opens it', async ({ page }) => {
    await loginAs(page, 'dev');
    await openWorkspace(page);
    await page.getByRole('button', { name: 'New', exact: true }).tap();
    await page.getByRole('radio', { name: 'Execute' }).tap();
    await page.locator('.chat textarea').fill('clean the build and retry');
    await page.getByRole('button', { name: 'Send' }).tap();
    await expect(page.getByRole('button', { name: 'Allow' })).toBeVisible();

    await page.goto('/');
    await page.getByRole('link', { name: /Claude wants to run: rm -rf build/ }).tap();
    await page.getByRole('button', { name: 'Reject' }).tap();
    await expect(page.getByText('Skipped cleaning.')).toBeVisible();
    await expect(page.getByRole('button', { name: 'Send' })).toBeVisible();
    await page.goto('/');
    await expect(page.getByRole('heading', { name: /Welcome back/ })).toBeVisible();
    await expect(page.getByText('Waiting for your approval')).toHaveCount(0);
  });

  test('notifications are switched on and off for this device', async ({ page }) => {
    await fakePush(page, 'granted');
    await loginAs(page, 'dev');
    await page.goto('/settings');
    const toggle = page.getByRole('switch', { name: 'Notify me on this device' });
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    await toggle.tap();
    await expect(toggle).toBeChecked();
    const devices = page.getByRole('list', { name: 'Devices with notifications' });
    await expect(devices).toContainText('Chrome on Android');
    await expect(devices).toContainText('This device');

    await page.reload();
    await expect(toggle).toBeChecked();
    await toggle.tap();
    await expect(toggle).not.toBeChecked();
    await expect(devices).toHaveCount(0);
  });

  test('signing out switches notifications off on this device', async ({ page }) => {
    await fakePush(page, 'granted');
    await login(page, DEV); // its own session, so that the saved one stays usable
    await page.goto('/settings');
    const toggle = page.getByRole('switch', { name: 'Notify me on this device' });
    await toggle.tap();
    await expect(toggle).toBeChecked();
    await page.getByRole('button', { name: 'Sign out' }).click();
    await expect(page.getByRole('heading', { name: 'Sign in' })).toBeVisible();
    await loginAs(page, 'dev');
    await page.goto('/settings');
    await expect(toggle).toBeEnabled();
    await expect(toggle).not.toBeChecked();
    await expect(page.getByRole('list', { name: 'Devices with notifications' })).toHaveCount(0);
  });

  test('blocked notifications and iPhones get an explanation', async ({ page }) => {
    await fakePush(page, 'denied');
    await loginAs(page, 'dev');
    await page.goto('/settings');
    await page.getByRole('switch', { name: 'Notify me on this device' }).tap();
    await expect(page.getByText('Notifications are blocked for this site.')).toBeVisible();

    // Safari on an iPhone has no push at all until the site is on the Home Screen.
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'userAgent', { get: () => 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) Version/18.0 Mobile Safari/604.1' });
      Reflect.deleteProperty(window, 'PushManager');
    });
    await page.reload();
    await expect(page.getByText('Add to Home Screen')).toBeVisible();
    await expect(page.getByRole('switch')).toHaveCount(0);
  });

  test('the app can be installed', async ({ page, request }) => {
    await page.goto('/');
    const href = await page.locator('link[rel=manifest]').getAttribute('href');
    const manifest = (await (await request.get(href!)).json()) as { display: string; start_url: string; icons: { src: string; purpose?: string }[] };
    expect(manifest).toMatchObject({ display: 'standalone', start_url: '/' });
    expect(manifest.icons.some((i) => i.purpose === 'maskable')).toBe(true);
    for (const src of [...manifest.icons.map((i) => i.src), '/apple-touch-icon.png', '/badge-96.png']) {
      const res = await request.get(src);
      expect(res.headers()['content-type'], src).toBe('image/png');
    }
  });
});

import { expect, test } from '@playwright/test';
import { DEV, fakePush, login, loginAs, openPaymentService, openWorkspace } from './helpers';

// Visual check only: `SCREENSHOTS=dir npx playwright test zz-screens`. Skipped otherwise.
const dir = process.env.SCREENSHOTS;
test.skip(!dir, 'set SCREENSHOTS=<dir> to capture');

test('capture key screens', async ({ page }, info) => {
  const tag = info.project.name;
  await loginAs(page, 'dev');
  await page.goto('/');
  await page.waitForTimeout(500);
  await page.screenshot({ path: `${dir}/${tag}-home.png` });
  await page.goto('/settings');
  await page.locator('.model-option').first().waitFor({ timeout: 60_000 });
  await page.screenshot({ path: `${dir}/${tag}-settings.png`, fullPage: true });
  await page.goto('/clients');
  await openWorkspace(page);
  await page.getByLabel('Conversation', { exact: true }).selectOption({ label: 'Refactor the retry mechanism' });
  await page.locator('.msg.plan').waitFor();
  if (tag === 'desktop') {
    await page.getByRole('button', { name: 'src' }).click();
    await page.getByRole('button', { name: 'retry.js' }).click();
    await page.locator('.monaco-editor').first().waitFor();
  }
  await page.waitForTimeout(800);
  await page.screenshot({ path: `${dir}/${tag}-workspace.png` });
});

test('capture the agent team', async ({ page }, info) => {
  const tag = info.project.name;
  await loginAs(page, 'dev');
  await openWorkspace(page);
  await page.getByLabel('Conversation', { exact: true }).selectOption({ label: 'Have the team raise the retry limit to 5' });
  await page.getByRole('region', { name: 'QA engineer: Test the fix' }).waitFor();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${dir}/${tag}-team-run-${colorScheme}.png` });
  }
  await loginAs(page, 'admin');
  await openPaymentService(page);
  const card = page.getByRole('region', { name: 'Agent team' });
  await card.waitFor();
  for (const colorScheme of ['light', 'dark'] as const) {
    await page.emulateMedia({ colorScheme });
    await card.evaluate((el) => window.scrollTo(0, el.getBoundingClientRect().top + window.scrollY - 80));
    await page.waitForTimeout(300);
    await page.screenshot({ path: `${dir}/${tag}-team-card-${colorScheme}.png` });
  }
});

test('capture the phone path from sign-in to push', async ({ page }, info) => {
  test.skip(info.project.name !== 'mobile', 'phones only');
  await page.setViewportSize({ width: 360, height: 740 });
  let step = 0;
  const shot = async (name: string) => {
    await page.waitForTimeout(500);
    await page.screenshot({ path: `${dir}/phone/${String(++step).padStart(2, '0')}-${name}.png` });
  };

  await fakePush(page, 'granted');
  await page.goto('/');
  await page.getByLabel('Email').waitFor();
  await shot('sign-in');
  await login(page, DEV);
  await shot('home');
  await page.goto('/settings');
  await page.locator('.model-option').first().waitFor({ timeout: 60_000 });
  const toggle = page.getByRole('switch', { name: 'Notify me on this device' });
  await toggle.tap();
  await page.getByText('This device', { exact: true }).waitFor();
  await toggle.scrollIntoViewIfNeeded();
  await shot('settings');
  await page.emulateMedia({ colorScheme: 'dark' });
  await shot('settings-dark');
  await page.emulateMedia({ colorScheme: 'light' });
  await toggle.tap();
  await page.getByText('This device', { exact: true }).waitFor({ state: 'detached' });
  await page.goto('/clients');
  await page.getByRole('link', { name: 'ABC Technologies' }).waitFor();
  await shot('clients');
  await page.getByRole('link', { name: 'ABC Technologies' }).tap();
  await page.getByRole('link', { name: 'Payment Service' }).waitFor();
  await shot('client');
  await page.getByRole('link', { name: 'Payment Service' }).tap();
  await page.getByRole('button', { name: 'New workspace' }).waitFor();
  await shot('project');
  await page.getByRole('button', { name: 'New workspace' }).tap();
  await page.getByLabel('New branch name').fill('feature/from-phone');
  await shot('new-workspace');
  await page.getByRole('button', { name: 'Create and open' }).tap();
  await page.locator('.chat textarea').waitFor({ timeout: 30_000 });
  await shot('workspace');

  await page.getByRole('radio', { name: 'Execute' }).tap();
  await page.locator('.chat textarea').fill('clean the build and retry');
  await shot('prompt');
  await page.getByRole('button', { name: 'Send' }).tap();
  await page.getByRole('button', { name: 'Allow' }).waitFor();
  await shot('approval');
  await page.getByRole('button', { name: 'Allow' }).tap();
  await page.getByRole('button', { name: 'Send' }).waitFor();
  await shot('finished');

  const tabs = page.getByRole('navigation', { name: 'Workspace' });
  await tabs.getByRole('button', { name: /Changes/ }).tap();
  await page.getByPlaceholder('Commit message').waitFor();
  await shot('changes');
  await page.getByRole('button', { name: 'src/retry.js' }).tap();
  await page.locator('.monaco-diff-editor').waitFor();
  await shot('diff');
  await tabs.getByRole('button', { name: /Changes/ }).tap();
  await page.getByPlaceholder('Commit message').fill('Raise the retry limit to 5');
  await page.getByRole('button', { name: 'Commit all changes' }).tap();
  await page.getByText('No changes.').waitFor();
  await shot('committed');
  await page.getByRole('button', { name: 'Push', exact: true }).tap();
  await expect(page.getByText('to push')).toHaveCount(0);
  await shot('pushed');

  await tabs.getByRole('button', { name: 'Claude' }).tap();
  await page.getByRole('button', { name: 'New', exact: true }).tap();
  await page.locator('.chat textarea').fill('Have the team raise the retry limit to 5');
  await page.getByRole('button', { name: 'Send' }).tap();
  await page.getByRole('button', { name: 'Allow' }).waitFor();
  await shot('team-approval');
  await page.locator('.chat-log').evaluate((el) => el.scrollTo(0, 0));
  await shot('team-approval-scrolled-back');
  await page.getByRole('button', { name: 'Allow' }).tap();
  await page.getByRole('button', { name: 'Send' }).waitFor();
});

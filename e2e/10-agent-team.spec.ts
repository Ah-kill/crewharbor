import { expect, test, type Page } from '@playwright/test';
import { loginAs, openPaymentService, openWorkspace } from './helpers';

/**
 * The agent team: an admin sets it up, developers see it, and a run with teammates is readable.
 * The scripted stand-in plays the lead and its teammates; one of them needs an approval.
 */
const PROMPT = 'Have the team raise the retry limit to 5';
const teamCard = (page: Page) => page.getByRole('region', { name: 'Agent team' });

test.describe('agent team', () => {
  test('an admin adds the standard team', async ({ page }) => {
    await loginAs(page, 'admin');
    await openPaymentService(page);
    const card = teamCard(page);
    await expect(card).toContainText('Claude works alone');
    await card.getByRole('button', { name: 'Add the standard team' }).click();
    await expect(card.getByText('Saved. Applies from the next Claude run.')).toBeVisible();
    await expect(card.getByRole('listitem')).toHaveCount(4);
    await expect(card.getByRole('listitem', { name: 'Developer' })).toContainText('Edit files and run commands');
    await expect(card.getByRole('listitem', { name: 'QA engineer' })).toContainText('Read and run commands');
    for (const name of ['reviewer', 'security']) {
      await expect(card.getByRole('listitem').filter({ has: page.getByText(name, { exact: true }) })).toContainText('Read only');
    }
  });

  test('an admin edits an agent, sees what the server refuses, and switches one off', async ({ page }) => {
    await loginAs(page, 'admin');
    await openPaymentService(page);
    const card = teamCard(page);
    await card.getByRole('button', { name: 'Edit QA engineer' }).click();
    const form = card.getByRole('form', { name: 'Edit QA engineer' });
    await expect(form.getByLabel('Title')).toBeFocused();
    await form.getByLabel(/^When to use it/).fill('After every change, to run the tests.');
    await form.getByLabel(/^Name/).fill('lead'); // reserved
    await form.getByRole('button', { name: 'Save agent' }).click();
    await expect(form.getByRole('alert')).toContainText(/lead|reserved/i);
    await form.getByLabel(/^Name/).fill('qa');
    await form.getByRole('button', { name: 'Save agent' }).click();
    await expect(form).toHaveCount(0);
    await expect(card.getByRole('button', { name: 'Edit QA engineer' })).toBeFocused();

    const security = card.getByRole('listitem').filter({ has: page.getByText('security', { exact: true }) });
    await security.getByRole('checkbox').click();
    await expect(security.getByRole('checkbox')).not.toBeChecked();
    await expect(card.getByText('Saved. Applies from the next Claude run.')).toBeVisible();

    await page.reload();
    await expect(card.getByRole('listitem', { name: 'QA engineer' })).toContainText('After every change, to run the tests.');
    await expect(security.getByRole('checkbox')).not.toBeChecked();
  });

  test('an admin adds an agent, moves it and deletes it', async ({ page }) => {
    await loginAs(page, 'admin');
    await openPaymentService(page);
    const card = teamCard(page);
    await card.getByRole('button', { name: 'Add agent' }).click();
    const form = card.getByRole('form', { name: 'Add an agent' });
    await form.getByLabel('Title').fill('Technical writer');
    await expect(form.getByLabel(/^Name/)).toHaveValue('technical-writer'); // suggested from the title
    await form.getByLabel(/^When to use it/).fill('When the README no longer matches the code.');
    await form.getByLabel('Instructions').fill('Keep the README short and correct.');
    await form.getByRole('radio', { name: /^Edit files and run commands/ }).check();
    await form.getByRole('button', { name: 'Add agent' }).click();
    await expect(card.getByRole('listitem')).toHaveCount(5);
    await expect(card.getByRole('listitem').last()).toContainText('Technical writer');

    await card.getByRole('button', { name: 'Move Technical writer up' }).click();
    await expect(card.getByRole('listitem').nth(3)).toContainText('Technical writer');
    await page.reload();
    await expect(card.getByRole('listitem').nth(3)).toContainText('Technical writer');

    page.once('dialog', (d) => void d.accept());
    await card.getByRole('button', { name: 'Delete Technical writer' }).click();
    await expect(card.getByRole('listitem')).toHaveCount(4);
  });

  test('a developer sees the team but cannot change it', async ({ page }) => {
    await loginAs(page, 'dev');
    await openPaymentService(page);
    const card = teamCard(page);
    const qa = card.getByRole('listitem', { name: 'QA engineer' });
    await expect(qa).toContainText('After every change, to run the tests.');
    await expect(qa.getByText('On', { exact: true })).toBeVisible();
    await expect(card.getByRole('listitem').filter({ has: page.getByText('security', { exact: true }) }).getByText('Off', { exact: true })).toBeVisible();
    await expect(card.getByRole('button')).toHaveCount(0);
    await expect(card.getByRole('checkbox')).toHaveCount(0);
  });

  test('a team run shows who does what, asks for approval in the open, and keeps the reports', async ({ page }) => {
    await loginAs(page, 'dev');
    await openWorkspace(page);
    const chat = page.locator('.chat');
    await chat.getByRole('button', { name: 'New', exact: true }).click();
    await expect(chat.locator('.chat-intro')).toContainText('Claude can hand work to Developer, QA engineer');
    await chat.getByRole('radio', { name: 'Execute' }).click();
    await chat.getByRole('textbox').fill(PROMPT);
    await chat.getByRole('button', { name: 'Send' }).click();

    // QA waits for an approval while the reviewer is still at work.
    const approval = chat.locator('.msg.approval');
    await expect(approval).toContainText('QA engineer needs your approval');
    await expect(approval).toContainText('rm -rf coverage');
    await expect(chat.locator('.mate .msg.approval')).toHaveCount(0);
    const firstCheck = chat.getByRole('region', { name: 'QA engineer: Test the retry change' });
    const review = chat.getByRole('region', { name: /: Review the retry change$/ });
    await expect(firstCheck).toContainText('Needs approval');
    await expect(review).toContainText('Working');
    await expect(review.getByRole('button', { expanded: true })).toBeVisible();
    await expect(chat.locator('.chat-working')).toHaveText(/reviewer is working…$/i);
    await approval.getByRole('button', { name: 'Allow' }).click();

    await expect(chat.getByText('The retry limit is now 5.')).toBeVisible();
    await expect(chat.getByRole('button', { name: 'Send' })).toBeVisible();
    await expect(chat.locator('.mate')).toHaveCount(5);

    // Finished: steps folded away, the report in view, without Claude Code's ids and token counts.
    const steps = firstCheck.getByRole('button', { name: /^QA engineer/ });
    await expect(steps).toHaveAttribute('aria-expanded', 'false');
    await expect(firstCheck).toContainText('Done');
    await expect(firstCheck).toContainText('FAIL: 1 of 1 tests failed.');
    await expect(firstCheck).not.toContainText('agentId');
    await expect(firstCheck).not.toContainText('hand-back');
    await expect(chat.getByRole('region', { name: 'QA engineer: Test the fix' })).toContainText('PASS: 1 of 1 tests passed.');

    // Two teammates overlapped; each one's steps are under its own name. Opened with the keyboard.
    await steps.press('Enter');
    await expect(firstCheck.locator('.mate-log')).toContainText('node --test');
    await expect(firstCheck.locator('.mate-log')).not.toContainText('Grep');
    await review.getByRole('button').first().click();
    await expect(review.locator('.mate-log')).toContainText('Grep');
    await expect(review.locator('.mate-log')).not.toContainText('node --test');
  });

  test('an admin reads the team run in the transcript, grouped the same way', async ({ page }) => {
    await loginAs(page, 'admin');
    await openPaymentService(page);
    const activity = page.locator('[aria-label="Team activity"]');
    await activity.getByRole('row', { name: new RegExp(PROMPT) }).getByRole('button', { name: 'View' }).click();
    const transcript = activity.getByRole('region', { name: 'Transcript' });
    await expect(transcript.locator('.mate')).toHaveCount(5);
    await expect(transcript.locator('.msg.approval')).toContainText('QA engineer asked for approval');
    await expect(transcript.getByRole('region', { name: 'QA engineer: Test the retry change' })).toContainText('FAIL: 1 of 1 tests failed.');
  });
});

import { devices, expect, test } from '@playwright/test';
import { API, fakePush, loginAs, openWorkspace, PUSH_ENDPOINT } from './helpers';

// The full browser: the small headless one that Playwright uses otherwise has no notifications.
test.use({ ...devices['Pixel 7'], channel: 'chromium' });

/**
 * From "Claude needs an answer" to the answer, on a phone that is looking at something else.
 * Everything is real except the push service in the middle: the e2e server only records what it
 * would have sent, and the test hands the push to the browser itself.
 */
test('a notification brings the developer to the waiting approval', async ({ page, context }) => {
  await context.grantPermissions(['notifications']);
  await fakePush(page, 'granted');
  await loginAs(page, 'dev');
  await openWorkspace(page);
  const workspace = new URL(page.url()).pathname.split('/').pop()!;

  await page.goto('/settings');
  const toggle = page.getByRole('switch', { name: 'Notify me on this device' });
  await toggle.tap();
  await expect(toggle).toBeChecked();

  const cdp = await context.newCDPSession(page);
  const registration = new Promise<string>((resolve) => {
    cdp.on('ServiceWorker.workerRegistrationUpdated', ({ registrations }) => {
      if (registrations[0]) resolve(registrations[0].registrationId);
    });
  });
  await cdp.send('ServiceWorker.enable');

  // Started from another device.
  const pushes = async () => ((await (await page.request.get(`${API}/e2e/pushes`)).json()) as string[]).filter((p) => p === PUSH_ENDPOINT).length;
  const before = await pushes();
  const run = await page.request.post(`/api/workspaces/${workspace}/agent/run`, {
    headers: { 'x-requested-with': 'platform-web' },
    data: { prompt: 'deploy the infrastructure', mode: 'execute', model: 'default' },
  });
  expect(run.ok()).toBe(true);
  await expect.poll(pushes).toBe(before + 1);

  await cdp.send('ServiceWorker.deliverPushMessage', { origin: new URL(page.url()).origin, registrationId: await registration, data: '' });
  const [worker] = context.serviceWorkers();
  const shown = () => worker!.evaluate(async () => {
    const { registration } = globalThis as unknown as { registration: ServiceWorkerRegistration };
    return (await registration.getNotifications()).map((n) => `${n.title} | ${n.body}`);
  });
  await expect.poll(shown).toContainEqual('Approval needed: Payment Service (development) | Claude wants to run: terraform -chdir=infra apply -auto-approve');

  // A tap. Browsers only let a worker bring a window to the front after a real one.
  await worker!.evaluate(async () => {
    const scope = globalThis as unknown as {
      registration: ServiceWorkerRegistration;
      WindowClient: { prototype: { focus(): Promise<unknown> } };
      NotificationEvent: new (type: string, init: { notification: Notification }) => Event;
      dispatchEvent(e: Event): boolean;
    };
    scope.WindowClient.prototype.focus = function focus() { return Promise.resolve(this); };
    const notification = (await scope.registration.getNotifications()).find((n) => n.title.startsWith('Approval needed'))!;
    scope.dispatchEvent(new scope.NotificationEvent('notificationclick', { notification }));
  });
  await expect(page).toHaveURL(/\/workspaces\/.*&approval=/);
  const reject = page.getByRole('button', { name: 'Reject' });
  await expect(reject).toBeInViewport({ ratio: 1 });
  await reject.tap();
  await expect(page.getByText('Did not deploy.')).toBeVisible();
  expect(await shown()).not.toContainEqual(expect.stringContaining('Approval needed'));

  await page.goto('/settings');
  await toggle.tap();
  await expect(toggle).not.toBeChecked();
});

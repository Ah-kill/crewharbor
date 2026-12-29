import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';

export const PASSWORD = 'e2e-password-123';
export const ADMIN = 'admin@e2e.test';
export const DEV = 'dev@e2e.test';
export const API = 'http://127.0.0.1:4100';

export const stateFile = (who: 'admin' | 'dev') => path.join(__dirname, '.auth', `${who}.json`);

/** Signs in through the login form. */
export async function login(page: Page, email: string, password = PASSWORD) {
  await page.goto('/');
  await page.getByLabel('Email').fill(email);
  await page.getByLabel('Password').fill(password);
  await page.getByRole('button', { name: 'Sign in' }).click();
  await expect(page.getByRole('heading', { name: /Welcome back/ })).toBeVisible();
}

/** Reuses the session saved by auth.setup.ts. */
export async function loginAs(page: Page, who: 'admin' | 'dev') {
  const state = JSON.parse(readFileSync(stateFile(who), 'utf8')) as { cookies: Parameters<ReturnType<Page['context']>['addCookies']>[0] };
  await page.context().clearCookies();
  await page.context().addCookies(state.cookies);
  await page.goto('/clients');
  await expect(page.getByRole('heading', { name: 'Clients' })).toBeVisible();
}

/** From the clients list down to the Payment Service application page. */
export async function openPaymentService(page: Page) {
  await page.getByRole('link', { name: 'ABC Technologies' }).click();
  await page.getByRole('link', { name: 'Payment Service' }).click();
  await expect(page.getByRole('heading', { name: /Payment Service/ })).toBeVisible();
}

/** Opens the developer's feature/retry workspace from the application page. */
export async function openWorkspace(page: Page) {
  await openPaymentService(page);
  await page.getByRole('link', { name: 'feature/retry' }).click();
  await expect(page.getByText('ABC Technologies / Payment Service')).toBeVisible();
}

/** What the e2e server is told to push to. It records the address and contacts nobody. */
export const PUSH_ENDPOINT = 'https://fcm.googleapis.com/fcm/send/e2e';

/**
 * Stands in for the parts of the Push API that need Google's servers or a person answering the
 * browser's question. The service worker is the real one.
 */
export async function fakePush(page: Page, answer: 'granted' | 'denied') {
  await page.addInitScript(({ answer, endpoint }) => {
    const permission = 'e2e-permission';
    const subscribed = 'e2e-subscribed';
    Object.defineProperty(Notification, 'permission', { get: () => localStorage.getItem(permission) ?? 'default' });
    Notification.requestPermission = () => {
      localStorage.setItem(permission, answer);
      return Promise.resolve(answer);
    };
    const subscription = { endpoint, unsubscribe: () => Promise.resolve(localStorage.removeItem(subscribed)).then(() => true) } as unknown as PushSubscription;
    PushManager.prototype.getSubscription = () => Promise.resolve(localStorage.getItem(subscribed) ? subscription : null);
    PushManager.prototype.subscribe = (options) => {
      // The key has to be a P-256 point, or a real browser would refuse it.
      if ((options?.applicationServerKey as Uint8Array).length !== 65) return Promise.reject(new Error('bad applicationServerKey'));
      localStorage.setItem(subscribed, '1');
      return Promise.resolve(subscription);
    };
    // Playwright's small headless browser refuses every notification.
    ServiceWorkerRegistration.prototype.showNotification = () => Promise.resolve();
  }, { answer, endpoint: PUSH_ENDPOINT });
}

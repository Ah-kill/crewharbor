import { api, ApiError, type PushDevices } from './api';
import { deviceName, isInstalled, isIos } from './device';

/**
 * Notifications on this device: the browser's half of /api/me/push. The service worker
 * (public/sw.js) is registered when somebody switches them on, not before.
 */

/** Which of the user's devices this browser is. Its push address is not something the API tells. */
const DEVICE_KEY = 'push-device';

/** Edits that would be lost by leaving the open workspace; kept up to date by WorkspacePage. */
export const unsavedEdits = { current: false };

export type PushSupport = 'yes' | 'needs-https' | 'needs-install' | 'no';

export function pushSupport(): PushSupport {
  if (!window.isSecureContext) return 'needs-https';
  if ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window) return 'yes';
  // iPhones and iPads offer it only to sites on the Home Screen.
  return isIos() && !isInstalled() ? 'needs-install' : 'no';
}

async function subscription(): Promise<PushSubscription | null> {
  const registration = await navigator.serviceWorker.getRegistration();
  return (await registration?.pushManager.getSubscription()) ?? null;
}

/** This browser's id among the user's devices, or null when notifications are off here. */
export async function thisDevice({ devices }: PushDevices): Promise<string | null> {
  const id = localStorage.getItem(DEVICE_KEY);
  // Not on the list: removed from another device, or registered by whoever was signed in before.
  if (!id || !devices.some((d) => d.id === id)) return null;
  return Notification.permission === 'granted' && (await subscription()) ? id : null;
}

/** Call it from a tap: browsers only ask for permission then. */
export async function switchOn(publicKey: string): Promise<void> {
  const permission = await Notification.requestPermission();
  if (permission === 'default') throw new Error('Your browser did not get an answer. Switch it on again and choose Allow.');
  if (permission === 'denied') return; // the card explains how to undo it
  const registration = await navigator.serviceWorker.register('/sw.js');
  await navigator.serviceWorker.ready;
  // A leftover one may belong to another user or to an old signing key.
  await (await registration.pushManager.getSubscription())?.unsubscribe();
  const key = Uint8Array.from(atob(publicKey.replace(/-/g, '+').replace(/_/g, '/')), (c) => c.charCodeAt(0));
  const sub = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: key }).catch((err: Error) => {
    throw new Error(`This browser could not sign up for notifications. Private windows and some browsers do not support them. (${err.message})`);
  });
  const name = deviceName(navigator.userAgent);
  try {
    const { id } = await api<{ id: string }>('POST', '/me/push', { endpoint: sub.endpoint, label: isInstalled() ? name.replace(/^\w+ on /, 'App on ') : name });
    localStorage.setItem(DEVICE_KEY, id);
  } catch (err) {
    await sub.unsubscribe();
    throw err;
  }
  // Shown right away, so that a phone that mutes the browser is noticed now and not at the first request.
  await registration.showNotification('Notifications are on', {
    body: 'This is how Claude will reach you.', icon: '/icon-192.png', badge: '/badge-96.png', tag: 'general', data: { url: '/settings' },
  });
}

export async function removeDevice(id: string): Promise<void> {
  await api('DELETE', `/me/push/${id}`).catch((err: unknown) => {
    if (!(err instanceof ApiError && err.status === 404)) throw err; // gone already is fine
  });
  if (localStorage.getItem(DEVICE_KEY) !== id) return;
  localStorage.removeItem(DEVICE_KEY);
  if (pushSupport() === 'yes') await (await subscription())?.unsubscribe();
}

/** Before signing out: whoever uses this browser next should not get this person's notifications. */
export async function forgetThisDevice(): Promise<void> {
  const id = localStorage.getItem(DEVICE_KEY);
  if (id) await removeDevice(id);
}

/** Takes the notification about an approval off the screen once it is answered here. */
export async function clearApprovalNotification(approvalId: string): Promise<void> {
  if (pushSupport() !== 'yes') return;
  const registration = await navigator.serviceWorker.getRegistration();
  for (const n of (await registration?.getNotifications()) ?? []) {
    if (String((n.data as { url?: string } | null)?.url).endsWith(`&approval=${approvalId}`)) n.close();
  }
}

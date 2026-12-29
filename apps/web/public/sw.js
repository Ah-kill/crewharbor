/*
 * Runs for two things only: a push, and a tap on a notification. It has no fetch handler and
 * keeps no copies of pages or API answers, so nobody is ever shown an old version of the app.
 *
 * A push arrives empty. What it is about is asked from our own server, with this browser's own
 * session, so no project names, commands or code pass through Google, Apple or Mozilla.
 */
const LOOK = { icon: '/icon-192.png', badge: '/badge-96.png' };
/** Tag of the messages that are not about one item; the next push replaces them. */
const GENERAL = 'general';

self.addEventListener('install', () => self.skipWaiting());

self.addEventListener('push', (event) => event.waitUntil(showNews()));

self.addEventListener('notificationclick', (event) => {
  event.notification.close();
  event.waitUntil(open(event.notification.data?.url ?? '/'));
});

/** Browsers take the permission away from sites that receive a push and show nothing: every path shows something. */
async function showNews() {
  let items;
  try {
    const res = await fetch('/api/me/notifications', {
      credentials: 'same-origin', cache: 'no-store', headers: { 'x-requested-with': 'platform-web' },
    });
    if (res.status === 401) return general('Something needs your attention', 'Sign in to see what it is.');
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    ({ items } = await res.json());
  } catch {
    return general('Something needs your attention', 'Open the app to see what it is.');
  }

  // Requests that were answered on another device, or timed out, are no longer worth a tap.
  const current = new Set(items.map((i) => i.id));
  for (const n of await self.registration.getNotifications()) {
    if (n.tag === GENERAL || (n.data?.kind === 'approval' && !current.has(n.tag))) n.close();
  }
  if (!items.length) return general('Nothing is waiting any more', 'The request was answered or timed out.');

  // The newest item is what this push is about. Requests that still wait are repeated, and so is
  // what ended at about the same time, in case its own push came late. An item that is already on
  // the screen has the same tag and is replaced without a sound.
  const newest = Date.parse(items[0].at);
  const show = items.filter((i, n) => n === 0 || i.kind === 'approval' || newest - Date.parse(i.at) < 2 * 60_000);
  for (const i of show.reverse()) {
    await self.registration.showNotification(i.title, {
      ...LOOK, body: i.body, tag: i.id, timestamp: Date.parse(i.at), requireInteraction: i.kind === 'approval',
      data: { kind: i.kind, url: i.url },
    });
  }
}

function general(title, body) {
  return self.registration.showNotification(title, { ...LOOK, body, tag: GENERAL, data: { url: '/' } });
}

/** Uses the app where it is already open. The page does the navigation itself: it knows about unsaved edits. */
async function open(url) {
  const [page] = await self.clients.matchAll({ type: 'window', includeUncontrolled: true });
  if (page) {
    try {
      await page.focus();
      page.postMessage({ type: 'open', url });
      return;
    } catch {
      // The browser did not let us bring it to the front.
    }
  }
  await self.clients.openWindow(url);
}

import { createPrivateKey, generateKeyPairSync, sign } from 'node:crypto';
import type { Database } from '../db/db.js';
import { HttpError } from '../http/errors.js';
import type { Vault } from '../vault/vault.js';

/**
 * Web Push (RFC 8030) without content. A push only wakes the browser's service worker, which
 * then asks our own API what is new. So there is nothing to encrypt, and the one thing needed
 * is a signed token that tells the push service who is sending (VAPID, RFC 8292).
 */

const MAX_ENDPOINT = 2000;
/** The push services of Chrome/Edge/Android, Firefox, Safari/iOS and Edge on Windows. */
const PUSH_HOSTS = ['fcm.googleapis.com', 'updates.push.services.mozilla.com'];
const PUSH_DOMAINS = ['.push.apple.com', '.notify.windows.com'];

/**
 * The address to post to for a device, normalised. It comes from the browser and this server
 * sends requests to it, so anything but a known push service is refused: otherwise a user
 * could make the server call internal addresses.
 */
export function pushEndpoint(value: string): string {
  const refuse = () => HttpError.badRequest('Not the address of a supported push service');
  if (value.length > MAX_ENDPOINT) throw refuse();
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    throw refuse();
  }
  const { hostname } = url;
  const known = PUSH_HOSTS.includes(hostname) || PUSH_DOMAINS.some((d) => hostname.endsWith(d) && hostname.length > d.length);
  // `port` is empty for the default port of the scheme.
  if (url.protocol !== 'https:' || url.port || url.username || url.password || url.hash || !known || url.href.length > MAX_ENDPOINT) throw refuse();
  return url.href;
}

export interface SigningKey {
  /** The uncompressed P-256 point, base64url: what browsers call `applicationServerKey`. */
  publicKey: string;
  privateKeyPem: string;
}

function newSigningKey(): SigningKey {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const { x, y } = publicKey.export({ format: 'jwk' });
  const point = Buffer.concat([Buffer.from([4]), Buffer.from(x!, 'base64url'), Buffer.from(y!, 'base64url')]);
  return { publicKey: point.toString('base64url'), privateKeyPem: privateKey.export({ format: 'pem', type: 'pkcs8' }).toString() };
}

/** This installation's signing key, generated on first use. */
export async function loadSigningKey(db: Database, vault: Vault): Promise<SigningKey> {
  const read = () => db.system((q) => q.query<{ public_key: string; private_key: string }>('SELECT public_key, private_key FROM push_signing_key'));
  let [row] = await read();
  if (!row) {
    const key = newSigningKey();
    // Two first requests at once: one insert wins and both read the winner.
    await db.system((q) =>
      q.query('INSERT INTO push_signing_key (public_key, private_key) VALUES ($1, $2) ON CONFLICT DO NOTHING', [key.publicKey, vault.encrypt(key.privateKeyPem)]),
    );
    [row] = await read();
  }
  return { publicKey: row!.public_key, privateKeyPem: vault.decrypt(row!.private_key) };
}

const JWT_HOURS = 12;

/** The `Authorization` header for one push service. `contact` is where its operators can reach us. */
export function vapidAuthorization(key: SigningKey, endpoint: string, contact: string, now = Date.now()): string {
  const part = (v: object) => Buffer.from(JSON.stringify(v)).toString('base64url');
  const claims = { aud: new URL(endpoint).origin, exp: Math.floor(now / 1000) + JWT_HOURS * 3600, sub: contact };
  const unsigned = `${part({ typ: 'JWT', alg: 'ES256' })}.${part(claims)}`;
  // JWTs carry the raw r||s signature, not the DER form Node produces by default.
  const signature = sign('sha256', Buffer.from(unsigned), { key: createPrivateKey(key.privateKeyPem), dsaEncoding: 'ieee-p1363' });
  return `vapid t=${unsigned}.${signature.toString('base64url')}, k=${key.publicKey}`;
}

const SEND_TIMEOUT_MS = 10_000;

/** Wakes one device. `gone`: the push service says the subscription no longer exists. */
export async function sendPush(
  endpoint: string,
  opts: { key: SigningKey; contact: string; ttlSeconds: number; urgent: boolean; fetch?: typeof fetch },
): Promise<'sent' | 'gone'> {
  // Checked again when it is used, so a row that got in some other way is not called either.
  const url = pushEndpoint(endpoint);
  const res = await (opts.fetch ?? fetch)(url, {
    method: 'POST',
    headers: {
      authorization: vapidAuthorization(opts.key, url, opts.contact),
      // How long the push service keeps the message for a phone that is off.
      ttl: String(opts.ttlSeconds),
      urgency: opts.urgent ? 'high' : 'normal',
    },
    // A redirect could lead anywhere, past the check above.
    redirect: 'manual',
    signal: AbortSignal.timeout(SEND_TIMEOUT_MS),
  });
  await res.body?.cancel();
  if (res.status === 404 || res.status === 410) return 'gone';
  if (!res.ok) throw new Error(`the push service answered ${res.status}`);
  return 'sent';
}

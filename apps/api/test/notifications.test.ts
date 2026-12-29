import { createPublicKey, verify } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AgentDriver, AgentEvent, AgentRunInput } from '../src/agents/driver.js';
import { INTERRUPTED_MESSAGE } from '../src/agents/recovery.js';
import { openPglite } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { runGit } from '../src/git/git.js';
import type { AttentionItem } from '../src/notifications/attention.js';
import { loadSigningKey, pushEndpoint, sendPush, vapidAuthorization } from '../src/notifications/push.js';
import { Vault } from '../src/vault/vault.js';
import { Client, PASSWORD, seedOrg, setup, WEB_ORIGIN, type TestEnv } from './helpers.js';

/**
 * Phone notifications over HTTP: devices, what is on the list, and what is sent. The push
 * services are a local server; the real ones are never called.
 */

const API_KEY = 'sk-ant-api03-' + 'p'.repeat(40) + 'PUSH';
const VAULT_KEY = Buffer.alloc(32, 7).toString('base64');

interface Received {
  method: string;
  path: string;
  headers: http.IncomingHttpHeaders;
  body: string;
}
let received: Received[] = [];
let standIn: http.Server;
let port: number;

/** Sends what would go to `https://<host>/<path>` to the stand-in as `/<host>/<path>`. */
const pushFetch: typeof fetch = (input, init) => {
  const url = new URL(String(input));
  return fetch(`http://127.0.0.1:${port}/${url.host}${url.pathname}`, init);
};

type Script = (input: AgentRunInput) => AsyncGenerator<AgentEvent>;
let script: Script = async function* () {};
const driver: AgentDriver = { run: (input) => script(input) };

let env: TestEnv;
let tmp: string;
let admin: Client;
let ana: Client;
let ben: Client;
const ids: Record<string, string> = {};
let grantOfAna: string;
let appId: string;
let wsId: string;

async function waitFor<T>(fn: () => Promise<T | undefined> | T | undefined, ms = 15_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 20));
  }
}

const items = async (who: Client) => (await who.get('/api/me/notifications')).json().items as AttentionItem[];
const devices = async (who: Client) => (await who.get('/api/me/push')).json().devices as { id: string; label: string; createdAt: string }[];
const add = (who: Client, endpoint: string, label = 'Phone') => who.post('/api/me/push', { endpoint, label });

async function run(who: Client, prompt: string, mode: 'plan' | 'execute' = 'execute'): Promise<string> {
  const r = await who.post(`/api/workspaces/${wsId}/agent/run`, { prompt, mode });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().sessionId;
}

async function finished(sessionId: string): Promise<void> {
  await waitFor(async () => {
    const [last] = await env.db.system((q) =>
      q.query<{ kind: string; state: string }>(`SELECT kind, data->>'state' AS state FROM agent_events WHERE session_id = $1 ORDER BY id DESC LIMIT 1`, [sessionId]),
    );
    return last?.kind === 'status' && last.state === 'idle' ? true : undefined;
  });
}

/** Makes everything recorded so far look `minutes` older, so a run counts as a long one. */
const age = (minutes = 2) =>
  env.db.system((q) => q.query('UPDATE agent_events SET created_at = created_at - make_interval(mins => $1)', [minutes]));

/** Long enough for a push that should not happen to arrive. */
const settle = () => new Promise((r) => setTimeout(r, 300));

beforeAll(async () => {
  standIn = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c: Buffer) => (body += c.toString()));
    req.on('end', () => {
      received.push({ method: req.method!, path: req.url!, headers: req.headers, body });
      if (req.url!.endsWith('/gone')) res.writeHead(410).end();
      else if (req.url!.endsWith('/unknown')) res.writeHead(404).end();
      else if (req.url!.endsWith('/broken')) res.writeHead(500).end('no');
      else if (req.url!.endsWith('/moved')) res.writeHead(307, { location: `http://127.0.0.1:${port}/landing` }).end();
      else if (req.url!.endsWith('/hangup')) req.socket.destroy();
      else res.writeHead(201).end();
    });
  });
  await new Promise<void>((resolve) => standIn.listen(0, '127.0.0.1', resolve));
  port = (standIn.address() as AddressInfo).port;

  tmp = await mkdtemp(path.join(os.tmpdir(), 'ep-push-'));
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  await runGit(['init', '--bare', '-b', 'main', bare], { cwd: tmp });
  await runGit(['clone', bare, seed], { cwd: tmp, allowLocalRemote: true });
  await writeFile(path.join(seed, 'README.md'), '# Payments\n');
  await runGit(['add', '-A'], { cwd: seed });
  await runGit(['commit', '-m', 'initial'], { cwd: seed, author: { name: 'Seed', email: 'seed@test' } });
  await runGit(['push', 'origin', 'HEAD:main'], { cwd: seed, allowLocalRemote: true });

  env = await setup({ remoteFor: () => bare, agentDriver: driver, ...{ pushFetch } });
  const { adminEmail } = await seedOrg(env.db, 'push');
  admin = await Client.login(env.app, adminEmail);
  const clientId = (await admin.post('/api/clients', { name: 'ABC' })).json().id;
  const created = (await admin.post(`/api/clients/${clientId}/applications`, { name: 'Payments' })).json();
  appId = created.id;
  const devEnvId = created.environments.find((e: { kind: string }) => e.kind === 'development').id;
  await admin.request('PUT', `/api/applications/${appId}/repository`, { url: 'https://github.com/acme/payments', defaultBranch: 'main' });
  for (const name of ['ana', 'ben']) {
    const user = (await admin.post('/api/users', { email: `${name}@push.test`, displayName: name, password: PASSWORD })).json();
    ids[name] = user.id;
    const grant = (await admin.post('/api/grants', { userId: user.id, role: 'developer', scopeType: 'application', scopeId: appId })).json();
    if (name === 'ana') grantOfAna = grant.id;
  }
  ana = await Client.login(env.app, 'ana@push.test');
  ben = await Client.login(env.app, 'ben@push.test');
  await ana.request('PUT', '/api/me/credentials/anthropic_api_key', { value: API_KEY });

  // Ben's workspace, shared with Ana, who runs Claude in it.
  wsId = (await ben.post(`/api/applications/${appId}/workspaces`, { environmentId: devEnvId, branch: 'feature/push' })).json().id;
  await waitFor(async () => ((await ben.get(`/api/workspaces/${wsId}`)).json().state === 'ready' ? true : undefined));
  expect((await ben.request('PUT', `/api/workspaces/${wsId}/members/${ids.ana}`, { role: 'editor' })).statusCode).toBe(200);
});

beforeEach(async () => {
  received = [];
  await env.db.system(async (q) => {
    await q.query('DELETE FROM push_devices');
    await q.query('DELETE FROM agent_sessions');
  });
});

afterEach(async () => {
  vi.useRealTimers();
  // A failed test must not leave its run behind for the next one.
  await ana.post(`/api/workspaces/${wsId}/agent/cancel`);
  await waitFor(async () => ((await ben.get(`/api/workspaces/${wsId}/agent/sessions`)).json().running ? undefined : true));
});

afterAll(async () => {
  await env.close();
  await new Promise((resolve) => standIn.close(resolve));
  await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
});

describe('push addresses', () => {
  it('accepts the known push services', () => {
    for (const url of [
      'https://fcm.googleapis.com/fcm/send/abc:DEF_-123',
      'https://updates.push.services.mozilla.com/wpush/v2/gAAAA',
      'https://web.push.apple.com/QGuQyavXutnMH',
      'https://wns2-par02p.notify.windows.com/w/?token=BQYAAA%3d%3d',
    ]) expect(pushEndpoint(url)).toBe(url);
    expect(pushEndpoint('https://FCM.googleapis.com:443/x')).toBe('https://fcm.googleapis.com/x');
  });

  it('refuses everything else', () => {
    for (const url of [
      'http://fcm.googleapis.com/x', 'ftp://fcm.googleapis.com/x', 'file:///etc/passwd', 'not a url', '//fcm.googleapis.com/x',
      'https://fcm.googleapis.com:8443/x', 'https://fcm.googleapis.com:80/x',
      'https://fcm.googleapis.com.evil.test/x', 'https://evil-fcm.googleapis.com/x', 'https://x.fcm.googleapis.com/x', 'https://googleapis.com/x',
      'https://fcm.googleapis.com./x', 'https://evilpush.apple.com/x', 'https://push.apple.com/x', 'https://.push.apple.com/x', 'https://web.push.apple.com.evil.test/x',
      'https://notify.windows.com.evil.test/x', 'https://evilnotify.windows.com/x',
      'https://fcm.googleapis.com@evil.test/x', 'https://fcm.googleapis.com%40evil.test/x', 'https://user:pw@fcm.googleapis.com/x', 'https://evil.test\\@fcm.googleapis.com/x',
      'https://evil.test/?https://fcm.googleapis.com', 'https://evil.test/#.push.apple.com', 'https://fcm.googleapis.com/x#y',
      'https://127.0.0.1/x', 'https://localhost/x', 'https://[::1]/x', 'https://169.254.169.254/latest/meta-data', 'https://2130706433/x',
      `https://fcm.googleapis.com/${'x'.repeat(2000)}`,
    ]) expect(() => pushEndpoint(url), url).toThrow(/supported push service/);
  });

  it('is checked again when sending', async () => {
    const call = vi.fn<typeof fetch>();
    const key = { publicKey: '', privateKeyPem: '' };
    await expect(sendPush('https://127.0.0.1/x', { key, contact: 'mailto:a@example.com', ttlSeconds: 1, urgent: false, fetch: call })).rejects.toThrow(/supported push service/);
    expect(call).not.toHaveBeenCalled();
  });
});

describe('the signing key', () => {
  it('is generated once, also when two requests come first, and stored encrypted', async () => {
    const db = await openPglite();
    try {
      await migrate(db);
      const vault = Vault.fromKey(VAULT_KEY);
      const [a, b] = await Promise.all([loadSigningKey(db, vault), loadSigningKey(db, vault)]);
      expect(b).toEqual(a);
      expect(await loadSigningKey(db, vault)).toEqual(a);
      expect(Buffer.from(a.publicKey, 'base64url')).toHaveLength(65);
      const rows = await db.system((q) => q.query<{ private_key: string }>('SELECT private_key FROM push_signing_key'));
      expect(rows).toHaveLength(1);
      expect(rows[0]!.private_key).toMatch(/^v1\./);
      expect(rows[0]!.private_key).not.toContain('PRIVATE KEY');
    } finally {
      await db.close();
    }
  });

  it('cannot be read by the role that serves requests', async () => {
    await ana.get('/api/me/push');
    const [{ org_id }] = (await env.db.system((q) => q.query('SELECT org_id FROM users LIMIT 1'))) as [{ org_id: string }];
    await expect(env.db.tenant(org_id, (q) => q.query('SELECT private_key FROM push_signing_key'))).rejects.toThrow(/permission denied/);
  });

  it('signs a token that verifies against the published key', async () => {
    await add(ana, 'https://fcm.googleapis.com/fcm/send/jwt');
    const { publicKey } = (await ana.get('/api/me/push')).json();
    script = async function* () { await age(); };
    await finished(await run(ana, 'x'));
    const push = await waitFor(() => received[0]);
    const [, token, k] = /^vapid t=([^,]+), k=(.+)$/.exec(push.headers.authorization!)!;
    expect(k).toBe(publicKey);

    const [header, claims, signature] = token!.split('.') as [string, string, string];
    const point = Buffer.from(publicKey, 'base64url');
    const key = createPublicKey({
      format: 'jwk', key: { kty: 'EC', crv: 'P-256', x: point.subarray(1, 33).toString('base64url'), y: point.subarray(33).toString('base64url') },
    });
    const valid = (text: string) => verify('sha256', Buffer.from(text), { key, dsaEncoding: 'ieee-p1363' }, Buffer.from(signature, 'base64url'));
    expect(valid(`${header}.${claims}`)).toBe(true);
    expect(valid(`${header}.${claims}x`)).toBe(false);
    expect(JSON.parse(Buffer.from(header, 'base64url').toString())).toEqual({ typ: 'JWT', alg: 'ES256' });
    const c = JSON.parse(Buffer.from(claims, 'base64url').toString());
    expect(c.aud).toBe('https://fcm.googleapis.com');
    expect(c.sub).toMatch(/^(mailto:|https:)/);
    const hours = (c.exp - Date.now() / 1000) / 3600;
    expect(hours).toBeGreaterThan(1);
    expect(hours).toBeLessThan(24); // the most the standard allows
  });
});

describe('devices', () => {
  it('need a session and the CSRF header', async () => {
    const anonymous = new Client(env.app);
    for (const [method, url] of [['GET', '/api/me/push'], ['POST', '/api/me/push'], ['DELETE', `/api/me/push/${ids.ana}`], ['GET', '/api/me/notifications']] as const) {
      expect((await anonymous.request(method, url, method === 'POST' ? {} : undefined)).statusCode, `${method} ${url}`).toBe(401);
    }
    const r = await env.app.inject({ method: 'POST', url: '/api/me/push', headers: { origin: WEB_ORIGIN }, payload: {} });
    expect(r.statusCode).toBe(403);
  });

  it('are added once per browser, listed without their address, and removed', async () => {
    const endpoint = 'https://web.push.apple.com/one';
    const first = await add(ana, endpoint, 'iPhone');
    expect(first.statusCode).toBe(201);
    const again = await add(ana, endpoint, 'My iPhone');
    expect(again.statusCode).toBe(201);
    expect(again.json()).toEqual(first.json());
    const list = await ana.get('/api/me/push');
    expect(list.json()).toEqual({
      publicKey: expect.stringMatching(/^[A-Za-z0-9_-]{87}$/), devices: [{ id: first.json().id, label: 'My iPhone', createdAt: expect.any(String) }],
    });
    expect(list.body).not.toContain('push.apple.com');
    expect((await ana.delete(`/api/me/push/${first.json().id}`)).json()).toEqual({ ok: true });
    expect(await devices(ana)).toEqual([]);
    expect((await ana.delete(`/api/me/push/${first.json().id}`)).statusCode).toBe(404);
    const audit = await env.db.system((q) =>
      q.query<{ action: string; details: unknown }>("SELECT action, details FROM audit_events WHERE action LIKE 'push.%' ORDER BY id DESC LIMIT 2"));
    expect(audit).toEqual([
      { action: 'push.device_removed', details: { label: 'My iPhone' } },
      { action: 'push.device_added', details: { label: 'iPhone', service: 'web.push.apple.com' } },
    ]);
  });

  it('with an address elsewhere or a bad label are refused', async () => {
    for (const body of [
      { endpoint: 'http://fcm.googleapis.com/x', label: 'a' }, { endpoint: 'https://fcm.googleapis.com.evil.test/x', label: 'a' },
      { endpoint: 'https://fcm.googleapis.com@127.0.0.1/x', label: 'a' }, { endpoint: 'https://fcm.googleapis.com:4000/x', label: 'a' },
      { endpoint: 'https://fcm.googleapis.com/x', label: '  ' }, { endpoint: 'https://fcm.googleapis.com/x' }, { label: 'a' },
    ]) expect((await ana.post('/api/me/push', body)).statusCode, JSON.stringify(body)).toBe(400);
    expect(await devices(ana)).toEqual([]);
  });

  it('are private to their user', async () => {
    const { id } = (await add(ana, 'https://web.push.apple.com/private')).json();
    expect(await devices(ben)).toEqual([]);
    expect((await ben.delete(`/api/me/push/${id}`)).statusCode).toBe(404);
    expect((await admin.delete(`/api/me/push/${id}`)).statusCode).toBe(404);
    expect(await devices(ana)).toHaveLength(1);
  });

  it('belong to the person who switched notifications on last in that browser', async () => {
    const endpoint = 'https://web.push.apple.com/shared-tablet';
    await add(ana, endpoint);
    expect((await add(ben, endpoint)).statusCode).toBe(201);
    expect(await devices(ana)).toEqual([]);
    expect(await devices(ben)).toHaveLength(1);
  });

  it('are limited to 10 per person, also when added at the same time', async () => {
    const results = await Promise.all(Array.from({ length: 12 }, (_, i) => add(ana, `https://web.push.apple.com/n${i}`)));
    expect(results.map((r) => r.statusCode).sort()).toEqual([...Array<number>(10).fill(201), 409, 409]);
    const known = results.findIndex((r) => r.statusCode === 201);
    expect((await add(ana, `https://web.push.apple.com/n${known}`)).statusCode).toBe(201); // already one of them
    expect((await add(ben, 'https://web.push.apple.com/ben')).statusCode).toBe(201);
  });
});

describe('an approval', () => {
  /** Runs until Claude asks for `rm -rf build`, and returns the item on the list. */
  async function waiting(command = 'rm -rf build'): Promise<{ sessionId: string; item: AttentionItem }> {
    script = async function* (input) {
      const r = await input.canUseTool('Bash', { command }, { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' } as never);
      yield { kind: 'text', text: r.behavior };
    };
    const sessionId = await run(ana, 'clean up');
    const item = await waitFor(async () => (await items(ana))[0]);
    return { sessionId, item };
  }

  it('wakes the devices of the person who started the run, without any content', async () => {
    await add(ana, 'https://fcm.googleapis.com/fcm/send/ana');
    await add(ana, 'https://web.push.apple.com/ana');
    await add(ben, 'https://web.push.apple.com/ben');
    const { sessionId, item } = await waiting();
    await waitFor(() => (received.length >= 2 ? true : undefined));
    const approvalId = new URL(item.url, WEB_ORIGIN).searchParams.get('approval')!;
    expect(item).toEqual({
      id: expect.stringMatching(/^\d+$/), kind: 'approval', title: 'Approval needed: Payments (development)', body: 'Claude wants to run: rm -rf build',
      url: `/workspaces/${wsId}?session=${sessionId}&approval=${approvalId}`, at: expect.stringMatching(/Z$/),
    });
    // Ben owns the workspace, but it is Ana's run: only she can answer.
    expect(await items(ben)).toEqual([]);
    expect((await ana.post(`/api/workspaces/${wsId}/agent/approvals/${approvalId}`, { allow: true })).statusCode).toBe(200);
    await finished(sessionId);
    expect(await items(ana)).toEqual([]);

    await settle();
    expect(received.map((r) => r.path).sort()).toEqual(['/fcm.googleapis.com/fcm/send/ana', '/web.push.apple.com/ana']);
    for (const r of received) {
      expect(r).toMatchObject({ method: 'POST', body: '' });
      expect(r.headers).toMatchObject({ 'content-length': '0', ttl: '900', urgency: 'high' });
      const { authorization: _a, ...rest } = r.headers;
      expect(JSON.stringify(rest)).not.toMatch(/payments|build|clean/i);
    }
  });

  it('shows the text as it was recorded: without secrets, on one line, shortened', async () => {
    const { item, sessionId } = await waiting(`rm -rf build\n${API_KEY} ${'x'.repeat(400)}`);
    expect(item.body).toMatch(/^Claude wants to run: rm -rf build \[redacted\] x+…$/);
    expect(item.body).toHaveLength(200);
    await ana.post(`/api/workspaces/${wsId}/agent/cancel`);
    await finished(sessionId);
  });

  it('nobody answered leaves the list and is refused after 15 minutes', async () => {
    let release = false;
    const { sessionId, item } = await (async () => {
      vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] });
      script = async function* (input) {
        const r = await input.canUseTool('Bash', { command: 'rm -rf build' }, { signal: new AbortController().signal, toolUseID: 't', requestId: 'r' } as never);
        yield { kind: 'text', text: r.behavior };
        // Until told to finish, so the list is read while the run is still active.
        while (!release) await new Promise((r) => setImmediate(r));
      };
      const sessionId = await run(ana, 'clean up');
      for (;;) {
        const [item] = await items(ana);
        if (item) return { sessionId, item };
        await new Promise((r) => setImmediate(r));
      }
    })();
    vi.advanceTimersByTime(15 * 60_000 + 1);
    vi.useRealTimers();
    const approvalId = new URL(item.url, WEB_ORIGIN).searchParams.get('approval')!;
    expect(await items(ana)).toEqual([]);
    expect((await ana.post(`/api/workspaces/${wsId}/agent/approvals/${approvalId}`, { allow: true })).statusCode).toBe(404);
    release = true;
    await finished(sessionId);
  });

  it('left over from before a restart is not offered', async () => {
    const { sessionId } = await waiting();
    await ana.post(`/api/workspaces/${wsId}/agent/cancel`);
    await finished(sessionId);
    // As a stopped server leaves it: asked, never answered.
    await env.db.system((q) => q.query("DELETE FROM agent_events WHERE session_id = $1 AND kind = 'approval_decision'", [sessionId]));
    expect(await items(ana)).toEqual([]);
  });
});

describe('the end of a run', () => {
  const long = async (outcome: AgentEvent[], prompt = 'Raise the retry limit') => {
    script = async function* () {
      await age();
      yield* outcome;
    };
    const sessionId = await run(ana, prompt);
    await finished(sessionId);
    return sessionId;
  };
  const result = (isError: boolean): AgentEvent => ({ kind: 'result', isError, subtype: isError ? 'error_max_turns' : 'success', costUsd: 0.1, inputTokens: 1, outputTokens: 1, durationMs: 1 });

  it('is announced after more than a minute', async () => {
    await add(ana, 'https://web.push.apple.com/ana');
    const sessionId = await long([result(false)]);
    const push = await waitFor(() => received[0]);
    expect(push.headers).toMatchObject({ ttl: '3600', urgency: 'normal' });
    expect(await items(ana)).toEqual([{
      id: expect.stringMatching(/^\d+$/), kind: 'finished', title: 'Claude is done: Payments (development)', body: 'Raise the retry limit',
      url: `/workspaces/${wsId}?session=${sessionId}`, at: expect.any(String),
    }]);
    expect(await items(ben)).toEqual([]);
  });

  it('is not announced for a short run or one that was stopped', async () => {
    await add(ana, 'https://web.push.apple.com/ana');
    script = async function* () { yield result(false); };
    await finished(await run(ana, 'quick'));
    script = async function* (input) {
      await age();
      await new Promise((r) => input.abortController.signal.addEventListener('abort', r));
    };
    const stopped = await run(ana, 'stopped');
    await waitFor(async () => {
      const [old] = await env.db.system((q) => q.query("SELECT 1 FROM agent_events WHERE session_id = $1 AND kind = 'status' AND created_at < now() - interval '1 minute'", [stopped]));
      return old;
    });
    await ana.post(`/api/workspaces/${wsId}/agent/cancel`);
    await finished(stopped);
    await settle();
    expect(received).toEqual([]);
    expect(await items(ana)).toEqual([]);
  });

  it('says whether it worked', async () => {
    await long([result(true)]);
    await long([{ kind: 'plan', plan: 'p' } as unknown as AgentEvent, result(true)]); // showing the plan interrupts Claude Code
    script = async function* () {
      await age();
      throw new Error(`boom ${API_KEY}`);
    };
    await finished(await run(ana, 'x'));
    expect((await items(ana)).map((i) => [i.kind, i.title, i.body])).toEqual([
      ['failed', 'Claude stopped with an error: Payments (development)', 'boom [redacted]'],
      ['finished', 'The plan is ready: Payments (development)', 'Raise the retry limit'],
      ['failed', 'Claude could not finish: Payments (development)', 'Raise the retry limit'],
    ]);
  });

  it('keeps secrets out of the text, also from the prompt and the conversation title', async () => {
    const sessionId = await long([result(false)], `Use ${API_KEY} for the call`);
    expect((await items(ana))[0]!.body).toBe('Use [redacted] for the call');
    const [s] = await env.db.system((q) => q.query<{ title: string }>('SELECT title FROM agent_sessions WHERE id = $1', [sessionId]));
    expect(s!.title).toBe('Use [redacted] for the call');
  });

  it('stays on the list for an hour; the list holds the 10 newest', async () => {
    await long([result(false)], 'old');
    await age(61);
    expect(await items(ana)).toEqual([]);
    // Twelve runs whose event ids cross a power of ten, in one conversation, as a restart would close them off, two minutes long each.
    const [s] = await env.db.system((q) => q.query<{ id: string; org_id: string }>('SELECT id, org_id FROM agent_sessions'));
    await env.db.system(async (q) => {
      await q.query("SELECT setval(pg_get_serial_sequence('agent_events', 'id'), 99980)");
      for (let i = 1; i <= 12; i++) {
        for (const [kind, data, ago] of [
          ['user', { prompt: `run ${i}` }, 5], ['status', { state: 'running' }, 5], ['error', { message: `${INTERRUPTED_MESSAGE} ${i}` }, 3], ['status', { state: 'idle' }, 3],
        ] as const) {
          await q.query(`INSERT INTO agent_events (org_id, session_id, kind, data, created_at) VALUES ($1, $2, $3, $4, now() - make_interval(mins => $5))`, [s!.org_id, s!.id, kind, JSON.stringify(data), ago]);
        }
      }
    });
    expect((await items(ana)).map((i) => i.body)).toEqual(Array.from({ length: 10 }, (_, i) => `${INTERRUPTED_MESSAGE} ${12 - i}`));
  });

  it('is neither listed nor announced to someone who may no longer open the workspace', async () => {
    await add(ana, 'https://web.push.apple.com/ana');
    script = async function* () {
      await age();
      expect((await admin.delete(`/api/grants/${grantOfAna}`)).statusCode).toBe(200);
      yield result(false);
    };
    await finished(await run(ana, 'x'));
    await settle();
    expect(await items(ana)).toEqual([]);
    expect(received).toEqual([]);
    const grant = await admin.post('/api/grants', { userId: ids.ana, role: 'developer', scopeType: 'application', scopeId: appId });
    grantOfAna = grant.json().id;
    expect(await items(ana)).toHaveLength(1);
    expect((await ben.delete(`/api/workspaces/${wsId}/members/${ids.ana}`)).statusCode).toBe(200);
    expect(await items(ana)).toEqual([]);
    await ben.request('PUT', `/api/workspaces/${wsId}/members/${ids.ana}`, { role: 'editor' });
  });

  it('a device its push service no longer knows is removed; other failures keep it', async () => {
    for (const p of ['gone', 'unknown', 'broken', 'moved', 'hangup', 'fine']) await add(ana, `https://web.push.apple.com/${p}`, p);
    const sessionId = await long([result(false)]);
    await waitFor(() => (received.length >= 6 ? true : undefined));
    const left = await waitFor(async () => {
      const labels = (await devices(ana)).map((d) => d.label);
      return labels.length < 6 && !labels.includes('gone') && !labels.includes('unknown') ? labels : undefined;
    });
    expect(left.sort()).toEqual(['broken', 'fine', 'hangup', 'moved']);
    await settle();
    expect(received.map((r) => r.path)).not.toContain('/landing'); // no redirect is followed
    // The conversation is the same as without devices.
    const events = await env.db.system((q) => q.query<{ kind: string }>('SELECT kind FROM agent_events WHERE session_id = $1 ORDER BY id', [sessionId]));
    expect(events.map((e) => e.kind)).toEqual(['user', 'status', 'result', 'status']);
    const [audit] = await env.db.system((q) => q.query<{ actor_id: string | null; resource_id: string }>("SELECT actor_id, resource_id FROM audit_events WHERE action = 'push.device_removed' ORDER BY id DESC LIMIT 1"));
    expect(audit).toEqual({ actor_id: null, resource_id: ids.ana });
  });

  it('a push service that does not answer holds nothing up', async () => {
    await add(ana, 'https://web.push.apple.com/slow');
    let answer = () => {};
    const pending = new Promise<void>((resolve) => (answer = resolve));
    const listeners = standIn.listeners('request') as ((...a: unknown[]) => void)[];
    standIn.removeAllListeners('request');
    standIn.on('request', (_req, res: http.ServerResponse) => {
      received.push({ method: 'POST', path: 'slow', headers: {}, body: '' });
      void pending.then(() => res.writeHead(201).end());
    });
    try {
      await long([result(false)]);
      await waitFor(() => received[0]);
      expect((await ana.get(`/api/workspaces/${wsId}/agent/sessions`)).json().running).toBe(false);
      await finished(await run(ana, 'next')); // the workspace is free again
    } finally {
      answer();
      standIn.removeAllListeners('request');
      for (const l of listeners) standIn.on('request', l);
    }
  });
});

describe('the contact given to push services', () => {
  it('is part of the signed token', async () => {
    const key = await (async () => {
      const db = await openPglite();
      try {
        await migrate(db);
        return await loadSigningKey(db, Vault.fromKey(VAULT_KEY));
      } finally {
        await db.close();
      }
    })();
    const header = vapidAuthorization(key, 'https://web.push.apple.com/a/b?c', 'https://crew.example.com', Date.UTC(2027, 0, 1));
    const claims = JSON.parse(Buffer.from(/t=[^.]+\.([^.]+)\./.exec(header)![1]!, 'base64url').toString());
    expect(claims).toEqual({ aud: 'https://web.push.apple.com', exp: Date.UTC(2027, 0, 1, 12) / 1000, sub: 'https://crew.example.com' });
  });
});

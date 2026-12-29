import type { FastifyInstance } from 'fastify';
import type { AgentDriver } from '../src/agents/driver.js';
import type { Database } from '../src/db/db.js';
import { hashPassword } from '../src/identity/passwords.js';
import { REPO_OWNER } from './repositories.js';
import { SAMPLE_RUNS, SampleDriver } from './sample-history.js';

/**
 * Fills the demo with a small agency. Apart from the organisation and its first admin, which
 * have no API, everything is created through the real HTTP API, so it obeys the same rules as
 * anything a visitor does. Dates are moved into the past afterwards.
 */

export const DEMO_EMAIL = 'demo@example.com';
export const DEMO_PASSWORD = 'crewharbor-demo';
export const DEVELOPER_EMAIL = 'priya@example.com';
/** Model name shown for the scripted agents, so nobody mistakes them for a real model. */
export const DEMO_MODEL = 'scripted-demo';
/** The workspace a visitor should open first. */
export const FIRST_WORKSPACE_BRANCH = 'fix/split-payments';
const FIRST_QUESTION = 'What can I do in this demo?';

const DAY_MS = 86_400_000;

type Json = Record<string, unknown>;
interface Entity { id: string }
interface EnvironmentRow extends Entity { name: string }

/** One signed-in person, calling the API without a network. */
class Person {
  private constructor(private readonly app: FastifyInstance, private readonly cookie: string, private readonly address: string) {}

  static async signIn(app: FastifyInstance, email: string, address: string): Promise<Person> {
    const res = await app.inject({
      method: 'POST', url: '/api/auth/login', remoteAddress: address,
      headers: { 'x-requested-with': 'demo', 'user-agent': 'Crewharbor demo setup' }, payload: { email, password: DEMO_PASSWORD },
    });
    const session = res.cookies[0];
    if (res.statusCode !== 200 || !session) throw new Error(`Could not sign in as ${email}: ${res.body}`);
    return new Person(app, `${session.name}=${session.value}`, address);
  }

  async call<T = Json>(method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE', url: string, body?: Json): Promise<T> {
    const res = await this.app.inject({
      method, url: `/api${url}`, remoteAddress: this.address, headers: { cookie: this.cookie, 'x-requested-with': 'demo' }, ...(body ? { payload: body } : {}),
    });
    if (res.statusCode >= 300) throw new Error(`${method} ${url} answered ${res.statusCode}: ${res.body}`);
    return res.json<T>();
  }
}

/**
 * Moves rows into the past. `at(when, work)` runs `work` and then shifts every date it wrote,
 * in any table, so that it happened at `when`.
 */
async function timeMachine(db: Database) {
  const columns = await db.system((q) =>
    q.query<{ t: string; c: string }>(
      `SELECT c.table_name AS t, c.column_name AS c
         FROM information_schema.columns c JOIN information_schema.tables t USING (table_schema, table_name)
        WHERE c.table_schema = 'public' AND t.table_type = 'BASE TABLE' AND c.data_type = 'timestamp with time zone'
          AND c.column_name NOT IN ('expires_at', 'mfa_locked_until')
          AND c.table_name NOT IN ('sessions', 'schema_migrations', 'mfa_challenges')`,
    ),
  );
  return async function at<T>(when: Date, work: () => Promise<T>): Promise<T> {
    const [clock] = await db.system((q) => q.query<{ now: string }>('SELECT clock_timestamp()::text AS now'));
    const from = clock!.now;
    const result = await work();
    const seconds = (Date.now() - when.getTime()) / 1000;
    await db.script(columns.map(({ t, c }) => `UPDATE "${t}" SET "${c}" = "${c}" - interval '${seconds} seconds' WHERE "${c}" >= '${from}';`).join('\n'));
    return result;
  };
}

/** `daysAgo` days back at the given UTC hour, but never in the future. */
function past(daysAgo: number, hour: number, minute = 0): Date {
  const d = new Date(Date.now() - daysAgo * DAY_MS);
  d.setUTCHours(hour, minute, 0, 0);
  return new Date(Math.min(d.getTime(), Date.now() - 5 * 60_000));
}

async function until(what: string, check: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await check())) {
    if (Date.now() > deadline) throw new Error(`The demo setup got stuck: ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

const APPLICATIONS = [
  { key: 'checkout', client: 'fernhill', name: 'Checkout', repo: 'fernhill-checkout', description: 'Splits an order between several people. This is the application to try: it contains a real bug.' },
  { key: 'locator', client: 'fernhill', name: 'Store locator', repo: 'fernhill-store-locator', description: 'Finds the nearest open store.' },
  { key: 'portal', client: 'lumen', name: 'Customer portal', repo: 'lumen-customer-portal', description: 'Bills, meter readings and contract details.' },
  { key: 'reminders', client: 'tidewater', name: 'Appointment reminders', repo: 'tidewater-reminders', description: 'Reminds patients of their appointments.' },
] as const;

const CHECKOUT_INSTRUCTIONS = `Amounts are whole cents, never fractions.
Write a failing test before you fix a bug.
Refunds use the same code as payments: test both.`;

export async function seed(app: FastifyInstance, db: Database, drivers: { use(driver: AgentDriver): void; live: AgentDriver }): Promise<void> {
  const samples = new SampleDriver();
  drivers.use(samples);

  const passwordHash = await hashPassword(DEMO_PASSWORD);
  await db.system(async (q) => {
    const [org] = await q.query<Entity>(`INSERT INTO organizations (name, slug, created_at) VALUES ('Demo Agency', 'demo-agency', $1) RETURNING id`, [past(70, 8)]);
    await q.query(
      `INSERT INTO users (org_id, email, display_name, password_hash, is_org_admin, created_at) VALUES ($1, $2, 'Sam Carter', $3, true, $4)`,
      [org!.id, DEMO_EMAIL, passwordHash, past(70, 8)],
    );
  });
  const at = await timeMachine(db);

  // ---- people, clients and applications -------------------------------------------------

  const visitor = await at(past(69, 9), () => Person.signIn(app, DEMO_EMAIL, '192.0.2.10'));
  const users = await at(past(69, 10), async () => {
    const add = async (email: string, displayName: string) => (await visitor.call<Entity>('POST', '/users', { email, displayName, password: DEMO_PASSWORD })).id;
    return {
      priya: await add(DEVELOPER_EMAIL, 'Priya Nair'),
      jonas: await add('jonas@example.com', 'Jonas Weber'),
      mei: await add('mei@example.com', 'Mei Tan'),
      omar: await add('omar@example.com', 'Omar Haddad'),
      sam: (await visitor.call<{ user: Entity }>('GET', '/auth/me')).user.id,
    };
  });
  const clients = await at(past(68, 9), async () => {
    const add = async (name: string, description: string) => (await visitor.call<Entity>('POST', '/clients', { name, description })).id;
    return {
      fernhill: await add('Fernhill Markets', 'Grocery stores with an online shop.'),
      lumen: await add('Lumen Energy', 'Electricity supplier for homes.'),
      tidewater: await add('Tidewater Clinics', 'Three outpatient clinics.'),
    };
  });

  const apps = new Map<string, { id: string; environments: Map<string, string> }>();
  for (const [i, a] of APPLICATIONS.entries()) {
    await at(past(66 - i * 3, 10), async () => {
      const created = await visitor.call<Entity & { environments: EnvironmentRow[] }>('POST', `/clients/${clients[a.client]}/applications`, { name: a.name, description: a.description });
      const integration = await visitor.call<EnvironmentRow>('POST', `/applications/${created.id}/environments`, { name: 'integration', kind: 'staging' });
      await visitor.call('PUT', `/applications/${created.id}/repository`, { url: `${REPO_OWNER}/${a.repo}`, defaultBranch: 'main' });
      await visitor.call('POST', `/applications/${created.id}/agents/standard`);
      apps.set(a.key, { id: created.id, environments: new Map([...created.environments, integration].map((e) => [e.name, e.id])) });
    });
  }
  const application = (key: string) => apps.get(key)!;
  const environment = (key: string, name: string) => application(key).environments.get(name)!;

  await at(past(56, 11), async () => {
    const grant = (userId: string, role: string, scopeType: string, scopeId: string) => visitor.call('POST', '/grants', { userId, role, scopeType, scopeId });
    // An org admin manages everything but gets no working access until it is granted.
    for (const id of Object.values(clients)) await grant(users.sam, 'app_admin', 'client', id);
    await grant(users.priya, 'app_admin', 'client', clients.fernhill);
    await grant(users.priya, 'app_admin', 'client', clients.lumen);
    await grant(users.priya, 'developer', 'environment', environment('checkout', 'production'));
    await grant(users.jonas, 'developer', 'client', clients.fernhill);
    await grant(users.jonas, 'developer', 'application', application('reminders').id);
    await grant(users.mei, 'developer', 'application', application('portal').id);
    await grant(users.omar, 'viewer', 'client', clients.fernhill);
  });

  await at(past(40, 14), async () => {
    const checkout = application('checkout').id;
    await visitor.call('PATCH', `/applications/${checkout}`, { agentInstructions: CHECKOUT_INSTRUCTIONS });
    await visitor.call('PUT', `/applications/${checkout}/network`, { mode: 'restricted', hosts: ['sandbox.payments.example'] });
    for (const env of ['development', 'integration', 'staging']) {
      const id = environment('checkout', env);
      await visitor.call('PUT', `/environments/${id}/variables/PAYMENTS_API_URL`, { value: `https://sandbox.payments.example/${env}`, isSecret: false, description: 'Where split payments are sent' });
      await visitor.call('PUT', `/environments/${id}/variables/PAYMENTS_API_KEY`, { value: `demo-placeholder-${env}`, isSecret: true, description: 'Not a real key' });
    }
    await visitor.call('PATCH', '/org', { monthlyBudgetUsd: 150 });
  });

  // ---- credentials and workspaces ------------------------------------------------------

  // The platform refuses to start an agent without a Claude credential. This one is a
  // placeholder of the right shape; the scripted agents never use it.
  const placeholder = ['sk', 'ant', 'api00', 'placeholder-of-the-crewharbor-demo'].join('-');
  const signedIn = await at(past(29, 8), async () => {
    const people = {
      visitor,
      priya: await Person.signIn(app, DEVELOPER_EMAIL, '192.0.2.21'),
      jonas: await Person.signIn(app, 'jonas@example.com', '192.0.2.22'),
      mei: await Person.signIn(app, 'mei@example.com', '192.0.2.23'),
    };
    for (const p of Object.values(people)) await p.call('PUT', '/me/credentials/anthropic_api_key', { value: placeholder });
    await visitor.call('PUT', '/me/settings', { defaultModel: DEMO_MODEL });
    return people;
  });

  const plans = {
    'portal-priya': { who: 'priya', app: 'portal', env: 'development', branch: 'feature/overdue-reminder' },
    'portal-mei': { who: 'mei', app: 'portal', env: 'integration', branch: 'fix/session-timeout' },
    'locator-jonas': { who: 'jonas', app: 'locator', env: 'development', branch: 'feature/opening-hours' },
    'reminders-jonas': { who: 'jonas', app: 'reminders', env: 'development', branch: 'fix/night-reminders' },
    'checkout-priya': { who: 'priya', app: 'checkout', env: 'staging', branch: 'docs/currencies' },
    'locator-visitor': { who: 'visitor', app: 'locator', env: 'development', branch: 'feature/nearest-store' },
    first: { who: 'visitor', app: 'checkout', env: 'development', branch: FIRST_WORKSPACE_BRANCH },
  } as const;
  const workspaces = new Map<string, string>();
  await at(past(28, 9), async () => {
    for (const [key, w] of Object.entries(plans)) {
      const created = await signedIn[w.who].call<Entity>('POST', `/applications/${application(w.app).id}/workspaces`, { environmentId: environment(w.app, w.env), branch: w.branch });
      workspaces.set(key, created.id);
    }
    for (const [key, w] of Object.entries(plans)) {
      await until(`workspace ${w.branch}`, async () => {
        const list = await signedIn[w.who].call<{ id: string; state: string; error: string | null }[]>('GET', `/applications/${application(w.app).id}/workspaces`);
        const mine = list.find((x) => x.id === workspaces.get(key));
        if (mine?.state === 'failed') throw new Error(`Workspace ${w.branch} could not be set up: ${mine.error}`);
        return mine?.state === 'ready';
      });
    }
  });

  // ---- past work -----------------------------------------------------------------------

  const converse = async (key: keyof typeof plans, body: { prompt: string; model: string }) => {
    const who = signedIn[plans[key].who];
    const { sessionId } = await who.call<{ sessionId: string }>('POST', `/workspaces/${workspaces.get(key)}/agent/run`, { mode: 'plan', ...body });
    await until(`conversation "${body.prompt}"`, async () => {
      const { events } = await who.call<{ events: { kind: string; data: Json }[] }>('GET', `/agent/sessions/${sessionId}/transcript`);
      return events.some((e) => e.kind === 'status' && e.data.state === 'idle');
    });
  };

  for (const run of SAMPLE_RUNS) {
    samples.next = run;
    await at(past(run.daysAgo, run.hour, 12), () => converse(run.workspace as keyof typeof plans, { prompt: run.prompt, model: run.model }));
    if (run.workspace === 'reminders-jonas' && run.daysAgo === 11) await at(past(11, 16), () => commitNightReminders(signedIn.jonas, workspaces.get('reminders-jonas')!));
  }

  // The visitor's own workspace opens with a conversation that explains the demo.
  drivers.use(drivers.live);
  await at(new Date(Date.now() - 10 * 60_000), () => converse('first', { prompt: FIRST_QUESTION, model: DEMO_MODEL }));

  // End the sessions this setup used, so "Signed-in devices" shows only the visitor's own.
  await db.system((q) => q.query('DELETE FROM sessions'));
}

/** A colleague's change, committed and pushed, so there is git activity to look at. */
async function commitNightReminders(jonas: Person, workspaceId: string): Promise<void> {
  const file = 'src/schedule.js';
  const { content } = await jonas.call<{ content: string }>('GET', `/workspaces/${workspaceId}/file?path=${encodeURIComponent(file)}`);
  const changed = content.replace('never at night. */', 'never at night (21:00 to 7:00 UTC). */');
  await jonas.call('PUT', `/workspaces/${workspaceId}/file`, { path: file, content: changed });
  await jonas.call('POST', `/workspaces/${workspaceId}/git/commit`, { message: 'Say which hours count as night' });
  await jonas.call('POST', `/workspaces/${workspaceId}/git/push`);
}

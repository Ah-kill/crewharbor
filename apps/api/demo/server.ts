/**
 * The API behind `npm run demo`: the real server with an in-memory Postgres, local git
 * repositories in place of GitHub and scripted agents in place of Claude. It needs no Docker,
 * no keys and no network, listens on this computer only, and forgets everything when it stops.
 *
 * Started by scripts/demo.mjs, which passes the ports and a temp folder and is told when the
 * demo is ready. When that process goes away, for whatever reason, this one cleans up and ends.
 */
import { randomBytes } from 'node:crypto';
import { rmSync } from 'node:fs';
import { mkdir, rm } from 'node:fs/promises';
import { createServer, type IncomingMessage } from 'node:http';
import path from 'node:path';
import type { AgentDriver } from '../src/agents/driver.js';
import { readSdkPackage } from '../src/agents/version.js';
import { loadConfig } from '../src/config.js';
import { openPglite } from '../src/db/db.js';
import { migrate } from '../src/db/migrate.js';
import { buildApp } from '../src/http/app.js';
import { Vault } from '../src/vault/vault.js';
import { DemoDriver, SUGGESTED_PROMPT } from './demo-driver.js';
import { createRepository, demoRemotes, REPOSITORIES } from './repositories.js';
import { DEMO_EMAIL, DEMO_MODEL, DEMO_PASSWORD, DEVELOPER_EMAIL, FIRST_WORKSPACE_BRANCH, seed } from './seed.js';

const root = process.env.DEMO_ROOT;
const port = Number(process.env.DEMO_API_PORT);
const webOrigin = process.env.DEMO_WEB_ORIGIN;
if (!root || !port || !webOrigin) throw new Error('Start the demo with "npm run demo".');

// ---- stopping: runs once, in reverse order, whatever ends the demo ------------------------

const cleanups: (() => unknown)[] = [() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 })];
let stopping = false;
async function stop(code = 0): Promise<void> {
  if (stopping) return;
  stopping = true;
  // Never hang on the way out; what is left of the folder is removed as far as possible.
  setTimeout(() => {
    try { rmSync(root!, { recursive: true, force: true }); } finally { process.exit(code); }
  }, 6000).unref();
  for (const clean of cleanups.reverse()) await Promise.resolve().then(clean).catch(() => undefined);
  process.exit(code);
}
process.on('disconnect', () => void stop());
for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK'] as const) process.on(signal, () => void stop());
/** The channel may have closed while this file was still loading, when nobody was listening yet. */
const orphaned = !process.connected;

// ---- the server ---------------------------------------------------------------------------

async function start(): Promise<void> {
  const remotes = path.join(root!, 'remotes');
  const workspacesDir = path.join(root!, 'workspaces');
  await mkdir(workspacesDir, { recursive: true });

  const [db] = await Promise.all([
    openPglite().then(async (d) => {
      cleanups.push(() => d.close());
      await migrate(d);
      return d;
    }),
    ...REPOSITORIES.map((r) => createRepository(root!, remotes, r)),
  ]);

  const live = new DemoDriver();
  cleanups.push(() => live.stopAll());
  let current: AgentDriver = live;

  const app = await buildApp({
    // Only these settings: the demo never reads apps/api/.env or the server's own variables.
    config: loadConfig({ WEB_ORIGIN: webOrigin, LOG_LEVEL: 'error' }),
    db,
    vault: Vault.fromKey(randomBytes(32).toString('base64')),
    workspacesDir,
    remoteFor: await demoRemotes(remotes),
    agentDriver: { run: (input) => current.run(input) },
  });
  cleanups.push(() => app.close());
  await app.ready();
  await seed(app, db, { live, use: (driver) => { current = driver; } });

  const answers = await demoAnswers();
  const server = createServer((req, res) => {
    const answer = answers(req);
    if (!answer) return app.routing(req, res);
    res.writeHead(answer.status, { 'content-type': 'application/json', 'cache-control': 'no-store' });
    res.end(JSON.stringify(answer.body));
  });
  cleanups.push(() => {
    server.close();
    server.closeAllConnections();
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', resolve);
  });
}

/**
 * The few requests that would leave this computer (Anthropic, npm, GitHub) or need Docker. The
 * demo answers them itself and says why, instead of letting them fail somewhere further down.
 */
async function demoAnswers(): Promise<(req: IncomingMessage) => { status: number; body: unknown } | undefined> {
  const sdk = await readSdkPackage();
  const versions = { sdk: sdk.version, claudeCode: sdk.claudeCodeVersion ?? 'unknown', latestSdk: null, updateAvailable: false };
  const notUsed = (id: string, label: string) => ({ id, label: `${label} (not used in the demo)`, description: 'The demo runs scripted agents, not a model.', source: 'claude-code' });
  const models = {
    models: [
      { id: DEMO_MODEL, label: 'Scripted demo (no AI model)', description: 'Prepared replies, real file changes and real tests.', source: 'claude-code' },
      notUsed('opus', 'Opus'), notUsed('sonnet', 'Sonnet'), notUsed('haiku', 'Haiku'),
    ],
    fetchedAt: new Date().toISOString(),
    errors: [],
  };
  const refuse = (code: string, message: string) => ({ status: 400, body: { error: { code, message } } });
  const noGithub = refuse('demo_without_github', 'The demo has no GitHub, so there are no pull requests here. Commit and push do work: your branch goes to a git repository on this computer. In a real setup this is a pull request on GitHub.');
  const noTerminal = refuse('demo_without_docker', 'The demo runs without Docker, so there is no terminal. In a real setup this is a shell inside the workspace\'s own container.');

  return (req) => {
    const url = (req.url ?? '').split('?')[0]!;
    if (url === '/api/models') return { status: 200, body: models };
    if (url === '/api/system/claude-code') return { status: 200, body: versions };
    if (/^\/api\/workspaces\/[^/]+\/pull-requests?(\/|$)/.test(url)) return noGithub;
    if (/^\/api\/workspaces\/[^/]+\/terminal$/.test(url)) return noTerminal;
    return undefined;
  };
}

try {
  if (orphaned) await stop(1);
  await start();
  if (!stopping) process.send?.({ ready: { email: DEMO_EMAIL, password: DEMO_PASSWORD, developer: DEVELOPER_EMAIL, branch: FIRST_WORKSPACE_BRANCH, prompt: SUGGESTED_PROMPT } });
} catch (err) {
  if (!stopping) console.error('The demo could not start:', err);
  await stop(1);
}

// npm run demo: try Crewharbor without Docker, keys, a GitHub token or a database.
//
// Starts the demo API (apps/api/demo/server.ts) and the web app on free ports of this
// computer only, says how to sign in, and removes everything again when it stops.
import { spawn, spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer as createTcpServer } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(repo, 'apps', 'api');
const webDir = path.join(repo, 'apps', 'web');
const TEMP_PREFIX = 'crewharbor-demo-';
const START_TIMEOUT_MS = 120_000;

const fail = (message) => {
  console.error(`\n${message}\n`);
  process.exit(1);
};

// ---- can it run here? ---------------------------------------------------------------------

if (Number(process.versions.node.split('.')[0]) < 22) {
  fail(`Crewharbor needs Node.js 22 or newer; this is ${process.version}.\nInstall a current version from https://nodejs.org and run "npm run demo" again.`);
}
if (spawnSync('git', ['--version'], { stdio: 'ignore', windowsHide: true }).status !== 0) {
  fail('The demo needs git, and it was not found.\nInstall it from https://git-scm.com/downloads, open a new terminal and run "npm run demo" again.');
}
/** A package's folder as one of the apps would find it, or undefined when it is not installed. */
function packageDir(name, from) {
  for (const dir of createRequire(path.join(from, 'package.json')).resolve.paths(name) ?? []) {
    if (existsSync(path.join(dir, name, 'package.json'))) return path.join(dir, name);
  }
  return undefined;
}
const missing = [['tsx', apiDir], ['fastify', apiDir], ['@electric-sql/pglite', apiDir], ['vite', webDir], ['react', webDir]].filter(([name, from]) => !packageDir(name, from));
if (missing.length) {
  fail(`The dependencies are not installed (missing: ${missing.map(([name]) => name).join(', ')}).\nRun this in ${repo}:\n\n  npm install\n\nthen "npm run demo" again.`);
}

// ---- stopping ------------------------------------------------------------------------------

let root;
let api;
let web;
let stopping = false;

const exited = (child) => child.exitCode !== null || child.signalCode !== null;

async function stop(code = 0) {
  if (stopping) return;
  stopping = true;
  if (api && !exited(api)) {
    // Work that is cut short may log errors, and those would only look like a problem now.
    for (const stream of [api.stdout, api.stderr]) stream.unpipe().resume();
    // The API ends its own work and removes the temp folder when this channel closes.
    const gone = new Promise((resolve) => api.once('exit', resolve));
    if (api.connected) api.disconnect();
    await Promise.race([gone, new Promise((resolve) => setTimeout(resolve, 8000))]);
    if (!exited(api)) {
      // On Windows, ending a process leaves its children running: end the whole tree.
      if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(api.pid), '/T', '/F'], { stdio: 'ignore' });
      else api.kill('SIGKILL');
    }
  }
  await Promise.race([web?.close().catch(() => undefined), new Promise((resolve) => setTimeout(resolve, 2000))]);
  if (root) {
    try {
      rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
    } catch {
      console.error(`Could not remove the temporary folder ${root}. You can delete it yourself.`);
    }
  }
  process.exit(code);
}

for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP', 'SIGBREAK']) {
  process.on(signal, () => {
    if (!stopping) console.log('\nStopping the demo…');
    void stop();
  });
}

// Killing npm does not end the script it started, so notice that it is gone and stop as well.
if (process.env.npm_lifecycle_event === 'demo') {
  const parent = process.ppid;
  setInterval(() => {
    try {
      process.kill(parent, 0);
    } catch (err) {
      if (err.code === 'ESRCH') void stop();
    }
  }, 1000).unref();
}

/** Folders of demos that were killed too abruptly to clean up. The name carries the process id. */
function removeLeftovers() {
  for (const name of readdirSync(os.tmpdir())) {
    const pid = name.startsWith(TEMP_PREFIX) ? Number(name.slice(TEMP_PREFIX.length).split('-')[0]) : 0;
    if (!pid) continue;
    try {
      process.kill(pid, 0); // still running: not ours to touch
    } catch (err) {
      if (err.code !== 'ESRCH') continue;
      try {
        rmSync(path.join(os.tmpdir(), name), { recursive: true, force: true });
      } catch { /* in use: leave it */ }
    }
  }
}

// ---- ports ---------------------------------------------------------------------------------

const answers = (port, host) =>
  new Promise((resolve) => {
    const socket = connect({ port, host });
    const done = (yes) => {
      socket.destroy();
      resolve(yes);
    };
    socket.setTimeout(500, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
const canListen = (port, host) =>
  new Promise((resolve) => {
    const server = createTcpServer();
    server.once('error', (err) => resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')); // no IPv6 here
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });

/** The first free port from `start`. Both checks are needed: Windows lets two programs share a port. */
async function freePort(start) {
  for (let port = start; port < start + 100; port++) {
    const taken = (await Promise.all(['127.0.0.1', '::1'].map((h) => answers(port, h)))).some(Boolean);
    if (!taken && (await canListen(port, '127.0.0.1')) && (await canListen(port, '::1'))) return port;
  }
  return fail(`No free port between ${start} and ${start + 99}.`);
}

// ---- starting ------------------------------------------------------------------------------

/** Variables of this computer the demo has no use for. Real credentials never reach it. */
function demoEnv() {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (/^(AWS_|ANTHROPIC_|CLAUDE_|GITHUB_|GH_|DATABASE_URL$|VAULT_KEY|NODE_OPTIONS$)/i.test(name)) delete env[name];
  }
  return { ...env, AWS_SHARED_CREDENTIALS_FILE: path.join(root, 'none'), AWS_CONFIG_FILE: path.join(root, 'none'), AWS_EC2_METADATA_DISABLED: 'true' };
}

/** Starts the demo API and resolves with the sign-in details once it has set everything up. */
function startApi(apiPort, webOrigin) {
  return new Promise((resolve, reject) => {
    api = spawn(process.execPath, ['--import', 'tsx', path.join('demo', 'server.ts')], {
      cwd: apiDir,
      env: { ...demoEnv(), DEMO_ROOT: root, DEMO_API_PORT: String(apiPort), DEMO_WEB_ORIGIN: webOrigin },
      stdio: ['ignore', 'pipe', 'pipe', 'ipc'],
      // Windows ends an attached child together with this process, before it can remove the temp
      // folder. Detached, it sees the channel close and cleans up, even when this one is killed.
      detached: process.platform === 'win32',
      windowsHide: true,
    });
    api.stdout.pipe(process.stdout);
    api.stderr.pipe(process.stderr);
    api.once('error', reject);
    api.on('message', (message) => message?.ready && resolve(message.ready));
    api.once('exit', async (code) => {
      if (stopping) return;
      // Its last words, which say what went wrong, may still be on their way through the pipe.
      await Promise.race([new Promise((r) => api.once('close', r)), new Promise((r) => setTimeout(r, 500))]);
      console.error(`\nThe demo API stopped (exit code ${code}).`);
      void stop(1);
    });
  });
}

/** The web app runs inside this process, so it can never outlive it. */
async function startWeb(apiPort, webPort) {
  process.env.WEB_PORT = String(webPort); // read by apps/web/vite.config.ts
  process.env.API_TARGET = `http://127.0.0.1:${apiPort}`;
  const { createServer } = await import(pathToFileURL(path.join(packageDir('vite', webDir), 'dist', 'node', 'index.js')).href);
  web = await createServer({ root: webDir, configFile: path.join(webDir, 'vite.config.ts'), logLevel: 'error', clearScreen: false, server: { host: 'localhost' } });
  await web.listen();
}

async function waitFor(url) {
  const deadline = Date.now() + START_TIMEOUT_MS;
  for (;;) {
    const ok = await fetch(url, { signal: AbortSignal.timeout(START_TIMEOUT_MS) }).then(async (r) => (await r.arrayBuffer(), r.ok), () => false);
    if (ok) return;
    if (Date.now() > deadline) throw new Error(`${url} does not answer`);
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
}

try {
  const started = Date.now();
  console.log('Starting the Crewharbor demo. This takes a few seconds…');
  removeLeftovers();
  root = mkdtempSync(path.join(os.tmpdir(), `${TEMP_PREFIX}${process.pid}-`));
  const apiPort = await freePort(4200);
  const webPort = await freePort(5300);
  const url = `http://localhost:${webPort}`;

  const [details] = await Promise.all([startApi(apiPort, url), startWeb(apiPort, webPort)]);
  await Promise.all([
    waitFor(`${url}/api/health`), // through the web app, so this proves both
    waitFor(`${url}/src/main.tsx`), // also makes the first page load quick
  ]);

  if (!stopping) {
    console.log(`
  Crewharbor demo is running (${Math.round((Date.now() - started) / 1000)} s)

    Open       ${url}
    Email      ${details.email}
    Password   ${details.password}

  Try this
    1. Open the workspace "${details.branch}" on the home page.
    2. Send this to the agents:
         ${details.prompt}
    3. Approve the plan, and the one command they ask about.
    4. Read the diff under Changes, then commit and push.

  The agents are scripted: no AI model runs. The file changes, the tests and git are real.
  To see what a developer sees, sign in as ${details.developer} with the same password.

  Everything stays on this computer and is deleted when you stop. Ctrl+C stops the demo.
`);
  }
} catch (err) {
  if (!stopping) {
    console.error(`\nThe demo could not start: ${err?.message ?? err}`);
    await stop(1);
  }
}

// npm run doctor: checks what a real setup needs on this computer and says how to fix the rest.
//
// Changes nothing. It never prints DATABASE_URL, because that contains a password.
import { spawnSync } from 'node:child_process';
import { createReadStream, existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { connect, createServer } from 'node:net';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const apiDir = path.join(repo, 'apps', 'api');
const webDir = path.join(repo, 'apps', 'web');
const windows = process.platform === 'win32';
const mac = process.platform === 'darwin';

const ok = (text) => ({ ok: true, text });
const problem = (text, ...fix) => ({ ok: false, text, fix });

/** Runs a program with fixed arguments; `out` is undefined when it is not installed. */
function run(file, args, timeout = 20_000) {
  const r = spawnSync(file, args, { encoding: 'utf8', timeout, windowsHide: true });
  if (r.error?.code === 'ENOENT') return { status: null };
  return { status: r.status, out: (r.stdout ?? '').trim(), err: (r.stderr ?? '').trim(), timedOut: r.error?.code === 'ETIMEDOUT' };
}

// ---- the checks ----------------------------------------------------------------------------

function node() {
  return Number(process.versions.node.split('.')[0]) >= 22
    ? ok(`Node.js ${process.versions.node}`)
    : problem(`Node.js ${process.versions.node} is too old`, 'Install version 22 or newer from https://nodejs.org and open a new terminal.');
}

function git() {
  const r = run('git', ['--version']);
  if (r.status === 0) return ok(r.out.replace(/^git version /, 'git '));
  return problem('git is not installed', 'Install it from https://git-scm.com/downloads and open a new terminal.');
}

function dependencies() {
  const installed = (name, from) =>
    (createRequire(path.join(from, 'package.json')).resolve.paths(name) ?? []).some((dir) => existsSync(path.join(dir, name, 'package.json')));
  const missing = [['tsx', apiDir], ['fastify', apiDir], ['@anthropic-ai/claude-agent-sdk', apiDir], ['vite', webDir], ['react', webDir]]
    .filter(([name, from]) => !installed(name, from))
    .map(([name]) => name);
  return missing.length ? problem(`Dependencies are not installed (missing: ${missing.join(', ')})`, `Run "npm install" in ${repo}`) : ok('Dependencies are installed');
}

function docker() {
  const client = run('docker', ['--version']);
  if (client.status !== 0) {
    return problem(
      'Docker is not installed (each workspace runs in its own container)',
      windows || mac ? 'Install Docker Desktop from https://www.docker.com/products/docker-desktop and start it.' : 'Install Docker Engine: https://docs.docker.com/engine/install',
    );
  }
  const version = client.out.replace(/^Docker version ([^,\s]+).*$/s, '$1');
  const server = run('docker', ['version', '--format', '{{.Server.Version}} {{.Server.Os}}']);
  if (server.status !== 0) {
    if (/permission denied/i.test(server.err ?? '')) {
      return problem('Docker is running, but you are not allowed to use it', 'Run "sudo usermod -aG docker $USER", then sign out and in again.');
    }
    return problem(
      server.timedOut ? `Docker ${version} is installed but does not answer` : `Docker ${version} is installed but not running`,
      windows || mac ? 'Start Docker Desktop and wait until it says that the engine is running.' : 'Run "sudo systemctl start docker".',
    );
  }
  if (!server.out.endsWith('linux')) {
    return problem('Docker is set to Windows containers, and workspaces need Linux ones', 'Right-click the Docker icon in the taskbar and choose "Switch to Linux containers".');
  }
  return ok(`Docker ${version} is running`);
}

/** Resolves to undefined when something accepts a connection, otherwise to the reason it did not work. */
const tryConnect = (target, timeoutMs) =>
  new Promise((resolve) => {
    const socket = connect(target);
    const done = (reason) => {
      socket.destroy();
      resolve(reason);
    };
    socket.setTimeout(timeoutMs, () => done('ETIMEDOUT'));
    socket.once('connect', () => done(undefined));
    // Several addresses for one name give one error for all of them.
    socket.once('error', (err) => done(err.code ?? err.errors?.[0]?.code ?? 'unknown'));
  });

const canListen = (port, host) =>
  new Promise((resolve) => {
    const server = createServer();
    server.once('error', (err) => resolve(err.code === 'EADDRNOTAVAIL' || err.code === 'EAFNOSUPPORT')); // no IPv6 here
    server.listen({ port, host, exclusive: true }, () => server.close(() => resolve(true)));
  });

async function port(number, what) {
  let free = true;
  // Both checks are needed: Windows lets two programs share a port.
  for (const host of ['127.0.0.1', '::1']) {
    if ((await tryConnect({ port: number, host }, 500)) === undefined || !(await canListen(number, host))) free = false;
  }
  return free
    ? ok(`Port ${number} is free (${what})`)
    : problem(
        `Port ${number} is in use (${what})`,
        'If Crewharbor is already running, this is fine. Otherwise stop the program that uses it. To find it:',
        windows ? `  Get-Process -Id (Get-NetTCPConnection -State Listen -LocalPort ${number}).OwningProcess   (in PowerShell)` : `  lsof -nP -iTCP:${number} -sTCP:LISTEN`,
      );
}

/** DATABASE_URL as `npm run dev` would see it. Every other line of the file is skipped unread. */
async function databaseUrl() {
  if (process.env.DATABASE_URL !== undefined) return { value: process.env.DATABASE_URL, where: 'your environment', remove: 'remove the DATABASE_URL variable from your environment' };
  const file = path.join(apiDir, '.env');
  let line = '';
  if (existsSync(file)) {
    for await (const l of createInterface({ input: createReadStream(file, 'utf8'), crlfDelay: Infinity })) {
      if (/^\s*(export\s+)?DATABASE_URL\s*=/.test(l)) line = l;
    }
  }
  return { value: util.parseEnv?.(line).DATABASE_URL ?? '', where: 'apps/api/.env', remove: 'delete the DATABASE_URL line from apps/api/.env' };
}

async function database() {
  const { value, where, remove } = await databaseUrl();
  if (!value) return ok('Database: built in (DATABASE_URL is not set)');
  const builtIn = `Or ${remove} to use the built-in database, which needs no setup.`;

  let host;
  let portNumber;
  try {
    const url = new URL(value);
    if (!/^postgres(ql)?:$/.test(url.protocol)) throw new Error('not Postgres');
    host = url.searchParams.get('host') || url.hostname.replace(/^\[|\]$/g, '') || 'localhost';
    portNumber = Number(url.port || url.searchParams.get('port') || 5432);
  } catch {
    // Not the error itself: it repeats the whole address, password included.
    return problem(
      `DATABASE_URL in ${where} is not a valid Postgres address`,
      'Write it as postgres://USER:PASSWORD@HOST:5432/DATABASE. Characters such as @ : / # in the password must be percent-encoded.',
      builtIn,
    );
  }

  const local = /^(localhost|127\.\d+\.\d+\.\d+|::1|\/.*)$/.test(host);
  const socketFile = host.startsWith('/');
  const reason = await tryConnect(socketFile ? { path: `${host}/.s.PGSQL.${portNumber}` } : { host, port: portNumber }, 3000);
  // A remote host name can say who the database belongs to, so only a local one is shown.
  const address = socketFile ? 'its local socket' : local ? `localhost:${portNumber}` : 'its server';
  if (!reason) return ok(`Database: ${address} accepts connections (from DATABASE_URL; the password was not tried)`);
  if (local) {
    return problem(
      `DATABASE_URL in ${where} points at a Postgres on this computer (${address}), but nothing answers there`,
      `Start that Postgres: ${
        windows ? '"Get-Service postgresql* | Start-Service" in PowerShell as administrator' : mac ? '"brew services start postgresql@17" (with your version)' : '"sudo systemctl start postgresql"'
      }, or start its container if it runs in Docker.`,
      builtIn,
    );
  }
  const why = { ENOTFOUND: 'its host name does not exist', ECONNREFUSED: 'it refuses connections', ETIMEDOUT: 'it does not answer' }[reason] ?? `error ${reason}`;
  return problem(`The database server in DATABASE_URL (${where}) cannot be reached: ${why}`, 'Check the host and port, your network or VPN, and that the server is running.', builtIn);
}

// ---- the report ----------------------------------------------------------------------------

console.log('\nWhat Crewharbor needs on this computer\n');
let problems = 0;
for (const check of [node, git, dependencies, docker, () => port(4000, 'API'), () => port(5173, 'web app'), database]) {
  const result = await check();
  console.log(`  ${result.ok ? 'ok ' : 'FIX'}  ${result.text}`);
  if (result.ok) continue;
  problems++;
  for (const line of result.fix) console.log(`       ${line}`);
}

if (problems) {
  console.log(`\n${problems === 1 ? 'One thing' : `${problems} things`} to fix, then run "npm run doctor" again. "npm run demo" works without Docker and without a database.\n`);
} else {
  console.log(`\nAll good. If this is a new setup, create the first admin with "npm run create-admin" (README.md shows how), then start with "npm run dev".\n`);
}
process.exitCode = problems ? 1 : 0;

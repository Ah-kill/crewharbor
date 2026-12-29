import { access, mkdir, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { runGit } from '../src/git/git.js';
import type { RemoteResolver } from '../src/workspaces/service.js';
import { CHECKOUT_FILES } from './checkout-project.js';

/**
 * The demo's "GitHub": bare git repositories in the temp folder. Cloning, committing and
 * pushing are the platform's real git code; only the address of the remote is different.
 */

/** The owner shown in the app. Not a real GitHub account of ours: the links lead nowhere. */
export const REPO_OWNER = 'crewharbor-demo';

export interface CommitSpec {
  message: string;
  author: { name: string; email: string };
  daysAgo: number;
  /** Paths to include, or everything that is left when omitted. */
  paths?: string[];
}

export interface RepositorySpec {
  name: string;
  files: Record<string, string>;
  commits: CommitSpec[];
}

const pkg = (name: string, extra: Record<string, unknown> = {}) =>
  `${JSON.stringify({ name, version: '1.0.0', private: true, type: 'module', ...extra }, null, 2)}\n`;

const LEAD = { name: 'Priya Nair', email: 'priya@example.com' };
const DEV = { name: 'Jonas Weber', email: 'jonas@example.com' };

export const REPOSITORIES: RepositorySpec[] = [
  {
    name: 'fernhill-checkout',
    files: CHECKOUT_FILES,
    commits: [
      { message: 'Start the checkout project', author: LEAD, daysAgo: 64, paths: ['README.md', 'package.json'] },
      { message: 'Split an order between several people', author: DEV, daysAgo: 58, paths: ['src/split.js', 'src/order.js', 'src/money.js', 'test'] },
      { message: 'Refund a split order', author: DEV, daysAgo: 41, paths: ['src/refund.js'] },
      { message: 'Add sample orders and a script to recalculate their shares', author: LEAD, daysAgo: 23 },
    ],
  },
  {
    name: 'fernhill-store-locator',
    files: {
      'README.md': '# Store locator\n\nFinds the nearest open store for a visitor.\n',
      'package.json': pkg('fernhill-store-locator', { scripts: { test: 'node --test' } }),
      'src/distance.js': `const RADIUS_KM = 6371;
const rad = (deg) => (deg * Math.PI) / 180;

/** Great-circle distance in kilometres between two { lat, lon } points. */
export function distanceKm(a, b) {
  const h = Math.sin(rad(b.lat - a.lat) / 2) ** 2
    + Math.cos(rad(a.lat)) * Math.cos(rad(b.lat)) * Math.sin(rad(b.lon - a.lon) / 2) ** 2;
  return 2 * RADIUS_KM * Math.asin(Math.sqrt(h));
}
`,
      'src/nearest.js': `import { distanceKm } from './distance.js';

export function nearestStores(stores, from, limit = 3) {
  return stores
    .map((store) => ({ ...store, km: distanceKm(from, store) }))
    .sort((a, b) => a.km - b.km)
    .slice(0, limit);
}
`,
    },
    commits: [
      { message: 'Find the nearest stores', author: DEV, daysAgo: 35 },
    ],
  },
  {
    name: 'lumen-customer-portal',
    files: {
      'README.md': '# Customer portal\n\nBills, meter readings and contract details for Lumen Energy customers.\n',
      'package.json': pkg('lumen-customer-portal', { scripts: { test: 'node --test' } }),
      'src/bills.js': `/** Bills that are past their due date and not paid. Dates are ISO days (YYYY-MM-DD). */
export function overdueBills(bills, today) {
  return bills.filter((bill) => !bill.paidOn && bill.dueOn < today);
}
`,
      'src/session.js': `export const SESSION_MINUTES = 20;

export const isExpired = (session, now = Date.now()) => now - session.lastSeen > SESSION_MINUTES * 60_000;
`,
    },
    commits: [
      { message: 'List overdue bills', author: LEAD, daysAgo: 47 },
    ],
  },
  {
    name: 'tidewater-reminders',
    files: {
      'README.md': '# Appointment reminders\n\nDecides which reminder goes out when.\n',
      'package.json': pkg('tidewater-reminders', { scripts: { test: 'node --test' } }),
      'src/schedule.js': `const HOUR = 3_600_000;

/** Reminders go out two days and two hours before the appointment, never at night. */
export function reminderTimes(appointment) {
  return [48 * HOUR, 2 * HOUR]
    .map((before) => new Date(appointment.getTime() - before))
    .filter((at) => at.getUTCHours() >= 7 && at.getUTCHours() < 21);
}
`,
    },
    commits: [
      { message: 'Plan reminders for an appointment', author: DEV, daysAgo: 19 },
    ],
  },
];

const bareRepo = (remotesDir: string, owner: string, name: string) => path.join(remotesDir, owner, `${name}.git`);

/** Creates one bare repository with its history. */
export async function createRepository(root: string, remotesDir: string, spec: RepositorySpec): Promise<void> {
  const bare = bareRepo(remotesDir, REPO_OWNER, spec.name);
  const seed = path.join(root, 'seed', spec.name);
  await mkdir(path.dirname(bare), { recursive: true });
  await mkdir(path.dirname(seed), { recursive: true });
  await runGit(['init', '-q', '--bare', '-b', 'main', bare], { cwd: root });
  await runGit(['clone', '-q', bare, seed], { cwd: root, allowLocalRemote: true });
  for (const [file, content] of Object.entries(spec.files)) {
    await mkdir(path.dirname(path.join(seed, file)), { recursive: true });
    await writeFile(path.join(seed, file), content);
  }
  for (const c of spec.commits) {
    await runGit(['add', '--', ...(c.paths ?? ['.'])], { cwd: seed });
    const date = new Date(Date.now() - c.daysAgo * 86_400_000).toISOString();
    await runGit(['commit', '-q', '-m', c.message, '--date', date], { cwd: seed, author: c.author });
  }
  await runGit(['push', '-q', 'origin', 'HEAD:main'], { cwd: seed, allowLocalRemote: true });
  await rm(seed, { recursive: true, force: true, maxRetries: 3 });
}

/**
 * Where workspaces clone from. A repository the demo does not have resolves to a folder whose
 * name explains itself, because git repeats that path in the error the visitor sees.
 */
export async function demoRemotes(remotesDir: string): Promise<RemoteResolver> {
  const known = new Set<string>();
  for (const { name } of REPOSITORIES) {
    const dir = bareRepo(remotesDir, REPO_OWNER, name);
    await access(dir);
    known.add(`${REPO_OWNER}/${name}`);
  }
  return (owner, name) =>
    known.has(`${owner}/${name}`)
      ? bareRepo(remotesDir, owner, name)
      : path.join(remotesDir, 'the-demo-cannot-reach-github', owner, `${name}.git`);
}

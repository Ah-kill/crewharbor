import { lstat, realpath } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../http/errors.js';
import { readInside, removeInside, walkInside, writeInside } from './safe-fs.js';

const MAX_READ_BYTES = 2 * 1024 * 1024;
const MAX_TREE_ENTRIES = 8000;
/** Shown in the tree but not expanded, to keep listings fast. */
const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.next', '.venv', 'venv', '__pycache__', 'target', 'coverage']);

const within = (child: string, parent: string) => child === parent || child.startsWith(parent + path.sep);
const sameOrWithin = (child: string, parent: string) =>
  process.platform === 'win32' ? within(child.toLowerCase(), parent.toLowerCase()) : within(child, parent);

/**
 * Resolves a user-supplied path inside the repository root. Rejects absolute paths,
 * `..` traversal, anything resolving into `.git` (including Windows aliases such as
 * `.git.`, `.git ` or `GIT~1`), symlinks that lead outside the root, and, for writes,
 * any symlink on the path at all (a dangling link would otherwise be followed on write).
 *
 * This answers "is this path acceptable", with a clear message. It does not make a later use of
 * the path safe, because the container can change the checkout in between: always read, write
 * and delete through safe-fs.ts.
 */
export async function resolveInRepo(
  repoRoot: string,
  rel: string,
  opts: { mustExist?: boolean; forWrite?: boolean } = {},
): Promise<string> {
  if (typeof rel !== 'string' || rel.length === 0 || rel.length > 1024 || rel.includes('\0')) {
    throw HttpError.badRequest('Invalid path');
  }
  const normalised = rel.replace(/\\/g, '/');
  if (path.isAbsolute(normalised) || /^[A-Za-z]:/.test(normalised)) throw HttpError.badRequest('Path must be relative');
  const segments = normalised.split('/').filter((s) => s && s !== '.');
  if (segments.some((s) => s === '..')) throw HttpError.badRequest('Path may not contain ..');
  // Names Windows silently rewrites or treats specially: trailing dots/spaces, alternate
  // data streams (name:stream) and 8.3 short names (GIT~1).
  if (segments.some((s) => /[. ]$/.test(s) || s.includes(':') || /^[^~.]{1,6}~\d+(\.|$)/.test(s))) {
    throw HttpError.badRequest('Unsupported file name');
  }
  if (segments[0]?.toLowerCase() === '.git') throw HttpError.forbidden('The .git directory is managed by the platform');

  const root = await realpath(repoRoot);
  const gitDir = await realpath(path.join(root, '.git')).catch(() => null);
  const target = path.join(root, ...segments);

  // Walk from the root down; every component that exists must not be a symlink leading
  // outside (or, for writes, a symlink at all) and must not resolve into .git.
  let current = root;
  for (const segment of segments) {
    current = path.join(current, segment);
    let info;
    try {
      info = await lstat(current);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
      if (opts.mustExist) throw HttpError.notFound('File not found');
      break; // the rest of the path does not exist yet
    }
    if (info.isSymbolicLink() && opts.forWrite) throw HttpError.forbidden('Writing through a symbolic link is not allowed');
    const real = await realpath(current).catch((err: NodeJS.ErrnoException) => {
      if (err.code === 'ENOENT') throw HttpError.forbidden('Broken symbolic link');
      throw err;
    });
    if (!sameOrWithin(real, root)) throw HttpError.forbidden('Path escapes the workspace');
    if (gitDir && sameOrWithin(real, gitDir)) throw HttpError.forbidden('The .git directory is managed by the platform');
  }
  return target;
}

export interface TreeEntry {
  path: string;
  type: 'file' | 'dir';
  skipped?: boolean;
}

export async function listTree(repoRoot: string): Promise<{ entries: TreeEntry[]; truncated: boolean }> {
  const entries: TreeEntry[] = [];
  let truncated = false;
  /** Entries per folder; put in display order (a folder, then what is in it) afterwards. */
  const folders = new Map<string, TreeEntry[]>();
  let count = 0;
  await walkInside(await realpath(repoRoot), (prefix, items) => {
    const listed: TreeEntry[] = [];
    const into: string[] = [];
    items.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name));
    for (const item of items) {
      if (count >= MAX_TREE_ENTRIES) {
        truncated = true;
        break;
      }
      // .git is a directory in plain clones and a "gitdir:" file in platform workspaces.
      if (item.name === '.git' || item.kind === 'other') continue;
      const rel = prefix ? `${prefix}/${item.name}` : item.name;
      count++;
      if (item.kind !== 'dir') {
        listed.push({ path: rel, type: 'file' });
        continue;
      }
      const skipped = SKIP_DIRS.has(item.name);
      listed.push({ path: rel, type: 'dir', ...(skipped ? { skipped } : {}) });
      if (!skipped) into.push(item.name);
    }
    folders.set(prefix, listed);
    return truncated ? [] : into;
  });
  const append = (prefix: string) => {
    for (const e of folders.get(prefix) ?? []) {
      entries.push(e);
      if (e.type === 'dir') append(e.path);
    }
  };
  append('');
  return { entries, truncated };
}

/** The path's parts below the root; refuses the root itself and anything under .git. */
function segmentsOf(root: string, file: string): string[] {
  const segments = path.relative(root, file).split(path.sep).filter(Boolean);
  if (!segments.length) throw HttpError.badRequest('Invalid path');
  if (segments[0]!.toLowerCase() === '.git') throw HttpError.forbidden('The .git directory is managed by the platform');
  return segments;
}

export async function readRepoFile(repoRoot: string, rel: string): Promise<{ content: string; binary: boolean; size: number }> {
  const file = await resolveInRepo(repoRoot, rel, { mustExist: true });
  // Links that stay inside the checkout may be read: follow them now, then read without links.
  const root = await realpath(repoRoot);
  const real = await realpath(file).catch(() => file);
  if (real === root || !sameOrWithin(real, root)) throw HttpError.badRequest('Not a file');
  const { data, size } = await readInside(root, segmentsOf(root, real), MAX_READ_BYTES);
  if (!data) return { content: '', binary: true, size };
  const binary = data.subarray(0, 8000).includes(0);
  return { content: binary ? '' : data.toString('utf8'), binary, size };
}

export async function writeRepoFile(repoRoot: string, rel: string, content: string): Promise<void> {
  const file = await resolveInRepo(repoRoot, rel, { forWrite: true });
  const root = await realpath(repoRoot);
  await writeInside(root, segmentsOf(root, file), content);
}

export async function deleteRepoPath(repoRoot: string, rel: string): Promise<void> {
  const file = await resolveInRepo(repoRoot, rel, { mustExist: true, forWrite: true });
  const root = await realpath(repoRoot);
  await removeInside(root, segmentsOf(root, file));
}

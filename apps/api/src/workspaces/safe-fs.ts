import { constants, type BigIntStats } from 'node:fs';
import { mkdir, open, readdir, realpath, rm, rmdir, stat, unlink, type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import { HttpError } from '../http/errors.js';

/**
 * File operations inside a checkout that a container is changing at the same time.
 *
 * Checking a path and then using it leaves a gap in which code in the container can replace a
 * folder with a link to somewhere else on the host. So the path is not used twice:
 *
 * - Linux (servers): walk down from the root one folder at a time, each opened relative to the
 *   already open parent and never through a link. `/proc/self/fd/<n>/<name>` is Node's way to
 *   say "name inside this open folder"; the folder stays the same one whatever happens to its path.
 * - Windows and macOS (Docker Desktop, development): there is no such path, so the opened file is
 *   compared afterwards with what the checked path points at, before anything is read or
 *   changed. Creating and deleting keep a small gap there; run servers on Linux.
 *
 * `root` must be a real path, and `segments` must already be validated (files.ts does both).
 */

const { O_RDONLY, O_WRONLY, O_CREAT } = constants;
// Not defined on Windows.
const O_NOFOLLOW = constants.O_NOFOLLOW ?? 0;
const O_DIRECTORY = constants.O_DIRECTORY ?? 0;
/** So that opening a named pipe returns at once instead of waiting for the other end. */
const O_NONBLOCK = constants.O_NONBLOCK ?? 0;

const BY_HANDLE = process.platform === 'linux';
/** Every level keeps a folder open, so a checkout cannot be allowed to nest without limit. */
const MAX_DEPTH = 200;

const inside = (dir: FileHandle, name = '') => `/proc/self/fd/${dir.fd}${name ? `/${name}` : ''}`;
const codeOf = (err: unknown) => (err as NodeJS.ErrnoException).code;

function changed(err: unknown): never {
  if (codeOf(err) === 'ELOOP' || codeOf(err) === 'ENOTDIR') throw HttpError.forbidden('Path escapes the workspace');
  if (codeOf(err) === 'ENOENT') throw HttpError.notFound('File not found');
  if (codeOf(err) === 'EISDIR' || codeOf(err) === 'ENXIO') throw HttpError.badRequest('Not a file');
  throw err;
}

const openDir = (p: string) => open(p, O_RDONLY | O_DIRECTORY | O_NOFOLLOW);

/** Runs `fn` with the folder that contains the last segment open. Linux only. */
async function withParent<T>(root: string, segments: string[], create: boolean, fn: (dir: FileHandle, name: string) => Promise<T>): Promise<T> {
  if (segments.length > MAX_DEPTH) throw HttpError.badRequest('The path has too many folders');
  let dir = await openDir(root).catch(changed);
  try {
    for (const segment of segments.slice(0, -1)) {
      let next: FileHandle;
      try {
        next = await openDir(inside(dir, segment));
      } catch (err) {
        if (!create || codeOf(err) !== 'ENOENT') changed(err);
        await mkdir(inside(dir, segment)).catch((e: unknown) => (codeOf(e) === 'EEXIST' ? undefined : changed(e)));
        next = await openDir(inside(dir, segment)).catch(changed);
      }
      await dir.close();
      dir = next;
    }
    return await fn(dir, segments.at(-1)!);
  } finally {
    await dir.close();
  }
}

/** Elsewhere: the file that was opened must be the one the checked path names, inside the root. */
async function assertOpenedInside(handle: FileHandle, root: string, target: string): Promise<void> {
  const fold = (p: string) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const real = await realpath(target).catch(changed);
  const opened = await handle.stat({ bigint: true });
  const named: BigIntStats = await stat(real, { bigint: true }).catch(changed);
  if (!fold(real).startsWith(fold(root + path.sep)) || opened.ino !== named.ino || opened.dev !== named.dev) {
    throw HttpError.forbidden('Path escapes the workspace');
  }
}

/** Reads a file; `null` content when it is larger than `maxBytes`. */
export async function readInside(root: string, segments: string[], maxBytes: number): Promise<{ data: Buffer | null; size: number }> {
  const read = async (handle: FileHandle) => {
    const info = await handle.stat();
    if (!info.isFile()) throw HttpError.badRequest('Not a file');
    if (info.size > maxBytes) return { data: null, size: info.size };
    // Bounded: the file may still be growing.
    const buf = Buffer.alloc(maxBytes + 1);
    let length = 0;
    for (;;) {
      const { bytesRead } = await handle.read(buf, length, buf.length - length, length);
      length += bytesRead;
      if (!bytesRead || length === buf.length) break;
    }
    return length > maxBytes ? { data: null, size: length } : { data: Buffer.from(buf.subarray(0, length)), size: length };
  };
  const flags = O_RDONLY | O_NOFOLLOW | O_NONBLOCK;
  const using = async (handle: FileHandle, check?: () => Promise<void>) => {
    try {
      await check?.();
      return await read(handle);
    } finally {
      await handle.close();
    }
  };
  if (BY_HANDLE) return withParent(root, segments, false, async (dir, name) => using(await open(inside(dir, name), flags).catch(changed)));
  const target = path.join(root, ...segments);
  const handle = await open(target, flags).catch(changed);
  return using(handle, () => assertOpenedInside(handle, root, target));
}

/** Creates or replaces a file, creating missing folders. */
export async function writeInside(root: string, segments: string[], content: string): Promise<void> {
  // Opened without truncating, so nothing is lost if the checks below refuse.
  const flags = O_WRONLY | O_CREAT | O_NOFOLLOW | O_NONBLOCK;
  const write = async (handle: FileHandle, check?: () => Promise<void>) => {
    try {
      await check?.();
      if (!(await handle.stat()).isFile()) throw HttpError.badRequest('Not a file');
      await handle.truncate(0);
      await handle.writeFile(content, 'utf8');
    } finally {
      await handle.close();
    }
  };
  if (BY_HANDLE) return withParent(root, segments, true, async (dir, name) => write(await open(inside(dir, name), flags, 0o666).catch(changed)));
  const target = path.join(root, ...segments);
  await mkdir(path.dirname(target), { recursive: true });
  const handle = await open(target, flags, 0o666).catch(changed);
  return write(handle, () => assertOpenedInside(handle, root, target));
}

async function removeAt(dir: FileHandle, name: string, depth: number): Promise<void> {
  if (depth > MAX_DEPTH) throw HttpError.badRequest('The folder is nested too deeply');
  try {
    await unlink(inside(dir, name)); // removes a link itself, never what it points at
    return;
  } catch (err) {
    if (codeOf(err) === 'ENOENT') return;
    if (codeOf(err) !== 'EISDIR' && codeOf(err) !== 'EPERM') throw err;
  }
  const sub = await openDir(inside(dir, name)).catch(changed);
  try {
    for (const entry of await readdir(inside(sub))) await removeAt(sub, entry, depth + 1);
  } finally {
    await sub.close();
  }
  await rmdir(inside(dir, name));
}

/** Deletes a file or a folder with everything in it. */
export async function removeInside(root: string, segments: string[]): Promise<void> {
  if (BY_HANDLE) return withParent(root, segments, false, (dir, name) => removeAt(dir, name, segments.length));
  await rm(path.join(root, ...segments), { recursive: true, force: true });
}

export interface DirEntry {
  name: string;
  kind: 'dir' | 'file' | 'link' | 'other';
}

/**
 * Visits the folders of a tree from the top. `visit` receives a folder's entries and returns the
 * names of the subfolders to go into.
 */
export async function walkInside(root: string, visit: (prefix: string, entries: DirEntry[]) => string[]): Promise<void> {
  const list = async (p: string): Promise<DirEntry[]> =>
    (await readdir(p, { withFileTypes: true })).map((e) => ({
      name: e.name,
      kind: e.isSymbolicLink() ? 'link' : e.isDirectory() ? 'dir' : e.isFile() ? 'file' : 'other',
    }));
  const go = async (at: string, handle: FileHandle | undefined, prefix: string, depth: number): Promise<void> => {
    const wanted = visit(prefix, await list(handle ? inside(handle) : at));
    if (depth >= MAX_DEPTH) return;
    for (const name of wanted) {
      const rel = prefix ? `${prefix}/${name}` : name;
      if (!handle) {
        await go(path.join(at, name), undefined, rel, depth + 1);
        continue;
      }
      // Gone or replaced by a link since it was listed: leave it out.
      const sub = await openDir(inside(handle, name)).catch(() => undefined);
      if (!sub) continue;
      try {
        await go('', sub, rel, depth + 1);
      } finally {
        await sub.close();
      }
    }
  };
  if (!BY_HANDLE) return go(root, undefined, '', 0);
  const top = await openDir(root);
  try {
    await go('', top, '', 0);
  } finally {
    await top.close();
  }
}

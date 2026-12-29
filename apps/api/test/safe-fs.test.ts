import { mkdir, mkdtemp, readdir, readFile, realpath, rename, rm, stat, symlink, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteRepoPath, listTree, readRepoFile, resolveInRepo } from '../src/workspaces/files.js';
import { readInside, removeInside, writeInside } from '../src/workspaces/safe-fs.js';

/**
 * The container can change the checkout while the server uses it. safe-fs.ts must stay inside the
 * root even when a folder turns into a link after the path was checked, so it is tested here
 * without the check in front of it.
 */
describe('file operations stay inside the checkout', () => {
  let tmp: string;
  let root: string;
  let outside: string;

  beforeEach(async () => {
    tmp = await realpath(await mkdtemp(path.join(os.tmpdir(), 'ep-safefs-')));
    root = path.join(tmp, 'repo');
    outside = path.join(tmp, 'outside');
    await mkdir(path.join(root, 'src'), { recursive: true });
    await mkdir(outside);
    await writeFile(path.join(root, 'src', 'a.txt'), 'inside');
    await writeFile(path.join(outside, 'a.txt'), 'outside');
    await symlink(outside, path.join(root, 'link'), 'junction');
  });
  afterEach(() => rm(tmp, { recursive: true, force: true, maxRetries: 3 }));

  it('reads, writes, creates folders and deletes normally', async () => {
    expect((await readInside(root, ['src', 'a.txt'], 100)).data?.toString()).toBe('inside');
    await writeInside(root, ['src', 'a.txt'], 'new');
    await writeInside(root, ['deep', 'er', 'b.txt'], 'b');
    expect(await readFile(path.join(root, 'src', 'a.txt'), 'utf8')).toBe('new');
    expect(await readFile(path.join(root, 'deep', 'er', 'b.txt'), 'utf8')).toBe('b');
    await removeInside(root, ['deep']);
    await expect(stat(path.join(root, 'deep'))).rejects.toThrow();
  });

  it('reports files over the limit without reading them, and refuses folders', async () => {
    expect(await readInside(root, ['src', 'a.txt'], 3)).toEqual({ data: null, size: 6 });
    await expect(readInside(root, ['src'], 100)).rejects.toThrow();
  });

  it('does not follow a folder that is a link', async () => {
    await expect(readInside(root, ['link', 'a.txt'], 100)).rejects.toThrow(/escapes/);
    await expect(writeInside(root, ['link', 'a.txt'], 'changed')).rejects.toThrow(/escapes/);
    expect(await readFile(path.join(outside, 'a.txt'), 'utf8')).toBe('outside');
  });

  it('deleting a folder removes links in it, not what they point at', async () => {
    await symlink(outside, path.join(root, 'src', 'inner'), 'junction');
    await deleteRepoPath(root, 'src');
    expect(await readFile(path.join(outside, 'a.txt'), 'utf8')).toBe('outside');
  });

  it('lists the tree in display order without entering links', async () => {
    await writeFile(path.join(root, 'z.txt'), '');
    await mkdir(path.join(root, 'src', 'sub'));
    await writeFile(path.join(root, 'src', 'sub', 'c.txt'), '');
    const { entries } = await listTree(root);
    expect(entries.map((e) => e.path)).toEqual(['src', 'src/sub', 'src/sub/c.txt', 'src/a.txt', 'link', 'z.txt']);
  });

  it('still reads through a link that stays inside the checkout', async () => {
    await symlink(path.join(root, 'src'), path.join(root, 'alias'), 'junction');
    expect((await readRepoFile(root, 'alias/a.txt')).content).toBe('inside');
  });

  it('refuses a path that was fine when checked, once a folder on it became a link', async () => {
    const checked = await resolveInRepo(root, 'src/a.txt', { mustExist: true });
    await rename(path.join(root, 'src'), path.join(root, 'parked'));
    await symlink(outside, path.join(root, 'src'), 'junction');
    // Using the checked path again would leave the checkout. This is why safe-fs.ts exists.
    expect(await readFile(checked, 'utf8')).toBe('outside');

    await expect(readInside(root, ['src', 'a.txt'], 100)).rejects.toThrow(/escapes/);
    await expect(writeInside(root, ['src', 'a.txt'], 'changed')).rejects.toThrow(/escapes/);
    expect(await readFile(path.join(outside, 'a.txt'), 'utf8')).toBe('outside');
  });

  // Elsewhere a small gap remains for creating and deleting (see safe-fs.ts); servers run on Linux.
  it.runIf(process.platform === 'linux')('neither creates nor deletes through a folder that became a link', async () => {
    await rename(path.join(root, 'src'), path.join(root, 'parked'));
    await symlink(outside, path.join(root, 'src'));
    await expect(writeInside(root, ['src', 'new.txt'], 'x')).rejects.toThrow(/escapes/);
    await expect(writeInside(root, ['src', 'new', 'x.txt'], 'x')).rejects.toThrow(/escapes/);
    await expect(removeInside(root, ['src', 'a.txt'])).rejects.toThrow(/escapes/);
    expect(await readdir(outside)).toEqual(['a.txt']);
  });
});

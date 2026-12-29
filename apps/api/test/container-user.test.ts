import { randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { hostContainerUser } from '../src/workspaces/container-user.js';
import { DockerRuntime, type ContainerUser, type DockerCli, type WorkspaceDirs } from '../src/workspaces/runtime.js';

/**
 * On Linux a bind mount keeps the host's file owner, so a container can only write to a
 * checkout when it runs as the user that created it. Docker Desktop (Windows, macOS) maps
 * owners itself. Uses a fake docker CLI: no daemon needed. The real thing is covered by
 * docker.test.ts, which CI runs as uid 1001.
 */
describe('which user workspace containers run as', () => {
  it('follows the server user on Linux', () => {
    expect(hostContainerUser('linux', 998, 996)).toEqual({ uid: 998, gid: 996 });
    expect(hostContainerUser('linux', 1000, 1000)).toEqual({ uid: 1000, gid: 1000 });
  });

  it('uses the image user where Docker Desktop maps ownership', () => {
    expect(hostContainerUser('win32', undefined, undefined)).toEqual({ uid: 1000, gid: 1000 });
    expect(hostContainerUser('darwin', 501, 20)).toEqual({ uid: 1000, gid: 1000 });
  });

  it('never runs a container as root', () => {
    expect(() => hostContainerUser('linux', 0, 0)).toThrow(/root/);
  });

  it('does not give the container the root group', () => {
    expect(hostContainerUser('linux', 998, 0)).toEqual({ uid: 998, gid: 998 });
  });
});

describe('DockerRuntime runs the container as that user', () => {
  let tmp: string;
  let dirs: WorkspaceDirs;
  let runs: string[][];

  beforeEach(async () => {
    tmp = await mkdtemp(path.join(os.tmpdir(), 'ep-user-'));
    dirs = { id: randomUUID(), root: tmp, repo: path.join(tmp, 'repo'), gitDir: path.join(tmp, 'git'), home: path.join(tmp, 'home') };
    await mkdir(dirs.repo);
    await mkdir(dirs.gitDir);
    runs = [];
  });
  afterEach(() => rm(tmp, { recursive: true, force: true, maxRetries: 3 }));

  const docker: DockerCli = async (args) => {
    if (args[0] === 'run') runs.push(args);
    if (args[0] === 'container' && args[1] === 'inspect') throw new Error('No such container');
    return '';
  };
  const ensure = async (user: ContainerUser) => {
    await new DockerRuntime({ image: 'img', claudeCodeVersion: '0', cpus: '1', memory: '1g', pidsLimit: 64, user }, docker).ensure(dirs);
    return runs.find((a) => a.includes(DockerRuntime.containerName(dirs.id)))!;
  };
  const valueOf = (args: string[], flag: string) => args[args.indexOf(flag) + 1];

  it('passes the user and gives it a name inside the container', async () => {
    const args = await ensure({ uid: 998, gid: 996 });
    expect(valueOf(args, '--user')).toBe('998:996');
    // Tools such as Node's os.userInfo() fail for a uid without a passwd entry.
    expect(args.filter((a) => a.startsWith('type=bind') && a.endsWith('dst=/etc/passwd,readonly'))).toHaveLength(1);
    expect(args.filter((a) => a.startsWith('type=bind') && a.endsWith('dst=/etc/group,readonly'))).toHaveLength(1);
    expect(await readFile(path.join(tmp, 'passwd'), 'utf8')).toContain('agent:x:998:996::/home/agent:/bin/bash');
    expect(await readFile(path.join(tmp, 'group'), 'utf8')).toContain('agent:x:996:');
  });

  it('leaves the image as it is for its own user', async () => {
    const args = await ensure({ uid: 1000, gid: 1000 });
    expect(valueOf(args, '--user')).toBe('1000:1000');
    expect(args.some((a) => a.includes('/etc/passwd'))).toBe(false);
  });

  it('rebuilds a container that was created for another user', async () => {
    const label = (args: string[]) => args.find((a) => a.startsWith('crewharbor.policy='));
    const first = label(await ensure({ uid: 1000, gid: 1000 }));
    runs = [];
    expect(label(await ensure({ uid: 998, gid: 996 }))).not.toBe(first);
  });
});

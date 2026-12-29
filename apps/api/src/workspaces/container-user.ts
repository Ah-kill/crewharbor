import { writeFile } from 'node:fs/promises';
import path from 'node:path';

/** The unprivileged user a workspace container runs as. */
export interface ContainerUser {
  uid: number;
  gid: number;
}

/** The user built into the workspace image (`node`, see apps/runtime/Dockerfile). */
export const IMAGE_USER: ContainerUser = { uid: 1000, gid: 1000 };

/**
 * Linux bind mounts keep the host's file owner, so the container has to run as the user that
 * owns the checkouts: the one this server runs as. Docker Desktop on Windows and macOS maps
 * ownership itself, so the image's own user works there.
 */
export function hostContainerUser(
  platform: NodeJS.Platform = process.platform,
  uid = process.getuid?.(),
  gid = process.getgid?.(),
): ContainerUser {
  if (platform !== 'linux' || uid === undefined || gid === undefined) return IMAGE_USER;
  if (uid === 0) {
    throw new Error('The platform is running as root, and workspace containers never run as root. Start it as a normal user in the docker group.');
  }
  return { uid, gid: gid === 0 ? uid : gid };
}

export const isImageUser = (u: ContainerUser) => u.uid === IMAGE_USER.uid && u.gid === IMAGE_USER.gid;

export const userFlag = (u: ContainerUser) => `${u.uid}:${u.gid}`;

/**
 * The image only knows its own user. Any other uid gets a name through these two read-only
 * files, because several tools (Node's os.userInfo(), git, ssh) fail without one.
 */
export async function identityMounts(root: string, user: ContainerUser): Promise<string[]> {
  if (isImageUser(user)) return [];
  const passwd = path.join(root, 'passwd');
  const group = path.join(root, 'group');
  await writeFile(passwd, `root:x:0:0:root:/root:/usr/sbin/nologin\nagent:x:${user.uid}:${user.gid}::/home/agent:/bin/bash\nnobody:x:65534:65534:nobody:/nonexistent:/usr/sbin/nologin\n`);
  await writeFile(group, `root:x:0:\nagent:x:${user.gid}:\nnogroup:x:65534:\n`);
  return ['--mount', `type=bind,src=${passwd},dst=/etc/passwd,readonly`, '--mount', `type=bind,src=${group},dst=/etc/group,readonly`];
}

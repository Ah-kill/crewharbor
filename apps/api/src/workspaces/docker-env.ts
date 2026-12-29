/**
 * Environment for the docker client process, which runs on the HOST.
 *
 * Variables for a workspace travel to the container as `docker exec -e NAME` with the value in
 * the client's own environment, so values never appear on a command line. That means a
 * project's variables are briefly the environment of a host process. Two rules follow:
 * - the client starts from a short list of what it needs, never from the server's environment;
 * - names that change how a host process itself starts or runs are never passed at all.
 */

/** What the docker client needs to find its own configuration and the engine. */
const CLIENT_ENV = new Set([
  'PATH', 'HOME', 'USER', 'LANG', 'TMPDIR', 'XDG_RUNTIME_DIR', 'XDG_CONFIG_HOME',
  'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG', 'DOCKER_CERT_PATH', 'DOCKER_TLS', 'DOCKER_TLS_VERIFY', 'DOCKER_API_VERSION',
  // Windows
  'PATHEXT', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'USERNAME', 'APPDATA', 'LOCALAPPDATA',
  'PROGRAMDATA', 'PROGRAMFILES', 'PROGRAMFILES(X86)', 'PROGRAMW6432', 'COMMONPROGRAMFILES',
]);

/** Read by the dynamic loader, the C library or the Go runtime of the docker client itself. */
const HOST_PROCESS_PREFIXES = ['LD_', 'DYLD_', 'GLIBC_', 'MALLOC_', 'GCONV_', 'DOCKER_'];
const HOST_PROCESS_NAMES = new Set(['GODEBUG', 'GOTRACEBACK', 'GOCOVERDIR', 'GOGC', 'GOMEMLIMIT', 'GOMAXPROCS', 'LOCPATH', 'NLSPATH', 'HOSTALIASES', 'RES_OPTIONS', 'LOCALDOMAIN', 'SSL_CERT_FILE', 'SSL_CERT_DIR']);

/** True for names that would affect the docker client on the host, not only the workspace. */
export function affectsHostProcess(name: string): boolean {
  const n = name.toUpperCase();
  return HOST_PROCESS_NAMES.has(n) || HOST_PROCESS_PREFIXES.some((p) => n.startsWith(p));
}

/**
 * The docker client's environment plus the workspace variables to hand over. Returns the names
 * that may be passed with `-e`; anything that would affect the client itself is dropped, also
 * for rows saved before the name became reserved.
 */
export function dockerClientEnv(vars: Record<string, string> = {}): { env: NodeJS.ProcessEnv; names: string[] } {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) if (CLIENT_ENV.has(k.toUpperCase())) env[k] = v;
  const names: string[] = [];
  for (const [k, v] of Object.entries(vars)) {
    if (affectsHostProcess(k) || CLIENT_ENV.has(k.toUpperCase())) continue;
    env[k] = v;
    names.push(k);
  }
  return { env, names };
}

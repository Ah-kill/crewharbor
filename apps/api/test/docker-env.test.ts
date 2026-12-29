import { afterEach, describe, expect, it } from 'vitest';
import { validateName } from '../src/variables/variables.js';
import { affectsHostProcess, dockerClientEnv } from '../src/workspaces/docker-env.js';

/** The docker client runs on the host, so what reaches its environment matters (see docker-env.ts). */
describe('environment of the docker client on the host', () => {
  const added: string[] = [];
  const serverHas = (name: string, value: string) => {
    process.env[name] = value;
    added.push(name);
  };
  afterEach(() => {
    for (const n of added.splice(0)) delete process.env[n];
  });

  it('refuses variable names that would affect the docker client itself', () => {
    for (const name of ['LD_PRELOAD', 'LD_LIBRARY_PATH', 'LD_AUDIT', 'DYLD_INSERT_LIBRARIES', 'GLIBC_TUNABLES', 'GODEBUG', 'DOCKER_HOST', 'SSL_CERT_FILE']) {
      expect(affectsHostProcess(name), name).toBe(true);
      expect(() => validateName(name), name).toThrow(/reserved/);
    }
    for (const name of ['PAYMENT_API_KEY', 'GOOGLE_CLIENT_ID', 'OLD_VALUE', 'OTEL_SERVICE_NAME', 'LDAP_URL']) {
      expect(affectsHostProcess(name), name).toBe(false);
      expect(validateName(name)).toBe(name);
    }
  });

  it('drops such names at start too, for rows saved before they were reserved', () => {
    const { env, names } = dockerClientEnv({ LD_AUDIT: '/ws/repo/x.so', PATH: '/ws/repo', PAYMENT_API_KEY: 'k' });
    expect(names).toEqual(['PAYMENT_API_KEY']);
    expect(env.LD_AUDIT).toBeUndefined();
    expect(env.PATH ?? env.Path).not.toBe('/ws/repo');
    expect(env.PAYMENT_API_KEY).toBe('k');
  });

  it("does not hand the server's own environment to the client", () => {
    serverHas('VAULT_KEY', 'v');
    serverHas('DATABASE_URL', 'postgres://x');
    serverHas('SOME_FUTURE_SECRET', 's');
    const { env } = dockerClientEnv();
    expect(env).not.toHaveProperty('VAULT_KEY');
    expect(env).not.toHaveProperty('DATABASE_URL');
    expect(env).not.toHaveProperty('SOME_FUTURE_SECRET');
    expect(env.PATH ?? env.Path).toBeTruthy();
  });
});

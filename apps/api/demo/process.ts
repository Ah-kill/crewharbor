import { execFile } from 'node:child_process';
import { access } from 'node:fs/promises';
import path from 'node:path';

/**
 * Runs the handful of programs the demo needs. Every call is a program plus a fixed argument
 * list; nothing a visitor types ever becomes part of a command.
 */

export interface CommandResult {
  exitCode: number;
  /** What it printed, with the workspace's own folder removed from paths. */
  output: string;
}

export interface CommandOptions {
  cwd: string;
  /** The run's environment, as the platform hands it to an agent. */
  env: Record<string, string>;
  signal: AbortSignal;
}

const TIMEOUT_MS = 60_000;

/** The run's environment without agent credentials, and with the Node that runs the demo first on the PATH. */
function childEnv(base: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  let searchPath = '';
  for (const [name, value] of Object.entries(base)) {
    if (/^path$/i.test(name)) searchPath ||= value;
    else if (!/^(ANTHROPIC_|CLAUDE_)/.test(name)) env[name] = value;
  }
  return {
    ...env,
    PATH: [path.dirname(process.execPath), searchPath].filter(Boolean).join(path.delimiter),
    NO_COLOR: '1',
    // npm: no network calls from the demo.
    npm_config_update_notifier: 'false',
    npm_config_audit: 'false',
    npm_config_fund: 'false',
  };
}

/** Absolute paths into the temp folder say nothing to the reader: make them relative to the project. */
function tidy(output: string, cwd: string): string {
  const posix = cwd.split(path.sep).join('/');
  return [`file:///${posix.replace(/^\//, '')}/`, `${posix}/`, cwd + path.sep]
    .reduce((text, prefix) => text.split(prefix).join(''), output.replace(/\r\n/g, '\n'))
    // Whole empty lines only: the first line of a table keeps its indentation.
    .replace(/^(?:[ \t]*\n)+|\s+$/g, '');
}

function run(file: string, args: string[], { cwd, env, signal }: CommandOptions): Promise<CommandResult> {
  return new Promise((resolve, reject) => {
    execFile(
      file, args,
      { cwd, env: childEnv(env), signal, timeout: TIMEOUT_MS, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout, stderr) => {
        const code = (err as { code?: unknown } | null)?.code;
        if (err && typeof code !== 'number') reject(err); // aborted, timed out or could not start
        else resolve({ exitCode: err ? (code as number) : 0, output: tidy(`${stdout}${stderr}`, cwd) });
      },
    );
  });
}

export const runNode = (args: string[], opts: CommandOptions) => run(process.execPath, args, opts);
/** Without the machine's own git settings, which could add warnings about line endings to the output. */
export const runGitRead = (args: string[], opts: CommandOptions) =>
  run('git', args, { ...opts, env: { ...opts.env, GIT_CONFIG_NOSYSTEM: '1' } });

/** npm's own entry point, so a package script can be started without a shell on every system. */
async function npmCli(): Promise<string | undefined> {
  const nodeDir = path.dirname(process.execPath);
  const candidates = [
    process.env.npm_execpath,
    path.join(nodeDir, 'node_modules', 'npm', 'bin', 'npm-cli.js'),
    path.join(nodeDir, '..', 'lib', 'node_modules', 'npm', 'bin', 'npm-cli.js'),
  ];
  for (const file of candidates) {
    if (file && path.basename(file) === 'npm-cli.js' && (await access(file).then(() => true, () => false))) return file;
  }
  return undefined;
}

/** `npm run <script>`; without npm at hand, the file the script starts. */
export async function runPackageScript(script: string, file: string, opts: CommandOptions): Promise<CommandResult> {
  const npm = await npmCli();
  return runNode(npm ? [npm, 'run', script] : [file], opts);
}

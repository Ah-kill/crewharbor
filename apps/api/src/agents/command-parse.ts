/**
 * A small, conservative reader for shell command lines, used by the tool policy to see
 * which programs a Bash command would run. It is not a full shell parser: anything it
 * cannot follow is flagged (`dynamic`) so the policy can ask instead of guessing.
 *
 * It understands quoting and escapes, `;` `&&` `||` `|` `&` and newlines, subshells,
 * `$( )`, backticks and `<( )` (whose contents are read as commands too), redirections,
 * environment prefixes (`FOO=1 cmd`), wrappers (`env`, `nohup`, `timeout`, `xargs`, `npx`,
 * `bundle exec`, `python -m`, ...) and `bash -c '...'` / `eval '...'` (read recursively).
 */

export interface ParsedCommand {
  /** argv with argv[0] reduced to a lower-case program name (`/usr/bin/psql` -> `psql`). */
  argv: string[];
  /** The command line set variables in front of the program (`PAGER=x git log`). */
  envPrefix: boolean;
  /** The program name or a wrapper argument is computed at run time (`$x`, `$(...)`). */
  dynamic: boolean;
  /**
   * The program can receive other arguments than the ones in `argv`, options included: the shell
   * still expands one (`$x`, `{-o,a}`, a glob that could match a file named `-o`), or xargs adds some.
   */
  unknownArgs: boolean;
  /** An argument is a glob, so there can be more of them than in `argv`. */
  globArgs: boolean;
  /**
   * What runs may not be the well-known program of that name: it is started from a path outside the
   * system folders (`./ls`), or by something that picks or changes the program (`npx ls`, `env ls`).
   */
  indirect: boolean;
}

export interface CommandAnalysis {
  commands: ParsedCommand[];
  /** Output redirected to a file (anything except /dev/null or another descriptor). */
  writes: boolean;
  /** Uses `$( )`, backticks or process substitution anywhere. */
  substitution: boolean;
  /** Something could not be followed (eval of a variable, nesting too deep, unbalanced quotes). */
  dynamic: boolean;
  /** Uses a here-document. */
  heredoc: boolean;
  /** Sets a variable for the commands after it (`PATH=.; ls`). */
  assigns: boolean;
}

interface Word {
  text: string;
  /** Contains an unquoted or double-quoted expansion ($VAR, ${..}, $(..), `..`). */
  dynamic: boolean;
  /** Can become other words: an unquoted `$x` or brace list, or a glob that could match a name starting with `-`. */
  expands?: boolean;
  /** Has an unquoted `*`, `?` or `[`. */
  glob?: boolean;
}

interface RawSegment {
  words: Word[];
}

interface Scan {
  segments: RawSegment[];
  inner: string[];
  writes: boolean;
  substitution: boolean;
  heredoc: boolean;
  broken: boolean;
}

const MAX_DEPTH = 6;

/**
 * A backslash and a newline, which the shell removes before it reads on: `$\<newline>(x)` is `$(x)`.
 * Right after a `$` this has no honest use, so there the reader gives up instead of following it.
 */
const continues = (s: string, at: number) => s[at] === '\\' && s[at + 1] === '\n';

/** Index of the quote that ends a `$'..'` string whose text starts at `start`; -1 if there is none. */
function ansiEnd(s: string, start: number): number {
  for (let i = start; i < s.length; i++) {
    if (s[i] === '\\') i++;
    else if (s[i] === "'") return i;
  }
  return -1;
}

/** Finds the end of a `$(`-style group starting after the opening paren; returns the index of `)`. */
function matchParen(s: string, start: number): number {
  let depth = 1;
  let quote: '"' | "'" | null = null;
  for (let i = start; i < s.length; i++) {
    const c = s[i];
    if (quote === "'") {
      if (c === "'") quote = null;
      continue;
    }
    if (c === '\\') {
      i++;
      continue;
    }
    if (quote === '"') {
      if (c === '"') quote = null;
      else if (c === '$' && s[i + 1] === '(') {
        const end = matchParen(s, i + 2);
        if (end < 0) return -1;
        i = end;
      } else if (c === '$' && continues(s, i + 1)) return -1;
      continue;
    }
    if (c === '$' && continues(s, i + 1)) return -1;
    if (c === '$' && s[i + 1] === '$') {
      i++;
      continue;
    }
    if (c === '$' && s[i + 1] === "'") {
      const end = ansiEnd(s, i + 2);
      if (end < 0) return -1;
      i = end;
      continue;
    }
    if (c === '"' || c === "'") quote = c;
    else if (c === '(') depth++;
    else if (c === ')' && --depth === 0) return i;
  }
  return -1;
}

function scan(input: string, ps: boolean): Scan {
  // PowerShell escapes with a backtick and treats backslashes as path separators.
  const esc = ps ? '`' : '\\';
  const out: Scan = { segments: [], inner: [], writes: false, substitution: false, heredoc: false, broken: false };
  let words: Word[] = [];
  let cur = '';
  let curDynamic = false;
  let curExpands = false;
  let curGlob = false;
  let curBrace = false;
  /** Written with a quote or an escape. */
  let curQuoted = false;
  let inWord = false;
  /** `copy` is `>&`: the word after it can be another descriptor, which is not a file. */
  let pendingRedirect: 'out' | 'copy' | 'in' | 'herestring' | null = null;

  const endWord = () => {
    if (!inWord) return;
    const w = { text: cur, dynamic: curDynamic, expands: curExpands, glob: curGlob };
    if (pendingRedirect) {
      if (pendingRedirect === 'out' && w.text !== '/dev/null') out.writes = true;
      if (pendingRedirect === 'copy' && !/^(\d+-?|-|\/dev\/null)$/.test(w.text)) out.writes = true;
      pendingRedirect = null;
    } else {
      words.push(w);
    }
    cur = '';
    curDynamic = curExpands = curGlob = curBrace = curQuoted = false;
    inWord = false;
  };
  const endSegment = () => {
    endWord();
    if (words.length) out.segments.push({ words });
    words = [];
  };
  const substitution = (body: string, quoted = false) => {
    if (!quoted) curExpands = true;
    out.substitution = true;
    out.inner.push(body);
    curDynamic = true;
    inWord = true;
    cur += '$(…)';
  };

  const s = input;
  for (let i = 0; i < s.length; i++) {
    const c = s[i]!;
    const next = s[i + 1];

    // Comments: # at the start of a word runs to the end of the line.
    if (c === '#' && !inWord) {
      while (i < s.length && s[i] !== '\n') i++;
      endSegment();
      continue;
    }
    if (c === esc) {
      if (next === '\n') {
        i++;
        continue;
      }
      if (next !== undefined) {
        cur += next;
        inWord = curQuoted = true;
        i++;
      }
      continue;
    }
    if (c === "'") {
      const end = s.indexOf("'", i + 1);
      if (end < 0) {
        out.broken = true;
        cur += s.slice(i + 1);
        inWord = true;
        break;
      }
      cur += s.slice(i + 1, end);
      inWord = curQuoted = true;
      i = end;
      continue;
    }
    if (c === '"') {
      inWord = curQuoted = true;
      let j = i + 1;
      for (; j < s.length && s[j] !== '"'; j++) {
        const d = s[j]!;
        if (d === esc && j + 1 < s.length) {
          const e = s[j + 1]!;
          // Inside double quotes a backslash only escapes $ ` " \ and newline.
          if (ps || '$`"\\\n'.includes(e)) {
            if (e !== '\n') cur += e;
            j++;
            continue;
          }
          cur += d;
          continue;
        }
        if (d === '$' && s[j + 1] === '(') {
          const end = matchParen(s, j + 2);
          if (end < 0) {
            out.broken = true;
            j = s.length;
            break;
          }
          substitution(s.slice(j + 2, end), true);
          j = end;
          continue;
        }
        if (!ps && d === '`') {
          const end = s.indexOf('`', j + 1);
          if (end < 0) {
            out.broken = true;
            j = s.length;
            break;
          }
          substitution(s.slice(j + 1, end), true);
          j = end;
          continue;
        }
        if (!ps && d === '$' && continues(s, j + 1)) out.broken = true;
        if (d === '$' && /[A-Za-z_{@*#?$!0-9[-]/.test(s[j + 1] ?? '')) curDynamic = true;
        cur += d;
      }
      if (j >= s.length) out.broken = true;
      i = j;
      continue;
    }
    if (c === '$' && next === '(') {
      const end = matchParen(s, i + 2);
      if (end < 0) {
        out.broken = true;
        break;
      }
      // $(( arithmetic )) is not a command, but treat it the same way: conservative.
      substitution(s.slice(i + 2, end));
      i = end;
      continue;
    }
    if (!ps && c === '`') {
      const end = s.indexOf('`', i + 1);
      if (end < 0) {
        out.broken = true;
        break;
      }
      substitution(s.slice(i + 1, end));
      i = end;
      continue;
    }
    if ((c === '<' || c === '>') && next === '(') {
      const end = matchParen(s, i + 2);
      if (end < 0) {
        out.broken = true;
        break;
      }
      endWord();
      out.substitution = true;
      out.inner.push(s.slice(i + 2, end));
      words.push({ text: '<(…)', dynamic: true });
      i = end;
      continue;
    }
    if (!ps && c === '$' && next === "'") {
      // $'..' has escapes, \' among them. The text is not decoded, so the word counts as dynamic.
      const end = ansiEnd(s, i + 2);
      if (end < 0) {
        out.broken = true;
        break;
      }
      cur += s.slice(i + 2, end);
      curDynamic = true;
      inWord = true;
      i = end;
      continue;
    }
    if (c === '$') {
      if (!ps && continues(s, i + 1)) out.broken = true;
      if (/[A-Za-z_{@*#?$!0-9["-]/.test(next ?? '')) curDynamic = curExpands = true; // $".." is an expansion too
      // `$$` is one parameter: the second `$` does not start another expansion.
      if (next === '$') i++;
      cur += c;
      inWord = true;
      continue;
    }
    if (c === '>' || c === '<') {
      // "2>" / "1>>": the digit is a descriptor, not a word. `{name}>` is one too. Whether `10>` is
      // depends on the shell (yes in bash, no in zsh), so there the reader gives up.
      if (inWord && !curQuoted && !curDynamic && /^(\d+|\{\w+\})$/.test(cur)) {
        if (!/^\d$/.test(cur)) out.broken = true;
        cur = '';
        curBrace = false;
        inWord = false;
      } else {
        endWord();
      }
      if (c === '<' && next === '<') {
        if (s[i + 2] === '<') {
          pendingRedirect = 'herestring';
          i += 2;
        } else {
          out.heredoc = true;
          pendingRedirect = 'in';
          i += 1;
          if (s[i + 1] === '-') i++;
        }
        continue;
      }
      if (c === '>') {
        if (next === '>' || next === '|') i++;
        // >&2, >&- : descriptor duplication; ">& file" writes.
        pendingRedirect = s[i + 1] === '&' ? 'copy' : 'out';
        if (s[i + 1] === '&') i++;
      } else {
        // `<> file` creates the file when it is not there.
        pendingRedirect = next === '>' ? 'out' : 'in';
        if (next === '&' || next === '>') i++;
      }
      continue;
    }
    if (c === '&' && next === '>') {
      // &> file, &>> file: stdout and stderr to a file.
      endWord();
      i++;
      if (s[i + 1] === '>') i++;
      pendingRedirect = 'out';
      continue;
    }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') {
      endSegment();
      // Skip the second character of && || |& ;; so it does not start an empty segment.
      if ((c === '&' && next === '&') || (c === '|' && (next === '|' || next === '&')) || (c === ';' && next === ';')) i++;
      continue;
    }
    if (c === ' ' || c === '\t' || c === '\r') {
      endWord();
      continue;
    }
    if (c === '*' || c === '?' || c === '[') {
      curGlob = true;
      if (cur === '' || cur.startsWith('-')) curExpands = true;
    }
    // `{a,b}` and `{1..3}` become several words; `HEAD^{commit}` stays as it is.
    if (c === '{') curBrace = true;
    if (curBrace && (c === ',' || (c === '.' && next === '.'))) curExpands = true;
    cur += c;
    inWord = true;
  }
  endSegment();
  return out;
}

/** `/usr/bin/psql`, `C:\\tools\\psql.exe`, `./node_modules/.bin/prisma` -> `psql` / `prisma`. */
export function programName(word: string): string {
  const base = word.split(/[\\/]/).pop() ?? word;
  return base.toLowerCase().replace(/\.(exe|cmd|bat|ps1)$/, '');
}

const ASSIGNMENT = /^[A-Za-z_][A-Za-z0-9_]*\+?=/;
/** Shell keywords and grouping words that may precede a command. */
const PREFIX_WORDS = new Set(['{', '}', '!', 'if', 'then', 'else', 'elif', 'fi', 'do', 'done', 'while', 'until', 'esac', 'in']);
const SHELLS = new Set(['sh', 'bash', 'zsh', 'dash', 'ksh', 'ash', 'fish', 'busybox']);

/** Options of wrapper programs that take a separate value (`timeout -s KILL 5 cmd`). */
const WRAPPER_VALUE_OPTS: Record<string, Set<string>> = {
  env: new Set(['-u', '--unset', '-C', '--chdir', '-S', '--split-string']),
  exec: new Set(['-a']),
  stdbuf: new Set(['-i', '-o', '-e']),
  ionice: new Set(['-c', '-n', '-p']),
  watch: new Set(['-n', '--interval']),
  time: new Set(['-f', '--format', '-o', '--output']),
  strace: new Set(['-o', '-e', '-p', '-s', '-u', '-E', '-a', '-O', '-S', '-P', '-I', '-b', '-X']),
  ltrace: new Set(['-o', '-e', '-p', '-s', '-u', '-a', '-A', '-D', '-F', '-l', '-n', '-w', '-x']),
  npx: new Set(['-p', '--package', '-c', '--call']),
  bunx: new Set(['-p', '--package']),
  pnpx: new Set(['-p', '--package']),
  flock: new Set(['-w', '--timeout', '-E']),
  setsid: new Set([]),
  doppler: new Set([]),
};

interface WrapperOptions {
  /** Short options without a value, which can be combined (`-0r`). */
  flags: string;
  /** Short options with a value, attached (`-n1`) or as the next word (`-n 1`). */
  values?: string;
  /** Short options whose value can only be attached (`-i{}`). */
  attached?: string;
  longFlags?: string[];
  longValues?: string[];
  /** Takes a plain number as an option (`nice -10`), which cannot be combined with others. */
  number?: boolean;
}
/**
 * Wrappers that run exactly the named program, unchanged (xargs too, but it adds arguments), with
 * every option they have. Which word is the program depends on the options, so an unknown one means
 * that the program is unknown.
 */
const TRANSPARENT: Record<string, WrapperOptions> = {
  command: { flags: 'pvV' },
  builtin: { flags: '' },
  nice: { flags: '', values: 'n', longValues: ['adjustment'], number: true },
  timeout: { flags: 'vfp', values: 'sk', longFlags: ['verbose', 'foreground', 'preserve-status'], longValues: ['signal', 'kill-after'] },
  xargs: {
    flags: '0rtpxo',
    values: 'InPdLsEa',
    attached: 'iel',
    longFlags: ['null', 'no-run-if-empty', 'verbose', 'interactive', 'exit', 'open-tty', 'show-limits', 'replace', 'eof', 'max-lines'],
    // Not --process-slot-var: it sets a variable of your choice, PATH for example.
    longValues: ['max-args', 'max-procs', 'delimiter', 'arg-file', 'max-chars'],
  },
};

/** Reads one option: how many words it takes up, its name and its value. Undefined when it is not known. */
function readOption(spec: WrapperOptions, option: string, next = ''): { length: number; name: string; value?: string } | undefined {
  if (option.startsWith('--')) {
    const [name = '', value] = option.slice(2).split(/=(.*)/s);
    if (spec.longFlags?.includes(name)) return { length: 1, name, value };
    if (spec.longValues?.includes(name)) return value === undefined ? { length: 2, name, value: next } : { length: 1, name, value };
    return undefined;
  }
  if (spec.number && /^-\d+$/.test(option)) return { length: 1, name: 'number' };
  for (let k = 1; k < option.length; k++) {
    const letter = option[k]!;
    const rest = option.slice(k + 1);
    if (spec.attached?.includes(letter)) return { length: 1, name: letter, value: rest };
    if (spec.values?.includes(letter)) return rest ? { length: 1, name: letter, value: rest } : { length: 2, name: letter, value: next };
    if (!spec.flags.includes(letter)) return undefined;
  }
  return { length: 1, name: option.slice(1) };
}

/** git's options before the subcommand that take a separate value (`git -C dir status`). */
const GIT_VALUE_OPTS = new Set(['-C', '-c', '--git-dir', '--work-tree', '--namespace', '--config-env', '--attr-source', '--super-prefix']);

/**
 * What a git command line really runs: the subcommand and its arguments, without the global
 * options in front. Undefined when the program is not git or there is no subcommand.
 * `unclear`: the shell still expands a word up to and including the subcommand (`$X`, `{.,push}`,
 * `pus?`), so git may run something else than what is written here.
 */
export function gitCommand(argv: string[]): { sub: string; args: string[]; aliases: boolean; unclear: boolean } | undefined {
  const [prog = ''] = argv;
  // git-push and friends: the same programs, called directly.
  if (prog.startsWith('git-')) return { sub: prog.slice(4), args: argv.slice(1), aliases: false, unclear: false };
  if (prog !== 'git') return undefined;
  let aliases = false;
  let i = 1;
  while (i < argv.length && argv[i]!.startsWith('-')) {
    const takesValue = GIT_VALUE_OPTS.has(argv[i]!);
    // `-c alias.x=push x` gives a subcommand another name. Also attached: -calias.x=..., --config-env=alias.x=...
    const value = takesValue ? argv[i + 1] ?? '' : argv[i]!.replace(/^(-c|--config-env=)/, '');
    if (/^alias\./i.test(value)) aliases = true;
    i += takesValue ? 2 : 1;
  }
  const sub = argv[i];
  if (sub === undefined) return undefined;
  const unclear = !/^[a-z][a-z0-9-]*$/i.test(sub) || argv.slice(1, i).some((a) => /[$`{*?[]/.test(a));
  return { sub, args: argv.slice(i + 1), aliases, unclear };
}

/**
 * Programs that do the same whatever file names xargs gives them. With any other, a word that xargs
 * reads could be the one that decides what happens (`xargs npm`, `xargs python manage.py`).
 */
const FED_WITH_FILES = new Set([
  'ls', 'cat', 'head', 'tail', 'wc', 'echo', 'printf', 'stat', 'file', 'du', 'diff', 'cmp', 'cut', 'basename', 'dirname', 'realpath', 'readlink', 'nl', 'sort',
  'uniq', 'md5sum', 'sha1sum', 'sha256sum', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'sed', 'tr', 'test', 'true', 'mkdir', 'touch', 'cp', 'mv', 'chmod', 'gzip', 'gunzip',
  'eslint', 'prettier', 'stylelint', 'biome', 'tsc', 'jest', 'vitest', 'mocha', 'black', 'ruff', 'isort', 'flake8', 'pylint', 'mypy', 'pytest', 'gofmt', 'goimports',
  'rustfmt', 'rubocop', 'shellcheck', 'clang-format',
]);

/** The same for git: other subcommands can discard or rewrite work, depending on an option xargs could read. */
const FED_GIT = new Set(['add', 'diff', 'log', 'show', 'blame', 'ls-files', 'status', 'check-ignore', 'cat-file', 'rev-parse']);

/** Whether what xargs reads can decide what the program does. `replaced` is the text it fills in (`{}`), if any. */
function fedUnclear(name: string, args: string[], replaced: string | undefined, byFind: boolean): boolean {
  // After `--` only file names can follow, so not -rf. It must not be what xargs fills in itself.
  // What find gives starts with the folder it searches, so it is no option either.
  if (name === 'rm') {
    if (byFind) return false;
    const end = args.indexOf('--');
    return end < 0 || (!!replaced && args.slice(0, end + 1).some((a) => a.includes(replaced)));
  }
  if (name !== 'git') return !FED_WITH_FILES.has(name);
  const git = gitCommand([name, ...args]);
  if (!git || git.unclear || !FED_GIT.has(git.sub)) return true;
  const upToSub = args.slice(0, args.length - git.args.length);
  return !!replaced && upToSub.some((a) => a.includes(replaced));
}

const SYSTEM_PATH = /^\/(usr\/(local\/)?)?s?bin\/[^/]+$/;

/** Programs that run the program named after their own options. */
const WRAPPERS = new Set(['env', 'command', 'builtin', 'exec', 'nohup', 'nice', 'timeout', 'stdbuf', 'ionice', 'xargs', 'watch', 'npx', 'bunx', 'pnpx', 'time', 'setsid', 'chronic', 'unbuffer', 'flock', 'caffeinate', 'strace', 'ltrace']);

/** `npm exec x`, `pnpm dlx x`, `bundle exec x`, `poetry run x`, `dotnet tool run x`... */
const SUB_WRAPPERS: Record<string, Set<string>> = {
  npm: new Set(['exec', 'x']),
  pnpm: new Set(['exec', 'dlx']),
  yarn: new Set(['exec', 'dlx']),
  bun: new Set(['x', 'exec']),
  bundle: new Set(['exec']),
  poetry: new Set(['run']),
  pipenv: new Set(['run']),
  uv: new Set(['run']),
  pdm: new Set(['run']),
  hatch: new Set(['run']),
  rye: new Set(['run']),
  conda: new Set(['run']),
  mise: new Set(['exec', 'x']),
  asdf: new Set(['exec']),
  direnv: new Set(['exec']),
  dotenv: new Set(['--']),
};

interface Resolved {
  argv: string[];
  envPrefix: boolean;
  dynamic: boolean;
  unknownArgs?: boolean;
  globArgs?: boolean;
  indirect?: boolean;
  /** The words behind argv[1] and on. */
  args?: Word[];
  /** A shell string to read recursively (bash -c '...', eval '...'). */
  inner?: string;
}

/** `byFind`: the words are what `find -exec` runs, with a file name in place of `{}`. */
function resolve(input: Word[], byFind = false): Resolved | null {
  let words = input;
  let i = 0;
  let envPrefix = false;
  let dynamic = false;
  let indirect = false;
  /** Run by xargs, which adds what it reads to the arguments, or fills it in for `replaced`. */
  let fed = byFind && input.some((x) => x.text.includes('{}'));
  let replaced: string | undefined = fed ? '{}' : undefined;
  while (i < words.length && PREFIX_WORDS.has(words[i]!.text)) i++;
  while (i < words.length && ASSIGNMENT.test(words[i]!.text)) {
    envPrefix = true;
    i++;
  }
  for (let guard = 0; guard < 16 && i < words.length; guard++) {
    const w = words[i]!;
    // A program name computed at run time ($cmd, $(which psql)) or matched by a glob
    // (/usr/bin/ps?l) cannot be checked.
    if (w.dynamic || /[*?[\]{]/.test(w.text)) dynamic = true;
    // Nor can one that xargs fills in. A program called `-x` is an option the reader did not follow.
    if (w.text.startsWith('-') || (replaced && w.text.includes(replaced))) dynamic = true;
    const name = programName(w.text);
    if (/[\\/]/.test(w.text) && !SYSTEM_PATH.test(w.text)) indirect = true;

    if (name === 'eval') {
      const rest = words.slice(i + 1);
      return { argv: ['eval'], envPrefix, dynamic: dynamic || rest.some((x) => x.dynamic), inner: rest.map((x) => x.text).join(' ') };
    }
    if (SHELLS.has(name)) {
      // sh -c 'cmd', bash -lc 'cmd', bash -e -c 'cmd'
      let j = i + 1;
      while (j < words.length && words[j]!.text.startsWith('-')) {
        const opt = words[j]!.text;
        if (/^-[a-z]*c[a-z]*$/i.test(opt) && !opt.startsWith('--')) {
          const body = words[j + 1];
          if (!body) return { argv: [name], envPrefix, dynamic: dynamic || fed };
          return { argv: [name, '-c'], envPrefix, dynamic: dynamic || body.dynamic || (!!replaced && body.text.includes(replaced)), inner: body.text };
        }
        if (opt === '-o' || opt === '+o' || opt === '--rcfile' || opt === '--init-file') j++;
        j++;
      }
      // Fed by xargs, a shell can be handed a script or `-c` and a command.
      return { argv: [name, ...words.slice(i + 1).map((x) => x.text)], envPrefix, dynamic: dynamic || (fed && !byFind) };
    }
    if (name === 'coproc') return { argv: [name], envPrefix, dynamic: true };
    if (WRAPPERS.has(name)) {
      const fedHere = fed;
      // Two in a row fill in two different texts; nobody needs that, so it is not followed.
      if (name === 'xargs' && fed) dynamic = true;
      if (name === 'xargs') fed = true;
      const spec = Object.hasOwn(TRANSPARENT, name) ? TRANSPARENT[name] : undefined;
      if (!spec) indirect = true;
      const valueOpts = WRAPPER_VALUE_OPTS[name] ?? new Set<string>();
      // timeout DURATION cmd, flock FILE cmd: one positional argument before the program.
      let positional = name === 'timeout' || name === 'flock' ? 1 : 0;
      let j = i + 1;
      while (j < words.length) {
        const t = words[j]!.text;
        if (t === '--') {
          j++;
          break;
        }
        if ((name === 'env' || name === 'time') && ASSIGNMENT.test(t)) {
          envPrefix = true;
          j++;
          continue;
        }
        // `time` is also a shell keyword, which can be followed by others: `time ! cmd`.
        if (name === 'time' && PREFIX_WORDS.has(t)) {
          j++;
          continue;
        }
        if (t.startsWith('-') && (t.length > 1 || name === 'env')) {
          if (!spec) {
            j += valueOpts.has(t) ? 2 : 1;
            continue;
          }
          const option = readOption(spec, t, words[j + 1]?.text);
          if (!option) dynamic = true;
          else if (name === 'xargs' && ['I', 'i', 'replace'].includes(option.name)) replaced = option.value || '{}';
          j += option?.length ?? 1;
          continue;
        }
        if (positional > 0) {
          positional--;
          j++;
          continue;
        }
        break;
      }
      // One of the words before the program can become several (`xargs -n {1,rm} cat` runs rm).
      const before = words.slice(i + 1, j);
      if (before.some((x) => x.expands || x.glob)) dynamic = true;
      if (before.some((x) => x.dynamic)) indirect = true;
      // npx -y pkg@1.2 -> program "pkg"
      if (j >= words.length) return { argv: [name], envPrefix, dynamic: dynamic || fedHere };
      i = j;
      if (name === 'npx' || name === 'bunx' || name === 'pnpx') words = stripVersion(words, i);
      continue;
    }
    const subs = Object.hasOwn(SUB_WRAPPERS, name) ? SUB_WRAPPERS[name] : undefined;
    if (subs && words[i + 1] && subs.has(words[i + 1]!.text)) {
      indirect = true;
      let j = i + 2;
      while (j < words.length && words[j]!.text.startsWith('-')) j++;
      if (j >= words.length) return { argv: [name, words[i + 1]!.text], envPrefix, dynamic: dynamic || fed };
      i = j;
      words = stripVersion(words, i);
      continue;
    }
    // python -m alembic upgrade -> alembic upgrade
    if (/^python(\d+(\.\d+)?)?$/.test(name) || name === 'py') {
      const m = words.findIndex((x, k) => k > i && x.text === '-m');
      if (m > 0 && words[m + 1] && words.slice(i + 1, m).every((x) => x.text.startsWith('-'))) {
        i = m + 1;
        indirect = true;
        continue;
      }
    }
    const args = words.slice(i + 1);
    return {
      argv: [name, ...args.map((x) => x.text)],
      envPrefix,
      dynamic: dynamic || (fed && fedUnclear(name, args.map((x) => x.text), replaced, byFind)),
      unknownArgs: fed || args.some((x) => x.dynamic || x.expands),
      globArgs: args.some((x) => x.glob),
      indirect,
      args,
    };
  }
  return words.length > i ? { argv: [programName(words[i]!.text)], envPrefix, dynamic: true } : null;
}

function stripVersion(words: Word[], i: number): Word[] {
  const w = words[i];
  if (!w) return words;
  // @scope/pkg@1.2.3 -> @scope/pkg ; prisma@5 -> prisma ; then the program is the package's last segment
  const m = /^(@?[^@]+)(@.*)?$/.exec(w.text);
  if (!m || !m[2]) return words;
  const copy = words.slice();
  copy[i] = { ...w, text: m[1]! };
  return copy;
}

export interface AnalyzeOptions {
  /** PowerShell: backtick is the escape character and backslashes are literal. */
  dialect?: 'bash' | 'powershell';
}

export function analyzeCommand(command: string, opts: AnalyzeOptions = {}, depth = 0): CommandAnalysis {
  const result: CommandAnalysis = { commands: [], writes: false, substitution: false, dynamic: false, heredoc: false, assigns: false };
  // Where the reader stopped early (`resolve` leaves the flags out), assume the worst.
  const add = (r: Resolved) => result.commands.push({
    argv: r.argv, envPrefix: r.envPrefix, dynamic: r.dynamic,
    unknownArgs: r.unknownArgs ?? true, globArgs: r.globArgs ?? true, indirect: r.indirect ?? true,
  });
  if (depth > MAX_DEPTH) {
    result.dynamic = true;
    return result;
  }
  const s = scan(command, opts.dialect === 'powershell');
  result.writes = s.writes;
  result.substitution = s.substitution;
  result.heredoc = s.heredoc;
  result.dynamic = s.broken;

  const merge = (inner: CommandAnalysis) => {
    result.commands.push(...inner.commands);
    result.writes ||= inner.writes;
    result.substitution ||= inner.substitution;
    result.dynamic ||= inner.dynamic;
    result.heredoc ||= inner.heredoc;
    result.assigns ||= inner.assigns;
  };

  for (const body of s.inner) merge(analyzeCommand(body, opts, depth + 1));
  const read = (words: Word[], level: number) => {
    if (level > MAX_DEPTH) {
      result.dynamic = true;
      return;
    }
    const r = resolve(words, level > depth);
    if (!r) {
      result.assigns ||= words.some((w) => ASSIGNMENT.test(w.text));
      return;
    }
    add(r);
    if (r.dynamic) result.dynamic = true;
    if (r.inner !== undefined) merge(analyzeCommand(r.inner, opts, depth + 1));
    // find -exec CMD {} ; runs CMD for each file.
    if (r.argv[0] === 'find' && r.args) {
      const args = r.args;
      for (let k = 0; k < args.length; k++) {
        if (!/^-(exec|execdir|ok|okdir)$/.test(args[k]!.text)) continue;
        const from = ++k;
        // The end is `;`, or `+` right after `{}`. When it is missing or could be hidden, ask.
        while (k < args.length && args[k]!.text !== ';' && !(args[k]!.text === '+' && args[k - 1]!.text === '{}')) k++;
        if (k >= args.length || args.slice(from, k).some((x) => x.dynamic || x.expands)) result.dynamic = true;
        read(args.slice(from, k), level + 1);
      }
      // An expansion can be the -exec itself.
      const ends = args.some((x) => x.text === ';' || x.text === '+');
      if (args.some((x) => x.expands || (x.dynamic && ends))) result.dynamic = true;
    }
  };
  for (const seg of s.segments) read(seg.words, depth);
  return result;
}

/** The command text with quotes and backslashes removed, for coarse keyword checks. */
export function flatten(command: string): string {
  return command.replace(/\\\n/g, '').replace(/["'\\]/g, '');
}

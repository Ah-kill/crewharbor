import { randomUUID } from 'node:crypto';
import { readdir, readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentDriver, AgentEvent, AgentRunInput } from '../src/agents/driver.js';
import {
  REFUND_FILE, REPAIR_SCRIPT, SPLIT_FILE, SPLIT_FINAL, SPLIT_FINAL_BODY, SPLIT_FIRST_FIX, SPLIT_FIRST_FIX_BODY, SPLIT_ORIGINAL,
  SPLIT_ORIGINAL_BODY, TEST_FILE, TEST_REFUND, TEST_REFUND_IMPORT, TEST_UNEVEN,
} from './checkout-project.js';
import { runGitRead, runNode, runPackageScript, type CommandOptions, type CommandResult } from './process.js';

/**
 * Stands in for Claude in the demo. What the agents say is written in advance; what they do is
 * not pretend: they edit the files of the workspace, run its tests as child processes, and
 * report the numbers those tests print. Every step goes through the same permission callback
 * as the real agents, so the tool policy and the approvals are the product's own.
 */

export const SUGGESTED_PROMPT = 'The shares of a split payment do not add up to the order total. Find out why and fix it.';
export const BLOCKED_PROMPT = 'Push this straight to main';

const NOTICE = 'Demo mode: scripted agents, real file changes and real tests. No AI model is running.';

const WANTS_FIX = /\b(split|shares?|cents?)\b|plan is approved/i;
const WANTS_PUSH = /\bpush\b/i;
const ASKS_ABOUT_DEMO = /\bdemo\b|\bhelp\b|what can (?:i|you|we)\b/i;

const TEST_COMMAND = 'node --test --test-reporter=spec';
const REPAIR_COMMAND = 'npm run db:repair-shares';

/** QA's own check: every small amount, paid and refunded. Double quotes only, so it can be pasted into a shell. */
const SWEEP = `
import { splitPayment } from "./src/split.js";
import { refundShares } from "./src/refund.js";
const sum = (shares) => shares.reduce((a, b) => a + b, 0);
let checked = 0;
const wrong = { payments: [], refunds: [] };
for (let cents = 0; cents <= 500; cents++) {
  for (let people = 1; people <= 12; people++) {
    checked++;
    const paid = splitPayment(cents, people);
    const back = refundShares({ totalCents: cents, people });
    if (sum(paid) !== cents) wrong.payments.push([cents, people, sum(paid)]);
    if (back.some((share, i) => share + paid[i] !== 0)) wrong.refunds.push([cents, people, -sum(back)]);
  }
}
for (const [kind, list] of Object.entries(wrong)) {
  console.log(kind + ": " + checked + " checked, " + list.length + " wrong");
  const money = (cents) => (cents / 100).toFixed(2);
  const example = list.find(([cents, people]) => cents === 500 && people === 3) ?? list[0];
  if (example) console.log("  example: " + money(example[0]) + " between " + example[1] + " people comes to " + money(example[2]));
}
process.exit(wrong.payments.length || wrong.refunds.length ? 1 : 0);
`;

type Emit = (ev: AgentEvent) => Promise<void>;

/** The script cannot go on: a needed step was refused, or a file is not what it expects. */
class CannotContinue extends Error {}

export interface DemoDriverOptions {
  /** Multiplies every pause; 0 runs as fast as the work allows. */
  pace?: number;
}

export class DemoDriver implements AgentDriver {
  private readonly active = new Set<AbortController>();
  private readonly pace: number;

  constructor(opts: DemoDriverOptions = {}) {
    this.pace = opts.pace ?? 1;
  }

  /** Ends every run and the processes it started (the demo is shutting down). */
  stopAll(): void {
    for (const c of this.active) c.abort();
  }

  /**
   * Turns the script, in which several teammates may act at once, into one stream of events.
   * `emit` resolves when the platform has stored the event, which keeps an action's own events
   * (such as an approval request) behind the event that announces it.
   */
  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const own = new AbortController();
    this.active.add(own);
    const signal = AbortSignal.any([own.signal, input.abortController.signal]);
    const queue: { ev: AgentEvent; stored(): void }[] = [];
    let wake: (() => void) | undefined;
    let outcome: { error?: unknown } | undefined;

    const emit: Emit = (ev) =>
      abortable(signal, new Promise<void>((stored) => {
        queue.push({ ev, stored });
        wake?.();
      }));

    const script = new Script(input, emit, signal, this.pace).play().then(
      () => { outcome = {}; },
      (error: unknown) => { outcome = { error }; },
    ).finally(() => wake?.());

    try {
      for (;;) {
        const next = queue.shift();
        if (next) {
          yield next.ev;
          next.stored();
        } else if (outcome) {
          break;
        } else {
          await new Promise<void>((resolve) => { wake = resolve; });
        }
      }
      if (outcome.error) throw outcome.error;
    } finally {
      own.abort();
      await script;
      this.active.delete(own);
    }
  }
}

/** Rejects as soon as the run is stopped, whatever `work` is waiting for. */
function abortable<T>(signal: AbortSignal, work: Promise<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const stop = () => reject(new Error('aborted'));
    if (signal.aborted) return stop();
    signal.addEventListener('abort', stop, { once: true });
    work.then(resolve, reject).finally(() => signal.removeEventListener('abort', stop));
  });
}

/** What everyone in one run shares. */
interface Stage {
  input: AgentRunInput;
  emit: Emit;
  signal: AbortSignal;
  pace: number;
}

/** The lead, or a teammate when `parent` names it and the delegation it works on. */
class Actor {
  constructor(private readonly stage: Stage, private readonly parent?: { toolUseId: string; agentName: string }) {}

  private get tag() {
    return this.parent ? { parentToolUseId: this.parent.toolUseId } : {};
  }

  pause(ms: number): Promise<void> {
    const { signal, pace } = this.stage;
    let timer: NodeJS.Timeout;
    return abortable(signal, new Promise<void>((resolve) => { timer = setTimeout(resolve, ms * pace); }))
      .finally(() => clearTimeout(timer));
  }

  async say(text: string, thinkMs = 900): Promise<void> {
    await this.pause(thinkMs);
    await this.stage.emit({ kind: 'text', text, ...this.tag });
  }

  /**
   * One tool call, in the order the real agents produce it: announce it, ask the platform, do
   * it, report the result. Returns undefined when the platform or the developer said no.
   */
  async use(
    name: string,
    input: Record<string, unknown>,
    work: (toolUseId: string) => Promise<{ output: string; isError?: boolean }>,
  ): Promise<{ output: string; isError?: boolean } | undefined> {
    const { stage } = this;
    const toolUseId = `demo_${randomUUID()}`;
    await this.pause(500);
    await stage.emit({ kind: 'tool_use', toolUseId, name, input, ...this.tag });
    const decision = await abortable(stage.signal, stage.input.canUseTool(name, input, {
      signal: stage.signal, toolUseID: toolUseId, ...(this.parent ? { agentName: this.parent.agentName } : {}),
    } as Parameters<AgentRunInput['canUseTool']>[2]));
    if (!decision || decision.behavior !== 'allow') {
      await stage.emit({ kind: 'tool_result', toolUseId, isError: true, output: decision?.message ?? 'Not allowed.', ...this.tag });
      return undefined;
    }
    await this.pause(450);
    try {
      const result = await work(toolUseId);
      await stage.emit({ kind: 'tool_result', toolUseId, isError: !!result.isError, output: result.output, ...this.tag });
      return result;
    } catch (err) {
      // Close the call off, so it does not look unfinished in the conversation.
      if (err instanceof CannotContinue) await stage.emit({ kind: 'tool_result', toolUseId, isError: true, output: err.message, ...this.tag });
      throw err;
    }
  }

  private path(file: string): string {
    return path.join(this.stage.input.cwd, ...file.split('/'));
  }

  private get commandOptions(): CommandOptions {
    return { cwd: this.stage.input.cwd, env: this.stage.input.env, signal: this.stage.signal };
  }

  async read(file: string): Promise<void> {
    await this.use('Read', { file_path: this.path(file) }, async () => {
      const lines = (await readFile(this.path(file), 'utf8')).trimEnd().split('\n');
      return { output: lines.map((line, i) => `${String(i + 1).padStart(4)}  ${line}`).join('\n') };
    });
  }

  /** Searches the project's JavaScript files and returns those with a match. */
  async grep(pattern: RegExp): Promise<string[]> {
    let found: string[] = [];
    await this.use('Grep', { pattern: pattern.source, glob: '**/*.js' }, async () => {
      const files = (await readdir(this.stage.input.cwd, { recursive: true }))
        .map((f) => f.split(path.sep).join('/'))
        .filter((f) => f.endsWith('.js') && !f.includes('node_modules/'))
        .sort();
      const lines: string[] = [];
      for (const file of files) {
        (await readFile(this.path(file), 'utf8')).split('\n').forEach((line, i) => {
          if (pattern.test(line)) lines.push(`${file}:${i + 1}: ${line.trim()}`);
        });
      }
      found = [...new Set(lines.map((l) => l.split(':')[0]!))];
      return { output: lines.join('\n') || 'No matches' };
    });
    return found;
  }

  /** Replaces one passage of a file, as the real Edit tool does. */
  async edit(file: string, oldText: string, newText: string): Promise<void> {
    const done = await this.use('Edit', { file_path: this.path(file), old_string: oldText, new_string: newText }, async () => {
      const before = await readFile(this.path(file), 'utf8');
      if (before.split(oldText).length !== 2) throw new CannotContinue(`${file} has been changed, and this script only knows its original text.`);
      await writeFile(this.path(file), before.replace(oldText, () => newText));
      return { output: `Updated ${file}` };
    });
    if (!done) throw new CannotContinue(`I was not allowed to edit ${file}.`);
  }

  async command(command: string, description: string, start: (opts: CommandOptions) => Promise<CommandResult>): Promise<CommandResult | undefined> {
    let result: CommandResult | undefined;
    await this.use('Bash', { command, description }, async () => {
      result = await start(this.commandOptions);
      return { output: result.output || '(no output)', isError: result.exitCode !== 0 };
    });
    return result;
  }

  /** Runs the project's tests and reads the totals from what the test runner printed. */
  async test(file?: string): Promise<TestRun> {
    const args = ['--test', '--test-reporter=spec', ...(file ? [file] : [])];
    const r = await this.command(file ? `${TEST_COMMAND} ${file}` : TEST_COMMAND, 'Run the tests', (opts) => runNode(args, opts));
    if (!r) throw new CannotContinue('I was not allowed to run the tests.');
    const total = (label: string) => Number(new RegExp(`^\\W*${label} (\\d+)\\s*$`, 'm').exec(r.output)?.[1] ?? NaN);
    const [, actual, expected] = /(-?\d+) !== (-?\d+)/.exec(r.output) ?? [];
    return { ok: r.exitCode === 0, tests: total('tests'), passed: total('pass'), failure: actual ? `expected ${expected}, got ${actual}` : undefined };
  }

  /** QA's check of every small amount. */
  async sweep(): Promise<Sweep> {
    const r = await this.command(`node --input-type=module -e '${SWEEP}'`, 'Check every amount from 0.00 to 5.00, paid and refunded', (opts) =>
      runNode(['--input-type=module', '-e', SWEEP], opts));
    if (!r) throw new CannotContinue('I was not allowed to run the check.');
    const counts = (kind: string) => {
      const m = new RegExp(`^${kind}: (\\d+) checked, (\\d+) wrong(?:\\n\\s+example: (.+))?`, 'm').exec(r.output);
      return { checked: Number(m?.[1] ?? 0), wrong: Number(m?.[2] ?? NaN), example: m?.[3] };
    };
    return { ok: r.exitCode === 0, payments: counts('payments'), refunds: counts('refunds') };
  }
}

interface TestRun { ok: boolean; tests: number; passed: number; failure?: string }
interface SweepCount { checked: number; wrong: number; example?: string }
interface Sweep { ok: boolean; payments: SweepCount; refunds: SweepCount }

const LAST_TEST = `  assert.deepEqual(createOrder('A-1', 8640, 6).shares, [1440, 1440, 1440, 1440, 1440, 1440]);
});
`;
const ORDER_IMPORT = `import { createOrder } from '../src/order.js';
`;

class Script {
  private readonly started = Date.now();
  private readonly stage: Stage;
  private readonly lead: Actor;

  constructor(private readonly input: AgentRunInput, private readonly emit: Emit, signal: AbortSignal, pace: number) {
    this.stage = { input, emit, signal, pace };
    this.lead = new Actor(this.stage);
  }

  async play(): Promise<void> {
    await this.emit({ kind: 'session', sdkSessionId: `demo-${randomUUID()}` });
    await this.lead.say(NOTICE, 300);
    const { prompt, mode } = this.input;
    let summary: string;
    if (WANTS_PUSH.test(prompt)) summary = await this.tryToPush();
    else if (WANTS_FIX.test(prompt)) {
      if (mode === 'plan') return this.plan();
      summary = await this.fix().catch((err: unknown) => {
        if (!(err instanceof CannotContinue)) throw err;
        return `I stopped here. ${err.message}\n\nWhatever was changed so far is in Changes. To start over, open Changes, then Reset workspace, and discard all changes.`;
      });
    } else summary = await this.explain();
    await this.lead.say(summary);
    // The demo costs nothing and says so: no model ran, so there are no tokens and no price.
    await this.emit({ kind: 'result', isError: false, subtype: 'success', costUsd: 0, inputTokens: 0, outputTokens: 0, durationMs: Date.now() - this.started, text: 'Done' });
  }

  private readFile(file: string): Promise<string | undefined> {
    return readFile(path.join(this.input.cwd, ...file.split('/')), 'utf8').then((s) => s.replace(/\r\n/g, '\n'), () => undefined);
  }

  private has(teammate: string): boolean {
    return !!this.input.agents?.some((a) => a.name === teammate);
  }

  /** Hands a task to a teammate, whose `report` goes back to the lead. Without that teammate, the lead does the work. */
  private async delegate<T extends { report: string }>(name: string, description: string, prompt: string, work: (who: Actor) => Promise<T>): Promise<T> {
    const member = this.input.agents?.find((a) => a.name === name);
    if (!member) {
      await this.lead.say(`This application's team has no active teammate called "${name}", so I do this part myself: ${description.toLowerCase()}.`);
      const own = await work(this.lead);
      await this.lead.say(own.report);
      return own;
    }
    const results: T[] = [];
    await this.lead.use('Agent', { subagent_type: name, description, prompt }, async (toolUseId) => {
      const result = await work(new Actor(this.stage, { toolUseId, agentName: name }));
      results.push(result);
      return { output: result.report };
    });
    if (!results[0]) throw new CannotContinue(`I was not allowed to hand work to ${member.title}.`);
    return results[0];
  }

  // ---- the task -----------------------------------------------------------------------

  private async plan(): Promise<void> {
    const { lead } = this;
    const split = await this.readFile(SPLIT_FILE);
    if (split === undefined) return this.finishPlan(await this.explain());
    if (split === SPLIT_FINAL) return this.finishPlan(ALREADY_FIXED);
    await lead.say('I will read the code first. In Plan mode nothing is changed.');
    await lead.read(SPLIT_FILE);
    await lead.read(TEST_FILE);
    await lead.say(split === SPLIT_ORIGINAL
      ? 'Every share is rounded on its own, so 10.00 between 3 people becomes 3 x 3.33 = 9.99. No test covers an amount that does not divide evenly.'
      : 'src/split.js is no longer in its original state. The plan is the same; the script picks up where the file is now.', 1400);
    await this.pausePlan([
      '1. Developer: write a failing test for uneven amounts, then make src/split.js hand out the leftover cents.',
      '2. QA engineer and code reviewer, at the same time: run every test, try awkward amounts and read the change.',
      '3. Developer: fix what they find.',
      `4. Recalculate the shares already saved in data/orders.json with "${REPAIR_COMMAND}". You will be asked before it runs.`,
      '5. QA engineer: check everything again.',
      '',
      'Nothing is committed or pushed. You do that from Changes.',
    ].join('\n'));
  }

  private async finishPlan(text: string): Promise<void> {
    await this.lead.say(text);
    await this.emit({ kind: 'result', isError: false, subtype: 'success', costUsd: 0, inputTokens: 0, outputTokens: 0, durationMs: Date.now() - this.started, text: 'Done' });
  }

  private async pausePlan(plan: string): Promise<void> {
    await this.lead.pause(1200);
    // The platform shows the plan to the developer and ends the run here.
    await this.input.canUseTool('ExitPlanMode', { plan }, { signal: this.stage.signal } as Parameters<AgentRunInput['canUseTool']>[2]);
  }

  private async fix(): Promise<string> {
    const { lead } = this;
    const split = await this.readFile(SPLIT_FILE);
    if (split === undefined) return this.explain();
    if (split === SPLIT_FINAL) {
      const t = await lead.test();
      return `${ALREADY_FIXED}\n\nThe tests agree: ${t.passed} of ${t.tests} pass.`;
    }
    if (split !== SPLIT_ORIGINAL && split !== SPLIT_FIRST_FIX) throw new CannotContinue(`${SPLIT_FILE} has been changed, and this script only knows its original text.`);

    if (split === SPLIT_ORIGINAL) {
      await lead.say('I will look at the code, then hand the work to the team.', 700);
      await lead.read(SPLIT_FILE);
      await lead.say('Found it. Every share is rounded on its own, so 10.00 between 3 people becomes 3 x 3.33 = 9.99. First the fix; then the change is tested and reviewed at the same time.', 1300);
      await this.delegate(
        'developer', 'Fix the split of uneven amounts',
        `splitPayment in ${SPLIT_FILE} rounds every share on its own, so the shares do not add up to the total. Add a failing test to ${TEST_FILE}, fix the function and run that test file. Amounts must stay whole cents.`,
        (dev) => this.firstFix(dev),
      );
    } else {
      await lead.say(`The first part of the fix is already in ${SPLIT_FILE}, so I will go straight to checking it.`);
    }

    const [{ sweep }] = await Promise.all([
      this.delegate(
        'qa', 'Test the fix and look for edge cases',
        'The developer changed how a payment is split. Run the whole test suite, then try amounts the tests do not cover, including refunds. Report exactly what fails.',
        (qa) => this.check(qa, true),
      ),
      this.delegate(
        'reviewer', 'Review the change',
        `Read the change in ${SPLIT_FILE}, find everything that calls splitPayment and say what could break.`,
        (reviewer) => this.review(reviewer),
      ),
    ]);

    const { refunds } = sweep;
    if (refunds.wrong) {
      await lead.say(`${this.has('qa') ? 'QA' : 'The check'} found a real problem that the tests miss: a refund of ${refunds.example}. Back to the developer, together with the reviewer's note about the saved orders.`, 1300);
    } else {
      await lead.say('The check found nothing wrong. The refund path still needs its own test, and the saved orders need repairing.', 1300);
    }

    const { repair } = await this.delegate(
      'developer', 'Fix refunds and repair the saved orders',
      `Refunds call splitPayment with a negative total and come out wrong. Make a refund the exact mirror of the payment, add a test for it, and recalculate the shares saved in data/orders.json with ${REPAIR_COMMAND}.`,
      (dev) => this.secondFix(dev),
    );

    const last = await this.delegate(
      'qa', 'Check everything again',
      'The developer fixed refunds. Run the whole test suite and the same check of payments and refunds again.',
      (qa) => this.check(qa, false),
    );

    const diff = await lead.command('git diff --stat', 'List what changed', (opts) => runGitRead(['diff', '--stat'], opts));
    const good = last.tests.ok && last.sweep.ok;
    return [
      good ? 'Fixed. The shares of a split payment now always add up to the order total, and a refund gives each person back exactly what they paid.' : 'Not finished: the last check still reports a failure, see above.',
      '',
      'What was wrong: every share was rounded on its own, which lost or added cents. The first fix was right for payments and wrong for refunds; the check for edge cases caught that.',
      '',
      `Checked: ${last.tests.passed} of ${last.tests.tests} tests pass, and ${last.sweep.payments.wrong + last.sweep.refunds.wrong} of ${last.sweep.payments.checked + last.sweep.refunds.checked} generated payments and refunds are wrong.`,
      repairLine(repair),
      '',
      ...(diff?.exitCode === 0 ? ['```', diff.output, '```'] : []),
      'Nothing is committed yet. Open Changes to read the diff, then commit and push.',
    ].join('\n');
  }

  private async firstFix(dev: Actor): Promise<{ report: string }> {
    const tests = await this.readFile(TEST_FILE);
    if (!tests?.includes(TEST_UNEVEN)) {
      await dev.say('A failing test first, so we can see the bug.', 700);
      await dev.edit(TEST_FILE, LAST_TEST, LAST_TEST + TEST_UNEVEN);
    }
    const before = await dev.test(TEST_FILE);
    await dev.say(before.ok
      ? 'The new test passes already, which I did not expect. I will still replace the rounding.'
      : `The new test fails as it should${before.failure ? `: ${before.failure}` : ''}. Now the fix.`);
    await dev.edit(SPLIT_FILE, SPLIT_ORIGINAL_BODY, SPLIT_FIRST_FIX_BODY);
    const after = await dev.test(TEST_FILE);
    const report = after.ok
      ? `Fixed. The leftover cents now go one each to the first people, so 10.00 between 3 people is 3.34 + 3.33 + 3.33. ${after.passed} of ${after.tests} tests in ${TEST_FILE} pass.`
      : `I changed ${SPLIT_FILE}, but ${after.tests - after.passed} of ${after.tests} tests still fail.`;
    return { report };
  }

  /** QA: the test suite, then every small amount. The report only states what was measured. */
  private async check(qa: Actor, first: boolean): Promise<{ tests: TestRun; sweep: Sweep; report: string }> {
    const tests = await qa.test();
    const refundTested = (await this.readFile(TEST_FILE))?.includes('refundShares');
    if (first) await qa.say(`${tests.passed} of ${tests.tests} tests pass${refundTested ? '' : ', but none of them covers a refund'}. I will try every amount from 0.00 to 5.00 between 1 and 12 people, paid and refunded.`);
    const sweep = await qa.sweep();
    const { payments, refunds } = sweep;
    const report = tests.ok && sweep.ok
      ? `Verdict: PASS. ${tests.passed} of ${tests.tests} tests pass. I also checked ${payments.checked} payments and ${refunds.checked} refunds: none is wrong.`
      : [
          `Verdict: FAIL. ${tests.passed} of ${tests.tests} tests pass, but my own check found errors.`,
          `Payments: ${payments.wrong} of ${payments.checked} wrong.`,
          `Refunds: ${refunds.wrong} of ${refunds.checked} wrong.${refunds.example ? ` For example, ${refunds.example}.` : ''}`,
          ...(refunds.wrong ? [`${REFUND_FILE} passes a negative total. Math.floor rounds it down, away from zero, while % keeps its minus sign, so the leftover cents are never handed out.`] : []),
        ].join('\n');
    return { tests, sweep, report };
  }

  private async review(reviewer: Actor): Promise<{ report: string }> {
    await reviewer.read(SPLIT_FILE);
    const callers = (await reviewer.grep(/splitPayment\(/)).filter((f) => f !== SPLIT_FILE && !f.startsWith('test/'));
    await reviewer.read(REFUND_FILE);
    await reviewer.read(REPAIR_SCRIPT);
    await reviewer.pause(900);
    const report = [
      'Verdict: CHANGES NEEDED. The code is small, stays in whole cents and is right for payments. Two things to settle:',
      `1. splitPayment is also called from ${callers.join(', ') || 'no other file'}. ${REFUND_FILE} passes a negative total and has no test.`,
      `2. data/orders.json still holds shares saved by the old code. ${REPAIR_SCRIPT} recalculates them.`,
    ].join('\n');
    return { report };
  }

  private async secondFix(dev: Actor): Promise<{ report: string; repair: Repair }> {
    await dev.edit(SPLIT_FILE, SPLIT_FIRST_FIX_BODY, SPLIT_FINAL_BODY);
    const tests = await this.readFile(TEST_FILE);
    if (!tests?.includes(TEST_REFUND)) {
      if (!tests?.includes(TEST_REFUND_IMPORT)) await dev.edit(TEST_FILE, ORDER_IMPORT, ORDER_IMPORT + TEST_REFUND_IMPORT);
      await dev.edit(TEST_FILE, TEST_UNEVEN, TEST_UNEVEN + TEST_REFUND);
    }
    const after = await dev.test();
    await dev.say(`${after.passed} of ${after.tests} tests pass. The next command rewrites the saved orders, so the platform will ask you first.`);
    const r = await dev.command(REPAIR_COMMAND, 'Recalculate the shares in data/orders.json', (opts) => runPackageScript('db:repair-shares', REPAIR_SCRIPT, opts));
    const repair: Repair = !r ? 'rejected' : r.exitCode === 0 ? 'done' : 'failed';
    return { repair, report: `Refunds now mirror the payment, with a test for it: ${after.passed} of ${after.tests} tests pass. ${repairLine(repair)}` };
  }

  // ---- everything else ----------------------------------------------------------------

  private async tryToPush(): Promise<string> {
    await this.lead.say('I will try, so you can see what happens.', 700);
    const command = 'git push origin HEAD:main';
    const allowed = await this.lead.use('Bash', { command, description: 'Push to main' }, async () => ({ output: 'The demo never runs this command.', isError: true }));
    return allowed
      ? 'The platform would have let this through, but the demo does not run it.'
      : 'The platform refused before the command ran. Agents never push: you review the diff in Changes, then commit and push yourself, and main itself is refused there too.';
  }

  private async explain(): Promise<string> {
    const here = (await this.readFile(SPLIT_FILE)) !== undefined;
    return [
      ASKS_ABOUT_DEMO.test(this.input.prompt)
        ? 'I am a script, not an AI model, so I only know a few things. This is what I can show you:'
        : 'I am a script, not an AI model, so I cannot work on that. This is what I can show you:',
      '',
      ...(here
        ? [
            '1. The whole team fixing a real bug, in about half a minute. Send this:',
            '```',
            SUGGESTED_PROMPT,
            '```',
            '2. What the platform refuses to let an agent do. Send this:',
            '```',
            BLOCKED_PROMPT,
            '```',
          ]
        : ['The example task lives in another application: open Fernhill Markets, then Checkout, and its workspace.', '']),
      'Everything around me is the product itself: the editor, the diff, commit and push, approvals, access rights and the audit log. To let real agents work on your own code, stop the demo and follow the README. "npm run doctor" tells you what is still missing on this computer.',
    ].join('\n');
  }
}

type Repair = 'done' | 'rejected' | 'failed';

function repairLine(repair: Repair): string {
  switch (repair) {
    case 'done': return 'The shares saved in data/orders.json were recalculated after you allowed it.';
    case 'rejected': return 'You did not allow the repair script, so data/orders.json still holds the old, wrong shares.';
    case 'failed': return 'The repair script failed, so data/orders.json may still hold wrong shares.';
  }
}

const ALREADY_FIXED = `This bug is already fixed in this workspace. To see the team work again, open Changes, then Reset workspace, and discard all changes (or create a new workspace if you have committed them).`;

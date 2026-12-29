import { writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { AgentDriver, AgentEvent, AgentRunInput } from '../src/agents/driver.js';

/**
 * Stands in for Claude in end-to-end tests. It goes through the same permission
 * callback as the real SDK, so plan capture, policy and approvals are exercised.
 *
 * - plan mode: reads a file, then proposes a plan via ExitPlanMode
 * - execute mode: edits src/retry.js; if the prompt mentions "clean", first asks to run `rm -rf build`
 * - "project instructions": echoes the application's project instructions from the system prompt
 * - "deploy" (execute): asks to run `terraform apply`, which always needs approval
 * - "team" (execute): the lead delegates to a developer, then to QA and a reviewer at the same time;
 *   QA asks for one approval and finds a bug, the developer fixes it, and QA passes it
 */
export class ScriptedDriver implements AgentDriver {
  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const signal = input.abortController.signal;
    const opts = { signal } as Parameters<AgentRunInput['canUseTool']>[2];
    yield { kind: 'session', sdkSessionId: `scripted-${Date.now()}` };

    if (/project instructions/i.test(input.prompt)) {
      // Reports the project instructions it received in the system prompt.
      const m = /<project-instructions>\n([\s\S]*?)\n<\/project-instructions>/.exec(input.appendSystemPrompt);
      yield { kind: 'text', text: m ? `Project instructions: ${m[1]}` : 'No project instructions.' };
      yield { kind: 'result', isError: false, subtype: 'success', costUsd: 0.001, inputTokens: 10, outputTokens: 5, durationMs: 100, text: 'Done' };
      return;
    }

    if (/deploy/i.test(input.prompt) && input.mode === 'execute') {
      // A high-risk command: the platform asks the developer, with the reason.
      const decision = await input.canUseTool('Bash', { command: 'terraform -chdir=infra apply -auto-approve' }, opts);
      yield { kind: 'text', text: decision.behavior === 'allow' ? 'Applied the infrastructure change.' : 'Did not deploy.' };
      yield { kind: 'result', isError: false, subtype: 'success', costUsd: 0.002, inputTokens: 20, outputTokens: 8, durationMs: 200, text: 'Done' };
      return;
    }

    if (/\bteam\b/i.test(input.prompt) && input.mode === 'execute') {
      yield* this.teamRun(input);
      return;
    }

    if (/environment variables/i.test(input.prompt)) {
      // Reports what the platform gave it, and (deliberately) tries to print a secret value.
      const names = /Environment variables set for this environment[^:]*: ([A-Z0-9_, ]+)\./.exec(input.appendSystemPrompt)?.[1] ?? 'none';
      yield { kind: 'text', text: `Variables I can use: ${names}` };
      yield { kind: 'text', text: `PAYMENT_SECRET is ${input.env.PAYMENT_SECRET ?? 'missing'}` };
      yield { kind: 'result', isError: false, subtype: 'success', costUsd: 0.001, inputTokens: 10, outputTokens: 5, durationMs: 100, text: 'Done' };
      return;
    }

    if (input.mode === 'plan') {
      yield { kind: 'text', text: 'Let me look at how retries work.' };
      yield { kind: 'tool_use', toolUseId: 't1', name: 'Read', input: { file_path: path.join(input.cwd, 'src/retry.js') } };
      const content = await readFile(path.join(input.cwd, 'src/retry.js'), 'utf8').catch(() => '');
      yield { kind: 'tool_result', toolUseId: 't1', isError: false, output: content };
      // Long enough for the page to show that a run is going on, as a real one always is.
      if (/take your time/i.test(input.prompt)) await new Promise((r) => setTimeout(r, 1500));
      await input.canUseTool('ExitPlanMode', { plan: '1. Raise MAX_RETRIES to 5 in src/retry.js\n2. Run the tests' }, opts);
      return;
    }

    if (/clean/i.test(input.prompt)) {
      const decision = await input.canUseTool('Bash', { command: 'rm -rf build' }, opts);
      yield { kind: 'text', text: decision.behavior === 'allow' ? 'Cleaned the build folder.' : 'Skipped cleaning.' };
    }

    const target = path.join(input.cwd, 'src/retry.js');
    const edit = await input.canUseTool('Edit', { file_path: target }, opts);
    if (edit.behavior === 'allow') {
      yield { kind: 'tool_use', toolUseId: 't2', name: 'Edit', input: { file_path: target } };
      await writeFile(target, 'export const MAX_RETRIES = 5;\n');
      yield { kind: 'tool_result', toolUseId: 't2', isError: false, output: 'Updated src/retry.js' };
    }
    yield { kind: 'text', text: 'I raised MAX_RETRIES to 5.' };
    yield { kind: 'result', isError: false, subtype: 'success', costUsd: 0.0123, inputTokens: 1200, outputTokens: 300, durationMs: 1500, text: 'Done' };
  }

  /** A run with teammates: their events carry the delegation's id, and two of them interleave. */
  private async *teamRun(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const { signal } = input.abortController;
    const run = Date.now().toString(36);
    const target = path.join(input.cwd, 'src/retry.js');
    let calls = 0;
    const callId = () => `call-${run}-${++calls}`;
    const pause = (ms = 120) => new Promise((resolve) => setTimeout(resolve, ms));

    const agentOf = new Map<string, string>();
    const delegate = (id: string, agent: string, description: string, prompt: string): AgentEvent => {
      agentOf.set(id, agent);
      return { kind: 'tool_use', toolUseId: id, name: 'Agent', input: { subagent_type: agent, description, prompt } };
    };
    // The wrapping Claude Code puts around a teammate's report for the lead, copied from the bundled version.
    const report = (id: string, text: string): AgentEvent =>
      ({ kind: 'tool_result', toolUseId: id, isError: false, output: `  <tools-used-before-summary>Agent, Bash</tools-used-before-summary>\n  \n[Subagent hand-back] The text below is the final report of a subagent this session delegated to. The report follows:\n${text.replace(/^/gm, '  ')}\nagentId: ${id} (use SendMessage with to: '${id}' to continue this agent)\n<usage>subagent_tokens: 4200\ntool_uses: 2\nduration_ms: 3100</usage>` });
    /** Asks the platform for permission as a teammate, the way the SDK does. */
    const ask = (parent: string, id: string, tool: string, toolInput: Record<string, unknown>) =>
      input.canUseTool(tool, toolInput, { signal, agentID: parent, toolUseID: id, agentName: agentOf.get(parent) } as Parameters<AgentRunInput['canUseTool']>[2]);

    async function* read(parent: string): AsyncIterable<AgentEvent> {
      const id = callId();
      yield { kind: 'tool_use', toolUseId: id, name: 'Read', input: { file_path: target }, parentToolUseId: parent };
      yield { kind: 'tool_result', toolUseId: id, isError: false, output: await readFile(target, 'utf8'), parentToolUseId: parent };
    }
    async function* edit(parent: string, content: string): AsyncIterable<AgentEvent> {
      const id = callId();
      const old = await readFile(target, 'utf8');
      const toolInput = { file_path: target, old_string: old, new_string: content };
      yield { kind: 'tool_use', toolUseId: id, name: 'Edit', input: toolInput, parentToolUseId: parent };
      const allowed = (await ask(parent, id, 'Edit', toolInput)).behavior === 'allow';
      if (allowed) await writeFile(target, content);
      yield { kind: 'tool_result', toolUseId: id, isError: !allowed, output: allowed ? 'Updated src/retry.js' : 'The edit was not allowed.', parentToolUseId: parent };
    }
    async function* bash(parent: string, command: string, output: string, failed = false): AsyncIterable<AgentEvent> {
      const id = callId();
      yield { kind: 'tool_use', toolUseId: id, name: 'Bash', input: { command }, parentToolUseId: parent };
      const allowed = (await ask(parent, id, 'Bash', { command })).behavior === 'allow';
      yield { kind: 'tool_result', toolUseId: id, isError: failed || !allowed, output: allowed ? output : 'The developer rejected this action.', parentToolUseId: parent };
    }

    yield { kind: 'text', text: 'The developer will make the change. Then QA and the code reviewer check it.' };
    const dev = callId();
    yield delegate(dev, 'developer', 'Raise the retry limit to 5', 'Raise MAX_RETRIES to 5 in src/retry.js. Keep the export as it is and do not touch other files.');
    await pause();
    yield* read(dev);
    await pause();
    yield* edit(dev, "export const MAX_RETRIES = '5';\n");
    yield report(dev, 'MAX_RETRIES is now 5 in src/retry.js. I have not run the tests.');

    const qa = callId();
    const review = callId();
    yield delegate(qa, 'qa', 'Test the retry change', 'Run the tests that cover src/retry.js and check that MAX_RETRIES works as a number.');
    yield delegate(review, 'reviewer', 'Review the retry change', 'Review the diff of src/retry.js for mistakes and side effects.');
    await pause();
    // QA waits for an approval while the reviewer keeps reading.
    const clean = callId();
    yield { kind: 'tool_use', toolUseId: clean, name: 'Bash', input: { command: 'rm -rf coverage' }, parentToolUseId: qa };
    const cleaned = ask(qa, clean, 'Bash', { command: 'rm -rf coverage' });
    yield* read(review);
    const diff = callId();
    yield { kind: 'tool_use', toolUseId: diff, name: 'Grep', input: { pattern: 'MAX_RETRIES', path: 'src' }, parentToolUseId: review };
    const allowed = (await cleaned).behavior === 'allow';
    yield { kind: 'tool_result', toolUseId: clean, isError: !allowed, output: allowed ? '' : 'The developer rejected this action.', parentToolUseId: qa };
    yield { kind: 'tool_result', toolUseId: diff, isError: false, output: 'src/retry.js:1', parentToolUseId: review };
    yield* bash(qa, 'node --test', 'not ok 1 - MAX_RETRIES is a number\n  expected: number\n  actual:   string\n# fail 1', true);
    yield report(review, 'The change is limited to src/retry.js. One problem: the value is quoted, so callers get a string.');
    await pause();
    yield report(qa, "FAIL: 1 of 1 tests failed.\nMAX_RETRIES is the string '5', not the number 5. Remove the quotes in src/retry.js.");

    yield { kind: 'text', text: 'QA found a bug. I am sending it back to the developer.' };
    const fix = callId();
    yield delegate(fix, 'developer', 'Make the limit a number', "QA reports that MAX_RETRIES is the string '5'. Make it the number 5.");
    await pause();
    yield* edit(fix, 'export const MAX_RETRIES = 5;\n');
    yield report(fix, 'Removed the quotes. MAX_RETRIES is the number 5.');

    const retest = callId();
    yield delegate(retest, 'qa', 'Test the fix', 'Run the tests for src/retry.js again.');
    await pause();
    yield* bash(retest, 'node --test', 'ok 1 - MAX_RETRIES is a number\n# pass 1');
    yield report(retest, 'PASS: 1 of 1 tests passed. MAX_RETRIES is the number 5.');

    yield { kind: 'text', text: 'The retry limit is now 5. QA found that the first version was a string; the developer fixed it and the tests pass.' };
    yield { kind: 'result', isError: false, subtype: 'success', costUsd: 0.0456, inputTokens: 5200, outputTokens: 900, durationMs: 9000, text: 'Done' };
  }
}

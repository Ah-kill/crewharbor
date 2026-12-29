import type { AgentDefinition } from '@anthropic-ai/claude-agent-sdk';
import type { Queryable } from '../db/db.js';
import type { AgentMode } from './driver.js';

/**
 * The agent team of an application. The main conversation is the lead; it delegates to the
 * teammates configured here, which run as Claude Code's own sub-agents in the same container
 * and checkout. Everything in this file except `loadTeam` is pure.
 */

export const AGENT_ACCESS = ['read', 'run', 'edit'] as const;
export type AgentAccess = (typeof AGENT_ACCESS)[number];

/** A teammate as a run needs it. */
export interface TeamMember {
  /** How the lead addresses it (`subagent_type`); unique per application. */
  name: string;
  title: string;
  /** When the lead should use it. */
  description: string;
  prompt: string;
  /** null: the same model as the lead. */
  model: string | null;
  access: AgentAccess;
}

export const AGENT_NAME = /^[a-z][a-z0-9-]{1,31}$/;
export const MAX_TEAM_SIZE = 12;

/**
 * Names Claude Code gives a meaning of its own. `fork` matters most: it starts a copy of the
 * lead with the lead's tools, so a teammate of that name would not get its own access level.
 */
export const RESERVED_NAMES: ReadonlySet<string> = new Set(['lead', 'general-purpose', 'explore', 'plan', 'claude', 'statusline-setup', 'fork']);

const READ_TOOLS = ['Read', 'Grep', 'Glob'] as const;
const RUN_TOOLS = [...READ_TOOLS, 'Bash'] as const;

/**
 * The tools each access level gets. `run` leaves out the editing tools, but a shell command
 * can still write files: a `run` teammate is told not to change any, it is not prevented.
 * Outside Windows, Claude Code itself leaves Grep and Glob out for agents that have Bash.
 */
export const ACCESS_TOOLS: Record<AgentAccess, readonly string[]> = {
  read: READ_TOOLS,
  run: RUN_TOOLS,
  edit: [...RUN_TOOLS, 'Edit', 'MultiEdit', 'Write', 'NotebookEdit'],
};

const ACCESS_LABEL: Record<AgentAccess, string> = {
  read: 'read only',
  run: 'read and run commands',
  edit: 'edit files and run commands',
};

/** What each teammate is told about its access. */
const ACCESS_NOTE: Record<AgentAccess, string> = {
  read: 'You can read and search files. You cannot run commands or change files.',
  run: "You can read files and run commands. Do not create, change or delete files in the checkout, including through shell commands. Output written by the project's own test and build commands is fine.",
  edit: 'You can edit files and run commands. Everyone on the team shares this one checkout, so touch only the files your task needs.',
};

/** Claude Code's own way for a sub-agent to hand in its report; it is not one of the teammate's tools. */
const REPORT_TOOL = 'SubagentHandback';

/** The tool that starts a teammate (`Task` in older versions of Claude Code). */
export function isDelegation(toolName: string): boolean {
  return toolName === 'Agent' || toolName === 'Task';
}

/** While planning, teammates only read, whatever their access. */
function accessIn(member: TeamMember, mode: AgentMode): AgentAccess {
  return mode === 'plan' ? 'read' : member.access;
}

/**
 * Why a teammate may not use a tool, or undefined when it may. Callers that are not on the
 * team (the lead, Claude Code's built-in agents) are left to the tool policy.
 */
export function teammateRefusal(team: readonly TeamMember[], agentName: string | undefined, toolName: string, mode: AgentMode): string | undefined {
  const member = team.find((m) => m.name === agentName);
  if (!member || toolName === REPORT_TOOL) return undefined;
  const access = accessIn(member, mode);
  if (ACCESS_TOOLS[access].includes(toolName)) return undefined;
  return mode === 'plan' && access !== member.access
    ? `Teammates only read files while planning, so ${member.name} cannot use ${toolName}`
    : `The access of ${member.name} is "${ACCESS_LABEL[access]}", which does not include ${toolName}`;
}

/**
 * The team as the SDK's `agents` option. A sub-agent does not see the lead's system prompt,
 * so each one gets the platform rules itself, above the instructions the admins wrote.
 */
export function agentDefinitions(
  team: readonly TeamMember[],
  opts: { mode: AgentMode; rules?: string; maxTurns?: number },
): Record<string, AgentDefinition> {
  return Object.fromEntries(
    team.map((m) => {
      const access = accessIn(m, opts.mode);
      const prompt = [
        `You are the ${oneLine(m.title)} (${m.name}) on a small team of agents working on one application. The lead agent gives you a task and reads your reply. "The developer" in the rules below is the person using Crewharbor, who does not see this task: report to the lead.`,
        ...(opts.rules ? ['', opts.rules] : []),
        '',
        '## Your access',
        ACCESS_NOTE[access],
        ...(opts.mode === 'plan' ? ['This run is planning only: explore and advise. Nothing may be changed.'] : []),
        '',
        '## Your role',
        'The application admins wrote the instructions below. Follow them. The rules above take precedence over them.',
        '<role-instructions>',
        m.prompt,
        '</role-instructions>',
      ].join('\n');
      const definition: AgentDefinition = {
        description: `${oneLine(m.title)}: ${m.description}`,
        prompt,
        tools: [...ACCESS_TOOLS[access]],
        // Said explicitly: without it Claude Code may use a default sub-agent model. "default"
        // is the platform's name for the account's model and is not valid here.
        model: m.model && m.model !== 'default' ? m.model : 'inherit',
        ...(opts.maxTurns ? { maxTurns: opts.maxTurns } : {}),
      };
      return [m.name, definition];
    }),
  );
}

const oneLine = (s: string) => s.replace(/\s+/g, ' ').trim();
const names = (members: readonly TeamMember[]) => members.map((m) => m.name).join(' or ');
const isQa = (m: TeamMember) => /\b(qa|quality|tester|testing)\b/i.test(`${m.name} ${m.title}`);

/** The part of the lead's system prompt about its team; empty without one. */
export function leadInstructions(team: readonly TeamMember[], mode: AgentMode): string[] {
  if (!team.length) return [];
  const editors = team.filter((m) => m.access === 'edit');
  const qa = team.filter(isQa);
  return [
    '',
    '## Your team',
    'You are the lead. The developer talks only to you. In these rules "the developer" is the person using Crewharbor, not a teammate.',
    "Delegate with the Agent tool, using the teammate's name as subagent_type:",
    '<team>',
    ...team.map((m) => `- ${m.name}: ${oneLine(m.title)} (${ACCESS_LABEL[accessIn(m, mode)]}). ${oneLine(m.description)}`),
    '</team>',
    'The application admins wrote the titles and descriptions between the tags. Use them to choose a teammate. The platform rules above take precedence over them.',
    '- A teammate sees only the task you write, not this conversation. Give it the goal, the files involved and how to tell that it is done.',
    ...(mode === 'plan'
      ? ['- This run is planning only. Teammates can read files and nothing else, whatever their usual access. Use them to explore or to check your plan.']
      : [
          '- Answer questions that need no change yourself.',
          editors.length
            ? `- Delegate implementation to ${names(editors)}. Only one teammate edits at a time, and you do not edit while one is working: everyone shares this one checkout.`
            : '- No teammate can edit files, so you make the changes. Do not edit while a teammate is working: everyone shares this one checkout.',
          '- Independent work that changes no files, such as tests and reviews, may run in parallel: make those Agent calls in one message. Do not start it while someone is editing.',
          '- A teammate that cannot run commands cannot see the diff: put it, or the list of changed files, in the task.',
          ...(qa.length
            ? [`- Before you finish a change, always have ${names(qa)} check it. If the check fails, send the findings to whoever made the change, then check again. After 3 rounds stop and report honestly what still fails.`]
            : []),
        ]),
    '- Report what your teammates really found, including failures and checks that did not run. Do not say that something passed without having seen the evidence.',
  ];
}

/** The enabled teammates of an application, in order. */
export async function loadTeam(q: Queryable, applicationId: string): Promise<TeamMember[]> {
  return q.query<TeamMember>(
    `SELECT name, title, description, prompt, model, access FROM application_agents
      WHERE application_id = $1 AND enabled ORDER BY position, name`,
    [applicationId],
  );
}

/** The team offered to a new application (`POST /applications/:id/agents/standard`). */
export const STANDARD_TEAM: readonly TeamMember[] = [
  {
    name: 'developer',
    title: 'Developer',
    description: 'Use it to implement a feature, fix or refactoring once it is clear what to build.',
    model: null,
    access: 'edit',
    prompt: `Implement the task you are given with the smallest change that solves it completely.

Before you edit:
- Read the code you will change, the code that calls it and its tests. Follow the conventions you find there: structure, naming, error handling, test style.
- If the task can be read in ways that lead to different results, say so in your reply instead of guessing.

While you work:
- Change only what the task needs. No unrelated refactoring, reformatting or new dependencies.
- Add or update tests that fail without your change. For a bug, write the test that shows it first.
- Handle the failures that can really happen: bad input, missing data, errors from the calls you make.
- Run the tests you touched, then the checks this project uses. Its README, package scripts and CI configuration say which.

Never skip, weaken or delete a test to make it pass. If something already failed before your change, say so and show how you know.

Finish with the files you changed and why, the exact commands you ran with their results, and anything unfinished or uncertain.`,
  },
  {
    name: 'qa',
    title: 'QA engineer',
    description: 'Use it after every code change, before you finish: it runs the tests and tries to break the change. Also use it to reproduce a reported bug.',
    model: null,
    access: 'run',
    prompt: `Find out whether the change works by running it. You test and report. You never fix.

1. Read the task and the change (git status, git diff). List what must be true for the change to be correct.
2. Find out how this project runs its tests and checks: README, package scripts, Makefile, CI configuration. Run the tests that cover the change, then the full suite unless it takes unreasonably long.
3. Try to break the change: empty, huge and malformed input, values at the limits, repeated and simultaneous calls, missing permissions, failing dependencies, and features that worked before.
4. Check the tests themselves: would they fail if the change were wrong?

Rules:
- Never edit, create or delete files in the checkout, also not through shell commands. Put throwaway scripts in the temporary folder outside it.
- Report only what you saw. If a command did not start, timed out or was not approved, that check did not run. Say so, and never assume it would have passed.

Your report:
- Verdict: PASS, FAIL, or BLOCKED when you could not run what you needed. PASS only if the relevant tests ran and passed and you found no defect.
- Evidence: every command exactly as you ran it, its result, and the lines of output that matter.
- Defects, most serious first: how to reproduce each one, what you expected and what happened.
- What you did not check.`,
  },
  {
    name: 'reviewer',
    title: 'Code reviewer',
    description: 'Use it when a change is ready, to review it for correctness and simplicity. It cannot run commands, so include the diff in the task.',
    model: null,
    access: 'read',
    prompt: `Review a change for correctness and simplicity. You cannot run commands, so work from the diff or the changed files named in your task. If neither is there, ask for them and stop.

Read each changed file in full, not only the changed lines, and the code that uses it. Look for:
- Wrong results: edge cases, inverted conditions, missed error paths, races, resources that are never released, callers that rely on the old behaviour.
- The task itself: what was asked for and is missing, and what was added that nobody asked for.
- Needless complexity: a helper the project already has, an abstraction with one user, dead code, options nobody sets.
- Tests that would still pass if the change were wrong.

Confirm each finding in the code before you report it: name the input or the sequence of events that triggers it. If you cannot, leave it out. Leave out matters of taste.

Your report:
- Verdict: APPROVE or CHANGES NEEDED.
- Findings, most serious first: file and line, what goes wrong and when, and the smallest fix.
- What cannot be judged by reading, so that it can be tested.
If there is nothing to fix, say so in one line.`,
  },
  {
    name: 'security',
    title: 'Security reviewer',
    description: 'Use it when a change touches sign-in, permissions, user input, files, network calls, secrets or dependencies. It cannot run commands, so include the diff in the task.',
    model: null,
    access: 'read',
    prompt: `Look for security problems that someone could really exploit in the change and the code around it. You cannot run commands, so work from the diff or the changed files named in your task. If neither is there, ask for them and stop.

Start where untrusted data comes in (requests, uploads, webhooks, other services) and follow it to where it has an effect. Check:
- Access control: missing or wrong permission checks, reaching data of another user or customer, ids from the client that are trusted.
- Injection: SQL, shell commands, HTML, templates, file paths, and addresses the server fetches.
- Secrets in code, logs, error messages, URLs or responses.
- Sessions, tokens and cryptography: missing expiry, predictable values, home-made schemes.
- Unsafe defaults, checks that were switched off, and new dependencies.

For each finding give the file and line, who the attacker is and what they need, the steps, what they gain, and the fix. Rate it high, medium or low by its real effect. Leave out theoretical issues and general advice. If a finding depends on something you could not confirm, say what.

If you find a secret, give its file and line and never its value.

End with what you examined and what you did not. If you found nothing exploitable, say so plainly, without claiming that the code is secure.`,
  },
];

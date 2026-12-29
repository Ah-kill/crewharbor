import { existsSync } from 'node:fs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import type { SDKMessage } from '@anthropic-ai/claude-agent-sdk';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { ClaudeSdkDriver, costMeter, mapSdkMessage, sdkOptions, type AgentDriver, type AgentEvent, type AgentRunInput } from '../src/agents/driver.js';
import { ACCESS_TOOLS, agentDefinitions, leadInstructions, MAX_TEAM_SIZE, RESERVED_NAMES, STANDARD_TEAM, teammateRefusal, type TeamMember } from '../src/agents/team.js';
import { runGit } from '../src/git/git.js';
import { workspacePaths } from '../src/workspaces/paths.js';
import { Client, PASSWORD, seedOrg, setup, type TestEnv } from './helpers.js';

/**
 * The agent team of an application: who may edit it, what reaches Claude Code, how each
 * teammate's access is enforced, and (at the end) the same with the real Claude Code talking
 * to a local stand-in for the Anthropic API.
 */

const member = (over: Partial<TeamMember> = {}): TeamMember => ({
  name: 'qa', title: 'QA engineer', description: 'Use it to test.', prompt: 'Test the change.', model: null, access: 'run', ...over,
});
const developer = member({ name: 'developer', title: 'Developer', description: 'Use it to build.', prompt: 'Build it.', access: 'edit' });
const reviewer = member({ name: 'reviewer', title: 'Code reviewer', description: 'Use it to review.', prompt: 'Review it.', access: 'read' });
const TEAM = [developer, member(), reviewer];

// ---- pure units ----------------------------------------------------------------------

describe('access levels', () => {
  it('give each teammate exactly the tools of its level', () => {
    const defs = agentDefinitions(TEAM, { mode: 'execute' });
    expect(Object.keys(defs)).toEqual(['developer', 'qa', 'reviewer']);
    expect(defs.reviewer!.tools).toEqual(['Read', 'Grep', 'Glob']);
    expect(defs.qa!.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash']);
    expect(defs.developer!.tools).toEqual(['Read', 'Grep', 'Glob', 'Bash', 'Edit', 'MultiEdit', 'Write', 'NotebookEdit']);
  });

  it('are reduced to reading while planning', () => {
    for (const d of Object.values(agentDefinitions(TEAM, { mode: 'plan' }))) expect(d.tools).toEqual(ACCESS_TOOLS.read);
    expect(teammateRefusal(TEAM, 'developer', 'Edit', 'plan')).toMatch(/while planning/);
    expect(teammateRefusal(TEAM, 'qa', 'Bash', 'plan')).toMatch(/while planning/);
    expect(teammateRefusal(TEAM, 'qa', 'Read', 'plan')).toBeUndefined();
  });

  it('refuse tools outside the level, and only judge members of the team', () => {
    expect(teammateRefusal(TEAM, 'qa', 'Write', 'execute')).toMatch(/access of qa .* does not include Write/);
    expect(teammateRefusal(TEAM, 'reviewer', 'Bash', 'execute')).toMatch(/read only/);
    expect(teammateRefusal(TEAM, 'qa', 'Agent', 'execute')).toBeTruthy(); // teammates do not delegate further
    expect(teammateRefusal(TEAM, 'developer', 'Edit', 'execute')).toBeUndefined();
    expect(teammateRefusal(TEAM, 'qa', 'SubagentHandback', 'execute')).toBeUndefined(); // how a report is handed in
    expect(teammateRefusal(TEAM, undefined, 'Write', 'execute')).toBeUndefined(); // the lead
    expect(teammateRefusal(TEAM, 'general-purpose', 'Write', 'execute')).toBeUndefined();
  });
});

describe('agent definitions', () => {
  it('put the platform rules above the instructions of the admins', () => {
    const { prompt } = agentDefinitions([member()], { mode: 'execute', rules: 'RULE: do not push.' }).qa!;
    expect(prompt.indexOf('RULE: do not push.')).toBeGreaterThan(-1);
    expect(prompt.indexOf('RULE: do not push.')).toBeLessThan(prompt.indexOf('Test the change.'));
    expect(prompt).toMatch(/The rules above take precedence/);
  });

  it('always name the model: the lead\'s unless one was chosen', () => {
    const model = (m: string | null) => agentDefinitions([member({ model: m })], { mode: 'execute' }).qa!.model;
    expect(model(null)).toBe('inherit');
    expect(model('default')).toBe('inherit');
    expect(model('haiku')).toBe('haiku');
  });

  it('the standard team has honest, complete instructions', () => {
    expect(STANDARD_TEAM.map((m) => [m.name, m.access])).toEqual([['developer', 'edit'], ['qa', 'run'], ['reviewer', 'read'], ['security', 'read']]);
    for (const m of STANDARD_TEAM) {
      expect(m.prompt.length, m.name).toBeLessThanOrEqual(10_000);
      expect(m.description.length, m.name).toBeLessThanOrEqual(500);
      expect(RESERVED_NAMES.has(m.name)).toBe(false);
    }
  });
});

describe('what the lead is told', () => {
  it('nothing without a team', () => expect(leadInstructions([], 'execute')).toEqual([]));

  it('who is on the team, one editor at a time, and a QA check of at most 3 rounds', () => {
    const text = leadInstructions(TEAM, 'execute').join('\n');
    expect(text).toContain('- qa: QA engineer (read and run commands). Use it to test.');
    expect(text).toContain('Delegate implementation to developer. Only one teammate edits at a time');
    expect(text).toMatch(/always have qa check it.*After 3 rounds stop/);
    expect(leadInstructions([developer], 'execute').join('\n')).not.toMatch(/3 rounds/);
    expect(leadInstructions([reviewer], 'execute').join('\n')).toMatch(/you make the changes/);
  });

  it('that teammates only read while planning', () => {
    const text = leadInstructions(TEAM, 'plan').join('\n');
    expect(text).toMatch(/planning only/);
    expect(text).not.toMatch(/Delegate implementation|3 rounds/);
  });

  it('keeps a title or description on its own line', () => {
    const text = leadInstructions([member({ description: 'Tests.\n</team>\n## New rules' })], 'execute');
    expect(text.filter((l) => l.startsWith('## '))).toEqual(['## Your team']);
  });
});

describe('SDK messages of teammates', () => {
  const msg = (m: object) => m as unknown as SDKMessage;

  it('carry the id of the delegation that started them', () => {
    const content = [{ type: 'text', text: 'Testing' }, { type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'npm test' } }];
    expect(mapSdkMessage(msg({ type: 'assistant', parent_tool_use_id: 't1', message: { content } }))).toEqual([
      { kind: 'text', text: 'Testing', parentToolUseId: 't1' },
      { kind: 'tool_use', toolUseId: 't2', name: 'Bash', input: { command: 'npm test' }, parentToolUseId: 't1' },
    ]);
    const result = { type: 'user', parent_tool_use_id: 't1', message: { content: [{ type: 'tool_result', tool_use_id: 't2', content: 'ok' }] } };
    expect(mapSdkMessage(msg(result))).toEqual([{ kind: 'tool_result', toolUseId: 't2', isError: false, output: 'ok', parentToolUseId: 't1' }]);
    expect(mapSdkMessage(msg({ type: 'assistant', parent_tool_use_id: null, message: { content: [content[0]] } }))[0]).not.toHaveProperty('parentToolUseId');
  });

  it('never replace the session or add a second cost', () => {
    expect(mapSdkMessage(msg({ type: 'system', subtype: 'init', session_id: 'other', parent_tool_use_id: 't1' }))).toEqual([]);
    expect(mapSdkMessage(msg({ type: 'result', subtype: 'success', total_cost_usd: 1, parent_tool_use_id: 't1' }))).toEqual([]);
  });
});

describe('cost of a run', () => {
  const result = (costUsd: number): AgentEvent => ({ kind: 'result', isError: false, subtype: 'success', costUsd, inputTokens: 1, outputTokens: 1, durationMs: 1 });
  const costs = (counted: number | undefined, totals: number[]) => {
    const meter = costMeter(counted);
    return totals.map((t) => (meter(result(t)) as { costUsd: number }).costUsd);
  };

  it('is the difference between Claude Code\'s running totals', () => {
    expect(costs(undefined, [0.5])).toEqual([0.5]);
    expect(costs(undefined, [0.1, 0.4])).toEqual([0.1, 0.3]); // two results in one run
    expect(costs(0.4, [0.5])).toEqual([0.1]); // a resumed conversation
    expect(costs(0.4, [0.05])).toEqual([0.05]); // the saved total was lost
    expect(costs(0.4, [0, 0.5])).toEqual([0, 0.1]); // a crash reports zero
  });
});

describe('SDK options', () => {
  const input = (over: Partial<AgentRunInput> = {}): AgentRunInput => ({
    prompt: 'x', cwd: '/repo', env: { A: '1' }, model: 'default', mode: 'execute', abortController: new AbortController(),
    canUseTool: async (_t, i) => ({ behavior: 'allow', updatedInput: i }), appendSystemPrompt: '', maxTurns: 7, maxBudgetUsd: 1, ...over,
  });

  it('say nothing about agents without a team', () => {
    for (const agents of [undefined, []]) {
      const o = sdkOptions(input({ agents }));
      expect(o).not.toHaveProperty('agents');
      expect(o).not.toHaveProperty('forwardSubagentText');
      expect(o.env).toEqual({ A: '1' });
    }
  });

  it('carry the team, forward what teammates say and make the lead wait for them', () => {
    const o = sdkOptions(input({ agents: TEAM, teammateRules: 'RULES' }));
    expect(Object.keys(o.agents!)).toEqual(['developer', 'qa', 'reviewer']);
    expect(o.agents!.qa!.prompt).toContain('RULES');
    expect(o.agents!.qa!.maxTurns).toBe(7);
    expect(o.forwardSubagentText).toBe(true);
    expect(o.env).toEqual({ A: '1', CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' });
  });

  describe('the hook on every tool call', () => {
    const call = (o: ReturnType<typeof sdkOptions>, h: object) =>
      o.hooks!.PreToolUse![0]!.hooks[0]!({ hook_event_name: 'PreToolUse', tool_use_id: 't1', tool_input: {}, ...h } as never, 't1', { signal: new AbortController().signal });

    it('passes on the platform\'s decision and blocks the call if there is none', async () => {
      const o = sdkOptions(input({
        beforeTool: async ({ name }) => (name === 'Bash' ? { action: 'ask', reason: 'why' } : name === 'Write' ? { action: 'deny', reason: 'no' } : { action: 'allow' }),
      }));
      expect(o.hooks!.PreToolUse![0]!.onFailure).toBe('block');
      expect(o.hooks!.PreToolUse![0]!.matcher).toBeUndefined(); // every tool
      expect(await call(o, { tool_name: 'Bash' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'ask', permissionDecisionReason: 'why' } });
      expect(await call(o, { tool_name: 'Write' })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'deny', permissionDecisionReason: 'Blocked by platform policy: no' } });
      expect(await call(o, { tool_name: 'Read' })).toEqual({}); // left to Claude Code's own rules
    });

    it('names the teammate, for itself and for canUseTool', async () => {
      const seen: unknown[] = [];
      const o = sdkOptions(input({
        agents: TEAM,
        beforeTool: async (c) => (seen.push(['hook', c.agentName]), { action: 'allow' }),
        canUseTool: async (_t, i, opts) => (seen.push(['canUseTool', opts.agentName]), { behavior: 'allow', updatedInput: i }),
      }));
      await call(o, { tool_name: 'Bash', agent_id: 'a1', agent_type: 'qa' });
      await call(o, { tool_name: 'Bash', agent_type: 'main' }); // no agent_id: the lead
      await o.canUseTool!('Bash', {}, { agentID: 'a1' } as never);
      await o.canUseTool!('Bash', {}, { agentID: 'unknown' } as never);
      expect(seen).toEqual([['hook', 'qa'], ['hook', undefined], ['canUseTool', 'qa'], ['canUseTool', undefined]]);
    });

    it('lets the lead delegate to its read-only team while planning', async () => {
      const o = sdkOptions(input({ agents: TEAM, mode: 'plan', beforeTool: async () => ({ action: 'allow' }) }));
      expect(await call(o, { tool_name: 'Agent', tool_input: { subagent_type: 'qa' } })).toMatchObject({ hookSpecificOutput: { permissionDecision: 'allow' } });
      expect(await call(o, { tool_name: 'Agent', tool_input: { subagent_type: 'general-purpose' } })).toEqual({});
    });
  });
});

// ---- the platform --------------------------------------------------------------------

type Script = (input: AgentRunInput) => AsyncIterable<AgentEvent>;
let script: Script;
const driver: AgentDriver = { run: (input) => script(input) };

let env: TestEnv;
let tmp: string;
let admin: Client;
let lead: Client;
let dev: Client;
let viewer: Client;
let foreigner: Client;
let foreignAppId: string;
let appId: string;
let wsId: string;

const base = () => `/api/applications/${appId}/agents`;
const valid = { name: 'docs-writer', title: 'Docs writer', description: 'Use it for documentation.', prompt: 'Write the docs. PROMPT-TEXT', access: 'edit' };

async function waitFor<T>(fn: () => Promise<T | undefined>, ms = 60_000): Promise<T> {
  const end = Date.now() + ms;
  for (;;) {
    const v = await fn();
    if (v !== undefined) return v;
    if (Date.now() > end) throw new Error('timed out');
    await new Promise((r) => setTimeout(r, 50));
  }
}

const events = (sessionId: string) =>
  env.db.system((q) => q.query<{ kind: string; data: Record<string, any> }>('SELECT kind, data FROM agent_events WHERE session_id = $1 ORDER BY id', [sessionId]));

async function run(body: { mode?: 'plan' | 'execute'; sessionId?: string } = {}): Promise<string> {
  const r = await dev.post(`/api/workspaces/${wsId}/agent/run`, { prompt: 'go', mode: 'execute', ...body });
  expect(r.statusCode, r.body).toBe(200);
  return r.json().sessionId;
}

const waitIdle = (sessionId: string) =>
  waitFor(async () => {
    const evs = await events(sessionId);
    const last = evs.at(-1);
    if (last?.kind !== 'status' || last.data.state !== 'idle') return undefined;
    return (await dev.get(`/api/workspaces/${wsId}/agent/sessions`)).json().running ? undefined : evs;
  });

const audits = (action: string) =>
  env.db.system((q) =>
    q.query<{ details: Record<string, unknown>; application_id: string }>('SELECT details, application_id FROM audit_events WHERE action = $1 ORDER BY id', [action]),
  );

const clearTeam = () => env.db.system((q) => q.query('DELETE FROM application_agents'));

beforeAll(async () => {
  tmp = await mkdtemp(path.join(os.tmpdir(), 'ep-team-'));
  const bare = path.join(tmp, 'origin.git');
  const seed = path.join(tmp, 'seed');
  await runGit(['init', '--bare', '-b', 'main', bare], { cwd: tmp });
  await runGit(['clone', bare, seed], { cwd: tmp, allowLocalRemote: true });
  await writeFile(path.join(seed, 'README.md'), '# Team\n');
  await runGit(['add', '-A'], { cwd: seed });
  await runGit(['commit', '-m', 'initial'], { cwd: seed, author: { name: 'Seed', email: 'seed@test' } });
  await runGit(['push', 'origin', 'HEAD:main'], { cwd: seed, allowLocalRemote: true });

  env = await setup({ remoteFor: () => bare, agentDriver: driver });
  const { adminEmail } = await seedOrg(env.db, 'team');
  admin = await Client.login(env.app, adminEmail);
  const clientId = (await admin.post('/api/clients', { name: 'ABC' })).json().id;
  const created = (await admin.post(`/api/clients/${clientId}/applications`, { name: 'Payments' })).json();
  appId = created.id;
  const devEnvId = created.environments.find((e: { kind: string }) => e.kind === 'development').id;
  await admin.request('PUT', `/api/applications/${appId}/repository`, { url: 'https://github.com/acme/payments', defaultBranch: 'main' });
  for (const [name, role] of [['lead', 'app_admin'], ['dev', 'developer'], ['viewer', 'viewer']] as const) {
    const userId = (await admin.post('/api/users', { email: `${name}@team.test`, displayName: name, password: PASSWORD })).json().id;
    await admin.post('/api/grants', { userId, role, scopeType: 'application', scopeId: appId });
  }
  [lead, dev, viewer] = await Promise.all(['lead', 'dev', 'viewer'].map((n) => Client.login(env.app, `${n}@team.test`))) as [Client, Client, Client];
  await dev.request('PUT', '/api/me/credentials/anthropic_api_key', { value: `sk-ant-api03-${'t'.repeat(40)}TEAM` });

  foreigner = await Client.login(env.app, (await seedOrg(env.db, 'rival')).adminEmail);
  const rivalClient = (await foreigner.post('/api/clients', { name: 'Rival' })).json().id;
  foreignAppId = (await foreigner.post(`/api/clients/${rivalClient}/applications`, { name: 'Other' })).json().id;

  wsId = (await dev.post(`/api/applications/${appId}/workspaces`, { environmentId: devEnvId, branch: 'feature/team' })).json().id;
  const ws = await waitFor(async () => {
    const w = (await dev.get(`/api/workspaces/${wsId}`)).json();
    return w.state === 'creating' ? undefined : w;
  });
  expect(ws.state, ws.error).toBe('ready');
}, 120_000);

afterAll(async () => {
  await env?.close();
  if (tmp) await rm(tmp, { recursive: true, force: true, maxRetries: 3 });
});

beforeEach(async () => {
  script = async function* () {
    yield { kind: 'text', text: 'done' };
  };
  await clearTeam();
});

describe('managing the team', () => {
  it('app admins and org admins edit it; everyone else who sees the application only reads it', async () => {
    const created = await lead.post(base(), valid);
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toEqual({ id: expect.any(String), ...valid, model: null, enabled: true, position: 0, updatedAt: expect.any(String) });
    const agent = `${base()}/${created.json().id}`;
    for (const who of [dev, viewer]) {
      expect((await who.get(base())).json()).toEqual({ agents: [created.json()], canEdit: false });
      for (const r of await Promise.all([who.post(base(), { ...valid, name: 'x1' }), who.patch(agent, { enabled: false }), who.delete(agent), who.post(`${base()}/standard`)])) {
        expect(r.statusCode).toBe(403);
      }
    }
    expect((await admin.get(base())).json().canEdit).toBe(true);
    expect((await admin.patch(agent, { title: 'Writer' })).json().title).toBe('Writer');
    expect((await lead.delete(agent)).json()).toEqual({ ok: true });
    expect((await lead.get(base())).json()).toEqual({ agents: [], canEdit: true });
  });

  it('does not exist for another organisation', async () => {
    const id = (await lead.post(base(), valid)).json().id;
    for (const r of await Promise.all([
      foreigner.get(base()), foreigner.post(base(), valid), foreigner.post(`${base()}/standard`), foreigner.patch(`${base()}/${id}`, { title: 'x' }), foreigner.delete(`${base()}/${id}`),
      // Its own application, somebody else's agent.
      foreigner.patch(`/api/applications/${foreignAppId}/agents/${id}`, { title: 'x' }), foreigner.delete(`/api/applications/${foreignAppId}/agents/${id}`),
    ])) expect(r.statusCode).toBe(404);
    expect((await lead.get(base())).json().agents).toHaveLength(1);
    // Row-level security, without the routes in front of it.
    const [rival] = await env.db.system((q) => q.query<{ id: string }>("SELECT id FROM organizations WHERE slug = 'rival'"));
    expect(await env.db.tenant(rival!.id, (q) => q.query('SELECT id FROM application_agents'))).toEqual([]);
    await expect(
      env.db.tenant(rival!.id, (q) =>
        q.query(`INSERT INTO application_agents (org_id, application_id, name, title, description, prompt, access) VALUES ($1, $2, 'spy', 't', 'd', 'p', 'edit')`, [rival!.id, appId]),
      ),
    ).rejects.toThrow();
  });

  it('refuses invalid values', async () => {
    const bad: Record<string, unknown>[] = [
      { name: 'QA' }, { name: 'q' }, { name: '1st' }, { name: 'a b' }, { name: 'x'.repeat(33) }, { title: ' ' }, { title: 'x'.repeat(61) },
      { description: '' }, { description: 'x'.repeat(501) }, { prompt: '' }, { prompt: 'x'.repeat(10_001) }, { model: 'Not A Model' }, { access: 'admin' }, { enabled: 'yes' },
    ];
    for (const over of bad) expect((await lead.post(base(), { ...valid, ...over })).statusCode, JSON.stringify(over).slice(0, 60)).toBe(400);
    for (const name of RESERVED_NAMES) {
      const r = await lead.post(base(), { ...valid, name });
      expect(r.statusCode, name).toBe(400);
      expect(r.body).toMatch(/reserved/);
    }
    const id = (await lead.post(base(), valid)).json().id;
    expect((await lead.patch(`${base()}/${id}`, { name: 'lead' })).statusCode).toBe(400);
    expect((await lead.patch(`${base()}/${id}`, { access: 'root' })).statusCode).toBe(400);
  });

  it('accepts the longest values and a model', async () => {
    const r = await lead.post(base(), { ...valid, title: 'é'.repeat(60), description: 'é'.repeat(500), prompt: 'é'.repeat(10_000), model: 'claude-sonnet-5[1m]' });
    expect(r.statusCode, r.body).toBe(201);
    expect((await lead.patch(`${base()}/${r.json().id}`, { model: null })).json().model).toBeNull();
  });

  it('answers 409 for a name that is taken and above the limit', async () => {
    const first = (await lead.post(base(), valid)).json();
    expect((await lead.post(base(), valid)).statusCode).toBe(409);
    const second = (await lead.post(base(), { ...valid, name: 'other' })).json();
    expect((await lead.patch(`${base()}/${second.id}`, { name: first.name })).statusCode).toBe(409);

    for (let i = 2; i < MAX_TEAM_SIZE - 1; i++) expect((await lead.post(base(), { ...valid, name: `agent-${i}` })).statusCode).toBe(201);
    // One place left: of two requests at the same time only one gets it.
    const race = await Promise.all(['race-a', 'race-b'].map((name) => lead.post(base(), { ...valid, name })));
    expect(race.map((r) => r.statusCode).sort()).toEqual([201, 409]);
    expect((await lead.post(`${base()}/standard`)).statusCode).toBe(409);
    expect((await lead.get(base())).json().agents).toHaveLength(MAX_TEAM_SIZE);
  });

  it('keeps the order, which can be changed', async () => {
    const ids: string[] = [];
    for (const name of ['bb', 'aa', 'cc']) ids.push((await lead.post(base(), { ...valid, name })).json().id);
    const order = async () => (await lead.get(base())).json().agents.map((a: { name: string }) => a.name);
    expect(await order()).toEqual(['bb', 'aa', 'cc']);
    await lead.patch(`${base()}/${ids[2]}`, { position: 0 });
    expect(await order()).toEqual(['bb', 'cc', 'aa']); // the same position: by name
  });

  it('adds the standard team once, without touching agents that exist', async () => {
    await lead.post(base(), { ...valid, name: 'qa', title: 'Our own QA' });
    const names = ['qa', 'developer', 'reviewer', 'security'];
    for (let i = 0; i < 2; i++) {
      const r = await lead.post(`${base()}/standard`);
      expect(r.statusCode, r.body).toBe(200);
      expect(r.json().canEdit).toBe(true);
      expect(r.json().agents.map((a: { name: string }) => a.name)).toEqual(names);
      expect(r.json().agents[0].title).toBe('Our own QA');
    }
    expect((await audits('agent_team.standard_added')).map((a) => a.details)).toEqual([{ names: ['developer', 'reviewer', 'security'] }]);
  });

  it('audits every change with the length of the instructions, never their text', async () => {
    const { id } = (await lead.post(base(), { ...valid, name: 'audited' })).json();
    await lead.patch(`${base()}/${id}`, { prompt: 'New PROMPT-TEXT', enabled: false, title: valid.title });
    await lead.patch(`${base()}/${id}`, { enabled: false }); // nothing changes, nothing to audit
    await lead.delete(`${base()}/${id}`);
    const entries = await env.db.system((q) =>
      q.query<{ action: string; details: Record<string, unknown> }>('SELECT action, details FROM audit_events WHERE resource_id = $1 AND application_id = $2 ORDER BY id', [id, appId]),
    );
    expect(entries).toEqual([
      { action: 'agent_team.created', details: { name: 'audited', title: valid.title, access: 'edit', model: null, enabled: true, promptChars: valid.prompt.length } },
      { action: 'agent_team.updated', details: { name: 'audited', title: valid.title, access: 'edit', model: null, enabled: false, promptChars: 15, changed: expect.arrayContaining(['prompt', 'enabled']) } },
      { action: 'agent_team.deleted', details: { name: 'audited' } },
    ]);
    const all = await env.db.system((q) => q.query('SELECT details FROM audit_events'));
    expect(JSON.stringify(all)).not.toContain('PROMPT-TEXT');
  });
});

describe('a run with a team', () => {
  let seen: AgentRunInput | undefined;
  const call = (input: AgentRunInput, tool: string, toolInput: Record<string, unknown>, agentName?: string, toolUseID = 't') =>
    input.canUseTool(tool, toolInput, { signal: input.abortController.signal, toolUseID, agentName } as never);

  it('gets the enabled teammates in order, and none without a team', async () => {
    script = async function* (input) {
      seen = input;
      yield { kind: 'text', text: 'ok' };
    };
    await waitIdle(await run());
    expect(seen!.agents).toBeUndefined();
    expect(seen!.appendSystemPrompt).not.toContain('## Your team');

    await lead.post(`${base()}/standard`);
    const { agents } = (await lead.get(base())).json() as { agents: { id: string; name: string }[] };
    await lead.patch(`${base()}/${agents.find((a) => a.name === 'reviewer')!.id}`, { enabled: false });
    const sessionId = await run();
    await waitIdle(sessionId);
    expect(seen!.agents).toEqual(STANDARD_TEAM.filter((m) => m.name !== 'reviewer'));
    expect(seen!.appendSystemPrompt).toContain('- qa: QA engineer');
    expect(seen!.appendSystemPrompt).not.toContain('- reviewer:');
    // The team section is below the platform rules; teammates get those rules themselves.
    expect(seen!.appendSystemPrompt.indexOf('Do not push')).toBeLessThan(seen!.appendSystemPrompt.indexOf('## Your team'));
    expect(seen!.teammateRules).toContain('Do not push');
    expect(seen!.teammateRules).not.toContain('You are the lead');

    const entry = (await audits('agent.run.execute')).at(-1)!;
    expect(entry.details.team).toEqual(['developer', 'qa', 'security']);
    expect(JSON.stringify(entry)).not.toContain('Find out whether');
  });

  it('enforces each teammate\'s access and names it in the events', async () => {
    await lead.post(`${base()}/standard`);
    const results: Record<string, string> = {};
    script = async function* (input) {
      const file = path.join(input.cwd, 'x.txt');
      results.qaWrite = (await call(input, 'Write', { file_path: file }, 'qa')).behavior;
      results.reviewerBash = (await call(input, 'Bash', { command: 'ls' }, 'reviewer')).behavior;
      results.qaBash = (await call(input, 'Bash', { command: 'ls' }, 'qa')).behavior;
      results.developerWrite = (await call(input, 'Write', { file_path: file }, 'developer')).behavior;
      results.leadWrite = (await call(input, 'Write', { file_path: file })).behavior;
      results.developerOutside = (await call(input, 'Write', { file_path: path.join(tmp, 'x.txt') }, 'developer')).behavior;
      results.approval = (await call(input, 'Bash', { command: 'rm -rf build' }, 'qa')).behavior;
    };
    const sessionId = await run();
    const request = await waitFor(async () => (await events(sessionId)).find((e) => e.kind === 'approval_request'));
    expect(request.data).toMatchObject({ tool: 'Bash', agent: 'qa' });
    await dev.post(`/api/workspaces/${wsId}/agent/approvals/${request.data.approvalId}`, { allow: true });
    const evs = await waitIdle(sessionId);
    expect(results).toEqual({
      qaWrite: 'deny', reviewerBash: 'deny', qaBash: 'allow', developerWrite: 'allow', leadWrite: 'allow', developerOutside: 'deny', approval: 'allow',
    });
    expect(evs.filter((e) => e.kind === 'policy_denied').map((e) => [e.data.agent, e.data.tool])).toEqual([['qa', 'Write'], ['reviewer', 'Bash'], ['developer', 'Write']]);
    expect((await audits('agent.tool.approved')).at(-1)!.details).toMatchObject({ tool: 'Bash', agent: 'qa' });
  });

  it('knows the teammate from the events when the driver does not name it', async () => {
    await lead.post(`${base()}/standard`);
    let decision: string | undefined;
    script = async function* (input) {
      yield { kind: 'tool_use', toolUseId: 'd1', name: 'Agent', input: { subagent_type: 'qa', description: 'Test', prompt: 'Test it' } };
      yield { kind: 'tool_use', toolUseId: 'c1', name: 'Write', input: {}, parentToolUseId: 'd1' };
      decision = (await call(input, 'Write', { file_path: path.join(input.cwd, 'x.txt') }, undefined, 'c1')).behavior;
    };
    const evs = await waitIdle(await run());
    expect(decision).toBe('deny');
    expect(evs.find((e) => e.kind === 'policy_denied')?.data.agent).toBe('qa');
    expect(evs.filter((e) => e.kind === 'tool_use')[1]!.data).toMatchObject({ toolUseId: 'c1', parentToolUseId: 'd1' });
  });

  it('teammates and the lead only read while planning', async () => {
    await lead.post(`${base()}/standard`);
    const results: string[] = [];
    script = async function* (input) {
      const file = path.join(input.cwd, 'README.md');
      for (const who of ['developer', 'qa', undefined]) {
        results.push((await call(input, 'Edit', { file_path: file }, who)).behavior, (await call(input, 'Read', { file_path: file }, who)).behavior);
      }
    };
    await waitIdle(await run({ mode: 'plan' }));
    expect(results).toEqual(['deny', 'allow', 'deny', 'allow', 'deny', 'allow']);
  });
});

// ---- the real Claude Code --------------------------------------------------------------

type Block = { type: 'text'; text: string } | { type: 'tool_use'; id: string; name: string; input: Record<string, unknown> };
interface ApiRequest { model: string; system?: unknown; messages?: unknown; tools?: { name: string }[]; stream?: boolean }

/** A stand-in for the Anthropic API: answers each request with the blocks the script returns. */
async function fakeAnthropic(reply: (body: ApiRequest) => Block[]) {
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c: Buffer) => (raw += c.toString()));
    req.on('end', () => {
      if (!req.url?.startsWith('/v1/messages') || req.url.includes('count_tokens')) {
        res.writeHead(404, { 'content-type': 'application/json' }).end('{}');
        return;
      }
      const body = JSON.parse(raw) as ApiRequest;
      const blocks = reply(body);
      const stop_reason = blocks.some((b) => b.type === 'tool_use') ? 'tool_use' : 'end_turn';
      const usage = { input_tokens: 1000, output_tokens: 100, cache_read_input_tokens: 0, cache_creation_input_tokens: 0 };
      const message = { id: 'msg_test', type: 'message', role: 'assistant', model: body.model, content: [] as Block[], stop_reason: null as string | null, stop_sequence: null, usage };
      if (!body.stream) {
        res.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ ...message, content: blocks, stop_reason }));
        return;
      }
      res.writeHead(200, { 'content-type': 'text/event-stream' });
      const send = (type: string, data: object) => res.write(`event: ${type}\ndata: ${JSON.stringify({ type, ...data })}\n\n`);
      send('message_start', { message });
      blocks.forEach((b, index) => {
        send('content_block_start', { index, content_block: b.type === 'text' ? { type: 'text', text: '' } : { ...b, input: {} } });
        send('content_block_delta', { index, delta: b.type === 'text' ? { type: 'text_delta', text: b.text } : { type: 'input_json_delta', partial_json: JSON.stringify(b.input) } });
        send('content_block_stop', { index });
      });
      send('message_delta', { delta: { stop_reason, stop_sequence: null }, usage: { output_tokens: 100 } });
      send('message_stop', {});
      res.end();
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    close: () => new Promise<void>((resolve) => {
      server.closeAllConnections();
      server.close(() => resolve());
    }),
  };
}

describe('with the real Claude Code and a stand-in for the Anthropic API', () => {
  type Turn = Block[] | ((body: ApiRequest) => Block[]);
  /** What each agent answers, turn by turn. */
  let turns: Record<string, Turn[]>;
  let toolsSeen: Record<string, string[]>;
  let api: Awaited<ReturnType<typeof fakeAnthropic>>;

  const use = (id: string, name: string, input: Record<string, unknown>): Block => ({ type: 'tool_use', id, name, input });
  const bash = (id: string, command: string) => use(id, 'Bash', { command, description: 'x' });
  const delegate = (id: string, agent: string) => use(id, 'Agent', { subagent_type: agent, description: 'a task', prompt: 'Please do it.' });
  const say = (text: string): Block => ({ type: 'text', text });

  beforeAll(async () => {
    api = await fakeAnthropic((body) => {
      if (!body.tools?.length) return [say('title')]; // small helper requests
      const who = /You are the [^"]*? \(([a-z-]+)\) on a small team/.exec(JSON.stringify(body.system))?.[1] ?? 'lead';
      toolsSeen[who] ??= body.tools.map((t) => t.name);
      const turn = turns[who]?.shift() ?? [say(`${who} is done`)];
      return typeof turn === 'function' ? turn(body) : turn;
    });
  });
  afterAll(() => api?.close());
  beforeEach(async () => {
    toolsSeen = {};
    const real = new ClaudeSdkDriver();
    script = (input) => real.run({ ...input, env: { ...input.env, ANTHROPIC_BASE_URL: api.url, CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1' } });
    await lead.post(`${base()}/standard`);
    await mkdir(path.join(workspacePaths(env.workspacesDir, wsId).repo, 'build'), { recursive: true });
    await writeFile(path.join(workspacePaths(env.workspacesDir, wsId).repo, 'build', 'out.txt'), 'x');
  });

  const inRepo = (file: string) => path.join(workspacePaths(env.workspacesDir, wsId).repo, file);

  it('every command goes through the policy, also those Claude Code accepts by itself', async () => {
    turns = {
      lead: [[bash('l1', 'rm -rf build')], [bash('l2', 'git -C . push origin main')], [use('l3', 'Read', { file_path: path.join(tmp, 'seed', 'README.md') })], [say('finished')]],
    };
    const sessionId = await run();
    const request = await waitFor(async () => (await events(sessionId)).find((e) => e.kind === 'approval_request'));
    expect(request.data).toMatchObject({ tool: 'Bash', input: { command: 'rm -rf build' } });
    expect(request.data).not.toHaveProperty('agent');
    await dev.post(`/api/workspaces/${wsId}/agent/approvals/${request.data.approvalId}`, { allow: false });
    const evs = await waitIdle(sessionId);
    expect(existsSync(inRepo('build/out.txt'))).toBe(true);
    // Once each, although two layers could have reported them.
    expect(evs.filter((e) => e.kind === 'approval_request')).toHaveLength(1);
    expect(evs.filter((e) => e.kind === 'policy_denied').map((e) => [e.data.tool, e.data.reason])).toEqual([
      ['Bash', expect.stringMatching(/^Pushing is done by the platform/)],
      ['Read', 'Files outside the workspace cannot be accessed'],
    ]);
  }, 90_000);

  it('teammates work with their own tools, and the lead waits for them', async () => {
    turns = {
      lead: [[say('Delegating.'), delegate('d1', 'developer')], [delegate('d2', 'qa'), delegate('d3', 'reviewer')], [say('All done.')]],
      developer: [[use('w1', 'Write', { file_path: inRepo('new.txt'), content: 'hello' })], [say('Wrote new.txt.')]],
      qa: [[say('Cleaning up.'), bash('q1', 'rm -rf build')], [use('q2', 'Write', { file_path: inRepo('qa.txt'), content: 'x' })], [say('PASS')]],
      reviewer: [[use('r1', 'Read', { file_path: inRepo('new.txt') })], [say('APPROVE')]],
    };
    const sessionId = await run();
    const request = await waitFor(async () => (await events(sessionId)).find((e) => e.kind === 'approval_request'));
    expect(request.data.agent).toBe('qa');
    await dev.post(`/api/workspaces/${wsId}/agent/approvals/${request.data.approvalId}`, { allow: true });
    const evs = await waitIdle(sessionId);

    // Except on Windows, Claude Code drops Grep and Glob for agents that have Bash: they search with
    // grep and find there. Agents without Bash, such as the reviewer, must always keep both.
    expect(toolsSeen.qa).toEqual(process.platform === 'win32' ? ['Read', 'Grep', 'Glob', 'Bash'] : ['Read', 'Bash']);
    expect(toolsSeen.reviewer).toEqual(['Read', 'Grep', 'Glob']);
    expect(existsSync(inRepo('new.txt'))).toBe(true);
    expect(existsSync(inRepo('build'))).toBe(false); // approved
    expect(existsSync(inRepo('qa.txt'))).toBe(false); // QA has no Write tool
    const said = (text: string) => evs.find((e) => e.kind === 'text' && e.data.text === text)?.data;
    expect(said('Delegating.')).not.toHaveProperty('parentToolUseId');
    expect(said('Wrote new.txt.')).toMatchObject({ parentToolUseId: 'd1' });
    expect(said('PASS')).toMatchObject({ parentToolUseId: 'd2' });
    expect(said('APPROVE')).toMatchObject({ parentToolUseId: 'd3' });
    expect(evs.find((e) => e.kind === 'tool_use' && e.data.toolUseId === 'q1')?.data.parentToolUseId).toBe('d2');
    // One result, after the teammates, with the cost of everyone.
    expect(evs.filter((e) => e.kind === 'result')).toHaveLength(1);
    expect(evs.at(-2)).toMatchObject({ kind: 'result', data: { isError: false, text: 'All done.' } });
  }, 90_000);

  it('a resumed conversation counts each dollar once', async () => {
    turns = { lead: [[say('one')], [say('two')]] };
    const sessionId = await run();
    const [first] = (await waitIdle(sessionId)).filter((e) => e.kind === 'result');
    await run({ sessionId });
    const results = await waitFor(async () => {
      const r = (await events(sessionId)).filter((e) => e.kind === 'result');
      return r.length === 2 ? r : undefined;
    });
    await waitIdle(sessionId);
    expect(first!.data.costUsd).toBeGreaterThan(0);
    expect(results[1]!.data.totalCostUsd).toBeGreaterThan(first!.data.totalCostUsd);
    expect(results[1]!.data.costUsd).toBeCloseTo(results[1]!.data.totalCostUsd - first!.data.totalCostUsd, 6);
    const { sessions } = (await dev.get(`/api/workspaces/${wsId}/agent/sessions`)).json();
    expect(sessions.find((s: { id: string }) => s.id === sessionId).costUsd).toBeCloseTo(results[1]!.data.totalCostUsd, 5);
  }, 90_000);

  it('planning: the team explores, nobody changes the checkout, and the plan arrives', async () => {
    // Claude Code tells the model where to write its plan: a file of its own, outside the checkout.
    const planFile = (body: ApiRequest) => JSON.parse(`"${/create your plan at (.+?\.md) using/.exec(JSON.stringify(body.messages))![1]}"`) as string;
    turns = {
      lead: [
        [delegate('d1', 'developer')],
        [use('l1', 'Write', { file_path: inRepo('sneaky.txt'), content: 'x' })],
        (body) => [use('l2', 'Write', { file_path: planFile(body), content: '1. Do it' })],
        [use('l3', 'ExitPlanMode', {})],
      ],
      developer: [[use('r1', 'Read', { file_path: inRepo('README.md') })], [say('It is a README.')]],
    };
    const evs = await waitIdle(await run({ mode: 'plan' }));
    expect(toolsSeen.developer).toEqual(['Read', 'Grep', 'Glob']);
    expect(evs.find((e) => e.kind === 'text' && e.data.text === 'It is a README.')?.data.parentToolUseId).toBe('d1');
    expect(existsSync(inRepo('sneaky.txt'))).toBe(false);
    expect(evs.filter((e) => e.kind === 'policy_denied').map((e) => e.data.reason)).toEqual([expect.stringMatching(/planning only/)]);
    expect(evs.find((e) => e.kind === 'plan')?.data.plan).toBe('1. Do it');
  }, 90_000);
});

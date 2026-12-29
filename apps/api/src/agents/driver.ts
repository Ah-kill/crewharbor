import path from 'node:path';
import {
  query, type CanUseTool, type HookCallback, type Options, type PermissionResult, type SDKMessage, type SpawnedProcess, type SpawnOptions,
} from '@anthropic-ai/claude-agent-sdk';
import { agentDefinitions, isDelegation, type TeamMember } from './team.js';
import type { ToolDecision } from './tool-policy.js';

/**
 * Runs Claude Code through the official Claude Agent SDK. The SDK ships its own
 * Claude Code binary (updated with `npm run update:claude`), so the agent here is
 * the same Claude Code a developer runs in their terminal.
 */

export type AgentMode = 'plan' | 'execute';

/**
 * Normalised events the platform stores and streams to the browser. `parentToolUseId` is set
 * when a teammate produced the event: it is the `toolUseId` of the lead's delegation.
 */
export type AgentEvent =
  | { kind: 'session'; sdkSessionId: string; model?: string }
  | { kind: 'text'; text: string; parentToolUseId?: string }
  | { kind: 'tool_use'; toolUseId: string; name: string; input: unknown; parentToolUseId?: string }
  | { kind: 'tool_result'; toolUseId: string; isError: boolean; output: string; parentToolUseId?: string }
  | {
      kind: 'result'; isError: boolean; subtype: string; inputTokens: number; outputTokens: number; durationMs: number; text?: string;
      /** What this run (or this part of it) cost, teammates included. */
      costUsd: number;
      /** Claude Code's running total for the whole conversation; the next run subtracts it. */
      totalCostUsd?: number;
    };

/** A tool call about to happen, by the lead or by a teammate. */
export interface ToolCall {
  name: string;
  input: Record<string, unknown>;
  toolUseId: string;
  /** Who is calling: a teammate's name (or one of Claude Code's built-in agents). Undefined: the lead. */
  agentName?: string;
}

/** The SDK's permission callback, plus the name of the calling teammate when it is known. */
export type ToolGate = (
  toolName: string,
  input: Record<string, unknown>,
  options: Parameters<CanUseTool>[2] & { agentName?: string },
) => Promise<PermissionResult>;

export interface AgentRunInput {
  prompt: string;
  cwd: string;
  env: Record<string, string>;
  model: string;
  mode: AgentMode;
  resume?: string;
  /** Claude Code's running cost total when the resumed conversation last finished a run. */
  resumedCostUsd?: number;
  abortController: AbortController;
  /** Answers Claude Code when it asks for permission; waits for the developer when the policy says so. */
  canUseTool: ToolGate;
  /**
   * The platform's verdict on every tool call, before Claude Code applies its own rules. Those
   * accept some calls without asking (in execute mode: edits, and file commands such as `rm`
   * inside the checkout), so `canUseTool` alone does not see everything. "deny" stops the call,
   * "ask" sends it to `canUseTool`, "allow" leaves it to Claude Code's rules.
   */
  beforeTool?: (call: ToolCall) => Promise<ToolDecision>;
  appendSystemPrompt: string;
  /** The teammates the lead can delegate to. */
  agents?: TeamMember[];
  /** The platform rules for teammates, who do not see `appendSystemPrompt`. */
  teammateRules?: string;
  maxTurns: number;
  maxBudgetUsd: number;
  /** Runs Claude Code somewhere other than the host (the workspace container). */
  spawnClaudeCodeProcess?: (options: SpawnOptions) => SpawnedProcess;
}

export interface AgentDriver {
  run(input: AgentRunInput): AsyncIterable<AgentEvent>;
}

/** Server environment variables Claude Code may see. Everything else (DATABASE_URL, VAULT_KEY, ...) is withheld. */
const PASS_ENV = [
  'PATH', 'Path', 'PATHEXT', 'SystemRoot', 'SYSTEMROOT', 'windir', 'ComSpec', 'TEMP', 'TMP',
  'ProgramFiles', 'ProgramFiles(x86)', 'ProgramW6432', 'CommonProgramFiles', 'CLAUDE_CODE_GIT_BASH_PATH', 'LANG', 'TERM',
];

/**
 * Builds the agent's environment from scratch: its own HOME and Claude config directory
 * (so the server user's own `claude` login is never picked up) plus the developer's credential.
 */
export function agentEnv(home: string, auth: Record<string, string>): Record<string, string> {
  const env: Record<string, string> = {};
  for (const k of PASS_ENV) if (process.env[k]) env[k] = process.env[k]!;
  return {
    ...env,
    HOME: home,
    USERPROFILE: home,
    APPDATA: path.join(home, 'AppData', 'Roaming'),
    LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
    CLAUDE_CONFIG_DIR: path.join(home, '.claude'),
    CLAUDE_AGENT_SDK_CLIENT_APP: 'crewharbor/0.1',
    DISABLE_AUTOUPDATER: '1',
    ...auth,
  };
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content
      .map((c) => (c && typeof c === 'object' && 'text' in c ? String((c as { text: unknown }).text) : c?.type === 'image' ? '[image]' : ''))
      .join('\n');
  }
  return '';
}

const MAX_OUTPUT = 20_000;
/** Shortens tool output for storage. Only after redaction: a cut through a secret would hide it from the search. */
export const clipOutput = (s: string) => (s.length > MAX_OUTPUT ? `${s.slice(0, MAX_OUTPUT)}\n… (${s.length - MAX_OUTPUT} more characters)` : s);

/** Maps one SDK message to zero or more platform events. Pure; unit-tested. */
export function mapSdkMessage(msg: SDKMessage): AgentEvent[] {
  const parentId = (msg as { parent_tool_use_id?: string | null }).parent_tool_use_id;
  const parent = parentId ? { parentToolUseId: parentId } : {};
  // The session id and the cost belong to the conversation as a whole. Claude Code reports them
  // for the lead only; never take them from a teammate should that change.
  if (parentId && (msg.type === 'system' || msg.type === 'result')) return [];
  switch (msg.type) {
    case 'system':
      return msg.subtype === 'init' ? [{ kind: 'session', sdkSessionId: msg.session_id, model: (msg as { model?: string }).model }] : [];
    case 'assistant': {
      const out: AgentEvent[] = [];
      for (const block of msg.message.content as { type: string; text?: string; id?: string; name?: string; input?: unknown }[]) {
        if (block.type === 'text' && block.text?.trim()) out.push({ kind: 'text', text: block.text, ...parent });
        else if (block.type === 'tool_use') out.push({ kind: 'tool_use', toolUseId: block.id!, name: block.name!, input: block.input, ...parent });
      }
      return out;
    }
    case 'user': {
      const content = (msg.message as { content?: unknown }).content;
      if (!Array.isArray(content)) return [];
      return content
        .filter((b): b is { type: 'tool_result'; tool_use_id: string; content: unknown; is_error?: boolean } => b?.type === 'tool_result')
        .map((b) => ({ kind: 'tool_result' as const, toolUseId: b.tool_use_id, isError: !!b.is_error, output: toolResultText(b.content), ...parent }));
    }
    case 'result': {
      const r = msg as { subtype: string; is_error?: boolean; total_cost_usd?: number; duration_ms?: number; usage?: { input_tokens?: number; output_tokens?: number }; result?: string; errors?: string[] };
      return [{
        kind: 'result',
        subtype: r.subtype,
        isError: r.subtype !== 'success' || !!r.is_error,
        costUsd: r.total_cost_usd ?? 0,
        inputTokens: r.usage?.input_tokens ?? 0,
        outputTokens: r.usage?.output_tokens ?? 0,
        durationMs: r.duration_ms ?? 0,
        text: r.result ?? r.errors?.join('\n'),
      }];
    }
    default:
      return [];
  }
}

/**
 * Turns Claude Code's running cost total into the cost of each result. The total covers the
 * whole conversation, including earlier runs when it is resumed, so adding up the totals would
 * count the same money again. `counted` is the total at the end of the previous run.
 */
export function costMeter(counted = 0): (ev: AgentEvent) => AgentEvent {
  return (ev) => {
    if (ev.kind !== 'result') return ev;
    const total = ev.costUsd;
    // Results of a crash or a failed start can carry zero: nothing new to count.
    if (total === 0) return ev;
    // Lower than before: Claude Code lost its saved total and started again from zero.
    const cost = total >= counted ? total - counted : total;
    counted = total;
    return { ...ev, costUsd: Math.round(cost * 1e6) / 1e6, totalCostUsd: total };
  };
}

/** Asks the platform about every tool call before Claude Code applies its own permission rules. */
function policyHook(input: AgentRunInput, beforeTool: NonNullable<AgentRunInput['beforeTool']>, callers: Map<string, string>): HookCallback {
  const answer = (permissionDecision: 'allow' | 'deny' | 'ask', permissionDecisionReason?: string) => ({
    hookSpecificOutput: { hookEventName: 'PreToolUse' as const, permissionDecision, ...(permissionDecisionReason ? { permissionDecisionReason } : {}) },
  });
  return async (h) => {
    if (h.hook_event_name !== 'PreToolUse') return {};
    // agent_id is present only for calls made inside a sub-agent; agent_type is then its name.
    const agentName = h.agent_id ? h.agent_type : undefined;
    if (h.agent_id && agentName) callers.set(h.agent_id, agentName);
    const toolInput = (h.tool_input ?? {}) as Record<string, unknown>;
    const decision = await beforeTool({ name: h.tool_name, input: toolInput, toolUseId: h.tool_use_id, agentName });
    if (decision.action === 'deny') return answer('deny', `Blocked by platform policy: ${decision.reason}`);
    if (decision.action === 'ask') return answer('ask', decision.reason);
    // While planning, Claude Code has a second model judge each delegation and blocks it when
    // that check is unavailable. Teammates can only read then, so there is nothing to judge.
    if (input.mode === 'plan' && isDelegation(h.tool_name) && input.agents?.some((m) => m.name === toolInput.subagent_type)) return answer('allow');
    return {};
  };
}

/** The SDK options for a run. Exported so a test can start the real Claude Code with them. */
export function sdkOptions(input: AgentRunInput): Options {
  const team = input.agents ?? [];
  /** Which teammate each sub-agent id belongs to: the permission callback only gets the id. */
  const callers = new Map<string, string>();
  return {
    cwd: input.cwd,
    // With a team, delegation waits for the teammate's report. Claude Code would otherwise run
    // it in the background: the lead would go on editing the same checkout and finish its turn
    // (and report a result) while teammates are still working.
    env: team.length ? { ...input.env, CLAUDE_CODE_DISABLE_BACKGROUND_TASKS: '1' } : input.env,
    model: input.model === 'default' ? undefined : input.model,
    resume: input.resume,
    abortController: input.abortController,
    // Plan mode: Claude may read and explore but cannot change files.
    // Execute mode: file edits are accepted; other tools go through canUseTool.
    permissionMode: input.mode === 'plan' ? 'plan' : 'acceptEdits',
    // First the hook, for every call. "block": if the platform cannot answer, the call does not happen.
    ...(input.beforeTool
      ? { hooks: { PreToolUse: [{ hooks: [policyHook(input, input.beforeTool, callers)], onFailure: 'block' as const }] } }
      : {}),
    canUseTool: (name, toolInput, options) =>
      input.canUseTool(name, toolInput, { ...options, agentName: options.agentID ? callers.get(options.agentID) : undefined }),
    // Isolation: never load settings from the repository (its .claude/settings.json could
    // define hooks that run commands) or from the server user's ~/.claude.
    settingSources: [],
    systemPrompt: { type: 'preset', preset: 'claude_code', append: input.appendSystemPrompt },
    maxTurns: input.maxTurns,
    maxBudgetUsd: input.maxBudgetUsd,
    ...(team.length
      ? {
          agents: agentDefinitions(team, { mode: input.mode, rules: input.teammateRules, maxTurns: input.maxTurns }),
          // Without this only the tools a teammate uses are reported, not what it says.
          forwardSubagentText: true,
        }
      : {}),
    ...(input.spawnClaudeCodeProcess ? { spawnClaudeCodeProcess: input.spawnClaudeCodeProcess } : {}),
  };
}

export class ClaudeSdkDriver implements AgentDriver {
  async *run(input: AgentRunInput): AsyncIterable<AgentEvent> {
    const metered = costMeter(input.resumedCostUsd);
    for await (const msg of query({ prompt: input.prompt, options: sdkOptions(input) })) {
      for (const ev of mapSdkMessage(msg)) yield metered(ev);
    }
  }
}

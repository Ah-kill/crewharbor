import { useId, useState, type ReactNode } from 'react';
import type { AgentEventRow, TeamAgent } from '../../api';

/**
 * Teamwork in a conversation. The lead hands a task to a teammate with the `Agent` tool (`Task` in
 * older versions); what the teammate then does carries that call's id as `parentToolUseId`. Several
 * teammates can work at once, so their events interleave: they are grouped by that id, not by order.
 */
export interface Delegation {
  /** The teammate's name (slug), as the lead used it. */
  agent: string;
  task: string;
  prompt: string;
  /** What the teammate did, in order. */
  steps: AgentEventRow[];
  /** The teammate's final answer to the lead. */
  report?: AgentEventRow;
  /** The run this belongs to is over, whether or not the teammate reported back. */
  runEnded: boolean;
}

/** One entry of the conversation: an event on its own, or a delegation with everything in it. */
export interface ChatItem { ev: AgentEventRow; delegation?: Delegation }

export type DelegationState = 'working' | 'waiting' | 'done' | 'failed' | 'stopped';

/** The tool a teammate hands its report in with. The report itself arrives as the delegation's result. */
const REPORT_TOOL = 'SubagentHandback';

const isDelegation = (ev: AgentEventRow) =>
  ev.kind === 'tool_use' && (ev.data.name === 'Agent' || ev.data.name === 'Task') && !ev.data.parentToolUseId;

/** Groups each teammate's events into its delegation. Anything that cannot be matched stays where it is. */
export function groupTeamwork(events: AgentEventRow[]): ChatItem[] {
  const items: ChatItem[] = [];
  const byId = new Map<string, Delegation>();
  const open = new Set<Delegation>();
  const handIns = new Set<string>();
  for (const ev of events) {
    const d = ev.data;
    if (isDelegation(ev)) {
      const input = (d.input ?? {}) as Record<string, unknown>;
      const delegation: Delegation = {
        agent: String(input.subagent_type ?? ''), task: String(input.description ?? ''), prompt: String(input.prompt ?? ''),
        steps: [], runEnded: false,
      };
      byId.set(String(d.toolUseId), delegation);
      open.add(delegation);
      items.push({ ev, delegation });
      continue;
    }
    const parent = d.parentToolUseId ? byId.get(String(d.parentToolUseId)) : undefined;
    if (parent) {
      if (ev.kind === 'tool_use' && d.name === REPORT_TOOL) handIns.add(String(d.toolUseId));
      else if (ev.kind !== 'tool_result' || !handIns.has(String(d.toolUseId))) parent.steps.push(ev);
      continue;
    }
    const answered = ev.kind === 'tool_result' ? byId.get(String(d.toolUseId)) : undefined;
    if (answered) {
      // A teammate started in the background is "answered" at once, with a receipt instead of a report.
      if (!/^Async agent launched/.test(String(d.output))) answered.report = ev;
      continue;
    }
    if (ev.kind === 'user' || (ev.kind === 'status' && d.state === 'idle')) {
      for (const x of open) x.runEnded = true;
      open.clear();
    }
    items.push({ ev });
  }
  return items;
}

/** `live`: the conversation's run is going on now. `waiting`: names of teammates with an unanswered approval. */
export function delegationState(d: Delegation, live: boolean, waiting?: ReadonlySet<string>): DelegationState {
  if (d.report) return d.report.data.isError ? 'failed' : 'done';
  if (!live || d.runEnded) return 'stopped';
  return waiting?.has(d.agent) ? 'waiting' : 'working';
}

/** "qa" -> "QA engineer" from the team; without a match (renamed, deleted, built in) a readable form of the name. */
export function teammateTitle(name: string, team: readonly TeamAgent[] | undefined): string {
  const known = team?.find((a) => a.name === name)?.title;
  if (known) return known;
  if (!name) return 'Teammate';
  if (name.length <= 2) return name.toUpperCase();
  const words = name.replace(/[-_]+/g, ' ');
  return words[0]!.toUpperCase() + words.slice(1);
}

/** "Developer", "QA engineer and Code reviewer", "A, B and C". */
export function nameList(names: string[]): string {
  return names.length < 2 ? names[0] ?? '' : `${names.slice(0, -1).join(', ')} and ${names.at(-1)}`;
}

/**
 * The teammate's own words from a delegation's result. Claude Code wraps them for the lead: a
 * "[Subagent hand-back]" line first, every line of the report indented by two spaces, and then
 * ids and token counts from column zero. Without that wrapping the text is taken as it is.
 */
export function reportText(output: unknown): string {
  const lines = String(output ?? '').split('\n');
  const frame = lines.findIndex((l) => l.startsWith('[Subagent hand-back]'));
  const body = lines.slice(frame + 1);
  const end = body.findIndex((l) => /^(agentId: |worktree(Path|Branch): |<usage>)/.test(l));
  const report = end < 0 ? body : body.slice(0, end);
  return (frame < 0 ? report : report.map((l) => l.replace(/^ {2}/, ''))).join('\n').trim();
}

const STATE_LABEL: Record<DelegationState, string> = {
  working: 'Working', waiting: 'Needs approval', done: 'Done', failed: 'Failed', stopped: 'No report',
};
const STATE_BADGE: Partial<Record<DelegationState, string>> = { waiting: 'badge warn', done: 'badge ok', failed: 'badge warn', stopped: 'badge' };

/** How many of the latest steps show while a teammate works, so two busy teammates do not push each other away. */
const LIVE_STEPS = 4;

/**
 * One delegation: who got which task, what they did, and their report. The steps are open while the
 * teammate works and fold away when it finishes, unless the reader chose otherwise; the report stays.
 */
export function TeammateBlock({ delegation: d, title, state, renderStep, renderText }: {
  delegation: Delegation;
  title: string;
  state: DelegationState;
  renderStep(ev: AgentEventRow): ReactNode;
  renderText(text: string): ReactNode;
}) {
  const active = state === 'working' || state === 'waiting';
  const [chosen, setChosen] = useState<boolean | null>(null);
  const [allSteps, setAllSteps] = useState(false);
  const logId = useId();
  const open = chosen ?? active;
  const report = d.report ? reportText(d.report.data.output) : '';
  // A teammate's last message is its report, which is shown on its own.
  const steps = d.steps.filter((s) => s.kind !== 'text' || String(s.data.text).trim() !== report);
  const count = steps.filter((s) => s.kind === 'tool_use').length;
  let hidden = active && !allSteps ? Math.max(0, steps.length - LIVE_STEPS) : 0;
  // Do not start with an output whose command is hidden.
  while (hidden > 0 && steps[hidden]!.kind === 'tool_result') hidden--;

  return (
    // The conversation is a live region; a teammate's every step would be read out. The line at
    // the end of the chat says who is working instead.
    <section className={`mate ${state}`} aria-label={`${title}: ${d.task || 'task'}`} aria-live="off">
      <button type="button" className="mate-head" aria-expanded={open} aria-controls={logId} onClick={() => setChosen(!open)}>
        <span className="mate-caret" aria-hidden>›</span>
        <span className="mate-name">{title}</span>
        <span className="mate-state">
          {state === 'working' && <span className="spinner" aria-hidden />}
          <span className={STATE_BADGE[state]}>{STATE_LABEL[state]}</span>
        </span>
        <span className="mate-task">
          {d.task}
          {count > 0 && <span className="mate-count"> ({count} {count === 1 ? 'step' : 'steps'})</span>}
        </span>
      </button>
      <div className="mate-log" id={logId} hidden={!open}>
        {open && (
          <>
            {d.prompt && (
              <details className="tool">
                <summary><span className="tool-name">Task</span> <span className="tool-arg">{d.prompt}</span></summary>
                <div className="code-block">{d.prompt}</div>
              </details>
            )}
            {hidden > 0 && (
              <button type="button" className="small mate-earlier" onClick={() => setAllSteps(true)}>
                Show {hidden} earlier {hidden === 1 ? 'entry' : 'entries'}
              </button>
            )}
            {steps.slice(hidden).map(renderStep)}
            {!steps.length && <div className="note">{active ? 'Starting…' : 'Nothing was recorded.'}</div>}
          </>
        )}
      </div>
      {d.report && (
        <div className="mate-report">
          <div className="msg-meta">{state === 'failed' ? 'What went wrong' : 'Report'}</div>
          {report ? renderText(report) : <span className="muted">No written report.</span>}
        </div>
      )}
    </section>
  );
}

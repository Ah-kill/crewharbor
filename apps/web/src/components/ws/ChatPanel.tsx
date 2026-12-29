import { useEffect, useMemo, useRef, useState, type FormEvent, type KeyboardEvent } from 'react';
import { api, type AgentEventRow, type AgentSession, type AgentTeam, type ModelOption } from '../../api';
import { useAction, useResource } from '../../hooks';
import { clearApprovalNotification } from '../../push';
import { delegationState, groupTeamwork, nameList, TeammateBlock, teammateTitle } from './teamwork';

interface SessionsResponse {
  sessions: AgentSession[];
  /** Claude is running in this workspace, whoever started it. */
  running: boolean;
  /** Who started the run; `you` when it is the caller. */
  runningBy?: { name: string; you: boolean } | null;
  /** The running conversation, only when it is the caller's. */
  activeSessionId: string | null;
}

/** How often the panel re-checks a run it cannot follow live (someone else's, or another conversation). */
const RUN_POLL_MS = 4000;

const APPROVE_PLAN = 'The plan is approved. Implement it now, then run the relevant tests and summarise the result.';

/** What the page's address asks for: a "Resume" link, or a tapped notification. */
export interface ChatLink {
  /** Changes with every navigation, also to the same address again. */
  key: string;
  sessionId: string | null;
  approvalId: string | null;
}

export function ChatPanel({ wsId, applicationId, link, defaultModel, onRunFinished, onRunningChange, onWaitingChange }: {
  wsId: string;
  /** Whose agent team the names in the conversation come from. */
  applicationId: string;
  /** Conversation (and approval) to open; without one, the running or most recent conversation. */
  link: ChatLink;
  defaultModel: string;
  onRunFinished(): void;
  /** Whether Claude is running in the workspace (anyone's run): file saves wait meanwhile. */
  onRunningChange(running: boolean): void;
  /** Whether this conversation has an approval that nobody has answered yet. */
  onWaitingChange(waiting: boolean): void;
}) {
  const sessions = useResource<SessionsResponse>(`/workspaces/${wsId}/agent/sessions`);
  const models = useResource<{ models: ModelOption[] }>('/models');
  const team = useResource<AgentTeam>(`/applications/${applicationId}/agents`).data?.agents;
  const [sessionId, setSessionId] = useState<string | null>(null);
  const [events, setEvents] = useState<AgentEventRow[]>([]);
  const [prompt, setPrompt] = useState('');
  const [mode, setMode] = useState<'plan' | 'execute'>('plan');
  const [model, setModel] = useState(defaultModel);
  const scroller = useRef<HTMLDivElement>(null);
  /** Whether new content scrolls into view: yes, unless the reader has scrolled back. */
  const following = useRef(true);
  const stream = useRef<EventSource>(null);
  /** Goes up when the live stream has to be opened again. */
  const [reconnects, setReconnects] = useState(0);
  const finished = useRef(onRunFinished);
  finished.current = onRunFinished;

  useEffect(() => setModel(defaultModel), [defaultModel]);

  // Pick the running (or most recent) conversation once, on first load. After that,
  // "no conversation selected" means the developer chose to start a new one.
  const autoPicked = useRef(false);
  const openedLink = useRef(link.key);
  useEffect(() => {
    if (!autoPicked.current && sessions.data) {
      autoPicked.current = true;
      const requested = sessions.data.sessions.find((x) => x.id === link.sessionId)?.id;
      setSessionId(sessions.data.activeSessionId ?? requested ?? sessions.data.sessions[0]?.id ?? null);
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessions.data]);
  // Another link while the page is open (a tapped notification): pick again from a fresh list,
  // the conversation may have been started on another device.
  useEffect(() => {
    if (openedLink.current === link.key) return;
    openedLink.current = link.key;
    if (!link.sessionId) return;
    autoPicked.current = false;
    void sessions.reload();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [link.key]);

  // A phone that was locked or in another app may have lost the stream for good, and missed the
  // end of a run: check whenever somebody comes back to the page.
  useEffect(() => {
    const onVisible = () => {
      if (document.visibilityState !== 'visible') return;
      void sessions.reload();
      if (stream.current?.readyState === EventSource.CLOSED) setReconnects((n) => n + 1);
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [wsId]);

  // Live stream for the selected conversation.
  useEffect(() => {
    setEvents([]);
    following.current = true;
    if (!sessionId) return;
    const seen = new Set<string>();
    const es = new EventSource(`/api/agent/sessions/${sessionId}/events?after=0`);
    stream.current = es;
    es.addEventListener('agent', (msg) => {
      const ev = JSON.parse((msg as MessageEvent).data) as AgentEventRow;
      // A reconnect replays the conversation from the start; keep each event once.
      if (seen.has(ev.id)) return;
      seen.add(ev.id);
      setEvents((prev) => [...prev, ev]);
      // The server's workspace-wide state is the source of truth for "running".
      if (ev.kind === 'status') void sessions.reload();
      if (ev.kind === 'status' && ev.data.state === 'idle') finished.current();
    });
    return () => es.close();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, reconnects]);

  // Judged when the reader scrolls, not after new content has arrived: one long report would
  // otherwise count as having scrolled away.
  const onScroll = () => {
    const el = scroller.current;
    if (el) following.current = el.scrollHeight - el.scrollTop - el.clientHeight < 240;
  };
  const linkFocused = useRef<string>(null);
  const follow = () => {
    const el = scroller.current;
    if (!el || !following.current) return;
    el.scrollTop = el.scrollHeight;
    // Opened for an approval: that is what has to be on the screen, whatever teammates add below it.
    const card = link.approvalId && el.querySelector<HTMLElement>(`[data-waiting="${CSS.escape(link.approvalId)}"]`);
    if (!card) return;
    card.scrollIntoView({ block: 'nearest' });
    if (linkFocused.current !== link.key) card.focus({ preventScroll: true });
    linkFocused.current = link.key;
  };
  // eslint-disable-next-line react-hooks/exhaustive-deps
  useEffect(follow, [events, link.key]);
  // The chat gets shorter without new content too: when a run ends the message box grows back, and
  // on a phone the keyboard opens. The end of the chat, often a button to press, stays in view.
  const latestFollow = useRef(follow);
  latestFollow.current = follow;
  useEffect(() => {
    const observer = new ResizeObserver(() => latestFollow.current());
    if (scroller.current) observer.observe(scroller.current);
    return () => observer.disconnect();
  }, []);

  // What this conversation's events say. On its own this can be stale (a run interrupted by a
  // restart never wrote "idle"), so it only counts while the server confirms a run.
  const streamRunning = useMemo(() => {
    const statuses = events.filter((e) => e.kind === 'status');
    return statuses.at(-1)?.data.state === 'running';
  }, [events]);
  const running = sessions.data?.running ?? false;
  const runningBy = running ? sessions.data?.runningBy ?? null : null;
  const thisRunning = running && streamRunning;
  const othersRunning = running && !!runningBy && !runningBy.you;

  useEffect(() => onRunningChange(running), [running, onRunningChange]);

  // A run ended that this panel did not follow (someone else's, or another conversation):
  // refresh files and changes too.
  const wasRunning = useRef(false);
  useEffect(() => {
    if (wasRunning.current && !running) finished.current();
    wasRunning.current = running;
  }, [running]);

  // A run this panel cannot follow live: check until it ends.
  useEffect(() => {
    if (!running || thisRunning) return;
    const t = setInterval(() => void sessions.reload(), RUN_POLL_MS);
    return () => clearInterval(t);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [running, thisRunning]);

  const { pendingApprovals, waiting } = useMemo(() => {
    const decided = new Set(events.filter((e) => e.kind === 'approval_decision').map((e) => e.data.approvalId));
    const open = events.filter((e) => e.kind === 'approval_request' && !decided.has(e.data.approvalId));
    return {
      pendingApprovals: new Set(open.map((e) => e.data.approvalId as string)),
      /** Teammates who cannot go on until the developer answers. */
      waiting: new Set(open.map((e) => e.data.agent as string | undefined).filter((a) => a !== undefined)),
    };
  }, [events]);

  useEffect(() => onWaitingChange(running && pendingApprovals.size > 0), [running, pendingApprovals, onWaitingChange]);

  const items = useMemo(() => groupTeamwork(events), [events]);
  const titleOf = (name: string) => teammateTitle(name, team);
  /** What to say while this conversation's run is going: which teammates are at it, or just Claude. */
  const workingLine = () => {
    const titlesIn = (state: 'working' | 'waiting') =>
      [...new Set(items.filter((i) => i.delegation && delegationState(i.delegation, thisRunning, waiting) === state).map((i) => titleOf(i.delegation!.agent)))];
    const working = titlesIn('working');
    if (working.length) return `${nameList(working)} ${working.length === 1 ? 'is' : 'are'} working…`;
    const stuck = titlesIn('waiting');
    if (stuck.length) return `${nameList(stuck)} ${stuck.length === 1 ? 'needs' : 'need'} your approval to go on.`;
    return 'Claude is working…';
  };

  const send = useAction(async (text: string, runMode: 'plan' | 'execute', newConversation = false) => {
    const r = await api<{ sessionId: string }>('POST', `/workspaces/${wsId}/agent/run`, {
      prompt: text, mode: runMode, model, sessionId: newConversation ? undefined : sessionId ?? undefined,
    });
    setPrompt('');
    if (r.sessionId !== sessionId) setSessionId(r.sessionId);
    await sessions.reload();
  });
  const stop = useAction(() => api('POST', `/workspaces/${wsId}/agent/cancel`));
  const remove = useAction(async (id: string) => {
    await api('DELETE', `/agent/sessions/${id}`);
    setSessionId(null);
    setEvents([]);
    await sessions.reload();
  });
  const decide = useAction(async (approvalId: string, allow: boolean) => {
    await api('POST', `/workspaces/${wsId}/agent/approvals/${approvalId}`, { allow });
    void clearApprovalNotification(approvalId).catch(() => undefined);
  });

  const submit = (e?: FormEvent) => {
    e?.preventDefault();
    if (prompt.trim() && !running && !send.pending) void send.run(prompt.trim(), mode);
  };
  const onKey = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) submit();
  };

  const current = sessions.data?.sessions.find((s) => s.id === sessionId);
  const teammates = team?.filter((a) => a.enabled) ?? [];

  const renderEvent = (ev: AgentEventRow) => (
    <EventView key={ev.id} ev={ev} pending={pendingApprovals} busy={decide.pending || send.pending}
      onDecide={(id, allow) => void decide.run(id, allow)}
      onApprovePlan={() => void send.run(APPROVE_PLAN, 'execute')} running={running} titleOf={titleOf} />
  );

  return (
    <div className="chat">
      <div className="chat-head">
        <select aria-label="Conversation" value={sessionId ?? ''} onChange={(e) => setSessionId(e.target.value || null)} disabled={running}>
          <option value="">New conversation</option>
          {sessions.data?.sessions.map((s) => <option key={s.id} value={s.id}>{s.title || 'Untitled'}</option>)}
        </select>
        {current && (
          <span className="muted chat-cost" title={`${current.inputTokens} in / ${current.outputTokens} out tokens`}>
            ${current.costUsd.toFixed(current.costUsd < 1 ? 3 : 2)}
          </span>
        )}
        {current && !running && (
          <button type="button" className="small danger" aria-label="Delete conversation" title="Delete conversation" disabled={remove.pending}
            onClick={() => { if (confirm(`Delete the conversation “${current.title || 'Untitled'}”? This cannot be undone.`)) void remove.run(current.id); }}>
            Delete
          </button>
        )}
      </div>

      <div className="chat-log" ref={scroller} onScroll={onScroll} aria-live="polite">
        {!sessionId && (
          <div className="chat-intro muted">
            <p><b>Plan</b>: Claude reads the code and proposes a plan. It changes nothing without asking you.</p>
            <p><b>Execute</b>: Claude edits files and runs commands in this workspace. Risky commands wait for your approval, and nothing is pushed until you do it from Changes.</p>
            {teammates.length > 0 && (
              <p><b>Team</b>: Claude can hand work to {nameList(teammates.map((a) => a.title))}. Name one if you want them on it.</p>
            )}
          </div>
        )}
        {items.map(({ ev, delegation }) => (delegation ? (
          <TeammateBlock key={ev.id} delegation={delegation} title={titleOf(delegation.agent)}
            state={delegationState(delegation, thisRunning, waiting)} renderStep={renderEvent} renderText={(text) => <RichText text={text} />} />
        ) : renderEvent(ev)))}
        {running && (
          <div className="chat-working">
            <span className="spinner" aria-hidden />{' '}
            {othersRunning
              ? `Claude is working for ${runningBy!.name}…`
              : thisRunning || !sessionId
                ? workingLine()
                : 'Claude is working in another conversation…'}
          </div>
        )}
      </div>

      <form className={`chat-input${running ? ' running' : ''}`} onSubmit={submit}>
        <textarea
          value={prompt}
          onChange={(e) => setPrompt(e.target.value)}
          onKeyDown={onKey}
          rows={3}
          placeholder={mode === 'plan' ? 'Describe what you want. Claude will plan first.' : 'Tell Claude what to change.'}
          disabled={running}
        />
        <div className="chat-controls">
          <div className="segmented small" role="radiogroup" aria-label="Mode">
            <button type="button" role="radio" aria-checked={mode === 'plan'} className={mode === 'plan' ? 'on' : ''} onClick={() => setMode('plan')}>Plan</button>
            <button type="button" role="radio" aria-checked={mode === 'execute'} className={mode === 'execute' ? 'on' : ''} onClick={() => setMode('execute')}>Execute</button>
          </div>
          <select aria-label="Model" value={model} onChange={(e) => setModel(e.target.value)} className="model-select">
            {!models.data?.models.some((m) => m.id === model) && <option value={model}>{model}</option>}
            {models.data?.models.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          </select>
          <span className="chat-gap" />
          {sessionId && !running && (
            <button type="button" className="small" onClick={() => { setSessionId(null); setEvents([]); }}>New</button>
          )}
          {running ? (
            <button type="button" className="danger" onClick={() => void stop.run()} disabled={stop.pending}>Stop</button>
          ) : (
            <button className="primary" disabled={!prompt.trim() || send.pending}>Send</button>
          )}
        </div>
        {(send.error || stop.error || decide.error || remove.error) && <div className="error">{send.error ?? stop.error ?? decide.error ?? remove.error}</div>}
      </form>
    </div>
  );
}

function toolSummary(name: string, input: Record<string, any>): string {
  switch (name) {
    case 'Bash':
    case 'PowerShell':
      return String(input.command ?? '');
    case 'Read':
    case 'Write':
    case 'Edit':
    case 'MultiEdit':
      return String(input.file_path ?? '').replace(/^.*?[\\/]repo[\\/]/, '');
    case 'Grep':
      return `${input.pattern ?? ''}${input.path ? ` in ${input.path}` : ''}`;
    case 'Glob':
      return String(input.pattern ?? '');
    case 'TodoWrite':
      return `${(input.todos as unknown[] | undefined)?.length ?? 0} tasks`;
    case 'WebFetch':
    case 'WebSearch':
      return String(input.url ?? input.query ?? '');
    default:
      return JSON.stringify(input).slice(0, 140);
  }
}

/** Renders text with ``` fenced blocks as code. */
function RichText({ text }: { text: string }) {
  const parts = text.split(/```[a-zA-Z0-9-]*\n?/);
  return (
    <div className="rich">
      {parts.map((p, i) => (i % 2 ? <pre key={i} className="code-block">{p.replace(/\n$/, '')}</pre> : <span key={i}>{p}</span>))}
    </div>
  );
}

function EventView({ ev, pending, busy, onDecide, onApprovePlan, running, titleOf }: {
  ev: AgentEventRow;
  pending: Set<string>;
  busy: boolean;
  running: boolean;
  onDecide(id: string, allow: boolean): void;
  onApprovePlan(): void;
  /** A teammate's title from its name. */
  titleOf(name: string): string;
}) {
  const d = ev.data;
  switch (ev.kind) {
    case 'user':
      return (
        <div className="msg user">
          <div className="msg-meta">{d.mode === 'plan' ? 'Plan' : 'Execute'} · {d.model}</div>
          <RichText text={d.prompt} />
        </div>
      );
    case 'text':
      return <div className="msg assistant"><RichText text={d.text} /></div>;
    case 'tool_use':
      return (
        <details className="tool">
          <summary><span className="tool-name">{d.name}</span> <span className="mono tool-arg">{toolSummary(d.name, d.input ?? {})}</span></summary>
          <pre className="code-block">{JSON.stringify(d.input, null, 2)}</pre>
        </details>
      );
    case 'tool_result':
      return d.isError || d.output ? (
        <details className={`tool result${d.isError ? ' err' : ''}`}>
          <summary>{d.isError ? 'Error output' : 'Output'} <span className="muted">({String(d.output).split('\n').length} lines)</span></summary>
          <pre className="code-block">{d.output}</pre>
        </details>
      ) : null;
    case 'plan':
      return (
        <div className="msg plan">
          <div className="msg-meta">Proposed plan</div>
          <RichText text={d.plan} />
          <div className="form-row" style={{ marginTop: 8 }}>
            <button className="primary" disabled={busy || running} onClick={onApprovePlan}>Approve and execute</button>
            <span className="muted" style={{ fontSize: 12.5 }}>or reply below to change the plan</span>
          </div>
        </div>
      );
    case 'approval_request': {
      const open = pending.has(d.approvalId);
      return (
        <div className={`msg approval${open ? ' open' : ''}`} data-waiting={open ? d.approvalId : undefined} tabIndex={open ? -1 : undefined}>
          <div className="msg-meta">{d.agent ? `${titleOf(d.agent)} ${open ? 'needs your' : 'asked for'} approval: ` : 'Approval needed: '}{d.reason}</div>
          <pre className="code-block">{d.tool === 'Bash' || d.tool === 'PowerShell' ? d.input?.command : JSON.stringify(d.input, null, 2)}</pre>
          {open && (
            <div className="form-row approval-answer">
              <button className="primary" disabled={busy} onClick={() => onDecide(d.approvalId, true)}>Allow</button>
              <button className="danger" disabled={busy} onClick={() => onDecide(d.approvalId, false)}>Reject</button>
            </div>
          )}
        </div>
      );
    }
    case 'approval_decision':
      return <div className="note">{d.allow ? 'Allowed' : 'Rejected'}</div>;
    case 'policy_denied':
      return <div className="note warn">{d.agent ? `Blocked for ${titleOf(d.agent)}: ` : 'Blocked: '}{d.reason} <code>{toolSummary(d.tool, d.input ?? {})}</code></div>;
    case 'result':
      return (
        <div className={`note${d.isError ? ' warn' : ''}`}>
          {d.isError ? (d.text ? `Stopped: ${d.text}` : `Stopped (${d.subtype})`) : 'Done'} · ${Number(d.costUsd).toFixed(3)} · {Math.round(Number(d.durationMs) / 1000)}s
        </div>
      );
    case 'error':
      return <div className="note warn">{d.message}</div>;
    case 'cancelled':
      return <div className="note">{d.message}</div>;
    default:
      return null;
  }
}

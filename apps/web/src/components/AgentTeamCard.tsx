import { useEffect, useRef, useState, type FormEvent } from 'react';
import { api, type AgentAccess, type AgentTeam, type ModelOption, type TeamAgent } from '../api';
import { useAction, useResource } from '../hooks';

const ACCESS: Record<AgentAccess, { label: string; explains: string }> = {
  read: { label: 'Read only', explains: 'Can open and search files. Cannot run commands or change anything.' },
  run: { label: 'Read and run commands', explains: 'Can also run commands, such as the tests. It gets no editing tools, but a command it runs can still change files.' },
  edit: { label: 'Edit files and run commands', explains: 'Can change files and run commands.' },
};
const ACCESS_LEVELS = Object.keys(ACCESS) as AgentAccess[];

const MAX_TITLE = 60;
const MAX_DESCRIPTION = 500;
const MAX_PROMPT = 10_000;

/** "QA engineer" -> "qa-engineer": what the server accepts as a name. */
const slugFrom = (title: string) =>
  title.toLowerCase().normalize('NFD').replace(/[^a-z0-9]+/g, '-').replace(/^[^a-z]+/, '').slice(0, 32).replace(/-+$/, '');

/**
 * The application's agent team. In each run Claude is the lead and hands work to these teammates.
 * App admins change the team; everyone else who can see the application reads it.
 */
export function AgentTeamCard({ appId }: { appId: string }) {
  const team = useResource<AgentTeam>(`/applications/${appId}/agents`);
  /** The agent whose form is open; 'new' for the add form. */
  const [form, setForm] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  // Closing a form gives the focus back to the button that opened it.
  const opener = useRef<HTMLElement | null>(null);

  const change = useAction(async (work: () => Promise<unknown>) => {
    setSaved(false);
    await work();
    await team.reload();
    setSaved(true);
  });

  if (!team.data) {
    return team.error && team.error.status !== 403 && team.error.status !== 404
      ? <div className="card error">Could not load the agent team: {team.error.message}</div>
      : null;
  }
  const { agents, canEdit } = team.data;

  const openForm = (which: string) => {
    opener.current = document.activeElement as HTMLElement | null;
    setSaved(false);
    change.clearError();
    setForm(which);
  };
  const closeForm = () => {
    setForm(null);
    opener.current?.focus();
  };
  const afterSave = async () => {
    await team.reload();
    setSaved(true);
    closeForm();
  };
  const patch = (a: TeamAgent, body: Partial<TeamAgent>) => api('PATCH', `/applications/${appId}/agents/${a.id}`, body);
  /** Swaps an agent with its neighbour; only the agents whose place changes are saved. */
  const move = (index: number, by: -1 | 1) => change.run(async () => {
    const order = [...agents];
    [order[index], order[index + by]] = [order[index + by]!, order[index]!];
    for (const [position, a] of order.entries()) if (a.position !== position) await patch(a, { position });
  });

  return (
    <section className="card stack" aria-label="Agent team">
      <div className="team-head">
        <div>
          <h2 style={{ margin: 0 }}>Agent team</h2>
          {agents.length > 0 && (
            <div className="muted" style={{ fontSize: 13 }}>
              Claude leads every run and hands work to these teammates. They follow the same rules as Claude, and their work counts towards the cost of the run.
            </div>
          )}
        </div>
        {canEdit && agents.length > 0 && <button className="small" aria-expanded={form === 'new'} onClick={() => openForm('new')}>Add agent</button>}
      </div>

      {agents.length === 0 && (
        <>
          <p className="team-empty">
            Claude works alone in this application's workspaces today. With a team, Claude leads: it splits up the work, hands parts to teammates such as a developer and a QA engineer, and reports back to you.
          </p>
          {canEdit ? (
            <>
              <div className="form-row">
                <button className="primary" disabled={change.pending} onClick={() => void change.run(() => api('POST', `/applications/${appId}/agents/standard`))}>Add the standard team</button>
                <button aria-expanded={form === 'new'} onClick={() => openForm('new')}>Add one agent</button>
              </div>
              <div className="muted team-note">The standard team has a developer, a QA engineer, a code reviewer and a security reviewer. You can change or delete any of them.</div>
            </>
          ) : (
            <p className="muted" style={{ margin: 0 }}>An app admin can add a team.</p>
          )}
        </>
      )}

      {agents.length > 0 && (
        <div className="team-tree">
          <div className="team-lead">
            <span className="team-title">Claude</span> <span className="badge">lead</span>
            <div className="muted team-desc">The conversation you type in.</div>
          </div>
          <ul className="team-mates">
            {agents.map((a, i) => (
              <li key={a.id} className={`team-mate${a.enabled ? '' : ' off'}`} aria-label={a.title}>
                <div className="team-row">
                  <div className="team-who">
                    <span className="team-title">{a.title}</span> <code className="muted">{a.name}</code>
                    <div className="muted team-desc">{a.description}</div>
                  </div>
                  <div className="team-facts">
                    <div>{ACCESS[a.access].label}</div>
                    <div className="muted">{a.model ? <>Model: <code>{a.model}</code></> : 'Same model as the lead'}</div>
                  </div>
                  <div className="team-actions">
                    {canEdit ? (
                      <>
                        <label className="checkbox">
                          <input type="checkbox" checked={a.enabled} disabled={change.pending} aria-label={`${a.title} is on the team`}
                            onChange={(e) => { const enabled = e.target.checked; void change.run(() => patch(a, { enabled })); }} />
                          On
                        </label>
                        <button className="small" aria-label={`Edit ${a.title}`} aria-expanded={form === a.id} onClick={() => openForm(a.id)}>Edit</button>
                        <button className="small" aria-label={`Move ${a.title} up`} title="Move up" disabled={i === 0 || change.pending} onClick={() => void move(i, -1)}>↑</button>
                        <button className="small" aria-label={`Move ${a.title} down`} title="Move down" disabled={i === agents.length - 1 || change.pending} onClick={() => void move(i, 1)}>↓</button>
                        <button className="small danger" aria-label={`Delete ${a.title}`} disabled={change.pending}
                          onClick={() => { if (confirm(`Delete ${a.title} from the team? To keep the instructions for later, switch it off instead.`)) void change.run(() => api('DELETE', `/applications/${appId}/agents/${a.id}`)); }}>
                          Delete
                        </button>
                      </>
                    ) : (
                      <span className={`badge${a.enabled ? ' ok' : ''}`}>{a.enabled ? 'On' : 'Off'}</span>
                    )}
                  </div>
                </div>
                {!canEdit && (
                  <details className="team-instructions">
                    <summary>Instructions</summary>
                    <pre className="code-block">{a.prompt}</pre>
                  </details>
                )}
                {form === a.id && <AgentForm appId={appId} agent={a} onSaved={afterSave} onCancel={closeForm} />}
              </li>
            ))}
          </ul>
        </div>
      )}

      {form === 'new' && <AgentForm appId={appId} onSaved={afterSave} onCancel={closeForm} />}
      <div role="status" className="team-status">
        {saved && !change.error && <span className="badge ok">Saved. Applies from the next Claude run.</span>}
      </div>
      {change.error && <div className="error" role="alert">{change.error}</div>}
    </section>
  );
}

function AgentForm({ appId, agent, onSaved, onCancel }: {
  appId: string;
  /** Unset when adding. */
  agent?: TeamAgent;
  onSaved(): Promise<void>;
  onCancel(): void;
}) {
  const models = useResource<{ models: ModelOption[] }>('/models');
  const [title, setTitle] = useState(agent?.title ?? '');
  const [name, setName] = useState(agent?.name ?? '');
  // The name follows the title until someone types their own.
  const [ownName, setOwnName] = useState(!!agent);
  const [description, setDescription] = useState(agent?.description ?? '');
  const [prompt, setPrompt] = useState(agent?.prompt ?? '');
  const [access, setAccess] = useState<AgentAccess>(agent?.access ?? 'read');
  const [model, setModel] = useState(agent?.model ?? '');
  const first = useRef<HTMLInputElement>(null);
  useEffect(() => first.current?.focus(), []);

  const save = useAction(async () => {
    const body = { title: title.trim(), name, description: description.trim(), prompt: prompt.trim(), access, model: model || null };
    if (agent) await api('PATCH', `/applications/${appId}/agents/${agent.id}`, body);
    else await api('POST', `/applications/${appId}/agents`, body);
    await onSaved();
  });
  // "Default" means the developer's own default model, which is what "Same as the lead" covers.
  const options = models.data?.models.filter((m) => m.id !== 'default') ?? [];

  return (
    <form className="form card team-form" aria-label={agent ? `Edit ${agent.title}` : 'Add an agent'} onSubmit={(e: FormEvent) => { e.preventDefault(); void save.run(); }}>
      <div className="form-row">
        <label>
          Title
          <input ref={first} required maxLength={MAX_TITLE} value={title} placeholder="QA engineer"
            onChange={(e) => { setTitle(e.target.value); if (!ownName) setName(slugFrom(e.target.value)); }} />
        </label>
        <label>
          Name (what Claude calls it: lower-case letters, digits and dashes)
          <input required className="mono" spellCheck={false} autoCapitalize="none" maxLength={32} value={name} placeholder="qa-engineer"
            onChange={(e) => { setOwnName(e.target.value !== ''); setName(e.target.value.toLowerCase().replace(/[^a-z0-9-]/g, '-')); }} />
        </label>
      </div>
      <label>
        When to use it (Claude reads this to decide who gets a task)
        <textarea required rows={3} maxLength={MAX_DESCRIPTION} value={description} onChange={(e) => setDescription(e.target.value)}
          placeholder="After any code change, to run the tests and check the change does what was asked." />
      </label>
      <label>
        Instructions
        <textarea required rows={8} maxLength={MAX_PROMPT} value={prompt} onChange={(e) => setPrompt(e.target.value)}
          placeholder={'You are the QA engineer.\nRun the tests that cover the change, then try the edge cases.\nReport what you ran, what passed and what failed. Do not fix anything yourself.'} />
      </label>
      <fieldset className="team-access">
        <legend>Access</legend>
        {ACCESS_LEVELS.map((level) => (
          <label key={level} className={`model-option${access === level ? ' on' : ''}`}>
            <input type="radio" name={`access-${agent?.id ?? 'new'}`} checked={access === level} onChange={() => setAccess(level)} />
            <span><b>{ACCESS[level].label}</b><span className="muted team-explains">{ACCESS[level].explains}</span></span>
          </label>
        ))}
        <div className="muted team-note">Whatever the access, risky commands wait for the developer's approval and pushing is always blocked. In Plan mode every agent only reads.</div>
      </fieldset>
      <label className="team-model">
        Model
        <select value={model} onChange={(e) => setModel(e.target.value)}>
          <option value="">Same as the lead</option>
          {model && !options.some((m) => m.id === model) && <option value={model}>{model}</option>}
          {options.map((m) => <option key={m.id} value={m.id}>{m.label}</option>)}
          {!models.data && !models.error && <option disabled>Loading models…</option>}
        </select>
      </label>
      {save.error && <div className="error" role="alert">{save.error}</div>}
      <div className="form-row">
        <button className="primary" disabled={save.pending}>{agent ? 'Save agent' : 'Add agent'}</button>
        <button type="button" onClick={onCancel}>Cancel</button>
      </div>
    </form>
  );
}

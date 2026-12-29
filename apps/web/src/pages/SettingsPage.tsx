import { useState, type FormEvent } from 'react';
import { api, type AgentSettings, type CredentialKind, type ModelOption, type SettingsWithGithub } from '../api';
import { GithubTokens } from '../components/GithubTokens';
import { NotificationsCard } from '../components/NotificationsCard';
import { useAction, useResource } from '../hooks';

interface ModelsResponse { models: ModelOption[]; fetchedAt: string; errors: string[] }
interface Versions { sdk: string; claudeCode: string; latestSdk: string | null; updateAvailable: boolean }

export function SettingsPage() {
  const settings = useResource<SettingsWithGithub>('/me/settings');
  const versions = useResource<Versions>('/system/claude-code');

  if (settings.error) return <p className="error">{settings.error.message}</p>;
  if (!settings.data) return <p className="muted">Loading…</p>;
  const s = settings.data;

  const save = async (patch: Pick<AgentSettings, 'defaultModel'>) => {
    await api('PUT', '/me/settings', patch);
    await settings.reload();
  };

  return (
    <div className="stack" style={{ maxWidth: 760 }}>
      <div className="page-head"><h1>Settings</h1></div>

      <section className="card stack">
        <div>
          <h2 style={{ marginBottom: 4 }}>How Claude signs in</h2>
          <p className="muted" style={{ margin: 0 }}>With your own Anthropic API key. It is encrypted, used only for what you do here, and never shown again in full.</p>
        </div>
        <CredentialField
          kind="anthropic_api_key"
          label="Anthropic API key"
          placeholder="sk-ant-api03-…"
          state={s.credentials.anthropic_api_key}
          onChange={settings.reload}
          help={<>Create one at <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noreferrer">platform.claude.com → API keys</a>. Billed per use to that account.</>}
        />
        {s.unusedClaudeToken && <UnusedClaudeToken onRemoved={settings.reload} />}
      </section>

      <NotificationsCard />

      <ModelPicker current={s.defaultModel} onSave={(m) => save({ defaultModel: m })} />

      <section className="card stack">
        <div>
          <h2 style={{ marginBottom: 4 }}>GitHub</h2>
          <p className="muted" style={{ margin: 0 }}>Used to clone, push, list repositories and open or merge pull requests as you.</p>
        </div>
        <p className="muted" style={{ margin: 0, fontSize: 13 }}>
          Create a <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" rel="noreferrer">fine-grained token</a> for each client organization you work in
          (fine-grained tokens belong to one owner), with <b>Contents: read and write</b> and <b>Pull requests: read and write</b>, and an expiry date.
          To create repositories from the platform, the token also needs <b>Administration: read and write</b>.
          The platform picks the token for the repository's owner and falls back to your default token.
        </p>
        <GithubTokens tokens={s.githubTokens ?? []} onChange={settings.reload} />
      </section>

      {versions.data && (
        <section className="card">
          <h2>Claude Code</h2>
          <div className="muted">
            Version {versions.data.claudeCode} (SDK {versions.data.sdk}).{' '}
            {versions.data.updateAvailable ? (
              <span className="badge warn">Update available: SDK {versions.data.latestSdk}. Run <code>npm run update:claude</code> on the server.</span>
            ) : versions.data.latestSdk ? (
              <span className="badge ok">Up to date</span>
            ) : null}
          </div>
        </section>
      )}
    </div>
  );
}

function UnusedClaudeToken({ onRemoved }: { onRemoved(): Promise<void> }) {
  const remove = useAction(async () => {
    await api('DELETE', '/me/credentials/claude_oauth_token');
    await onRemoved();
  });
  return (
    <div className="form-row" style={{ alignItems: 'center' }}>
      <span className="muted" style={{ fontSize: 13 }}>
        A Claude subscription token from an older version is still stored here. It is no longer used, because Anthropic does not let other apps keep them.
      </span>
      <button className="small danger" disabled={remove.pending} onClick={() => void remove.run()}>Delete it</button>
      {remove.error && <div className="error">{remove.error}</div>}
    </div>
  );
}

function CredentialField(props: {
  kind: CredentialKind;
  label: string;
  placeholder: string;
  state: { saved: boolean; hint?: string; updatedAt?: string };
  help: React.ReactNode;
  onChange(): Promise<void>;
}) {
  const [value, setValue] = useState('');
  const [editing, setEditing] = useState(!props.state.saved);
  const save = useAction(async () => {
    await api('PUT', `/me/credentials/${props.kind}`, { value });
    setValue('');
    setEditing(false);
    await props.onChange();
  });
  const remove = useAction(async () => {
    await api('DELETE', `/me/credentials/${props.kind}`);
    setEditing(true);
    await props.onChange();
  });
  const submit = (e: FormEvent) => {
    e.preventDefault();
    void save.run();
  };

  return (
    <div className="stack" style={{ gap: 8 }}>
      <div className="muted" style={{ fontSize: 13 }}>{props.help}</div>
      {props.state.saved && !editing ? (
        <div className="form-row" style={{ alignItems: 'center' }}>
          <span className="badge ok">Saved {props.state.hint}</span>
          <button className="small" onClick={() => setEditing(true)}>Replace</button>
          <button className="small danger" disabled={remove.pending} onClick={() => void remove.run()}>Remove</button>
        </div>
      ) : (
        <form className="form-row" onSubmit={submit}>
          <label>
            {props.label}
            <input type="password" autoComplete="off" spellCheck={false} required value={value} placeholder={props.placeholder} onChange={(e) => setValue(e.target.value)} />
          </label>
          <button className="primary" disabled={save.pending}>Save</button>
          {props.state.saved && <button type="button" onClick={() => setEditing(false)}>Cancel</button>}
        </form>
      )}
      {(save.error || remove.error) && <div className="error">{save.error ?? remove.error}</div>}
    </div>
  );
}

function ModelPicker({ current, onSave }: { current: string; onSave(m: string): Promise<void> }) {
  const [refreshKey, setRefreshKey] = useState(0);
  const models = useResource<ModelsResponse>(`/models?refresh=${refreshKey > 0}&k=${refreshKey}`);
  const [custom, setCustom] = useState('');
  const known = models.data?.models ?? [];
  const isKnown = known.some((m) => m.id === current);

  return (
    <section className="card stack">
      <div>
        <h2 style={{ marginBottom: 4 }}>Default model</h2>
        <p className="muted" style={{ margin: 0 }}>
          Fetched live from Claude Code and your account, so new models appear automatically. Aliases like “Default”, “Opus” and “Sonnet” always use the newest version. You can also switch model per message in the workspace.
        </p>
      </div>
      {models.loading && !models.data && <p className="muted">Asking Claude Code which models you can use…</p>}
      {models.data && (
        <div className="model-list">
          {known.map((m) => (
            <label key={m.id} className={`model-option${m.id === current ? ' on' : ''}`}>
              <input type="radio" name="model" checked={m.id === current} onChange={() => void onSave(m.id)} />
              <span>
                <b>{m.label}</b> <code className="muted">{m.id}</code>
                {m.resolvedModel && m.resolvedModel !== m.id && <span className="muted"> → {m.resolvedModel}</span>}
                {m.description && <div className="muted" style={{ fontSize: 12.5 }}>{m.description}</div>}
              </span>
            </label>
          ))}
          {!isKnown && <div className="badge">Current: <code>{current}</code></div>}
        </div>
      )}
      {models.data?.errors.map((e) => <div key={e} className="error">{e}</div>)}
      <div className="form-row">
        <label>
          Or enter a model id
          <input value={custom} onChange={(e) => setCustom(e.target.value)} placeholder="e.g. claude-opus-5-5" />
        </label>
        <button disabled={!custom.trim()} onClick={() => void onSave(custom.trim()).then(() => setCustom(''))}>Use</button>
        <button onClick={() => setRefreshKey((k) => k + 1)} disabled={models.loading}>Refresh list</button>
      </div>
    </section>
  );
}

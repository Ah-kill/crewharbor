import type { AgentManager } from '../agents/manager.js';
import type { Queryable } from '../db/db.js';
import { HttpError } from '../http/errors.js';
import type { AuthUser } from '../identity/sessions.js';
import { loadWorkspace, type WorkspaceRow } from '../workspaces/service.js';

/** What a person should look at: a request waiting for their answer, or a long run that ended. */
export interface AttentionItem {
  /** The event it comes from, so the same item keeps its id between requests. */
  id: string;
  kind: 'approval' | 'finished' | 'failed';
  title: string;
  body: string;
  /** Path in the web app: the workspace, at the right conversation (and approval). */
  url: string;
  at: string;
}

const MAX_ITEMS = 10;
/** People wait for a short run in front of the screen; only longer ones are worth a notification. */
const LONG_RUN_SECONDS = 60;
const MAX_BODY = 200;

interface Row {
  id: string;
  sessionId: string;
  workspaceId: string;
  at: Date;
}
interface ApprovalRow extends Row {
  data: { approvalId: string; tool: string; input?: Record<string, unknown>; agent?: string };
}
interface EndRow extends Row {
  prompt: string | null;
  outcome: string | null;
  outcomeData: { isError?: boolean; message?: string; text?: string } | null;
}

function oneLine(text: string): string {
  const line = text.replace(/\s+/g, ' ').trim();
  return line.length > MAX_BODY ? `${line.slice(0, MAX_BODY - 1)}…` : line;
}

function describeApproval({ tool, input = {}, agent }: ApprovalRow['data']): string {
  const who = agent ?? 'Claude';
  if (typeof input.command === 'string') return `${who} wants to run: ${input.command}`;
  const target = input.file_path ?? input.notebook_path ?? input.url;
  return `${who} wants to use ${tool}${typeof target === 'string' ? `: ${target}` : ''}`;
}

function describeEnd(r: EndRow): { kind: 'finished' | 'failed'; headline: string; body: string } {
  const prompt = r.prompt ?? '';
  if (r.outcome === 'error') return { kind: 'failed', headline: 'Claude stopped with an error', body: r.outcomeData?.message ?? prompt };
  if (r.outcome === 'result' && r.outcomeData?.isError) return { kind: 'failed', headline: 'Claude could not finish', body: prompt };
  if (r.outcome === 'plan') return { kind: 'finished', headline: 'The plan is ready', body: prompt };
  return { kind: 'finished', headline: 'Claude is done', body: prompt };
}

/**
 * What the user should look at from the last hour, newest first. Computed from the
 * conversations' own events each time, so there is no second list that could disagree with
 * them. Their text went through the redaction every event goes through before it was stored.
 *
 * Only runs the user started, in workspaces they may still open.
 */
export async function attentionItems(q: Queryable, user: AuthUser, agents: Pick<AgentManager, 'isPending'>): Promise<AttentionItem[]> {
  const approvals = (
    await q.query<ApprovalRow>(
      `SELECT e.id::text AS id, e.session_id AS "sessionId", s.workspace_id AS "workspaceId", e.created_at AS at, e.data
         FROM agent_events e JOIN agent_sessions s ON s.id = e.session_id
        WHERE e.kind = 'approval_request' AND e.created_at > now() - interval '1 hour' AND s.user_id = $1
        ORDER BY e.id DESC LIMIT 200`,
      [user.id],
    )
    // Answered, timed out, or lost in a restart: only the running process knows what still waits.
  ).filter((r) => agents.isPending(r.workspaceId, r.data.approvalId));

  // A run is the events between "running" and "idle". Its prompt is recorded just before
  // "running"; what ended it is the last of the events below, except that showing a plan stops
  // Claude Code, which it may report as an error. A run someone stopped is left out.
  const ends = await q.query<EndRow>(
    `SELECT e.id::text AS id, e.session_id AS "sessionId", s.workspace_id AS "workspaceId", e.created_at AS at,
            ask.prompt, outcome.kind AS outcome, outcome.data AS "outcomeData"
       FROM agent_events e
       JOIN agent_sessions s ON s.id = e.session_id
       JOIN LATERAL (SELECT id, created_at, data->>'state' AS state FROM agent_events
                      WHERE session_id = e.session_id AND id < e.id AND kind = 'status' ORDER BY id DESC LIMIT 1) began ON began.state = 'running'
       LEFT JOIN LATERAL (SELECT data->>'prompt' AS prompt FROM agent_events
                           WHERE session_id = e.session_id AND id < began.id AND kind = 'user' ORDER BY id DESC LIMIT 1) ask ON true
       LEFT JOIN LATERAL (SELECT kind, data FROM agent_events
                           WHERE session_id = e.session_id AND id > began.id AND id < e.id
                             AND kind IN ('result', 'plan', 'error', 'cancelled')
                           ORDER BY (kind = 'plan') DESC, id DESC LIMIT 1) outcome ON true
      WHERE e.kind = 'status' AND e.data->>'state' = 'idle' AND e.created_at > now() - interval '1 hour' AND s.user_id = $1
        AND e.created_at - began.created_at > make_interval(secs => ${LONG_RUN_SECONDS})
        AND outcome.kind IS DISTINCT FROM 'cancelled'
      ORDER BY e.id DESC LIMIT 50`,
    [user.id],
  );

  const workspaces = new Map<string, WorkspaceRow | undefined>();
  const open = async (id: string) => {
    if (!workspaces.has(id)) {
      const ws = await loadWorkspace(q, user, id, { access: 'read', allowNotReady: true }).catch((err: unknown) => {
        if (err instanceof HttpError) return undefined; // shared no longer, access revoked, or deleted
        throw err;
      });
      workspaces.set(id, ws);
    }
    return workspaces.get(id);
  };

  const rows = [...approvals.map((r) => ({ r, approval: r.data })), ...ends.map((r) => ({ r, end: r }))];
  rows.sort((a, b) => Number(BigInt(b.r.id) - BigInt(a.r.id)));
  const items: AttentionItem[] = [];
  for (const row of rows) {
    if (items.length === MAX_ITEMS) break;
    const ws = await open(row.r.workspaceId);
    if (!ws) continue;
    const place = `${ws.applicationName} (${ws.environmentName})`;
    const url = `/workspaces/${ws.id}?session=${row.r.sessionId}`;
    const common = { id: row.r.id, at: new Date(row.r.at).toISOString() };
    if ('approval' in row) {
      items.push({
        ...common, kind: 'approval', title: `Approval needed: ${place}`, body: oneLine(describeApproval(row.approval)),
        url: `${url}&approval=${row.approval.approvalId}`,
      });
    } else {
      const { kind, headline, body } = describeEnd(row.end);
      items.push({ ...common, kind, title: `${headline}: ${place}`, body: oneLine(body), url });
    }
  }
  return items;
}

import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { authorize, requirePermission } from '../access/authorize.js';
import { audit } from '../audit/audit.js';
import type { Queryable } from '../db/db.js';
import { caller, type RouteDeps } from '../http/app.js';
import { HttpError, mapDbError } from '../http/errors.js';
import type { AuthUser } from '../identity/sessions.js';
import { principalOf } from '../identity/user-routes.js';
import { MODEL_ID } from '../settings/credentials.js';
import { AGENT_ACCESS, AGENT_NAME, MAX_TEAM_SIZE, RESERVED_NAMES, STANDARD_TEAM, type TeamMember } from './team.js';

/**
 * The agent team of an application: anyone who can see the application can read it, app
 * admins (`application.update`) change it. Changes apply from the next run. The audit log
 * records what changed and how long the instructions are, never their text.
 */

const appParam = z.object({ id: z.string().uuid() });
const agentParam = z.object({ id: z.string().uuid(), agentId: z.string().uuid() });

const fields = {
  name: z
    .string()
    .regex(AGENT_NAME, 'Use 2 to 32 lower-case letters, digits and dashes, starting with a letter')
    .refine((n) => !RESERVED_NAMES.has(n), 'This name is reserved; choose another one'),
  title: z.string().trim().min(1).max(60),
  description: z.string().trim().min(1).max(500),
  prompt: z.string().trim().min(1).max(10_000),
  model: z.string().regex(MODEL_ID, 'Not a valid model id').nullable(),
  access: z.enum(AGENT_ACCESS),
  enabled: z.boolean(),
};
const createBody = z.object({ ...fields, model: fields.model.default(null), enabled: fields.enabled.default(true) });
const updateBody = z.object({ ...fields, position: z.number().int().min(0).max(1000) }).partial();

interface TeamAgent extends TeamMember {
  id: string;
  enabled: boolean;
  position: number;
  updatedAt: string;
}

const COLS = 'id, name, title, description, prompt, model, access, enabled, position, updated_at AS "updatedAt"';

const listAgents = (q: Queryable, applicationId: string) =>
  q.query<TeamAgent>(`SELECT ${COLS} FROM application_agents WHERE application_id = $1 ORDER BY position, name`, [applicationId]);

/**
 * Checks the permission and locks the application, so that two changes to one team happen
 * one after the other (the size limit and the positions depend on the rows already there).
 */
async function requireTeamEdit(q: Queryable, user: AuthUser, applicationId: string): Promise<{ clientId: string }> {
  const chain = await requirePermission(q, principalOf(user), 'application.update', { type: 'application', id: applicationId });
  if (!chain) throw HttpError.notFound();
  await q.query('SELECT id FROM applications WHERE id = $1 FOR UPDATE', [applicationId]);
  return chain;
}

async function insertAgents(q: Queryable, user: AuthUser, applicationId: string, agents: readonly (TeamMember & { enabled?: boolean })[]): Promise<TeamAgent[]> {
  const [row] = await q.query<{ count: number; next: number }>(
    'SELECT count(*)::int AS count, coalesce(max(position) + 1, 0)::int AS next FROM application_agents WHERE application_id = $1',
    [applicationId],
  );
  const { count, next } = row!;
  if (count + agents.length > MAX_TEAM_SIZE) {
    throw HttpError.conflict(`An application can have at most ${MAX_TEAM_SIZE} agents. Delete one first.`);
  }
  const created: TeamAgent[] = [];
  for (const [i, a] of agents.entries()) {
    const [agent] = await q
      .query<TeamAgent>(
        `INSERT INTO application_agents (org_id, application_id, name, title, description, prompt, model, access, enabled, position, updated_by)
         VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${COLS}`,
        [user.orgId, applicationId, a.name, a.title, a.description, a.prompt, a.model, a.access, a.enabled ?? true, next + i, user.id],
      )
      .catch((err) => mapDbError(err, `This application already has an agent named "${a.name}"`));
    created.push(agent!);
  }
  return created;
}

/** What the audit log keeps of an agent. */
const summary = (a: TeamAgent) => ({ name: a.name, title: a.title, access: a.access, model: a.model, enabled: a.enabled, promptChars: a.prompt.length });

export async function teamRoutes(app: FastifyInstance, { db }: RouteDeps) {
  app.get('/applications/:id/agents', async (req) => {
    const { user } = caller(req);
    const { id } = appParam.parse(req.params);
    return db.tenant(user.orgId, async (q) => {
      await requirePermission(q, principalOf(user), 'application.view', { type: 'application', id });
      const { allowed: canEdit } = await authorize(q, principalOf(user), 'application.update', { type: 'application', id });
      return { agents: await listAgents(q, id), canEdit };
    });
  });

  app.post('/applications/:id/agents', async (req, reply) => {
    const { user } = caller(req);
    const { id } = appParam.parse(req.params);
    const body = createBody.parse(req.body);
    const agent = await db.tenant(user.orgId, async (q) => {
      const { clientId } = await requireTeamEdit(q, user, id);
      const [created] = await insertAgents(q, user, id, [body]);
      await audit(q, {
        orgId: user.orgId, actorId: user.id, action: 'agent_team.created', resourceType: 'application_agent', resourceId: created!.id,
        clientId, applicationId: id, details: summary(created!),
      });
      return created;
    });
    return reply.status(201).send(agent);
  });

  /** Adds the standard team; agents whose name is already taken are left as they are. */
  app.post('/applications/:id/agents/standard', async (req) => {
    const { user } = caller(req);
    const { id } = appParam.parse(req.params);
    return db.tenant(user.orgId, async (q) => {
      const { clientId } = await requireTeamEdit(q, user, id);
      const existing = new Set((await listAgents(q, id)).map((a) => a.name));
      const missing = STANDARD_TEAM.filter((a) => !existing.has(a.name));
      if (missing.length) {
        await insertAgents(q, user, id, missing);
        await audit(q, {
          orgId: user.orgId, actorId: user.id, action: 'agent_team.standard_added', resourceType: 'application', resourceId: id,
          clientId, applicationId: id, details: { names: missing.map((a) => a.name) },
        });
      }
      return { agents: await listAgents(q, id), canEdit: true };
    });
  });

  app.patch('/applications/:id/agents/:agentId', async (req) => {
    const { user } = caller(req);
    const { id, agentId } = agentParam.parse(req.params);
    const body = updateBody.parse(req.body);
    return db.tenant(user.orgId, async (q) => {
      const { clientId } = await requireTeamEdit(q, user, id);
      const [before] = await q.query<TeamAgent>(`SELECT ${COLS} FROM application_agents WHERE id = $1 AND application_id = $2`, [agentId, id]);
      if (!before) throw HttpError.notFound('Agent not found');
      const next = { ...before, ...body };
      const changed = (Object.keys(body) as (keyof typeof body)[]).filter((k) => next[k] !== before[k]);
      if (!changed.length) return before;
      const [after] = await q
        .query<TeamAgent>(
          `UPDATE application_agents SET name = $3, title = $4, description = $5, prompt = $6, model = $7, access = $8,
                  enabled = $9, position = $10, updated_by = $11, updated_at = now()
            WHERE id = $1 AND application_id = $2 RETURNING ${COLS}`,
          [agentId, id, next.name, next.title, next.description, next.prompt, next.model, next.access, next.enabled, next.position, user.id],
        )
        .catch((err) => mapDbError(err, `This application already has an agent named "${next.name}"`));
      await audit(q, {
        orgId: user.orgId, actorId: user.id, action: 'agent_team.updated', resourceType: 'application_agent', resourceId: agentId,
        clientId, applicationId: id,
        details: { ...summary(after!), changed, ...(after!.name !== before.name ? { previousName: before.name } : {}) },
      });
      return after;
    });
  });

  app.delete('/applications/:id/agents/:agentId', async (req) => {
    const { user } = caller(req);
    const { id, agentId } = agentParam.parse(req.params);
    return db.tenant(user.orgId, async (q) => {
      const { clientId } = await requireTeamEdit(q, user, id);
      const [row] = await q.query<{ name: string }>('DELETE FROM application_agents WHERE id = $1 AND application_id = $2 RETURNING name', [agentId, id]);
      if (!row) throw HttpError.notFound('Agent not found');
      await audit(q, {
        orgId: user.orgId, actorId: user.id, action: 'agent_team.deleted', resourceType: 'application_agent', resourceId: agentId,
        clientId, applicationId: id, details: { name: row.name },
      });
      return { ok: true };
    });
  });
}

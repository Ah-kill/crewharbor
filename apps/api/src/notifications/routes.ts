import type { FastifyInstance } from 'fastify';
import { z } from 'zod';
import { audit } from '../audit/audit.js';
import { caller, type RouteDeps } from '../http/app.js';
import { HttpError } from '../http/errors.js';
import { attentionItems } from './attention.js';
import { Notifier } from './notifier.js';
import { pushEndpoint } from './push.js';

const MAX_DEVICES = 10;
const idParam = z.object({ id: z.string().uuid() });
const deviceBody = z.object({ endpoint: z.string().min(1), label: z.string().trim().min(1).max(80) });

/** Notifications on the signed-in user's own devices. */
export async function notificationRoutes(app: FastifyInstance, deps: RouteDeps) {
  const { db, vault, agents, config } = deps;
  const notifier = new Notifier({ db, vault, agents, webOrigin: config.WEB_ORIGIN, log: app.log, fetch: deps.pushFetch });
  agents.onAttention((event) => notifier.notify(event));

  /** The key browsers subscribe with, and the caller's devices. Their addresses are never returned. */
  app.get('/me/push', async (req) => {
    const { user } = caller(req);
    const { publicKey } = await notifier.signingKey();
    const devices = await db.tenant(user.orgId, (q) =>
      q.query('SELECT id, label, created_at AS "createdAt" FROM push_devices WHERE user_id = $1 ORDER BY created_at, id', [user.id]),
    );
    return { publicKey, devices };
  });

  /**
   * Switches notifications on for a browser. Repeating it updates the label. When someone else
   * was signed in on that browser before, it becomes the caller's.
   */
  app.post('/me/push', async (req, reply) => {
    const { user } = caller(req);
    const body = deviceBody.parse(req.body);
    const endpoint = pushEndpoint(body.endpoint);
    const id = await db.tenant(user.orgId, async (q) => {
      // Requests of one user in turn, so that two at once cannot both take the last place.
      await q.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [`push_devices:${user.id}`]);
      const [known] = await q.query<{ user_id: string }>('SELECT user_id FROM push_devices WHERE endpoint = $1', [endpoint]);
      if (known?.user_id !== user.id) {
        const [count] = await q.query<{ n: number }>('SELECT count(*)::int AS n FROM push_devices WHERE user_id = $1', [user.id]);
        if (count!.n >= MAX_DEVICES) throw HttpError.conflict(`Notifications are on for ${MAX_DEVICES} devices already. Remove one first.`);
      }
      const [device] = await q.query<{ id: string }>(
        `INSERT INTO push_devices (org_id, user_id, endpoint, label) VALUES ($1, $2, $3, $4)
         ON CONFLICT (org_id, endpoint) DO UPDATE SET user_id = EXCLUDED.user_id, label = EXCLUDED.label,
           created_at = CASE WHEN push_devices.user_id = EXCLUDED.user_id THEN push_devices.created_at ELSE now() END
         RETURNING id`,
        [user.orgId, user.id, endpoint, body.label],
      );
      if (known?.user_id !== user.id) {
        await audit(q, {
          orgId: user.orgId, actorId: user.id, action: 'push.device_added', resourceType: 'user', resourceId: user.id,
          details: { label: body.label, service: new URL(endpoint).host },
        });
      }
      return device!.id;
    });
    return reply.status(201).send({ id });
  });

  app.delete('/me/push/:id', async (req) => {
    const { user } = caller(req);
    const { id } = idParam.parse(req.params);
    await db.tenant(user.orgId, async (q) => {
      const [device] = await q.query<{ label: string }>('DELETE FROM push_devices WHERE id = $1 AND user_id = $2 RETURNING label', [id, user.id]);
      if (!device) throw HttpError.notFound('Device not found');
      await audit(q, { orgId: user.orgId, actorId: user.id, action: 'push.device_removed', resourceType: 'user', resourceId: user.id, details: { label: device.label } });
    });
    return { ok: true };
  });

  /** What a woken device shows, and what the caller should look at. */
  app.get('/me/notifications', async (req) => {
    const { user } = caller(req);
    return { items: await db.tenant(user.orgId, (q) => attentionItems(q, user, agents)) };
  });
}

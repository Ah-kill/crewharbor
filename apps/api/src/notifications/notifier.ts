import type { FastifyBaseLogger } from 'fastify';
import type { AgentManager, AttentionEvent } from '../agents/manager.js';
import { audit } from '../audit/audit.js';
import type { Database } from '../db/db.js';
import type { AuthUser } from '../identity/sessions.js';
import type { Vault } from '../vault/vault.js';
import { attentionItems, type AttentionItem } from './attention.js';
import { loadSigningKey, sendPush, type SigningKey } from './push.js';

/** An unanswered approval is refused after 15 minutes, and the list only covers the last hour. */
const TTL_SECONDS: Record<AttentionItem['kind'], number> = { approval: 15 * 60, finished: 3600, failed: 3600 };

/** Wakes a person's devices when one of their runs needs them. */
export class Notifier {
  private key?: Promise<SigningKey>;
  private readonly contact: string;

  constructor(
    private readonly deps: {
      db: Database;
      vault: Vault;
      agents: Pick<AgentManager, 'isPending'>;
      webOrigin: string;
      log: Pick<FastifyBaseLogger, 'warn'>;
      fetch?: typeof fetch;
    },
  ) {
    // Push services want an https or mailto contact. A server on plain http (development) has no
    // address worth giving.
    this.contact = deps.webOrigin.startsWith('https:') ? deps.webOrigin : 'mailto:admin@example.com';
  }

  signingKey(): Promise<SigningKey> {
    this.key ??= loadSigningKey(this.deps.db, this.deps.vault).catch((err: unknown) => {
      this.key = undefined; // try again next time
      throw err;
    });
    return this.key;
  }

  /** Never throws and is never waited for: a run does not depend on whether someone was told. */
  notify(event: AttentionEvent): void {
    this.deliver(event).catch((err: unknown) => this.deps.log.warn({ err: (err as Error).message }, 'could not send notifications'));
  }

  private async deliver({ orgId, userId, eventId }: AttentionEvent): Promise<void> {
    const { db, agents, log } = this.deps;
    const { item, devices } = await db.tenant(orgId, async (q) => {
      const devices = await q.query<{ id: string; endpoint: string }>('SELECT id, endpoint FROM push_devices WHERE user_id = $1', [userId]);
      if (!devices.length) return { item: undefined, devices };
      const [user] = await q.query<AuthUser>(
        `SELECT id, org_id AS "orgId", email, display_name AS "displayName", is_org_admin AS "isOrgAdmin"
           FROM users WHERE id = $1 AND status = 'active'`,
        [userId],
      );
      // The device will ask for this list. If the event is not on it (a short run, or someone who
      // has lost access), there is nothing to wake the phone for.
      const item = user && (await attentionItems(q, user, agents)).find((i) => i.id === eventId);
      return { item, devices };
    });
    if (!item) return;
    const key = await this.signingKey();
    await Promise.all(
      devices.map(async (d) => {
        try {
          const outcome = await sendPush(d.endpoint, {
            key, contact: this.contact, ttlSeconds: TTL_SECONDS[item.kind], urgent: item.kind === 'approval', fetch: this.deps.fetch,
          });
          if (outcome === 'gone') await this.forget(orgId, d.id);
        } catch (err) {
          // The address identifies the device to the push service; the host is enough for a log.
          log.warn({ err: (err as Error).message, device: d.id, service: new URL(d.endpoint).host }, 'a notification was not delivered');
        }
      }),
    );
  }

  /** Notifications were switched off in the browser, or it is gone. */
  private async forget(orgId: string, deviceId: string): Promise<void> {
    await this.deps.db.tenant(orgId, async (q) => {
      const [gone] = await q.query<{ user_id: string; label: string }>('DELETE FROM push_devices WHERE id = $1 RETURNING user_id, label', [deviceId]);
      if (!gone) return;
      await audit(q, {
        orgId, actorId: null, action: 'push.device_removed', resourceType: 'user', resourceId: gone.user_id,
        details: { label: gone.label, reason: 'no longer known to the push service' },
      });
    });
  }
}

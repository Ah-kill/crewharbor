-- Phone notifications (Web Push). Pushes carry no content: the browser wakes up and asks the
-- API what is new, so nothing about a project passes through Google, Apple, Mozilla or Microsoft.

-- The signing key (VAPID) the push services know this installation by. One row, generated on
-- first use; the private half is AES-256-GCM ciphertext from the API (src/vault). Every
-- subscription is tied to it, so a new key silently ends all of them.
-- Used with the owning role only (db.system); like sessions, deliberately not granted, and the
-- policy-less row-level security keeps it closed if a grant is ever added by mistake.
CREATE TABLE push_signing_key (
  only_row     boolean PRIMARY KEY DEFAULT true CHECK (only_row),
  public_key   text NOT NULL,
  private_key  text NOT NULL,
  created_at   timestamptz NOT NULL DEFAULT now()
);
ALTER TABLE push_signing_key ENABLE ROW LEVEL SECURITY;

-- Browsers a user switched notifications on in.
CREATE TABLE push_devices (
  id          uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id      uuid NOT NULL,
  user_id     uuid NOT NULL,
  -- Where the browser's push service accepts messages for it. The API posts to this address,
  -- so only known push services are accepted (src/notifications/push.ts).
  endpoint    text NOT NULL CHECK (endpoint LIKE 'https://%' AND char_length(endpoint) <= 2000),
  label       text NOT NULL CHECK (char_length(label) BETWEEN 1 AND 80),
  created_at  timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (user_id, org_id) REFERENCES users (id, org_id) ON DELETE CASCADE,
  -- A browser belongs to one person at a time: whoever switched notifications on last.
  UNIQUE (org_id, endpoint)
);
CREATE INDEX push_devices_user_idx ON push_devices (user_id);

ALTER TABLE push_devices ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON push_devices
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON push_devices TO platform_app;

-- What needs someone's attention is computed from the last hour of these events.
CREATE INDEX IF NOT EXISTS agent_events_attention_idx ON agent_events (org_id, created_at)
  WHERE kind IN ('status', 'approval_request');

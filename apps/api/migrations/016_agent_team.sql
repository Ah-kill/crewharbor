-- The agent team of an application: teammates the lead (the main conversation) can delegate
-- to. App admins edit them; the enabled ones are given to Claude Code from the next run.

CREATE TABLE application_agents (
  id              uuid PRIMARY KEY DEFAULT gen_random_uuid(),
  org_id          uuid NOT NULL,
  application_id  uuid NOT NULL,
  -- How the lead addresses the teammate. Reserved names are refused by the API (src/agents/team.ts).
  name            text NOT NULL CHECK (name ~ '^[a-z][a-z0-9-]{1,31}$'),
  title           text NOT NULL CHECK (char_length(title) BETWEEN 1 AND 60),
  description     text NOT NULL CHECK (char_length(description) BETWEEN 1 AND 500),
  prompt          text NOT NULL CHECK (char_length(prompt) BETWEEN 1 AND 10000),
  -- NULL: the same model as the lead.
  model           text CHECK (model ~ '^[a-z0-9][][a-z0-9.-]{1,62}$'),
  -- read: files only. run: also commands. edit: also changes files.
  access          text NOT NULL CHECK (access IN ('read', 'run', 'edit')),
  enabled         boolean NOT NULL DEFAULT true,
  position        integer NOT NULL DEFAULT 0 CHECK (position >= 0),
  updated_by      uuid,
  created_at      timestamptz NOT NULL DEFAULT now(),
  updated_at      timestamptz NOT NULL DEFAULT now(),
  FOREIGN KEY (application_id, org_id) REFERENCES applications (id, org_id) ON DELETE CASCADE,
  UNIQUE (application_id, name)
);

ALTER TABLE application_agents ENABLE ROW LEVEL SECURITY;
CREATE POLICY tenant_isolation ON application_agents
  USING (org_id = current_org_id()) WITH CHECK (org_id = current_org_id());
GRANT SELECT, INSERT, UPDATE, DELETE ON application_agents TO platform_app;

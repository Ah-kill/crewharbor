import type { Queryable } from '../db/db.js';
import { HttpError } from '../http/errors.js';
import { hintFor, type Vault } from '../vault/vault.js';

/**
 * What can be saved. Claude runs on the user's own Anthropic API key only: Claude.ai logins and
 * subscription tokens are not accepted, because Anthropic does not let other products collect
 * them. Rows of the former kind (RETIRED_KIND) may still exist; nothing decrypts them.
 */
export const CREDENTIAL_KINDS = ['anthropic_api_key', 'github_token'] as const;
export type CredentialKind = (typeof CREDENTIAL_KINDS)[number];
/** No longer accepted or used, but whoever saved one must be able to see that and delete it. */
export const RETIRED_KIND = 'claude_oauth_token';

/**
 * Model ids are passed to Claude Code. The list offered in the UI is fetched live
 * (see src/agents/models.ts); aliases like "default", "opus", "sonnet" always resolve
 * to the newest model, and any id shaped like a model name is accepted.
 */
export const MODEL_ID = /^[a-z0-9][a-z0-9.\-\[\]]{1,62}$/;
export const DEFAULT_MODEL = 'default';

const FORMAT: Record<CredentialKind, { test: RegExp; message: string }> = {
  anthropic_api_key: { test: /^sk-ant-api\d{2}-[A-Za-z0-9_\-]{20,}$/, message: 'Anthropic API keys start with "sk-ant-api"' },
  github_token: { test: /^(ghp_|github_pat_|gho_|ghu_)[A-Za-z0-9_]{20,}$/, message: 'GitHub tokens start with "github_pat_" or "ghp_"' },
};

export function validateCredential(kind: CredentialKind, value: string): string {
  const v = value.trim();
  if (!FORMAT[kind].test.test(v)) throw HttpError.badRequest(FORMAT[kind].message);
  return v;
}

/** GitHub user or organization names. Stored lower case: GitHub treats them case-insensitively. */
export const GITHUB_OWNER = /^[A-Za-z0-9-]{1,39}$/;

/** Validates an owner name; empty means "no owner" (the default token). */
export function normaliseGithubOwner(owner: string | null | undefined): string | null {
  if (owner === undefined || owner === null || owner.trim() === '') return null;
  const o = owner.trim();
  if (!GITHUB_OWNER.test(o)) throw HttpError.badRequest('Not a valid GitHub user or organization name');
  return o.toLowerCase();
}

/**
 * Saves (or replaces) a credential. `githubOwner` applies to github_token only: a token for
 * one GitHub organization or user. null is the default token, used for every other owner.
 */
export async function saveCredential(
  q: Queryable,
  vault: Vault,
  orgId: string,
  userId: string,
  kind: CredentialKind,
  value: string,
  githubOwner: string | null = null,
) {
  const owner = normaliseGithubOwner(githubOwner);
  if (owner !== null && kind !== 'github_token') throw HttpError.badRequest('Only GitHub tokens can be saved per owner');
  await q.query(
    `INSERT INTO user_credentials (org_id, user_id, kind, ciphertext, hint, github_owner) VALUES ($1, $2, $3, $4, $5, $6)
     ON CONFLICT (user_id, kind, (coalesce(github_owner, ''))) DO UPDATE
       SET ciphertext = EXCLUDED.ciphertext, hint = EXCLUDED.hint, updated_at = now()`,
    [orgId, userId, kind, vault.encrypt(value), hintFor(value), owner],
  );
}

export async function deleteCredential(q: Queryable, userId: string, kind: CredentialKind | typeof RETIRED_KIND, githubOwner: string | null = null) {
  await q.query(
    `DELETE FROM user_credentials WHERE user_id = $1 AND kind = $2 AND coalesce(github_owner, '') = $3`,
    [userId, kind, normaliseGithubOwner(githubOwner) ?? ''],
  );
}

/**
 * Decrypts a credential for server-side use. Never return the result to a client.
 * For github_token this is the default token; use readGithubToken() for a repository's owner.
 */
export async function readCredential(q: Queryable, vault: Vault, userId: string, kind: CredentialKind): Promise<string | undefined> {
  const [row] = await q.query<{ ciphertext: string }>(
    'SELECT ciphertext FROM user_credentials WHERE user_id = $1 AND kind = $2 AND github_owner IS NULL',
    [userId, kind],
  );
  return row ? vault.decrypt(row.ciphertext) : undefined;
}

/** The user's GitHub token for an owner (organization or user), falling back to their default token. */
export async function readGithubToken(q: Queryable, vault: Vault, userId: string, owner?: string | null): Promise<string | undefined> {
  const [row] = await q.query<{ ciphertext: string }>(
    `SELECT ciphertext FROM user_credentials
      WHERE user_id = $1 AND kind = 'github_token' AND (github_owner IS NULL OR github_owner = $2)
      ORDER BY github_owner NULLS LAST LIMIT 1`,
    [userId, owner ? owner.toLowerCase() : null],
  );
  return row ? vault.decrypt(row.ciphertext) : undefined;
}

export interface GithubTokenInfo {
  /** null = the default token, used for owners without their own. */
  owner: string | null;
  hint: string;
  updatedAt: Date;
}

/** Saved GitHub tokens, hints only. */
export async function listGithubTokens(q: Queryable, userId: string): Promise<GithubTokenInfo[]> {
  return q.query<GithubTokenInfo>(
    `SELECT github_owner AS owner, hint, updated_at AS "updatedAt" FROM user_credentials
      WHERE user_id = $1 AND kind = 'github_token' ORDER BY github_owner NULLS FIRST`,
    [userId],
  );
}

export interface AgentSettings {
  defaultModel: string;
}

export async function readAgentSettings(q: Queryable, userId: string): Promise<AgentSettings> {
  const [row] = await q.query<{ default_model: string }>('SELECT default_model FROM user_agent_settings WHERE user_id = $1', [userId]);
  return { defaultModel: row?.default_model ?? DEFAULT_MODEL };
}

/**
 * Environment variables that authenticate Claude Code for this user: always their API key.
 * Someone who chose "subscription" before it was removed gets the same request for a key;
 * their old token is never used.
 */
export async function claudeAuthEnv(q: Queryable, vault: Vault, userId: string): Promise<Record<string, string>> {
  const key = await readCredential(q, vault, userId, 'anthropic_api_key');
  if (!key) throw HttpError.badRequest('No Anthropic API key saved. Add one in Settings.');
  return { ANTHROPIC_API_KEY: key };
}

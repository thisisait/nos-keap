/**
 * Bearer service tokens — the three-tier split, shared by the agent surface
 * (server/agent.ts) and the ingest surface (server/intake.ts):
 *
 *   KEAP_AGENT_TOKEN_RO       read the corpus (taxonomy, search, lint, objects)
 *   KEAP_AGENT_TOKEN_RW       read + the allowlisted writes (captures, objects,
 *                             embeddings, verdicts)
 *   KEAP_AGENT_TOKEN_CAPTURE  WRITE-ONLY INTAKE — POST /ingest/v1/capture and
 *                             nothing else. This is the DEVICE tier (AR glasses,
 *                             mobile companions, field sensors): a lost/extracted
 *                             device token can feed the review queue but can
 *                             never read the knowledge base or touch the corpus.
 *
 * RW implies capture (a full agent may ingest); capture implies nothing else.
 *
 * KEAP_AGENT_PRINCIPALS (B3) binds a token to ONE agent name by its sha256;
 * a match ignores X-Keap-Agent. reach 'narrow' = the share model only.
 */
import crypto from 'node:crypto';
import { principalSchema } from '../shared/contracts/visibility';

export const TOKEN_RO = process.env.KEAP_AGENT_TOKEN_RO ?? null;
export const TOKEN_RW = process.env.KEAP_AGENT_TOKEN_RW ?? null;
export const TOKEN_CAPTURE = process.env.KEAP_AGENT_TOKEN_CAPTURE ?? null;

export function tokenEquals(a: string, b: string): boolean {
  const ha = crypto.createHash('sha256').update(a).digest();
  const hb = crypto.createHash('sha256').update(b).digest();
  return crypto.timingSafeEqual(ha, hb);
}

export function bearerOf(authorization: string | undefined): string | null {
  const auth = authorization ?? '';
  return auth.startsWith('Bearer ') ? auth.slice(7) : null;
}

// ── Named principals (B3) — a bearer names its agent; KEAP holds only hashes ──

export type PrincipalScope = 'ro' | 'rw' | 'capture';
export type PrincipalReach = 'estate' | 'narrow';
export interface AgentPrincipal {
  name: string;
  scope: PrincipalScope;
  reach: PrincipalReach;
  hash: Buffer;
}

const SCOPES: PrincipalScope[] = ['ro', 'rw', 'capture'];
const REACHES: PrincipalReach[] = ['estate', 'narrow'];

/** KEAP_AGENT_PRINCIPALS="name:scope:reach:sha256hex,..." — read per request
 *  so a rotated env is live. A malformed entry is dropped, never half-read. */
export function agentPrincipals(raw = process.env.KEAP_AGENT_PRINCIPALS): AgentPrincipal[] {
  return (raw ?? '').split(',').flatMap((entry) => {
    const [name, scope, reach, hex, ...rest] = entry.trim().split(':');
    const valid =
      !rest.length &&
      principalSchema.safeParse(`agent:${name}`).success &&
      SCOPES.includes(scope as PrincipalScope) &&
      REACHES.includes(reach as PrincipalReach) &&
      /^[0-9a-f]{64}$/.test(hex ?? '');
    return valid
      ? [{ name, scope: scope as PrincipalScope, reach: reach as PrincipalReach, hash: Buffer.from(hex, 'hex') }]
      : [];
  });
}

/** The entry whose hash sha256(token) is. Every entry is compared (no early
 *  exit) so timing does not say which one matched. */
export function principalOf(token: string | null, list: AgentPrincipal[]): AgentPrincipal | null {
  if (!token) return null;
  const digest = crypto.createHash('sha256').update(token).digest();
  let hit: AgentPrincipal | null = null;
  for (const p of list) if (crypto.timingSafeEqual(digest, p.hash) && !hit) hit = p;
  return hit;
}

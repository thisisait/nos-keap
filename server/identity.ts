/**
 * Header-OIDC identity — the idiomatic nOS SSO integration for an app we own.
 *
 * nOS fronts every service with a Traefik + Authentik forward-auth outpost.
 * When KEAP is declared with `mode: header_oidc`, the outpost injects these
 * trusted headers on every request that reached the app (the request already
 * passed the SSO gate) — exact set per nOS
 * roles/pazny.traefik/templates/dynamic/middlewares.yml.j2:
 *
 *   X-Authentik-Uid        Authentik's raw key — RANDOM, regenerates on blank;
 *                          a defensive fallback only, never the row key
 *   X-Authentik-Username   e.g. "alice" — canonicalUid(username) IS the row key
 *   X-Authentik-Email      e.g. "alice@dev.local"
 *   X-Authentik-Name       display name
 *   X-Authentik-Groups     comma-separated RBAC groups (nos-admins, ...)
 *
 * SECURITY MODEL (two layers, both required):
 *  1. The container joins the Traefik-only `gated_net` and publishes its port
 *     on 127.0.0.1 only — containers cannot reach it (nOS SEC-02 + the A19
 *     note in services.yml.j2: Docker-published loopback ports are not
 *     reachable via host-gateway), and the LAN cannot reach it.
 *  2. The loopback port IS reachable by host processes (that is deliberate —
 *     AgentKit agents use it for /agent/v1 with a bearer token). Host
 *     processes do NOT carry Authentik headers, so in production the human
 *     /api surface must treat missing headers as 401 — NEVER as a fallback
 *     identity. The nOS role sets KEAP_TRUSTED_PROXY=1 to enforce this; the
 *     single-tenant dev fallback only exists when that flag is absent
 *     (local `npm run dev` / tests).
 */
import crypto from 'node:crypto';
import type { Request, Response, NextFunction } from 'express';
import { canonicalUid, slugifyUid } from './uid';

export interface KeapUser {
  id: string; // canonical per-user key (canonicalUid of username) scoping all user rows
  username: string;
  email: string | null;
  name: string | null;
  groups: string[];
  isAdmin: boolean;
}

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      user: KeapUser;
      /** The door that speaks for req.user (Txn-Token act.sub); unset on the proxy path. */
      actor?: string;
    }
  }
}

const TRUSTED_PROXY = process.env.KEAP_TRUSTED_PROXY === '1';
const ADMIN_GROUPS = new Set(['nos-admins', 'nos-providers']);
// nos-agent = AGENT_TABLE_OWNER (agent.ts), local = LOCAL_DEV_USER below.
const RESERVED_UIDS = new Set(['nos-agent', 'local']);
const LOCAL_DEV_USER: KeapUser = {
  id: 'local',
  username: 'local',
  email: null,
  name: 'Local Dev',
  groups: ['nos-admins'],
  isAdmin: true,
};

export function identityMiddleware(req: Request, res: Response, next: NextFunction) {
  // A door (face BFF, thalamus, ...) speaks for a person with a Bone-signed
  // Txn-Token (nOS files/anatomy/contracts/delegation.yml). Its presence decides
  // the path: a token that does not verify is 401, never a fall back to headers.
  if (req.headers['txn-token'] !== undefined) return delegatedIdentity(req, res, next);
  // The X-Authentik-* headers above are plain request headers — any host
  // process that can reach the loopback port can forge them and mint an admin.
  // KEAP_PROXY_SHARED_SECRET closes that: when set, only the forward-auth
  // proxy hop (which nOS provisions with the same per-deploy secret, injected
  // as x-keap-proxy-secret alongside the X-Authentik-* set) can speak to the
  // human /api surface at all — the identity headers are checked only AFTER
  // the caller proved it is the proxy. Unset keeps today's behavior so the
  // KEAP release and the nOS wiring can land independently.
  const proxySecret = process.env.KEAP_PROXY_SHARED_SECRET;
  if (proxySecret) {
    const given = header(req, 'x-keap-proxy-secret');
    if (!given || !timingSafeEq(given, proxySecret)) {
      return res
        .status(401)
        .json({ success: false, error: 'unauthenticated: request did not come through the proxy' });
    }
  }
  const username = header(req, 'x-authentik-username');
  if (!username) {
    if (TRUSTED_PROXY) {
      // Production (behind the outpost): a request without identity headers
      // did not come through Traefik — reject, do not impersonate anyone.
      return res
        .status(401)
        .json({ success: false, error: 'unauthenticated: missing forward-auth identity' });
    }
    // Local dev / test only (no outpost in front of us).
    req.user = LOCAL_DEV_USER;
    return next();
  }
  // The outpost joins groups with '|'; ',' kept for other mappings (face: /[|,]/).
  const groups = (header(req, 'x-authentik-groups') ?? '')
    .split(/[|,]/)
    .map((g) => g.trim())
    .filter(Boolean);
  const email = header(req, 'x-authentik-email');
  const id = canonicalUid(username, email, header(req, 'x-authentik-uid'));
  // Owners KEAP writes as itself: a human mapped onto one would own (and
  // could edit or delete) every agent-made table, or the dev fallback's rows.
  if (RESERVED_UIDS.has(id)) {
    return res.status(403).json({ success: false, error: `identity '${id}' is reserved` });
  }
  req.user = {
    // Canonical slug of the username — the SAME key the fs-mirror derives from
    // the `<uid>/` folder name (server/uid.ts). Authentik's X-Authentik-Uid is
    // random and regenerates on a tenant blank, so it must NOT key rows: a
    // user's mirrored files (owned by their username-folder) would never match
    // their row scope. email local-part / uid are defensive fallbacks only.
    id,
    username,
    email,
    name: header(req, 'x-authentik-name'),
    groups,
    isAdmin: groups.some((g) => ADMIN_GROUPS.has(g)),
  };
  next();
}

const SKEW_S = 30;
const MAX_LIFE_S = 300;
const READ_METHODS = new Set(['GET', 'HEAD']);

function delegatedIdentity(req: Request, res: Response, next: NextFunction) {
  const claims = verifyTxnToken(header(req, 'txn-token') ?? '');
  if (!claims) {
    return res.status(401).json({ success: false, error: 'unauthenticated: invalid delegation token' });
  }
  const { sub, groups, scopes, actor } = claims;
  if (RESERVED_UIDS.has(sub)) {
    return res.status(403).json({ success: false, error: `identity '${sub}' is reserved` });
  }
  const need = READ_METHODS.has(req.method) ? ['keap.read', 'keap.write'] : ['keap.write'];
  if (!need.some((s) => scopes.includes(s))) {
    return res.status(403).json({ success: false, error: `delegation token lacks ${need[0]}` });
  }
  req.user = {
    id: sub,
    username: sub,
    email: null,
    name: null,
    groups,
    isAdmin: groups.some((g) => ADMIN_GROUPS.has(g)),
  };
  req.actor = actor;
  next();
}

/** Ed25519 compact JWS against KEAP_DELEGATION_JWKS; null on any doubt. */
function verifyTxnToken(token: string) {
  try {
    const aud = process.env.KEAP_DELEGATION_AUD;
    // spiffe://<trust_domain>/organ/bone when the doors render it; unset = the key alone pins the issuer.
    const iss = process.env.KEAP_DELEGATION_ISS;
    const keys: crypto.JsonWebKey[] = JSON.parse(process.env.KEAP_DELEGATION_JWKS ?? '{}').keys ?? [];
    const parts = token.split('.');
    if (!aud || parts.length !== 3) return null;
    const [h, p, s] = parts;
    const head = JSON.parse(Buffer.from(h, 'base64url').toString('utf8'));
    if (head.alg !== 'EdDSA' || head.typ !== 'txntoken+jwt' || typeof head.kid !== 'string') return null;
    const jwk = keys.find((k) => k?.kid === head.kid && k.kty === 'OKP' && k.crv === 'Ed25519');
    const sig = Buffer.from(s, 'base64url');
    if (!jwk || sig.length !== 64) return null;
    const key = crypto.createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: jwk.x }, format: 'jwk' });
    if (!crypto.verify(null, Buffer.from(`${h}.${p}`), key, sig)) return null;
    const c = JSON.parse(Buffer.from(p, 'base64url').toString('utf8'));
    const now = Date.now() / 1000;
    const groups = c.tctx?.groups;
    if (
      c.nos_deleg !== 1 ||
      typeof c.aud !== 'string' || c.aud !== aud ||
      (iss && c.iss !== iss) ||
      typeof c.exp !== 'number' || typeof c.iat !== 'number' ||
      now > c.exp + SKEW_S || c.iat > now + SKEW_S || c.exp - c.iat > MAX_LIFE_S ||
      typeof c.sub !== 'string' || !c.sub || slugifyUid(c.sub) !== c.sub ||
      typeof c.act?.sub !== 'string' || !c.act.sub ||
      !Array.isArray(groups) || !groups.every((g: unknown) => typeof g === 'string') ||
      typeof c.scope !== 'string'
    ) {
      return null;
    }
    return { sub: c.sub as string, groups: groups as string[], scopes: c.scope.split(' '), actor: c.act.sub };
  } catch {
    return null;
  }
}

function timingSafeEq(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  return ab.length === bb.length && crypto.timingSafeEqual(ab, bb);
}

function header(req: Request, name: string): string | null {
  const v = req.headers[name];
  if (Array.isArray(v)) return v[0] ?? null;
  return v ?? null;
}

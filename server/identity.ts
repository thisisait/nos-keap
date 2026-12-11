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
import { canonicalUid } from './uid';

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

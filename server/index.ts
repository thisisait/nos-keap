/**
 * KEAP standalone backend — the piece the old repo was missing.
 *
 * In the IIAB-era repo the "server" was Vite dev-middleware (vite.config.ts
 * `configureServer`). That meant `vite build` produced a static bundle with
 * NO API and NO persistence. On nOS, KEAP runs as a long-lived container, so
 * the backend has to be a real process. This Express app:
 *   1. serves the built SPA (dist/) as static files,
 *   2. exposes the /api surface (ported 1:1 from the old apiServer.ts),
 *   3. derives the current user from Authentik forward-auth / header-OIDC
 *      headers so progress, leaderboards and todos become per-user,
 *   4. exposes /api/health for the nOS stack-health probe.
 */
import express from 'express';
import helmet from 'helmet';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { registerApiRoutes } from './routes';
import { registerAgentRoutes } from './agent';
import { registerFsMappingRoutes } from './fs-mappings';
import { registerGraphRoutes } from './graph';
import { registerTopicRoutes } from './topics-routes';
import { registerRelationRoutes } from './relations-routes';
import { registerIngestRoutes } from './intake';
import { registerExtensionRoutes } from './extension/routes';
import { registerHippocampusRoutes } from './hippocampus';
import { identityMiddleware } from './identity';
import { initDb, rebuildTaxonomyFts } from './db';
import * as dbmod from './db';
import { allNodes, registerExtNodes, applyDescriptionOverride } from './taxonomy';
import { ensureLayout } from './layout';
import { startFsSync } from './fs-sync';
import { ensureCorpusFts } from './search';
import { BUILD_VERSION } from './build-version';
import { embedOrigins } from './embed-origins';
import { startTopicSync } from './topics';
import { startFsWatch } from './fs-watch';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PORT = Number(process.env.PORT ?? 8080);
const STATIC_DIR = process.env.KEAP_STATIC_DIR ?? path.resolve(__dirname, '../dist');

async function main() {
  await initDb();
  // Track T: merge approved grown nodes into the tree BEFORE the FTS
  // rebuild + layout ensure, so search and the universe see them.
  registerExtNodes(dbmod.listExtNodes()); // fixpoint — see taxonomy.ts: order is created_at, not ancestry
  // K1: curated description overrides layer onto the tree next, so the FTS
  // rebuild (and the embeddings pending diff) read the curated text.
  for (const row of dbmod.listNodeDescriptions()) applyDescriptionOverride(row);
  rebuildTaxonomyFts(allNodes());
  ensureCorpusFts(); // the one full corpus_fts rebuild; writers keep it after
  ensureLayout(); // U1: bake star positions iff the root index changed
  // Track R3: seed the controlled relation vocabulary (idempotent) and mirror
  // the ToE concept_relations set into the generalized `relations` store as
  // confirmed node↔node edges — a live mirror, so a re-ingest is reflected here
  // on the next boot. Derived edges (source='derived') are untouched.
  dbmod.seedRelationTypes();
  dbmod.syncToeRelations();

  const app = express();
  // Relaxed CSP because the SPA is self-hosted behind Traefik+Authentik.
  // frameguard OFF: X-Frame-Options is coarse (SAMEORIGIN blocks the nOS face
  // shell from iframing /explore). We replace it with a GRANULAR CSP
  // frame-ancestors that allows ONLY same-origin + the face host of this
  // tenant (never '*'). Unset KEAP_TENANT_DOMAIN ⇒ self-only, unchanged.
  //
  // KEAP_EMBED_ORIGINS is a comma-separated list of ORIGINS (scheme explicit),
  // 1:1 with what frame-ancestors actually accepts. The previous shape took a
  // single bare host and prefixed https:// — which silently decided two things
  // nobody chose: that only one portal may embed KEAP, and that embedding over
  // http is impossible, so a standalone instance could not be developed against
  // locally. It was also named after a foreign product's UI, which is how a
  // neighbour's vocabulary becomes your interface.
  //
  // KEAP_FACE_HOST stays as a DEPRECATED fallback for one version so an older
  // pin keeps working, and so does the historical `face.<tenant>` derivation.
  const TENANT_DOMAIN = process.env.KEAP_TENANT_DOMAIN ?? '';
  const FRAME_ANCESTORS = ["'self'", ...embedOrigins(TENANT_DOMAIN)].join(' ');
  app.use(helmet({ contentSecurityPolicy: false, frameguard: false }));
  app.use((_req, res, next) => {
    res.setHeader('Content-Security-Policy', `frame-ancestors ${FRAME_ANCESTORS}`);
    next();
  });
  app.use(express.json({ limit: '2mb' }));
  // OKF bundle import arrives as a raw zip body (S3).
  app.use('/api/objects/import.okf', express.raw({ type: ['application/zip', 'application/octet-stream'], limit: '100mb' }));

  // Liveness/readiness — the nOS health probe hits this from the host
  // loopback (no Authentik headers), so it MUST be registered before the
  // identity middleware, which 401s header-less requests in production.
  // `version` is what the code was BUILT from, not the image tag someone chose —
  // this is the probe nOS already calls, so a pin that builds one ref and labels
  // it another becomes visible without anyone adding a new check.
  app.get('/api/health', (_req, res) =>
    res.json({
      success: true,
      data: { status: 'OK', version: BUILD_VERSION, ts: new Date().toISOString() },
    }),
  );

  // Agent surface (/agent/v1) — bearer-token auth, NOT Authentik headers:
  // host processes (AgentKit, mcpo) hit the loopback port directly, so this
  // must be mounted before the identity middleware. See server/agent.ts.
  registerAgentRoutes(app);

  // Ingest surface (/ingest/v1) — the DEVICE entry point (AR glasses, mobile
  // companions). Own bearer tier (capture-only token), never reads identity
  // headers, mounted before the identity middleware so the public bearer-only
  // Traefik route works without SSO. See server/intake.ts.
  registerIngestRoutes(app);
  registerExtensionRoutes(app);

  // Hippocampus (/hippocampus/v1) — the CortexDB Direct wire for OpenHuman's
  // memory engine: per-agent keys from KEAP_HIPPOCAMPUS_KEYS, memories as rows
  // of the `engram` DataTable. A loopback caller, so before identity as well.
  registerHippocampusRoutes(app);

  // Resolve X-Authentik-Uid / -Username / -Email into req.user
  // (401 without headers when KEAP_TRUSTED_PROXY=1 — see identity.ts).
  app.use(identityMiddleware);

  // Graph/explorer surface first — registerApiRoutes ends with the /api/*
  // 404 fallback, so anything mounted after it is unreachable.
  registerGraphRoutes(app); // /api/graph* + /api/search/semantic
  registerFsMappingRoutes(app); // /api/fs/* — admin mapped-folders CRUD + roots/browse
  registerTopicRoutes(app); // /api/admin/topics* — admin Topics-mode control plane
  registerRelationRoutes(app); // /api/admin/relations* — Track R3 relation moderation
  registerApiRoutes(app);

  // SPA static + history-fallback (replaces the Apache RewriteRule from the
  // old README's IIAB deployment). Plain middleware instead of app.get('*'):
  // the '*' path pattern breaks on Express 5 (path-to-regexp v8).
  app.use(express.static(STATIC_DIR));
  app.use((req, res, next) => {
    if (req.method !== 'GET') return next();
    res.sendFile(path.join(STATIC_DIR, 'index.html'));
  });

  // Error floor. Express 4's default error page is HTML-with-stack and only
  // catches SYNC throws — an async handler's rejection is an unhandledRejection,
  // which Node >= 15 turns into a process CRASH by default. The middleware
  // keeps sync throws inside the JSON envelope; the process hook keeps a
  // missed async rejection (the class routes.ts's per-route try/catch exists
  // for) from taking the whole server down — logged loudly, never swallowed
  // silently. Four params: that arity IS how Express recognizes error middleware.
  app.use((err: unknown, _req: express.Request, res: express.Response, _next: express.NextFunction) => {
    console.error('[keap] unhandled route error:', err);
    if (!res.headersSent) {
      res.status(500).json({ success: false, error: err instanceof Error ? err.message : 'internal error' });
    }
  });
  process.on('unhandledRejection', (reason) => {
    console.error('[keap] unhandledRejection (request likely left hanging):', reason);
  });

  app.listen(PORT, () => {
    console.log(`[keap] listening on :${PORT} — static from ${STATIC_DIR}`);
    // Doctrine-tree mirror (class-3 per-user files → knowledge objects) —
    // AFTER listen so a large first scan never stalls the nOS health probe.
    // Inert without KEAP_USER_FILES_DIR — see server/fs-sync.ts.
    startFsSync();
    // Event-driven trigger layer over the same passes (debounced fs.watch;
    // KEAP_FS_WATCH=0 disables) — AFTER startFsSync so boot-time arming can
    // skip the initial pass the scan just did. See server/fs-watch.ts.
    startFsWatch();
    // Topics mode (§1.2): schedules a delayed recluster iff the persisted map
    // is stale. Scheduled from INSIDE the listen callback (health-probe-safe
    // slot) and only debounces — never clusters synchronously here.
    startTopicSync();
  });
}

main().catch((err) => {
  console.error('[keap] fatal', err);
  process.exit(1);
});

/**
 * Agent-facing API surface — /agent/v1/* (COMPLETION_PROPOSAL.md §3).
 *
 * Consumed by nOS AgentKit agents (via the `mcp-keap` tool) and by the mcpo
 * gateway for Open WebUI. These callers are HOST processes hitting the
 * loopback-published port directly — they bypass Traefik, so Authentik
 * headers are absent here BY DESIGN and identity comes from a bearer
 * service token instead (minted by the nOS role):
 *
 *   KEAP_AGENT_TOKEN_RO — read scope  (taxonomy, search, resolve, health)
 *   KEAP_AGENT_TOKEN_RW — read+write  (additionally POST /captures)
 *
 * If neither env var is set the whole surface answers 503 — the agent API
 * is opt-in and never open by accident.
 *
 * Response-size budget: AgentKit caps tool responses at 16 KiB, so every
 * endpoint paginates (limit ≤ 50) and truncates descriptions — never dump
 * the whole tree.
 */
import crypto from 'node:crypto';
import type { Express, Request, Response, NextFunction } from 'express';
import * as db from './db';
import { getNode, getAncestors, taxonomyNodeCount, nodeLevel, type FlatNode } from './taxonomy';
import { resolveContentRef, listContentServices } from './content-links';
import { embedText, pendingEmbeddings, EMBED_MODEL, EMBED_DIM } from './embeddings';
import { extractRefs, isReservedObjectId } from './objects';
import { hybridSearch, markCorpusDirty } from './search';
import { runLint, lastLintReport } from './lint';
import { BUILD_VERSION } from './build-version';
import { propose, proposeNode, proposeDescription, proposeBrief, moderationPolicy } from './promotions';
import { allNodes } from './taxonomy';
import { normalizeAndSaveCapture, parseEnvelope } from './intake';
import { syncAllFs, syncMapping, fsSyncStatus, USER_FILES_DIR } from './fs-sync';
import { scheduleTopicRecluster, clusterTopics } from './topics';
import { assertRowProjectionAllowed, RowMismatchError, RowNotFoundError, TableExistsError, claimRow, getTable, hasRowGrantFor, listTables, referencesTo, releaseRow, storeFor, updateTableSchema, updateTableSharing, updateTableSharingBy, sharingChangeOf } from './tables';
import { extractRowSharing, sharedWithSchema, type Principal, type RowSharing } from '../shared/contracts/visibility';
import {
  createTableRequestSchema,
  graphMetaSchema,
  listRowsQuerySchema,
  rowWriteConditionSchema,
  tableSchemaSchema,
  viewMetaSchema,
  validateViewMeta,
  type GraphMeta,
  type TableInfo,
  type ViewMeta,
} from '../shared/contracts/table';
import { cortexValidateRequestSchema } from '../shared/contracts/cortex';
import { CORTEX_CONTRACT_VERSION, cortexRegistryHash, listOpcodes } from './cortex-opcodes';
import { cortexOntologyVersion } from './cortex-ontology-version';
import { validateCortex } from './cortex-validate';
import {
  CortexBackendError,
  cortexBackend,
  cortexBackendHealth,
  remoteOpcodes,
  remoteValidate,
} from './cortex-backend';
import { listRoots } from './fs-roots';
import { TOKEN_RO, TOKEN_RW, agentPrincipals, bearerOf, principalOf, tokenEquals, type PrincipalReach } from './tokens';
import { canReadRowAs, canReadTableAs, canShareRowAs, canWriteRowAs, canWriteTableAs, rowReachOf, type ShareCaller } from './rbac';
import { candidatePairs, anchoredCandidates, DEFAULT_MAX_DISTANCE, type CandidatePair } from './relations';

const ok = (res: Response, data?: unknown) => res.json({ success: true, data });
const fail = (res: Response, status: number, error: string) =>
  res.status(status).json({ success: false, error });

/**
 * The proxied-cortex error path (P-5). A `CortexBackendError` already carries
 * the status the caller should see and the far side's own words; anything else
 * escaping the client is a bug HERE and must not be dressed up as an upstream
 * problem — it gets a 500 and is logged, because a mislabelled error sends the
 * next operator to the wrong host.
 */
const failBackend = (res: Response, err: unknown) => {
  if (err instanceof CortexBackendError) return fail(res, err.status, err.message);
  console.error('[cortex] unexpected proxy failure', err);
  return fail(res, 500, 'cortex proxy failed');
};

// Token tiers live in server/tokens.ts (shared with the /ingest surface).

type AgentScope = 'ro' | 'rw';

declare global {
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      agentScope?: AgentScope;
      agentName?: string;
      agentReach?: PrincipalReach;
      /** true = the name came from KEAP_AGENT_PRINCIPALS, not the header */
      agentNamed?: boolean;
    }
  }
}

/** Capture principals are ingest-only: they never open /agent/v1. */
const agentDoorPrincipals = () => agentPrincipals().filter((p) => p.scope !== 'capture');

/** The ONLY routes a narrow principal reaches (B3): its granted tables' rows.
 *  Everything else — corpus, graph, table declaration, sharing, referrers —
 *  is 403 here, so a new route is closed to narrow callers by default. */
const NARROW_ROUTES = new Set([
  'GET /agent/v1/whoami',
  'GET /agent/v1/tables',
  'GET /agent/v1/tables/:slug',
  'GET /agent/v1/tables/:slug/rows',
  'GET /agent/v1/tables/:slug/rows/:rowId',
  'GET /agent/v1/tables/:slug/search',
  'POST /agent/v1/tables/:slug/rows',
  'POST /agent/v1/tables/:slug/rows/:rowId/claim',
  'POST /agent/v1/tables/:slug/rows/:rowId/release',
]);

function agentAuth(required: AgentScope) {
  return (req: Request, res: Response, next: NextFunction) => {
    const registry = agentDoorPrincipals();
    if (!TOKEN_RO && !TOKEN_RW && !registry.length) {
      return fail(res, 503, 'agent surface disabled: no agent token configured');
    }
    const token = bearerOf(req.headers.authorization);
    if (!token) return fail(res, 401, 'missing bearer token');

    // The registry first: a match names the agent and the header is ignored.
    const named = principalOf(token, registry);
    let scope: AgentScope | null = named ? (named.scope as AgentScope) : null;
    if (!named) {
      if (TOKEN_RW && tokenEquals(token, TOKEN_RW)) scope = 'rw';
      else if (TOKEN_RO && tokenEquals(token, TOKEN_RO)) scope = 'ro';
    }
    if (!scope) return fail(res, 401, 'invalid token');
    if (required === 'rw' && scope !== 'rw') return fail(res, 403, 'write scope required');
    const reach = named?.reach ?? 'estate';
    if (reach === 'narrow') {
      if (!NARROW_ROUTES.has(`${req.method} ${req.route?.path}`)) return fail(res, 403, 'outside a narrow principal\'s reach');
      // expand follows rowRefs into other tables; refused before any lookup.
      if (String(req.query.expand ?? '').trim()) return fail(res, 403, 'expand crosses tables');
    }

    req.agentScope = scope;
    req.agentReach = reach;
    req.agentNamed = Boolean(named);
    req.agentName = named ? named.name : String(req.headers['x-keap-agent'] ?? 'unknown').slice(0, 64);
    next();
  };
}

const MAX_LIMIT = 50;
const DESCRIPTION_CAP = 240;

function trim(s: string | undefined): string | undefined {
  if (!s) return s;
  return s.length > DESCRIPTION_CAP ? `${s.slice(0, DESCRIPTION_CAP - 1)}…` : s;
}

function nodeSummary(n: FlatNode) {
  return {
    id: n.id,
    name: n.name,
    kind: n.kind,
    path: n.path || undefined,
    description: trim(n.description),
    requiredData: n.requiredData,
  };
}

function parseAgentKinds(raw: unknown): db.EmbeddingKind[] {
  const all: db.EmbeddingKind[] = ['taxonomy', 'capture', 'note', 'object'];
  if (!raw) return all;
  const asked = String(raw)
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const picked = all.filter((k) => asked.includes(k));
  return picked.length ? picked : all;
}

function searchNodes(q: string, domain: string | undefined, limit: number) {
  const hits = db.searchTaxonomyFts(q, limit * 3); // over-fetch, then domain-filter
  const results: ReturnType<typeof nodeSummary>[] = [];
  for (const hit of hits) {
    if (domain && !hit.id.startsWith(domain)) continue;
    const node = getNode(hit.id);
    if (node) results.push(nodeSummary(node));
    if (results.length >= limit) break;
  }
  return results;
}

export function registerAgentRoutes(app: Express) {
  // Liveness alias with corpus stats (container liveness for the nOS probe is
  // /api/health; this one is for agents/dashboards).
  // The handler gained ONE asynchronous input at P-5: the organ probe. The
  // payload is assembled synchronously first and the probe is grafted on after,
  // so a reasoning backend that is down can never be the reason this endpoint
  // fails to answer — health that dies with its subject is a monitor that goes
  // quiet exactly when it is needed. `.catch` is unreachable by construction
  // (probeOrgan swallows everything) and still answers, because "unreachable by
  // construction" is a claim about today's code, not a guarantee.
  // Without a bearer it answers only {status, version} (estate-status reads the
  // version bare); the census, database id and cortex binding need the RO token.
  app.get(
    '/agent/v1/health',
    (req, res, next) => (req.headers.authorization ? next() : ok(res, { status: 'OK', version: BUILD_VERSION })),
    agentAuth('ro'),
    (_req, res) => {
      const stats = db.corpusStats();
      // Derived once and used twice: as the census field below, and as the left
      // side of the port-drift comparison in the `cortex` block.
      const localOntologyVersion = cortexOntologyVersion();
      const payload = {
        status: 'OK',
        // Contract versions this build IMPLEMENTS — not the build version (that
        // is `version` below, a proxy that moves on every patch). selfmodel: 1 =
        // the slug-tree canonical contract as pinned by the nOS golden fixture
        // (429fc44c) and the symmetric gates; the number gained a referent the
        // day the fixture passed the consumer gate, and changes only when the
        // shared surface changes incompatibly.
        // `cortex` is an ADDED key, never a bump of `selfmodel` — that field is
        // asserted toBe(1) at e2e/selfmodel.spec.ts:35 and compared by the nOS
        // cross-repo wet gate, so incrementing it to declare an unrelated contract
        // would break both. `cortex` moves on any incompatible change to the
        // opcode registry, the AST schema or the error codes.
        contracts: { selfmodel: 1, cortex: CORTEX_CONTRACT_VERSION },
        // The version the running code was BUILT from, read out of the image's own
        // package.json — not the tag someone believes they deployed. Those are two
        // different facts, and until this field existed the running system could
        // not tell them apart: an image labelled with one version and built from
        // another is invisible from the inside, which is how a dead pin survives.
        version: BUILD_VERSION,
        surface: TOKEN_RO || TOKEN_RW || agentDoorPrincipals().length ? 'enabled' : 'disabled',
        corpus: { taxonomyNodes: taxonomyNodeCount(), ...stats },
        embeddings: db.embeddingStats(),
        // Durability surface. `database.id` changes if and only if the DB file was
        // recreated, so a monitor that records it turns a silent data-directory
        // replacement into an alert — the 2026-07-22 reset was invisible from
        // outside for two days because every count rebuilt itself and nothing
        // published the one fact that had not.
        // `ontology.curatedRelations` is the layer with no rebuild path other
        // than knowledge/ontology: zero here on a system that had edges means the
        // SoT was never ingested, not that the classifier found nothing.
        database: db.getDbIdentity(),
        // `ontology.version` (cortex D4) is a CONTENT HASH of the live operand
        // vocabulary — the taxonomy tree as `getNode` will actually answer it,
        // plus the seed/confirmed relation verbs. It is what a validated Cortex
        // AST is stamped with, and Wing compares it at dispatch to decide whether
        // a cached AST is still describing the same language. Derived, so unlike a
        // declared version it cannot go stale; the four counts beside it are a
        // census and were never a version.
        ontology: { ...db.ontologyStats(), version: localOntologyVersion },
      };
      // WHERE reasoning is answered from (P-5). `ontology.version` above stays the
      // LOCAL derived hash in both modes — it describes this store's census and
      // moves with the four counts beside it, and repointing it at the organ would
      // make one field describe two different databases depending on a variable.
      // Under organ mode the authoritative binding for a dispatched AST is
      // `cortex.binding`, and a consumer that gates on it should read the organ
      // directly rather than through this proxy.
      cortexBackendHealth(localOntologyVersion)
        .then((cortex) => ok(res, { ...payload, cortex }))
        .catch((err) => {
          console.error('[health] cortex probe failed', err);
          ok(res, { ...payload, cortex: null });
        });
    },
  );

  // The reader nOS verifies a minted leaf with (B3): no corpus, no side effect.
  app.get('/agent/v1/whoami', agentAuth('ro'), (req, res) =>
    ok(res, { name: req.agentName, scope: req.agentScope, reach: req.agentReach, named: req.agentNamed }),
  );

  // Unauthenticated: self-description (mcpo/Open WebUI consume this).
  app.get('/agent/v1/openapi.json', (_req, res) => res.json(OPENAPI_SPEC));

  // Search the taxonomy (FTS5 over name/description/path).
  app.get('/agent/v1/taxonomy/search', agentAuth('ro'), (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return fail(res, 400, 'q required');
    const domain = req.query.domain ? String(req.query.domain) : undefined;
    const limit = Math.min(Number(req.query.limit) || 20, MAX_LIMIT);
    ok(res, { query: q, results: searchNodes(q, domain, limit) });
  });

  // Node detail: ancestors, children, curated notes, resolved content link.
  app.get('/agent/v1/taxonomy/node/:id', agentAuth('ro'), (req, res) => {
    const node = getNode(req.params.id);
    if (!node) return fail(res, 404, 'unknown taxonomy node');
    const children = node.childIds
      .map((id) => getNode(id))
      .filter((n): n is FlatNode => Boolean(n))
      .slice(0, MAX_LIMIT)
      .map((n) => ({ id: n.id, name: n.name, kind: n.kind }));
    const curatedRow = db.getTaxonomyMetadata(node.id);
    const curated = curatedRow && !Array.isArray(curatedRow) ? curatedRow.data : null;
    // Admin-curated content ref overrides the static dataset's requiredData.
    const contentRef = curated?.requiredData ?? node.requiredData;
    ok(res, {
      ...nodeSummary(node),
      description: node.description, // full description on the detail view
      zone: node.zone,
      ext: node.ext ?? false,
      ancestors: getAncestors(node.id),
      children,
      childCount: node.childIds.length,
      curated,
      contentLink: resolveContentRef(contentRef),
    });
  });

  // ── Semantic lens: derived-features pipeline ───────────────────────────────
  // Bulk export of taxonomy embeddings for the host-side keap-features-sync job
  // (it has Ollama + numpy; it projects these onto the exemplar-difference axes,
  // computes centrality + clusters, and POSTs the scalars back). This is the
  // features pipeline's own channel, NOT the 16 KiB-capped agent surface.
  app.get('/agent/v1/features/vectors', agentAuth('ro'), (_req, res) => {
    const vectors = db.readTaxonomyVectors();
    ok(res, { model: db.embeddingStats().model, count: vectors.length, vectors });
  });

  // Upsert the per-node derived features (abstractness/scale/formalness/dynamism/
  // centrality/cluster) computed by keap-features-sync. GraphCanvas renders them.
  app.post('/agent/v1/features', agentAuth('rw'), (req, res) => {
    const body = (req.body ?? {}) as { features?: unknown; model?: unknown };
    const feats = Array.isArray(body.features) ? (body.features as db.NodeFeatureRow[]) : null;
    if (!feats) return fail(res, 400, 'features[] required');
    const model = String(body.model ?? db.embeddingStats().model ?? 'unknown');
    ok(res, { upserted: db.upsertNodeFeatures(feats, model) });
  });

  // Upsert linked-data metadata (Wikidata QID + typing) resolved by the host-side
  // tools/keap-linked-data/resolve-typing.py job. Only high+med confidence lands;
  // GraphCanvas reads node.meta.keapType for the entity-type facet. Derived layer,
  // sibling of /agent/v1/features.
  app.post('/agent/v1/metadata', agentAuth('rw'), (req, res) => {
    const body = (req.body ?? {}) as { metadata?: unknown; model?: unknown; replace?: unknown };
    const rows = Array.isArray(body.metadata) ? (body.metadata as db.NodeMetadataRow[]) : null;
    if (!rows) return fail(res, 400, 'metadata[] required');
    const model = String(body.model ?? 'wikidata');
    ok(res, db.upsertNodeMetadata(rows, model, body.replace === true));
  });

  // Resolve a content ref ("kiwix:wikipedia_en") to a live nOS service URL.
  app.get('/agent/v1/content/resolve', agentAuth('ro'), (req, res) => {
    const ref = String(req.query.ref ?? '');
    const resolved = resolveContentRef(ref);
    if (!resolved) return fail(res, 404, `unresolvable ref: ${ref}`);
    ok(res, resolved);
  });

  // Available content services (what refs can point at).
  app.get('/agent/v1/content/services', agentAuth('ro'), (_req, res) =>
    ok(res, listContentServices()),
  );

  // Hybrid corpus search (S4): RRF fusion of BM25 over the whole corpus
  // ⊕ vectors (when KEAP_OLLAMA_URL is wired) ⊕ one-hop graph expansion.
  // Result items are typed by kind — taxonomy nodes, knowledge objects,
  // captures, curated notes in one ranked list.
  app.get('/agent/v1/search/semantic', agentAuth('ro'), async (req, res) => {
    const q = String(req.query.q ?? '').trim();
    if (!q) return fail(res, 400, 'q required');
    const limit = Math.min(Number(req.query.limit) || 20, MAX_LIMIT);
    const kinds = parseAgentKinds(req.query.kinds);
    const { hits, legs } = await hybridSearch(q, kinds, limit);
    const results = hits
      .map((h) => {
        const base = { kind: h.kind, score: Number(h.score.toFixed(5)), legs: h.legs };
        if (h.kind === 'taxonomy') {
          const n = getNode(h.refId);
          // base last: `kind` must stay the corpus kind ('taxonomy'), the
          // node's own category/subcategory/item level moves to nodeKind.
          return n ? { ...nodeSummary(n), nodeKind: n.kind, ...base } : null;
        }
        if (h.kind === 'object') {
          const o = db.getObject(h.refId);
          return o
            ? { ...base, id: o.id, type: o.type, title: o.title, description: trim(o.description), resource: o.resource }
            : null;
        }
        if (h.kind === 'capture') {
          const c = db.getAllMetadataApi('', true).find((x) => x.id === h.refId);
          return c ? { ...base, id: c.id, title: c.title, description: trim(c.description), url: c.url } : null;
        }
        const row = db.getTaxonomyMetadata(h.refId);
        const note = row && !Array.isArray(row) ? row : null;
        return note ? { ...base, id: note.id, curated: note.data } : null;
      })
      .filter(Boolean);
    ok(res, { query: q, semantic: legs.vector, legs, results });
  });

  // ── Embedding sync surface (consumed by the nOS keap-embed-sync Pulse job) ──
  // The container decides WHAT to embed (canonical text + content_hash diff);
  // the host job decides HOW (loopback Ollama) and pushes vectors back.
  app.get('/agent/v1/embeddings/pending', agentAuth('ro'), (req, res) => {
    if (!db.vectorSearchAvailable()) return fail(res, 503, 'vector layer unavailable');
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    const { pending, total, pruned } = pendingEmbeddings(limit);
    ok(res, { model: EMBED_MODEL, dim: EMBED_DIM, total, pruned, items: pending });
  });

  app.post('/agent/v1/embeddings', agentAuth('rw'), (req, res) => {
    if (!db.vectorSearchAvailable()) return fail(res, 503, 'vector layer unavailable');
    const { model, dim, items } = req.body ?? {};
    if (!model || !Array.isArray(items) || !items.length) {
      return fail(res, 400, 'model + non-empty items required');
    }
    if (Number(dim) !== EMBED_DIM) return fail(res, 400, `dim must be ${EMBED_DIM}`);
    const rows: Array<{ kind: db.EmbeddingKind; refId: string; contentHash: string; vector: number[] }> = [];
    for (const it of items) {
      if (
        !['taxonomy', 'capture', 'note', 'object'].includes(it?.kind) ||
        typeof it?.refId !== 'string' ||
        typeof it?.contentHash !== 'string' ||
        !Array.isArray(it?.vector) ||
        it.vector.length !== EMBED_DIM
      ) {
        return fail(res, 400, `invalid item at index ${rows.length}`);
      }
      rows.push({ kind: it.kind, refId: it.refId, contentHash: it.contentHash, vector: it.vector });
    }
    const upserted = db.upsertEmbeddings(String(model), EMBED_DIM, rows);
    // Topics-mode trigger (§1.3): an object-vector write reshapes the semantic
    // corpus, so debounce a recluster. Trailing 15 s / max-wait 60 s coalesces
    // a bulk embed burst into ~one run per minute (server/topics.ts).
    if (rows.some((r) => r.kind === 'object')) scheduleTopicRecluster();
    ok(res, { upserted, submittedBy: `agent:${req.agentName}` });
  });

  // ── Topics mode (server/topics.ts) — the semantic-cluster control plane ────
  // Status carries the mode summary + last run; rebuild mirrors the admin twin
  // and /agent/v1/fs/sync's default-202 / ?wait=1 semantics (the e2e hook).
  app.get('/agent/v1/topics', agentAuth('ro'), (req, res) => {
    const base = { stats: db.topicStats(), lastRun: db.lastTopicRun() };
    if (req.query.clusters !== '1') return ok(res, base);
    // ?clusters=1 (+?members=1): the DENSITY view — cluster labels, c-TF-IDF
    // terms and member counts (plus sample member titles) — for the host-side
    // K5 star-formation producer (scripts/ontology-extend.mjs): a dense nebula
    // is a taxonomy-node proposal waiting to be written. RO, bounded.
    const wantMembers = req.query.members === '1';
    const byTopic = new Map<string, string[]>();
    if (wantMembers) {
      for (const [objectId, topicId] of db.getTopicAssignments()) {
        const list = byTopic.get(topicId) ?? [];
        if (list.length < 12) list.push(objectId);
        byTopic.set(topicId, list);
      }
    }
    const titles = wantMembers
      ? new Map(db.getObjects('', true).map((o) => [o.id, o.title]))
      : new Map<string, string>();
    const clusters = db.listTopicClusters().map((c) => ({
      id: c.id,
      label: c.label,
      labelAuto: c.labelAuto,
      terms: c.terms,
      memberCount: c.memberCount,
      ...(wantMembers
        ? {
            members: (byTopic.get(c.id) ?? []).map((id) => ({
              id,
              title: titles.get(id) ?? null,
            })),
          }
        : {}),
    }));
    ok(res, { ...base, clusters });
  });

  app.post('/agent/v1/topics/rebuild', agentAuth('rw'), async (req, res) => {
    if (!db.vectorSearchAvailable()) return fail(res, 503, 'vector layer unavailable');
    const reset = Boolean(req.body?.reset);
    if (req.query.wait === '1') {
      // The 202 branch below catches; this await must too, or a failed run
      // hangs the waiting caller as an unhandledRejection.
      try {
        return ok(res, await clusterTopics({ reset }));
      } catch (err) {
        return fail(res, 500, err instanceof Error ? err.message : 'clustering failed');
      }
    }
    void clusterTopics({ reset }).catch((err) => console.warn('[topics] rebuild failed:', err));
    res.status(202).json({ success: true, data: { scheduled: true } });
  });

  // ── Typed cross-type relations (Track R3 stage 1) ──────────────────────────
  // The host-side Sonnet classifier drives these: GET pre-recalled candidate
  // pairs + the controlled vocabulary → type them → POST the typed batch, which
  // lands as PROPOSED relations with provenance (moderation is stage 2). KEAP
  // never calls an LLM; it only surfaces geometry + accepts typed results.
  const isRelKind = (k: unknown): k is db.RelationKind => k === 'node' || k === 'object';
  // A relation verb must match the seed vocabulary shape (see RELATION_TYPE_SEED):
  // a lowercase kebab slug, starts with a letter, ≤64 chars. Gates palette growth
  // from raw agent strings.
  const RELATION_TYPE_RE = /^[a-z][a-z0-9-]{0,63}$/;
  // Verbs owned by deterministic producers — never offered to the classifier.
  const MECHANICAL_VERBS = new Set(['requires']);

  /** Per-endpoint text budget handed to the classifier. Bounded so a full 50-pair
   *  batch stays a sane payload (50 × 2 × 1k ≈ 100 KB) while still carrying enough
   *  of the document to type an edge. */
  const ENDPOINT_TEXT_CAP = 1000;

  /** Resolve a relation endpoint to its label + text, or null if it doesn't
   *  exist (a node was retired / an object deleted since the vector was written). */
  function relationEndpoint(kind: db.RelationKind, id: string): { label: string; text: string } | null {
    if (kind === 'node') {
      const n = getNode(id);
      if (!n) return null;
      return { label: n.name, text: `${n.name}. ${n.description ?? ''}`.trim() };
    }
    const o = db.getObject(id);
    if (!o) return null;
    // description AND body, not `description ?? body`: fs-synced cards carry the
    // folder path as their description, which is non-empty — so the old coalesce
    // silently starved the classifier of the whole document (it saw
    // "postgresql.md. nOS/infra", 22 chars, for a 687-char card). The embedding
    // that recalled the pair is built from the body (objects.ts objectText), so
    // typing it from anything less is asking the classifier to justify a match it
    // cannot see.
    const text = [`${o.title}.`, o.description ?? '', o.body ?? '']
      .map((s) => s.trim())
      .filter(Boolean)
      .join('\n')
      .slice(0, ENDPOINT_TEXT_CAP);
    return { label: o.title, text };
  }

  // Candidate pairs for the classifier. Anchored mode (anchorKind+anchorId) or a
  // corpus sweep (neither). Both endpoints must resolve, else the pair is
  // dropped — the storage layer is visibility-agnostic; the graph (stage 2)
  // enforces per-viewer both-endpoint visibility at ship time.
  app.get('/agent/v1/relations/candidates', agentAuth('ro'), (req, res) => {
    if (!db.vectorSearchAvailable()) return fail(res, 503, 'vector layer unavailable');
    const limit = Math.min(Number(req.query.limit) || 20, MAX_LIMIT);
    const maxDistance = Number(req.query.maxDistance) || DEFAULT_MAX_DISTANCE;
    const anchorId = req.query.anchorId ? String(req.query.anchorId) : null;
    const anchorKind = req.query.anchorKind ? String(req.query.anchorKind) : null;
    // Incremental watermark (corpus sweep only): only pairs whose endpoints
    // changed after `sinceTs` are re-considered. A caller that passes the prior
    // sweep's timestamp gets bounded compute AND stops re-emitting pairs the
    // classifier already saw-and-declined (their vectors are unchanged) — the
    // whole point of nearCrossKindPairs' sinceTs, which was previously unreachable
    // from this surface. Ignored in anchored mode (already ANN-bounded).
    const sinceRaw = req.query.sinceTs;
    const sinceTs =
      sinceRaw != null && Number.isFinite(Number(sinceRaw)) ? Number(sinceRaw) : undefined;

    let raw: CandidatePair[];
    if (anchorId || anchorKind) {
      if (!isRelKind(anchorKind)) return fail(res, 400, "anchorKind must be 'node' or 'object'");
      if (!anchorId) return fail(res, 400, 'anchorId required with anchorKind');
      if (!relationEndpoint(anchorKind, anchorId)) return fail(res, 404, 'unknown anchor');
      raw = anchoredCandidates(anchorKind, anchorId, { maxDistance, limit });
    } else {
      raw = candidatePairs({ maxDistance, limit, sinceTs });
    }

    const pairs: Array<Record<string, unknown>> = [];
    for (const p of raw) {
      const from = relationEndpoint(p.fromKind, p.fromRef);
      const to = relationEndpoint(p.toKind, p.toRef);
      if (!from || !to) continue; // both endpoints must resolve
      pairs.push({
        from_ref: p.fromRef,
        from_kind: p.fromKind,
        to_ref: p.toRef,
        to_kind: p.toKind,
        fromLabel: from.label,
        toLabel: to.label,
        // NOT trim(): that applies DESCRIPTION_CAP (240), the cap for the *browse*
        // surfaces where a description is a preview line. This text is the
        // classifier's only evidence for typing an edge, and relationEndpoint has
        // already bounded it at ENDPOINT_TEXT_CAP — trimming here just silently
        // undid that larger budget.
        fromText: from.text,
        toText: to.text,
        similarity: p.similarity,
      });
    }
    // Controlled vocabulary offered to the classifier: the active registry
    // (seed + admin-confirmed), MINUS mechanical-only verbs. 'requires' is
    // written exclusively by the Requires:-line producer with confidence 1 —
    // offering it to the LLM would let a plausible-sounding guess upsert over
    // mechanical provenance via the (from,to,type) ON CONFLICT. The verb still
    // lists, renders and moderates everywhere else; it is only never SUGGESTED.
    const vocab = db
      .listRelationTypes()
      .filter(
        (t) =>
          (t.status === 'seed' || t.status === 'confirmed') &&
          !MECHANICAL_VERBS.has(t.type) &&
          // R4 stage 1: candidate pairs are ENTITY pairs, so only entity verbs
          // are offered — a meta verb (relating statements, not items) can
          // never be applied to one correctly.
          t.scope === 'entity',
      )
      .map((t) => ({ type: t.type, label: t.label, description: t.description ?? undefined }));
    ok(res, { model: db.embeddingStats().model, pairs, vocab });
  });

  // Read stored relations (the moderation + agent reader). Filter by status
  // and/or source; newest first. Bounded — this is a host-side moderation feed,
  // not an AgentKit tool response, but still capped to stay sane.
  app.get('/agent/v1/relations', agentAuth('ro'), (req, res) => {
    const status = req.query.status ? String(req.query.status) : undefined;
    const source = req.query.source ? String(req.query.source) : undefined;
    // Refuse unknown filters instead of WHERE status='all' → [] — an empty
    // list must always mean "no relations", never "you typoed the filter".
    // (The admin route treats status=all as no-filter; here omit the param.)
    if (status && !['proposed', 'confirmed', 'rejected'].includes(status)) {
      return fail(res, 400, `unknown status '${status}' — use proposed|confirmed|rejected, or omit for all`);
    }
    if (source && !['toe', 'derived', 'manual'].includes(source)) {
      return fail(res, 400, `unknown source '${source}' — use toe|derived|manual, or omit for all`);
    }
    const limit = Math.min(Number(req.query.limit) || 200, 200);
    const rows = db
      .listRelations({
        status: status as db.RelationStatus | undefined,
        source: source as db.RelationSource | undefined,
      })
      .slice(0, limit);
    ok(res, { relations: rows, types: db.listRelationTypes() });
  });

  // Write a Sonnet-typed batch. Each edge lands source='derived',
  // status='proposed' with provenance (model, confidence, justification,
  // created_at). An unknown type grows the vocabulary as a PROPOSED
  // relation_type (moderated growth) and the edge stores against it, still
  // proposed. Idempotent on (from_ref,to_ref,type). Validate-all-then-write, so
  // a single bad item writes nothing.
  app.post('/agent/v1/relations', agentAuth('rw'), (req, res) => {
    const body = (req.body ?? {}) as { model?: unknown; relations?: unknown };
    const items = Array.isArray(body.relations) ? body.relations : null;
    if (!items || !items.length) return fail(res, 400, 'non-empty relations[] required');
    const model =
      String(body.model ?? req.headers['x-keap-model'] ?? process.env.KEAP_RELATION_MODEL ?? 'unknown').slice(0, 120);
    const agentLabel = `agent:${req.agentName}`;

    interface Valid {
      fromRef: string;
      fromKind: db.RelationKind;
      toRef: string;
      toKind: db.RelationKind;
      type: string;
      confidence: number;
      justification: string;
      unknownType: boolean;
    }
    const valid: Valid[] = [];
    for (let i = 0; i < items.length; i++) {
      const it = (items[i] ?? {}) as Record<string, unknown>;
      const fromKind = it.from_kind;
      const toKind = it.to_kind;
      if (!isRelKind(fromKind) || !isRelKind(toKind)) return fail(res, 400, `invalid from_kind/to_kind at index ${i}`);
      // Cross-type store only: this pipeline derives node↔object edges. Same-kind
      // edges (node↔node / object↔object) belong to ToE (mirrored server-side) or
      // to object-ref links — never to the derived cross-type store. Reject them
      // so candidate recall's cross-kind guard can't be bypassed by a raw POST.
      if (fromKind === toKind) return fail(res, 400, `from_kind and to_kind must differ (cross-type only) at index ${i}`);
      const fromRef = typeof it.from_ref === 'string' ? it.from_ref : '';
      const toRef = typeof it.to_ref === 'string' ? it.to_ref : '';
      if (!relationEndpoint(fromKind, fromRef)) return fail(res, 400, `from endpoint does not resolve at index ${i}`);
      if (!relationEndpoint(toKind, toRef)) return fail(res, 400, `to endpoint does not resolve at index ${i}`);
      const type = typeof it.type === 'string' ? it.type.trim() : '';
      if (!type) return fail(res, 400, `type required at index ${i}`);
      // Vocab hygiene: a raw agent string may GROW the live palette (an unknown
      // type lands as a proposed relation_type below), so it must match the seed
      // verb convention — a lowercase kebab slug, ≤64 chars. Without this an RW
      // agent could plant an arbitrarily long / punctuation-laden verb string
      // that surfaces the moment an admin confirms the edge.
      if (!RELATION_TYPE_RE.test(type)) {
        return fail(res, 400, `type must be a lowercase kebab slug (≤64 chars) at index ${i}`);
      }
      const confidence = Number(it.confidence);
      if (!Number.isFinite(confidence) || confidence < 0 || confidence > 1) {
        return fail(res, 400, `confidence must be a number in [0,1] at index ${i}`);
      }
      const justification = typeof it.justification === 'string' ? it.justification.trim() : '';
      if (!justification) return fail(res, 400, `justification required at index ${i}`);
      valid.push({
        fromRef,
        fromKind,
        toRef,
        toKind,
        type,
        confidence,
        justification,
        unknownType: !db.getRelationType(type),
      });
    }

    const proposedTypes = new Set<string>();
    for (const v of valid) {
      if (v.unknownType && db.insertProposedRelationType(v.type, agentLabel)) proposedTypes.add(v.type);
      db.insertDerivedRelation({
        fromRef: v.fromRef,
        fromKind: v.fromKind,
        toRef: v.toRef,
        toKind: v.toKind,
        type: v.type,
        confidence: v.confidence,
        justification: v.justification,
        model,
      });
    }
    ok(res, { upserted: valid.length, proposedTypes: [...proposedTypes], submittedBy: agentLabel });
  });

  // The LLM-consumable typed graph (Track R3 stage 2, roadmap S2⁷). The whole
  // corpus at system scope — the agent bearer is system-level, so the visible
  // set IS the corpus (mirrors /agent/v1/objects' seeAll). Nodes carry taxonomy
  // (bare id) + objects (object:<id>); edges are the CONFIRMED relations with
  // full provenance. Endpoints that no longer resolve (retired node / deleted
  // object) are dropped via relationEndpoint — the same both-endpoints-resolve
  // guard the candidates endpoint uses, so no edge dangles. A STABLE, documented
  // shape: this is the substrate an LLM reasons over.
  app.get('/agent/v1/graph', agentAuth('ro'), (_req, res) => {
    const nodes: Array<{ id: string; kind: db.RelationKind; name: string; description?: string }> = [];
    for (const n of allNodes()) {
      nodes.push({ id: n.id, kind: 'node', name: n.name, description: trim(n.description) });
    }
    for (const o of db.getObjects('', true)) {
      nodes.push({
        id: `object:${o.id}`,
        kind: 'object',
        name: o.title,
        description: trim(o.description ?? o.body ?? undefined),
      });
    }
    // The edge vocabulary — active verbs only (seed|confirmed), same filter the
    // classifier vocab uses. Proposed/rejected verbs are not part of the substrate.
    const types = db
      .listRelationTypes()
      .filter((t) => t.status === 'seed' || t.status === 'confirmed');
    const activeTypes = new Set(types.map((t) => t.type));
    const edges = db
      .listRelations({ status: 'confirmed' })
      .filter(
        (r) => relationEndpoint(r.fromKind, r.fromRef) && relationEndpoint(r.toKind, r.toRef),
      )
      // Vocab gate: never emit an edge whose verb is absent from the declared
      // `types` vocabulary — the substrate stays internally consistent.
      .filter((r) => activeTypes.has(r.type))
      .map((r) => ({
        from: r.fromKind === 'object' ? `object:${r.fromRef}` : r.fromRef,
        to: r.toKind === 'object' ? `object:${r.toRef}` : r.toRef,
        fromKind: r.fromKind,
        toKind: r.toKind,
        type: r.type,
        confidence: r.confidence,
        justification: r.justification,
        source: r.source,
        model: r.model,
      }));
    ok(res, {
      nodes,
      edges,
      types,
      meta: { vectors: db.vectorSearchAvailable(), embeddings: db.embeddingStats() },
    });
  });

  // ── DataTables (server/tables.ts) — the agent-bearer config-table surface ──
  // The nOS face seeder + BFF drive these: host callers hold a bearer token,
  // not an Authentik identity, so the SSO-gated /api/tables 401s them. Two
  // shape rules the seeder relies on and this surface (not /api/tables) honors:
  //   1. the caller-chosen SLUG doubles as the table id (deterministic →
  //      probe-then-create is idempotent; a re-seed finds the existing table);
  //   2. rows are FLAT value objects both ways (POST body IS the values; GET
  //      returns bare values), because the seeder keys idempotency off a
  //      top-level `slug` column. /api/tables wraps rows as {id, values} — this
  //      surface unwraps. Owner is a fixed system id; visibility governs reads.
  // Slug charset per the nOS face contract (dots/underscores, up to 128 chars).
  // ── Track D — the LLM context injector (ontology-anchoring.md §4, v1/tier S)
  // One deterministic, budget-bounded assembly over the SAME retrieval path the
  // recall gate measures — gate green ⇒ injector trustworthy. Rules-first:
  // confirmed typed edges touching the focus ship before prose; evidence fills
  // the remaining budget. Every item is citable or absent (stable ids: node id,
  // obj:<id>, capture:<id>, relation id) — no anonymous snippets. Proposed
  // edges are EXCLUDED unless includeProposed: the injector must never launder
  // a classifier guess into "the corpus says". R4 condition chains join the
  // `rules` block when the meta layer lands; depth='full' is reserved for it.
  app.post('/agent/v1/context', agentAuth('ro'), async (req, res) => {
    const q = String(req.body?.query ?? '').trim();
    if (!q) return fail(res, 400, 'query required');
    const depth = req.body?.depth === 'facts' ? 'facts' : 'rules';
    const budgetTokens = Math.min(Math.max(Number(req.body?.budget_tokens) || 4000, 500), 16000);
    const includeProposed = req.body?.includeProposed === true;
    const est = (s: string | null | undefined) => Math.ceil((s?.length ?? 0) / 4);

    const { hits } = await hybridSearch(q, ['taxonomy', 'object', 'capture', 'note'], 24);
    const focus: Array<Record<string, unknown>> = [];
    const evidenceHits: typeof hits = [];
    for (const h of hits) {
      if (h.kind === 'taxonomy') {
        const n = getNode(h.refId);
        if (n) focus.push({ id: n.id, name: n.name, path: n.path || undefined, score: Number(h.score.toFixed(5)) });
      } else {
        evidenceHits.push(h);
      }
    }

    let spent = focus.reduce((a, f) => a + est(`${f.id} ${f.name} ${f.path ?? ''}`), 0);
    const verbs = new Map(db.listRelationTypes().map((t) => [t.type, t.label]));
    const rules: Array<Record<string, unknown>> = [];
    let droppedRules = 0;
    if (depth !== 'facts') {
      const refs = new Set<string>([
        ...focus.map((f) => String(f.id)),
        ...evidenceHits.map((h) => h.refId),
      ]);
      const touching = db
        .listRelations(includeProposed ? undefined : { status: 'confirmed' })
        .filter(
          (r) =>
            (r.status === 'confirmed' || (includeProposed && r.status === 'proposed')) &&
            (refs.has(r.fromRef) || refs.has(r.toRef)),
        );
      for (const r of touching) {
        const line = {
          id: r.id,
          from: r.fromKind === 'object' ? `obj:${r.fromRef}` : r.fromRef,
          verb: verbs.get(r.type) ?? r.type,
          type: r.type,
          to: r.toKind === 'object' ? `obj:${r.toRef}` : r.toRef,
          confidence: r.confidence,
          status: r.status,
          provenance: { source: r.source, model: r.model ?? undefined },
        };
        const cost = est(JSON.stringify(line));
        if (spent + cost > budgetTokens) {
          droppedRules += 1;
          continue;
        }
        spent += cost;
        rules.push(line);
      }
    }

    const evidence: Array<Record<string, unknown>> = [];
    let droppedEvidence = 0;
    for (const h of evidenceHits) {
      let item: Record<string, unknown> | null = null;
      if (h.kind === 'object') {
        const o = db.getObject(h.refId);
        if (o) {
          item = {
            id: `obj:${o.id}`,
            kind: 'object',
            title: o.title,
            excerpt: (o.description ?? o.body ?? '').slice(0, 600) || undefined,
            score: Number(h.score.toFixed(5)),
            provenance: { resource: o.resource ?? undefined, visibility: o.visibility },
          };
        }
      } else if (h.kind === 'capture') {
        const c = db.getMetadataApi(h.refId);
        if (c) {
          item = {
            id: `capture:${c.id}`,
            kind: 'capture',
            title: c.title,
            excerpt: (c.description ?? '').slice(0, 600) || undefined,
            score: Number(h.score.toFixed(5)),
            provenance: { url: c.url ?? undefined, source: c.source ?? undefined },
          };
        }
      }
      if (!item) continue;
      const cost = est(JSON.stringify(item));
      if (spent + cost > budgetTokens) {
        droppedEvidence += 1;
        continue;
      }
      spent += cost;
      evidence.push(item);
    }

    ok(res, {
      query: q,
      depth,
      focus,
      rules,
      evidence,
      budget: {
        requested: budgetTokens,
        spent,
        dropped: { rules: droppedRules, evidence: droppedEvidence },
      },
    });
  });

  // The leading [a-z0-9] forbids a '.'/'-' start, so the slug can never BE '..'
  // or '/', and the explicit '..' guard below blocks a dot-run anywhere — so a
  // slug used as a table id can never traverse the RustFS key path.
  const TABLE_SLUG = /^[a-z0-9][a-z0-9._-]{0,127}$/;
  const AGENT_TABLE_OWNER = 'nos-agent';
  const validSlug = (s: string) => TABLE_SLUG.test(s) && !s.includes('..');

  // B3 narrow reach = the share model, grants only (no tier ladder). The table
  // is masked 'private' because a ShareCaller with no groups ranks guest, and
  // the ladder would open every 'shared' table; grants and row ownership still
  // apply. id is the principal, which never equals a bare user_id owner.
  const narrowOf = (req: Request): ShareCaller | null =>
    req.agentReach === 'narrow'
      ? { principal: `agent:${req.agentName}` as Principal, id: `agent:${req.agentName}`, isAdmin: false, groups: [] }
      : null;
  const masked = (t: TableInfo) => ({ ...t, visibility: 'private' });
  const narrowReads = (t: TableInfo, c: ShareCaller) =>
    canReadTableAs(masked(t), c) || hasRowGrantFor(t.id, [c.principal]);
  /** getTable; absent (404) to a narrow caller without a grant. */
  const tableFor = (req: Request, res: Response): TableInfo | null => {
    const t = getTable(req.params.slug);
    const c = narrowOf(req);
    if (!t || (c && !narrowReads(t, c))) {
      fail(res, 404, 'unknown table');
      return null;
    }
    return t;
  };
  /** A narrow row write, mirroring the human door: an unreadable row is
   *  absent, a readable one needs a write grant, sharing changes are
   *  owner-class, a new row needs table write. A named id the caller may not
   *  create answers like an unreadable one (404), so status is no existence
   *  oracle. null = allowed. */
  const narrowWriteRefusal = async (
    req: Request,
    t: TableInfo,
    rowId: string | undefined,
    opts: { patch?: boolean; mayCreate?: boolean } = {},
  ): Promise<[number, string] | null> => {
    const c = narrowOf(req);
    if (!c) return null;
    try {
      const existing = rowId ? await storeFor(t.driver).getRow(t.id, rowId) : undefined;
      if (existing) {
        if (!canReadRowAs(masked(t), existing.sharing, c)) return [404, 'unknown row'];
        if (!canWriteRowAs(t, existing.sharing, c)) return [403, 'no write access to this row'];
        if (opts.patch && !canShareRowAs(t, existing.sharing, c)) return [403, 'only the row or table owner may change row sharing'];
        return null;
      }
    } catch (e) {
      return [400, e instanceof Error ? e.message : 'invalid row'];
    }
    if (canWriteTableAs(t, c)) return null;
    return opts.mayCreate === false || rowId ? [404, 'unknown row'] : [403, 'no write access to this table'];
  };

  // List every table for the agent surface (nOS face Tables sidebar enumeration).
  // Agent-bearer, RO scope: KEAP trusts the agent token; per-user RBAC is the
  // face's job. Admin actor = all tables regardless of owner/visibility.
  // A narrow principal sees only the tables a grant (table or row) names.
  app.get('/agent/v1/tables', agentAuth('ro'), (req, res) => {
    const all = listTables({ id: AGENT_TABLE_OWNER, isAdmin: true, groups: [] });
    const c = narrowOf(req);
    ok(res, c ? all.filter((t) => narrowReads(t, c)) : all);
  });

  app.get('/agent/v1/tables/:slug', agentAuth('ro'), (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    // The view block lives in the card frontmatter (like graph), not in
    // data_tables — so it has to be lifted here or the face BFF cannot see it
    // and the declaration reaches nothing. Absent → key omitted, and every
    // existing consumer is byte-identical.
    const card = db.getObject(`table-${t.id}`);
    const view = card?.frontmatter?.view;
    ok(res, view ? { ...t, view } : t);
  });

  app.post('/agent/v1/tables', agentAuth('rw'), async (req, res) => {
    const b = (req.body ?? {}) as Record<string, unknown>;
    const slug = String(b.slug ?? '');
    if (!validSlug(slug)) return fail(res, 400, 'slug must match ^[a-z0-9][a-z0-9._-]{0,127}$ (no "..")');
    // Idempotent create: the slug IS the id, so a re-seed does not collide on
    // the primary key. It RECONCILES rather than early-returning — a plain
    // "already exists, 200" is what made a converged install unreachable by any
    // change to a table definition: the nOS seeder gates its create on a 404,
    // so a column added (or given an L1 concept) in state/keap-tables/*.yml
    // landed in git, went green offline, and never touched the database.
    // Reconcile is additive-and-relabel only; see tables.ts updateTableSchema.
    const existing = getTable(slug);
    if (existing) {
      // `history` is top-level on this door (like graph/view) and lands in the
      // schema; absent → updateTableSchema keeps the prior block.
      const cols = tableSchemaSchema.safeParse({ columns: b.columns, history: b.history });
      if (!cols.success) return fail(res, 400, cols.error.issues[0]?.message ?? 'invalid columns');
      // A re-declared view block rides the reconcile too, validated against the
      // columns being reconciled TO — not the ones on disk, which are about to
      // change. Absent → the card keeps its prior block (syncCard's fallback).
      let view: ViewMeta | undefined;
      if (b.view !== undefined) {
        const parsedView = viewMetaSchema.safeParse(b.view);
        if (!parsedView.success) {
          return fail(res, 400, parsedView.error.issues[0]?.message ?? 'invalid view');
        }
        const viewErrors = validateViewMeta(parsedView.data, cols.data.columns);
        if (viewErrors.length) return fail(res, 400, viewErrors[0]);
        view = parsedView.data;
      }
      try {
        // Sharing rides the reconcile like view does: the definition file is
        // the source of truth for a code-declared table's ACL.
        if (b.sharedWith !== undefined) {
          const sw = sharedWithSchema.safeParse(b.sharedWith);
          if (!sw.success) return fail(res, 400, sw.error.issues[0]?.message ?? 'invalid sharedWith');
          updateTableSharing(existing.id, sw.data);
          existing.sharedWith = sw.data;
        }
        // Anchors ride the reconcile too — and REPLACE (the old union-merge
        // could never drop a removed anchor, so a corrected def left stale
        // [[refs]] on the card forever). Absent → the card keeps its own.
        let anchors: string[] | undefined;
        if (b.anchors !== undefined) {
          const a = b.anchors;
          if (!Array.isArray(a) || a.length > 8 || a.some((x) => typeof x !== 'string')) {
            return fail(res, 400, 'anchors must be up to 8 node-id strings');
          }
          anchors = a as string[];
        }
        // The graph block rides the reconcile like view does — without this it
        // was write-once: create forwarded it, reconcile dropped it, so a
        // `graph:` added to the def of an already-converged table (the path
        // every real table takes) validated in git and reached no database.
        let graph: GraphMeta | undefined;
        if (b.graph !== undefined) {
          const g = graphMetaSchema.safeParse(b.graph);
          if (!g.success) return fail(res, 400, g.error.issues[0]?.message ?? 'invalid graph');
          // The cap guards turning projection ON. A table already projecting
          // rows that grew past it must still reconcile, or every converge 409s.
          const stored = db.getObject(`table-${existing.id}`)?.frontmatter?.graph as GraphMeta | undefined;
          if (stored?.mode !== 'rows') assertRowProjectionAllowed(existing.rowCount, g.data);
          graph = g.data;
        }
        return ok(res, { ...existing, ...updateTableSchema(existing, cols.data, view, anchors, graph) });
      } catch (e) {
        return fail(res, 409, e instanceof Error ? e.message : 'schema reconcile failed');
      }
    }
    // Map the seeder's shape (slug + columns) onto CreateTableRequest (schema
    // wraps columns); id is injected AFTER validation since the schema brands
    // it uuid-only and the slug is deliberately human-readable.
    const parsed = createTableRequestSchema.safeParse({
      title: b.title,
      description: b.description,
      driver: b.driver,
      schema: { columns: b.columns, history: b.history },
      anchors: b.anchors,
      visibility: b.visibility,
      // S2⁶ graph-render metadata — forwarded so the nOS face seeder can declare
      // a table's card look / row projection. Validated by the schema (absent →
      // card-only). Without this line the block is silently dropped.
      graph: b.graph,
      // Render metadata (style / facets / highlights / offer). Same line, same
      // reason as `graph` directly above, and it was MISSING until 2026-08-28:
      // `syncCard` has accepted a view block since the day it was added and
      // `createTable` forwards it, so the only gap was this mapping — a `view:`
      // in state/keap-tables/*.table.yml validated in git, went green in every
      // offline gate, and reached no converged install. Zod strips what it does
      // not know, so it failed as SILENCE rather than as an error.
      view: b.view,
      // dtt-share-model: the §14.3 code-declared access compiles down to this
      // ACL — same forward-it-or-it-silently-drops law as graph/view above.
      sharedWith: b.sharedWith,
    });
    if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid table');
    try {
      const t = await storeFor(parsed.data.driver).createTable(AGENT_TABLE_OWNER, { ...parsed.data, id: slug });
      ok(res, t);
    } catch (e) {
      // Only a concurrent create reaches this (an existing slug reconciles above).
      if (e instanceof TableExistsError) return fail(res, 409, e.message);
      fail(res, 400, e instanceof Error ? e.message : 'create failed');
    }
  });

  // Sharing-only reconcile: sets sharedWith and NOTHING else. The nOS seeder
  // never re-POSTs a create_only table, so without this its ACL froze at the
  // first converge. `changed` is order-blind so a re-run can report honestly.
  app.post('/agent/v1/tables/:slug/sharing', agentAuth('rw'), (req, res) => {
    const t = getTable(req.params.slug);
    if (!t) return fail(res, 404, 'unknown table');
    // Only the tables the seeder owns: a person's table changes sharing on the
    // human door, as its owner (operator 2026-10-11).
    if (t.ownerId !== AGENT_TABLE_OWNER) return fail(res, 403, 'not an agent-owned table');
    const sw = sharedWithSchema.safeParse((req.body ?? {}).sharedWith);
    if (!sw.success) return fail(res, 400, sw.error.issues[0]?.message ?? 'invalid sharedWith');
    const canon = (xs: typeof sw.data) =>
      JSON.stringify([...xs].sort((a, b) => a.principal.localeCompare(b.principal)));
    const changed = canon(sw.data) !== canon(t.sharedWith ?? []);
    if (changed) updateTableSharingBy(t.id, sw.data, `agent:${req.agentName}`);
    ok(res, { changed, sharedWith: changed ? sw.data : t.sharedWith, ...sharingChangeOf(t.id) });
  });

  app.get('/agent/v1/tables/:slug/rows', agentAuth('ro'), async (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    try {
      // `expand` is honoured here now. It was hard-coded to [] while the
      // contract advertised it (listRowsQuerySchema, max 4), so a caller asking
      // for ?expand=customer got the raw id back and no error — inert at BOTH
      // ends. Capped at the contract's 4 so a URL cannot fan out the query.
      const expand = String(req.query.expand ?? '')
        .split(',')
        .map((x) => x.trim())
        .filter(Boolean)
        .slice(0, 4);
      // Same query names as the human door. limit defaults to 500 (not the
      // contract's 50): bare callers (the seeder, the face BFF) read one page.
      let filter: unknown = [];
      try {
        filter = req.query.filter ? JSON.parse(String(req.query.filter)) : [];
      } catch {
        return fail(res, 400, 'filter must be JSON');
      }
      const q = listRowsQuerySchema.safeParse({
        filter,
        sort: req.query.sort_column
          ? { column: String(req.query.sort_column), dir: req.query.sort_dir === 'desc' ? 'desc' : 'asc' }
          : undefined,
        order: req.query.order ? String(req.query.order) : undefined,
        cursor: req.query.cursor ? String(req.query.cursor) : undefined,
        limit: req.query.limit ? Number(req.query.limit) : 500,
        expand,
      });
      if (!q.success) return fail(res, 400, q.error.issues[0]?.message ?? 'invalid query');
      const c = narrowOf(req);
      // The store lists only rows the caller may read: a page or cursor over
      // hidden rows names their ids and counts filter matches.
      const page = await storeFor(t.driver).listRows(t.id, q.data, c ? rowReachOf(masked(t), c) : undefined);
      const rows = c ? page.rows.filter((r) => canReadRowAs(masked(t), r.sharing, c)) : page.rows;
      const { nextCursor } = page;
      // FLAT values — the seeder reads a top-level `slug` off each row — plus the
      // row's own id.
      //
      // MEASURED 2026-08-11, immediately after shipping /referrers below. That
      // route is keyed by rowId and this listing was the only way an agent could
      // meet a row, so between them an agent could enumerate rows forever and
      // never learn an id to ask about. The exception was a row carrying a
      // `slug`, which doubles as its id (see the POST handler) — so the feature
      // worked for seeded rows and was invisible for every other one.
      //
      // That is the same shape as the note under /referrers: a capability
      // present in the store and reachable from nowhere. Shipping the route
      // without this line moved the wall by one hop instead of removing it.
      //
      // `__id` follows the convention rowRef already set with `<col>__display`,
      // and it is spread LAST on purpose: a column literally named `__id` must
      // not shadow the row's real identity.
      ok(res, {
        rows: rows.map((r) => ({ ...r.values, __id: r.id, ...(r.sharing ? { __sharing: r.sharing } : {}) })),
        nextCursor: nextCursor ?? null, // always present: null on the last page
      });
    } catch (e) {
      fail(res, 400, e instanceof Error ? e.message : 'query failed');
    }
  });

  // "Which rows point AT this one" — the question the whole mirror exists for.
  //
  // `referencesTo()` shipped with migration 007 and was reachable from NOWHERE:
  // not this API, not the human one. It backed `onDelete: 'restrict'` internally
  // and nothing else, so the back-reference panel and the graph's row→row edge
  // enumeration — the two features the mirror's own docstring names — had no
  // way to ask. Measured 2026-08-11 by curling for it and getting a 401 from the
  // forward-auth catch-all, which is what an absent route looks like here.
  app.get('/agent/v1/tables/:slug/rows/:rowId/referrers', agentAuth('ro'), (req, res) => {
    const t = getTable(req.params.slug);
    if (!t) return fail(res, 404, 'unknown table');
    // NOT gated on the row existing. "Nothing points at me" and "I am not
    // there" are different answers, and a 404 here would conflate them for a
    // caller checking whether a delete is safe.
    const referrers = referencesTo(t.id, req.params.rowId);
    ok(res, { table: t.id, row: req.params.rowId, count: referrers.length, referrers });
  });

  app.post('/agent/v1/tables/:slug/rows', agentAuth('rw'), async (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    const values = (req.body ?? {}) as Record<string, unknown>;
    // Identity is the caller's `__id` (the key this door RETURNS) when present,
    // else the row's own `slug`. Without it a slug-less table was write-once:
    // the GET handed back an __id the POST threw away, re-INSERTING on edit.
    // `__id` names the row; it is peeled off, never stored as a column.
    const { __id: bodyId, __mode, __if_match, ...rawData } = values;
    // Conditional write (mode update / ifMatch), peeled like __id. Malformed = 400, never a blind upsert.
    const cond = rowWriteConditionSchema.safeParse({ mode: __mode, ifMatch: __if_match });
    if (!cond.success) return fail(res, 400, cond.error.issues[0]?.message ?? 'invalid write condition');
    // Same peel law for the sharing meta keys (phase 1: this door STORES and
    // STAMPS but does not refuse — see visibility.ts phase note).
    const { values: data, patch, error: shareErr } = extractRowSharing(rawData);
    if (shareErr) return fail(res, 400, shareErr);
    const rowSlug = typeof data.slug === 'string' && validSlug(data.slug) ? data.slug : undefined;
    const rowId = typeof bodyId === 'string' && bodyId ? bodyId : rowSlug;
    const refused = await narrowWriteRefusal(req, t, rowId, {
      patch: Boolean(patch),
      mayCreate: !(cond.data.mode === 'update' || cond.data.ifMatch),
    });
    if (refused) return fail(res, ...refused);
    try {
      const c = narrowOf(req);
      const reads = c
        ? (tid: string, sh: RowSharing | undefined) => {
            const rt = getTable(tid);
            return !!rt && canReadRowAs(masked(rt), sh, c);
          }
        : undefined;
      const row = await storeFor(t.driver).upsertRow(t.id, rowId, data, `agent:${req.agentName}`, {
        stamp: `agent:${req.agentName}` as Principal,
        patch,
        reads,
      }, cond.data);
      // `__id` for the same reason as the listing above: without it, an agent
      // that has just CREATED a row still cannot ask what points at it.
      ok(res, { ...row.values, __id: row.id, ...(row.projectionCapped ? { __projectionCapped: true } : {}) });
    } catch (e) {
      if (e instanceof RowNotFoundError) return fail(res, 404, e.message);
      if (e instanceof RowMismatchError) return fail(res, 409, e.message);
      fail(res, 400, e instanceof Error ? e.message : 'row upsert failed');
    }
  });

  // One row by its __id — the tail of search -> get -> patch. By primary key:
  // the old 500-row scan 404'd every row past the newest page.
  app.get('/agent/v1/tables/:slug/rows/:rowId', agentAuth('ro'), async (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    try {
      const row = await storeFor(t.driver).getRow(t.id, req.params.rowId);
      if (!row) return fail(res, 404, 'unknown row');
      const c = narrowOf(req);
      if (c && !canReadRowAs(masked(t), row.sharing, c)) return fail(res, 404, 'unknown row');
      ok(res, { ...row.values, __id: row.id, ...(row.sharing ? { __sharing: row.sharing } : {}) });
    } catch (e) {
      fail(res, 400, e instanceof Error ? e.message : 'query failed');
    }
  });

  // Find rows by MEANING. A resolver, not a discovery list: it answers "which
  // rows mean this" and MUST be able to answer NONE. The floor is a real cosine
  // distance (DEFAULT_MAX_DISTANCE, shared with relations), never hybridSearch's
  // RRF score — that is rank-based (~0.016 for everything), so a threshold on it
  // fires always or never (cortex-resolve.ts refuses it on the same grounds).
  // Rows enter the corpus as kind 'object' via syncRows only when the table
  // PROJECTS them (graph.mode='rows'); an un-projected table has no row-objects,
  // so empty-because-unprojected is reported apart from empty-because-no-match.
  app.get('/agent/v1/tables/:slug/search', agentAuth('ro'), async (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    const q = String(req.query.q ?? '').trim();
    if (!q) return fail(res, 400, 'q required');
    const limit = Math.min(Number(req.query.limit) || 20, MAX_LIMIT);
    const card = db.getObject(`table-${t.id}`);
    const graph = card?.frontmatter?.graph as { mode?: string } | undefined;
    if (graph?.mode !== 'rows') {
      return ok(res, { query: q, projected: false, threshold: DEFAULT_MAX_DISTANCE, results: [] });
    }
    const vec = await embedText(q);
    if (!vec) return fail(res, 503, 'vector layer unavailable: no live embedder');
    const prefix = `table-${t.id}:row-`;
    const results = db
      .vectorNeighborsOf(JSON.stringify(vec), 'related', ['object'], limit * 4, undefined, EMBED_MODEL)
      .filter((n) => n.refId.startsWith(prefix) && n.distance <= DEFAULT_MAX_DISTANCE)
      .map((n) => {
        const o = db.getObject(n.refId);
        const rowId = o?.frontmatter?.row;
        // A neighbour whose object was retracted between the ANN read and here
        // is dropped, not returned as a row the caller cannot then fetch.
        if (!o || typeof rowId !== 'string') return null;
        return { __id: rowId, title: o.title, score: Number((1 - n.distance).toFixed(4)) };
      })
      .filter((r): r is NonNullable<typeof r> => r !== null);
    // A row-only grantee gets only the rows it may read; a table grant reads all.
    // Filter, then cut: a hidden near-match must not take a slot (a count oracle).
    // ponytail: the limit*4 window is corpus-wide, so many hidden near-matches
    // can still starve the page; widen k for a row-only caller if that bites.
    const c = narrowOf(req);
    if (c && !canReadTableAs(masked(t), c)) {
      const readable = [];
      for (const r of results) {
        if (readable.length === limit) break;
        const row = await storeFor(t.driver).getRow(t.id, r.__id);
        if (row && canReadRowAs(masked(t), row.sharing, c)) readable.push(r);
      }
      return ok(res, { query: q, projected: true, threshold: DEFAULT_MAX_DISTANCE, results: readable });
    }
    ok(res, { query: q, projected: true, threshold: DEFAULT_MAX_DISTANCE, results: results.slice(0, limit) });
  });

  // Cooperative row lease: claim before editing so two agents do not both write
  // one row. A second claim on a HELD row is refused (409) so the loser backs
  // off. Advisory — gates the claim, not the write; TTL-stealable so a crashed
  // holder self-heals (KEAP_ROW_CLAIM_TTL_SEC, default 900).
  app.post('/agent/v1/tables/:slug/rows/:rowId/claim', agentAuth('rw'), async (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    const refused = await narrowWriteRefusal(req, t, req.params.rowId);
    if (refused) return fail(res, ...refused);
    const holder = `agent:${req.agentName}`;
    const ttlMs = Number(process.env.KEAP_ROW_CLAIM_TTL_SEC || 900) * 1000;
    try {
      const c = claimRow(t.id, req.params.rowId, holder, Date.now(), ttlMs);
      if (!c.ok) {
        return fail(res, 409, `row held by ${c.holder} until ${new Date(c.expiresAt).toISOString()}`);
      }
      ok(res, { table: t.id, row: req.params.rowId, holder, expiresAt: c.expiresAt });
    } catch (e) {
      // async handler: Express 4 never sees a rejection, so answer it here.
      fail(res, 500, e instanceof Error ? e.message : 'claim failed');
    }
  });

  app.post('/agent/v1/tables/:slug/rows/:rowId/release', agentAuth('rw'), async (req, res) => {
    const t = tableFor(req, res);
    if (!t) return;
    const refused = await narrowWriteRefusal(req, t, req.params.rowId);
    if (refused) return fail(res, ...refused);
    try {
      const released = releaseRow(t.id, req.params.rowId, `agent:${req.agentName}`);
      ok(res, { table: t.id, row: req.params.rowId, released });
    } catch (e) {
      fail(res, 500, e instanceof Error ? e.message : 'release failed');
    }
  });

  // ── Filesystem sync (server/fs-sync.ts) — the doctrine-tree mirror ─────────
  // A host job that just wrote into tenants/<t>/users/<uid>/ kicks this so the
  // files appear as objects immediately (boot + interval cover the rest).
  // Status carries the additive roots + mappings blocks (mapped folders).
  app.get('/agent/v1/fs/status', agentAuth('ro'), (_req, res) => ok(res, fsSyncStatus()));

  app.post('/agent/v1/fs/sync', agentAuth('rw'), (req, res) => {
    // Targeted pass: {"mapping":"m-…"} syncs ONE mapped folder (the host-job
    // twin of the admin panel's Sync now).
    const mappingId = req.body?.mapping;
    if (typeof mappingId === 'string' && mappingId) {
      const m = db.getFsMapping(mappingId);
      if (!m) return fail(res, 404, 'unknown mapping');
      if (!m.enabled) return fail(res, 409, 'mapping disabled');
      return ok(res, syncMapping(m));
    }
    // Full pass: users tree (if configured) + every enabled mapping. 503 only
    // when NOTHING at all is configured — mappings sync without the users tree.
    if (!USER_FILES_DIR && listRoots().length === 0) {
      return fail(res, 503, 'fs sync disabled: neither KEAP_USER_FILES_DIR nor KEAP_FS_ROOTS configured');
    }
    const r = syncAllFs();
    if (!r) return fail(res, 409, 'sync in progress');
    // Users-result fields spread at the TOP level so any host job reading
    // scanned/upserted keeps working; mappings is the additive block.
    ok(res, {
      ...(r.users ?? {}),
      mappings: r.mappings.map((x) => ({
        id: x.id,
        scanned: x.scanned,
        upserted: x.upserted,
        removed: x.removed,
        unchanged: x.unchanged,
        capped: x.capped,
        pruneRefused: x.pruneRefused,
      })),
    });
  });

  // ── Knowledge lint (server/lint.ts) — the cortex's periodic health check ───
  // GET returns the standing findings (cheap, no recompute); POST /run
  // executes all checks and reconciles the findings lifecycle. The nOS
  // keap-lint Pulse job POSTs nightly and notifies only on NEW findings.
  app.get('/agent/v1/lint', agentAuth('ro'), (req, res) => {
    const report = lastLintReport();
    const limit = Math.min(Number(req.query.limit) || 100, 500);
    let findings = report.findings;
    // Intake filters for the librarian judge: ?check=overlap-review&unjudged=1
    const check = req.query.check ? String(req.query.check) : null;
    if (check) findings = findings.filter((f) => f.checkId === check);
    if (req.query.unjudged === '1') findings = findings.filter((f) => !f.data?.verdict);
    ok(res, { ...report, findings: findings.slice(0, limit) });
  });

  // Layer-2 judgment: the librarian (or an admin) rules on a finding.
  // fine -> resolves; duplicate -> medium; contradiction -> high (see db).
  app.post('/agent/v1/lint/verdict', agentAuth('rw'), (req, res) => {
    const { findingId, verdict, note } = req.body ?? {};
    if (typeof findingId !== 'string' || !['fine', 'duplicate', 'contradiction'].includes(verdict)) {
      return fail(res, 400, 'findingId + verdict (fine|duplicate|contradiction) required');
    }
    const row = db.applyLintVerdict(findingId, verdict, note ? String(note).slice(0, 500) : undefined, `agent:${req.agentName}`);
    if (!row) return fail(res, 404, 'unknown finding');
    ok(res, row);
  });

  app.post('/agent/v1/lint/run', agentAuth('rw'), (req, res) => {
    const report = runLint();
    const limit = Math.min(Number(req.body?.limit) || 100, 500);
    ok(res, {
      ...report,
      findings: report.findings.slice(0, limit),
      submittedBy: `agent:${req.agentName}`,
    });
  });

  // ── Knowledge objects — OKF index cards (ROADMAP S1) ───────────────────────
  // Agents read the shared card corpus and PRESERVE durable findings as new
  // cards (Karpathy's "query writes valuable answers back as new pages").
  app.get('/agent/v1/objects', agentAuth('ro'), (req, res) => {
    const type = req.query.type ? String(req.query.type) : undefined;
    const q = req.query.q ? String(req.query.q).toLowerCase() : undefined;
    const limit = Math.min(Number(req.query.limit) || 20, MAX_LIMIT);
    // MAX_LIMIT caps a page at 50, so without an offset a corpus larger than that
    // is simply unreachable through this surface — an agent that needs to walk
    // every card (the R3 anchored sweep) could see the first 50 and no more.
    // `total` is the unpaged count, so a caller pages until offset >= total.
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    let items = db.getObjects('', true, type);
    if (q) {
      items = items.filter(
        (o) =>
          o.title.toLowerCase().includes(q) ||
          o.description?.toLowerCase().includes(q) ||
          o.body?.toLowerCase().includes(q),
      );
    }
    ok(res, {
      total: items.length,
      results: items.slice(offset, offset + limit).map((o) => ({
        id: o.id,
        type: o.type,
        title: o.title,
        description: trim(o.description),
        resource: o.resource,
        tags: o.tags,
        userId: o.userId,
      })),
    });
  });

  app.get('/agent/v1/objects/:id', agentAuth('ro'), (req, res) => {
    const o = db.getObject(req.params.id);
    if (!o) return fail(res, 404, 'unknown object');
    ok(res, {
      ...o,
      // Body dominates the 16 KiB tool budget; cap it and say so.
      body: o.body && o.body.length > 8000 ? `${o.body.slice(0, 8000)}\n…[truncated]` : o.body,
      contentLink: o.resource ? resolveContentRef(o.resource) : null,
    });
  });

  app.post('/agent/v1/objects', agentAuth('rw'), (req, res) => {
    const b = req.body ?? {};
    if (!b.type || !b.title) return fail(res, 400, 'type and title required');
    const id = String(b.id ?? crypto.randomUUID());
    if (isReservedObjectId(id)) return fail(res, 400, 'table- ids are reserved for tables');
    const existing = db.getObject(id);
    // UPDATE = merge, CREATE = the request. saveObject replaces every column,
    // so a field this handler leaves undefined is a field it just DELETED —
    // an agent touching a title used to flip the card private, null its
    // frontmatter (fs provenance, table view blocks) and drop curated links
    // for every other viewer. Absent field → keep; empty string → clear.
    const body = b.body !== undefined ? (b.body ? String(b.body) : undefined) : existing?.body;
    const resource =
      b.resource !== undefined ? (b.resource ? String(b.resource) : undefined) : existing?.resource;
    db.saveObject(existing?.userId ?? `agent:${req.agentName}`, {
      id,
      type: String(b.type),
      title: String(b.title),
      description:
        b.description !== undefined
          ? b.description
            ? String(b.description)
            : undefined
          : existing?.description,
      resource,
      tags: Array.isArray(b.tags) ? b.tags.map(String) : existing?.tags,
      frontmatter:
        b.frontmatter && typeof b.frontmatter === 'object' ? b.frontmatter : existing?.frontmatter,
      body,
      // Recompute refs only when the text they come from changed; otherwise a
      // touch-up would replace curated links (fs-sync merges some in) with [].
      links:
        b.body !== undefined || b.resource !== undefined
          ? extractRefs(body, resource)
          : (existing?.links ?? extractRefs(body, resource)),
      visibility:
        b.visibility === 'shared'
          ? 'shared'
          : b.visibility === 'private'
            ? 'private'
            : (existing?.visibility ?? 'private'),
    });
    markCorpusDirty();
    ok(res, { id, submittedBy: `agent:${req.agentName}` });
  });

  // Read the review queue (the librarian's promotion intake). unpromoted=1
  // filters to datapoints no proposal/approval has touched yet.
  // `offset` exists so a machine reader can enumerate the WHOLE queue. Without
  // it the route is capped at MAX_LIMIT rows and a client comparing two stores
  // can only ever see one page of each — which reads as "these corpora hold
  // different captures" when they hold the same ones in a different write
  // order. The ordering that makes paging sound is in db.getAllMetadataApi
  // (`updated_at DESC, id`); an offset over a non-total order skips and repeats
  // rows instead.
  app.get('/agent/v1/captures', agentAuth('ro'), (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 20, MAX_LIMIT);
    const offset = Math.max(Number(req.query.offset) || 0, 0);
    const source = req.query.source ? String(req.query.source) : undefined;
    let items = db.getAllMetadataApi('', true);
    if (source) items = items.filter((c) => c.source === source);
    if (req.query.unpromoted === '1') {
      // openPromotions, NEVER the LIMIT-200 listPromotions: this exclusion set
      // must see every open row (db.ts openPromotions doc — the blind-guard
      // window migration 003 cleaned up after). Same fix as the describe/brief
      // pending endpoints; this call site was the one left behind.
      const proposedCaptures = new Set(db.openPromotions().map((p) => p.captureId));
      items = items.filter((c) => !c.metadata?.promotedTo && !proposedCaptures.has(c.id));
    }
    ok(res, {
      total: items.length,
      offset,
      items: items.slice(offset, offset + limit).map((c) => ({
        id: c.id,
        title: c.title,
        description: trim(c.description),
        url: c.url,
        source: c.source,
        modality: c.modality,
        attribution: c.userId,
        metadata: c.metadata,
      })),
    });
  });

  // Taxonomy extension proposal (Track T): grow the tree under votable/free
  // parents. Description is MANDATORY (DescGraph doctrine) — a 400 explains
  // why. Free-zone parents auto-approve (light governance); votable-core
  // parents queue for the moderator; anchor-core parents refuse.
  app.post('/agent/v1/taxonomy/propose', agentAuth('rw'), (req, res) => {
    const { parentId, name, description, rationale } = req.body ?? {};
    try {
      const result = proposeNode({ parentId, name, description }, rationale, `agent:${req.agentName}`);
      ok(res, { ...result, submittedBy: `agent:${req.agentName}` });
    } catch (err) {
      return fail(res, 400, (err as Error).message);
    }
  });

  // ── K1 taxonomy-describe surface (Track K) ────────────────────────────────
  // Same trust split as embeddings: the container decides WHAT needs a
  // description (server-assembled context per node — the skill stays dumb);
  // the host-side LLM ceremony decides the WORDS and proposes them back.
  app.get('/agent/v1/taxonomy/describe/pending', agentAuth('ro'), (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 40, 100);
    const openDesc = new Set(
      db.openPromotions().filter((p) => p.kind === 'desc').map((p) => p.object?.nodeId),
    );
    const nodes = allNodes();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    // Pending = no curated override AND seed description missing/too thin to
    // carry retrieval. Refresh of curated text happens via re-proposal, not here.
    const pending = nodes.filter(
      (n) => !n.descCurated && (n.description ?? '').trim().length < 20 && !openDesc.has(n.id),
    );
    ok(res, {
      total: pending.length,
      items: pending.slice(0, limit).map((n) => ({
        id: n.id,
        name: n.name,
        path: n.path,
        zone: n.zone,
        currentDescription: n.description ?? null,
        childNames: n.childIds.slice(0, 12).map((cid) => byId.get(cid)?.name).filter(Boolean),
        siblingNames: n.parentId
          ? (byId.get(n.parentId)?.childIds ?? [])
              .filter((sid) => sid !== n.id)
              .slice(0, 12)
              .map((sid) => byId.get(sid)?.name)
              .filter(Boolean)
          : [],
      })),
    });
  });

  app.post('/agent/v1/taxonomy/describe', agentAuth('rw'), (req, res) => {
    const { items } = req.body ?? {};
    if (!Array.isArray(items) || !items.length || items.length > 50) {
      return fail(res, 400, 'items required (1-50 per batch)');
    }
    const proposed: string[] = [];
    const errors: Array<{ nodeId: string; error: string }> = [];
    for (const it of items) {
      try {
        proposeDescription(
          { nodeId: it?.nodeId, descriptionEn: it?.descriptionEn, descriptionCs: it?.descriptionCs },
          it?.rationale,
          `agent:${req.agentName}`,
        );
        proposed.push(it.nodeId);
      } catch (err) {
        errors.push({ nodeId: String(it?.nodeId), error: (err as Error).message });
      }
    }
    ok(res, { proposed: proposed.length, errors, submittedBy: `agent:${req.agentName}` });
  });

  // ── Curator surface (docs/plans/keap-curator-agent.md) ────────────────────
  // The reconciler sweeps the votable zone (level >= minLevel) staleness-first,
  // lints each node, and — in P0 — proposes desc rewrites through the describe
  // seam above. These endpoints are the traversal cursor + work-log: frontier
  // hands out the next batch (never-visited, then oldest, cooldown-skipped);
  // run/start + run/finish bracket a sweep; visit checkpoints each node so a
  // kill/OOM resumes from the max cursor. No taxonomy writes here — propose-only.
  const contentHashOf = (name: string, description: string | null | undefined) =>
    crypto.createHash('sha1').update(`${name}\u0000${description ?? ''}`).digest('hex').slice(0, 16);

  // The anchor core (level 0-2) is the curator's FIXED reference frame — the
  // top ontology every votable-zone judgment must stay consistent with (plan
  // §7). The profile is a static file so it can't bake the live tree; the agent
  // fetches this once at run start. Read-only; the curator never edits the
  // anchor core in P0 (anchor-edit proposals are P3, off by default).
  app.get('/agent/v1/curator/anchor', agentAuth('ro'), (_req, res) => {
    const anchor = allNodes()
      .filter((n) => nodeLevel(n.id) <= 2)
      .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
      .map((n) => ({ id: n.id, name: n.name, level: nodeLevel(n.id), description: trim(n.description) }));
    ok(res, { total: anchor.length, items: anchor });
  });

  app.get('/agent/v1/curator/frontier', agentAuth('ro'), (req, res) => {
    const minLevel = req.query.minLevel !== undefined ? Number(req.query.minLevel) : 3;
    const maxLevel = req.query.maxLevel !== undefined ? Number(req.query.maxLevel) : 9;
    const limit = Math.min(Number(req.query.limit) || 15, MAX_LIMIT);
    const cooldownDays = req.query.cooldownDays !== undefined ? Number(req.query.cooldownDays) : 14;
    const cooldownS = Math.max(0, cooldownDays) * 86400;
    const now = Math.floor(Date.now() / 1000);

    const nodes = allNodes();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const visits = db.curatorVisitMap();

    // Relation degree per node (typed vs all) — the relation-desert signal.
    const typedDeg = new Map<string, number>();
    const allDeg = new Map<string, number>();
    for (const r of db.listConceptRelations(false)) {
      const typed = r.type !== 'related-concept';
      for (const id of [r.from, r.to]) {
        allDeg.set(id, (allDeg.get(id) ?? 0) + 1);
        if (typed) typedDeg.set(id, (typedDeg.get(id) ?? 0) + 1);
      }
    }

    const eligible = nodes.filter((n) => {
      const lvl = nodeLevel(n.id);
      if (lvl < minLevel || lvl > maxLevel) return false;
      const v = visits.get(n.id);
      if (!v) return true; // never visited — always eligible
      // Skip only if seen recently AND unchanged since (convergence).
      const fresh = now - v.visitedAt < cooldownS;
      const unchanged = v.contentHash === contentHashOf(n.name, n.description);
      return !(fresh && unchanged);
    });

    // Staleness order: never-visited first, then oldest visited_at ascending.
    eligible.sort((a, b) => (visits.get(a.id)?.visitedAt ?? 0) - (visits.get(b.id)?.visitedAt ?? 0));

    const items = eligible.slice(0, limit).map((n) => ({
      id: n.id,
      name: n.name,
      path: n.path,
      level: nodeLevel(n.id),
      zone: n.zone,
      description: n.description ?? null,
      descriptionCs: n.descriptionCs ?? null,
      descLen: (n.description ?? '').trim().length,
      contentHash: contentHashOf(n.name, n.description),
      lastVisitedAt: visits.get(n.id)?.visitedAt ?? null,
      typedRelations: typedDeg.get(n.id) ?? 0,
      allRelations: allDeg.get(n.id) ?? 0,
      childNames: n.childIds.slice(0, 12).map((cid) => byId.get(cid)?.name).filter(Boolean),
      siblingNames: n.parentId
        ? (byId.get(n.parentId)?.childIds ?? [])
            .filter((sid) => sid !== n.id)
            .slice(0, 12)
            .map((sid) => byId.get(sid)?.name)
            .filter(Boolean)
        : [],
    }));
    // Deterministic cursor advance: when the sweeping agent passes its runId
    // (RW token), the hand-out itself checkpoints the served nodes as
    // action='served' — so the cursor advances even if the LLM later forgets
    // the per-node /visit call. /visit then UPSERTs findings/action onto these
    // rows; run/finish owns the authoritative proposal tally. The RO pre-flight
    // peek (no runId) stays a pure read.
    const fRunId = String(req.query.runId ?? '').trim();
    if (fRunId && req.agentScope === 'rw') {
      db.startCuratorRun(fRunId, null, null);
      for (const it of items) {
        db.recordCuratorVisit({ nodeId: it.id, runId: fRunId, contentHash: it.contentHash, action: 'served' });
      }
    }
    ok(res, { total: eligible.length, minLevel, maxLevel, cooldownDays, served: fRunId ? items.length : 0, items });
  });

  app.post('/agent/v1/curator/run/start', agentAuth('rw'), (req, res) => {
    const runId = String(req.body?.runId ?? '').trim();
    if (!runId) return fail(res, 400, 'runId required');
    db.startCuratorRun(
      runId,
      req.body?.params ? JSON.stringify(req.body.params) : null,
      req.body?.budgetTokens != null ? Number(req.body.budgetTokens) : null,
    );
    ok(res, { runId, status: 'running' });
  });

  app.post('/agent/v1/curator/run/finish', agentAuth('rw'), (req, res) => {
    const runId = String(req.body?.runId ?? '').trim();
    if (!runId) return fail(res, 400, 'runId required');
    db.finishCuratorRun(runId, {
      tokensSpent: req.body?.tokensSpent != null ? Number(req.body.tokensSpent) : undefined,
      nodesVisited: req.body?.nodesVisited != null ? Number(req.body.nodesVisited) : undefined,
      proposalsMade: req.body?.proposalsMade != null ? Number(req.body.proposalsMade) : undefined,
      proposalsApproved: req.body?.proposalsApproved != null ? Number(req.body.proposalsApproved) : undefined,
      status: req.body?.status ? String(req.body.status) : undefined,
    });
    ok(res, { runId, status: req.body?.status ?? 'done' });
  });

  app.post('/agent/v1/curator/visit', agentAuth('rw'), (req, res) => {
    const runId = String(req.body?.runId ?? '').trim();
    const nodeId = String(req.body?.nodeId ?? '').trim();
    if (!runId || !nodeId) return fail(res, 400, 'runId and nodeId required');
    if (!getNode(nodeId)) return fail(res, 404, 'unknown taxonomy node');
    db.recordCuratorVisit({
      nodeId,
      runId,
      pass: req.body?.pass != null ? Number(req.body.pass) : 0,
      contentHash: req.body?.contentHash ? String(req.body.contentHash) : null,
      findingsCount: req.body?.findingsCount != null ? Number(req.body.findingsCount) : 0,
      proposalsCount: req.body?.proposalsCount != null ? Number(req.body.proposalsCount) : 0,
      action: req.body?.action ? String(req.body.action).slice(0, 64) : null,
    });
    ok(res, { nodeId, runId, recorded: true });
  });

  // ── taxonomy-brief surface (Track K) — the node's ARTICLE where the K1
  // description is its abstract. Root-first: intake orders by level so the
  // anchor core gets its briefs before the depths. Briefs land in the
  // curated note layer on approval (embeddings kind 'note' pick them up).
  app.get('/agent/v1/taxonomy/brief/pending', agentAuth('ro'), (req, res) => {
    const limit = Math.min(Number(req.query.limit) || 10, 20);
    const maxLevel = req.query.maxLevel !== undefined ? Number(req.query.maxLevel) : Infinity;
    const openBrief = new Set(
      db.openPromotions().filter((p) => p.kind === 'brief').map((p) => p.object?.nodeId),
    );
    const curated = db.getTaxonomyMetadata();
    const briefed = new Set(
      (Array.isArray(curated) ? curated : []).filter((c) => c.data?.brief).map((c) => c.id),
    );
    const nodes = allNodes();
    const byId = new Map(nodes.map((n) => [n.id, n]));
    const level = (id: string) => getAncestors(id).length;
    const pending = nodes
      .filter((n) => !briefed.has(n.id) && !openBrief.has(n.id) && level(n.id) <= maxLevel)
      .sort((a, b) => level(a.id) - level(b.id) || a.id.localeCompare(b.id));
    ok(res, {
      total: pending.length,
      items: pending.slice(0, limit).map((n) => ({
        id: n.id,
        name: n.name,
        path: n.path,
        zone: n.zone,
        level: level(n.id),
        description: n.description ?? null,
        childNames: n.childIds.slice(0, 15).map((cid) => byId.get(cid)?.name).filter(Boolean),
        siblingNames: n.parentId
          ? (byId.get(n.parentId)?.childIds ?? [])
              .filter((sid) => sid !== n.id)
              .slice(0, 15)
              .map((sid) => byId.get(sid)?.name)
              .filter(Boolean)
          : [],
      })),
    });
  });

  app.post('/agent/v1/taxonomy/brief', agentAuth('rw'), (req, res) => {
    const { items } = req.body ?? {};
    if (!Array.isArray(items) || !items.length || items.length > 20) {
      return fail(res, 400, 'items required (1-20 per batch)');
    }
    const proposed: string[] = [];
    const errors: Array<{ nodeId: string; error: string }> = [];
    for (const it of items) {
      try {
        proposeBrief(
          { nodeId: it?.nodeId, briefEn: it?.briefEn, briefCs: it?.briefCs },
          it?.rationale,
          `agent:${req.agentName}`,
        );
        proposed.push(it.nodeId);
      } catch (err) {
        errors.push({ nodeId: String(it?.nodeId), error: (err as Error).message });
      }
    }
    ok(res, { proposed: proposed.length, errors, submittedBy: `agent:${req.agentName}` });
  });

  // Promotion proposals — the librarian PROPOSES, the moderator DECIDES.
  // No agent path can approve; the curated corpus stays human-gated
  // (or quorum-gated in the future democratic/MMO policy).
  app.get('/agent/v1/promotions', agentAuth('ro'), (req, res) => {
    const status = req.query.status ? String(req.query.status) : undefined;
    // ?limit up to 5000: the drain loop's reader must see the WHOLE queue —
    // the default 100 silently hid the tail once open briefs passed it (same
    // bug class the human /api/promotions cap fix recorded).
    const limit = Math.min(Number(req.query.limit) || 100, 5000);
    ok(res, { policy: moderationPolicy(), items: db.listPromotions(status, limit) });
  });

  app.post('/agent/v1/promotions', agentAuth('rw'), (req, res) => {
    const { captureId, object, rationale } = req.body ?? {};
    if (typeof captureId !== 'string' || !object) {
      return fail(res, 400, 'captureId + object draft required');
    }
    try {
      const { id } = propose(captureId, object, rationale, `agent:${req.agentName}`);
      ok(res, { id, status: 'proposed', submittedBy: `agent:${req.agentName}` });
    } catch (err) {
      return fail(res, 400, (err as Error).message);
    }
  });

  // Agents PRESERVE knowledge: submit a capture into the Admin review queue.
  // Same shape as the companion userscript's POST /api/metadata; attributed
  // to the calling agent (user_id = "agent:<name>").
  app.post('/agent/v1/captures', agentAuth('rw'), (req, res) => {
    // Unified intake: accept the flat legacy shape OR a full envelope; both
    // normalize through the same path as /ingest/v1 and the web surface.
    let envelope;
    try {
      envelope = parseEnvelope({
        source: { kind: 'agent', name: req.agentName },
        text: req.body?.description,
        ...req.body,
      });
    } catch (err) {
      return fail(res, 400, (err as Error).message);
    }
    envelope.source = { kind: 'agent', name: req.agentName ?? 'unknown' };
    try {
      const { id } = normalizeAndSaveCapture(envelope, `agent:${req.agentName}`);
      markCorpusDirty();
      ok(res, { id, submittedBy: `agent:${req.agentName}` });
    } catch (err) {
      fail(res, 403, (err as Error).message);
    }
  });

  // ── Cortex: typecheck a pipeline program ──────────────────────────────────
  // docs/specs/cortex-validate.md. Tokenize → parse → typecheck against the live
  // ontology → AST or typed errors.
  //
  // agentAuth('ro'), NOT 'rw': the endpoint has ZERO side effects — no row, no
  // proposal, no embedding, no cache warm — and requiring a write token to
  // typecheck would force the executor to hold write credentials for a read
  // operation, which is exactly backwards.
  //
  // This route reads NOTHING from `req.agentName`. That header is self-asserted
  // and unbound to the token (server/agent.ts:73); it may be logged, it may not
  // be believed, and no scope, filter or limit here keys on it.
  //
  // P-5: under `CORTEX_BACKEND_URL` this is PROXIED to the nOS cortex organ and
  // the local typechecker never runs. The envelope is still validated HERE —
  // a malformed request is KEAP's 400 to give, and forwarding garbage to the
  // organ to be told the same thing costs a round trip and blames the wrong
  // process in the organ's logs. See server/cortex-backend.ts for why an
  // unreachable organ is a 502 and not a fallback to the local implementation.
  app.post('/agent/v1/validate', agentAuth('ro'), (req, res) => {
    const parsed = cortexValidateRequestSchema.safeParse(req.body);
    // Phase 1. A malformed REQUEST is a transport error; a malformed PROGRAM is
    // data (§3.1), and comes back as a 200 report with typed entries — the
    // precedent is POST /agent/v1/taxonomy/describe, which returns its per-item
    // errors[] inside an ok().
    if (!parsed.success) return fail(res, 400, parsed.error.issues[0]?.message ?? 'invalid request');
    if (cortexBackend() === 'local') {
      return ok(res, validateCortex(parsed.data.source, parsed.data.ttlSeconds));
    }
    remoteValidate(parsed.data.source, parsed.data.ttlSeconds)
      .then((report) => ok(res, report))
      .catch((err) => failBackend(res, err));
  });

  // The published opcode registry (D3). Wing fetches this at boot and in CI and
  // compares it against its handler map: handlers ⊉ opcodes → Wing refuses to
  // start (it would accept ASTs it cannot dispatch); handlers ⊃ opcodes → a
  // logged warning only, because those handlers are merely unreachable.
  // Ordering rule for adding a capability: Wing ships the handler FIRST, KEAP
  // enables the opcode SECOND.
  //
  // P-5: proxied under organ mode for the same reason the registry exists at
  // all — a consumer must gate against the registry that will actually
  // typecheck its programs, not against a second copy that merely lives closer.
  app.get('/agent/v1/validate/opcodes', agentAuth('ro'), (_req, res) => {
    if (cortexBackend() === 'local') {
      return ok(res, {
        contract: CORTEX_CONTRACT_VERSION,
        registryHash: cortexRegistryHash(),
        opcodes: listOpcodes(),
      });
    }
    remoteOpcodes()
      .then((listing) => ok(res, listing))
      .catch((err) => failBackend(res, err));
  });
}

// Hand-maintained minimal OpenAPI 3.1 description of the surface above.
const OPENAPI_SPEC = {
  openapi: '3.1.0',
  info: {
    title: 'KEAP agent API',
    version: '1',
    description:
      'Knowledge Explorer and Preserver — agent-facing knowledge surface. Bearer auth (read or read/write service token). Responses use a {success, data|error} envelope and are budgeted to fit AgentKit’s 16 KiB tool-response cap.',
  },
  paths: {
    '/agent/v1/whoami': {
      get: {
        summary: 'Who this bearer is: {name, scope, reach, named}',
        description: 'named=true when the name comes from the KEAP_AGENT_PRINCIPALS registry; false = a shared token and a self-asserted X-Keap-Agent.',
      },
    },
    '/agent/v1/health': {
      get: {
        summary: 'Liveness; corpus stats, database id and cortex binding with the RO bearer',
        description: 'Without a bearer: {status, version} only. With one: the full body (RO scope).',
      },
    },
    '/agent/v1/taxonomy/search': {
      get: {
        summary: 'Full-text search over the knowledge taxonomy',
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'domain', in: 'query', schema: { type: 'string' }, description: 'Restrict to a category id prefix, e.g. "01"' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 50, default: 20 } },
        ],
      },
    },
    '/agent/v1/taxonomy/node/{id}': {
      get: {
        summary: 'Node detail: ancestors, children, curated notes, resolved content link',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/agent/v1/content/resolve': {
      get: {
        summary: 'Resolve a content ref (e.g. kiwix:wikipedia_en) to a live nOS service URL',
        parameters: [{ name: 'ref', in: 'query', required: true, schema: { type: 'string' } }],
      },
    },
    '/agent/v1/content/services': { get: { summary: 'List linkable nOS content services' } },
    '/agent/v1/search/semantic': {
      get: {
        summary:
          'Hybrid corpus search: RRF fusion of BM25 (whole corpus) + vectors (when live embed is wired) + one-hop graph expansion. Items are typed by kind (taxonomy/object/capture/note) with score and contributing legs.',
        parameters: [
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'kinds', in: 'query', schema: { type: 'string' }, description: 'Comma list of kinds to include (default all): taxonomy,capture,note,object' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 50, default: 20 } },
        ],
      },
    },
    '/agent/v1/captures': {
      get: {
        summary: 'Read the review queue (promotion intake); ?unpromoted=1 filters untouched datapoints',
        parameters: [
          { name: 'unpromoted', in: 'query', schema: { type: 'string', enum: ['1'] } },
          { name: 'source', in: 'query', schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 50, default: 20 } },
        ],
      },
      post: {
        summary: 'Preserve knowledge: submit a capture into the Admin review queue (write scope)',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['title'],
                properties: {
                  id: { type: 'string' },
                  title: { type: 'string' },
                  description: { type: 'string' },
                  url: { type: 'string' },
                  domain: { type: 'string' },
                  metadata: { type: 'object' },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/promotions': {
      get: { summary: 'List promotion proposals + moderation policy' },
      post: {
        summary: 'Propose promoting a capture into a knowledge object (write scope). The MODERATOR decides — agents can never approve.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['captureId', 'object'],
                properties: {
                  captureId: { type: 'string' },
                  object: {
                    type: 'object',
                    required: ['type', 'title'],
                    properties: {
                      type: { type: 'string' },
                      title: { type: 'string' },
                      description: { type: 'string' },
                      body: { type: 'string', description: '[[node-id]] refs anchor the object' },
                      resource: { type: 'string' },
                      tags: { type: 'array', items: { type: 'string' } },
                    },
                  },
                  rationale: { type: 'string', maxLength: 1000 },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/relations/candidates': {
      get: {
        summary:
          'Track R3: cross-kind candidate pairs from the vector index for the host-side classifier, plus the controlled relation vocabulary. Anchored mode (anchorKind+anchorId) or a corpus sweep (neither). Already-stored pairs are skipped; both endpoints must resolve.',
        parameters: [
          { name: 'anchorKind', in: 'query', schema: { type: 'string', enum: ['node', 'object'] } },
          { name: 'anchorId', in: 'query', schema: { type: 'string' } },
          { name: 'maxDistance', in: 'query', schema: { type: 'number', default: 0.35 }, description: 'Cosine-distance ceiling; similarity = 1 − distance' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 50, default: 20 } },
        ],
      },
    },
    '/agent/v1/relations': {
      get: {
        summary:
          'Track R3: read stored relations for moderation. Filter by status (proposed|confirmed|rejected) and/or source (toe|derived|manual); newest first. Also returns the relation_types registry.',
        parameters: [
          { name: 'status', in: 'query', schema: { type: 'string', enum: ['proposed', 'confirmed', 'rejected'] } },
          { name: 'source', in: 'query', schema: { type: 'string', enum: ['toe', 'derived', 'manual'] } },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 200, default: 200 } },
        ],
      },
      post: {
        summary:
          'Track R3: write a classifier-typed relation batch (write scope). Each edge lands source="derived", status="proposed" with provenance (model, confidence, justification). An unknown type grows the vocabulary as a proposed relation_type. Idempotent on (from_ref,to_ref,type).',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['relations'],
                properties: {
                  model: { type: 'string' },
                  relations: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['from_ref', 'from_kind', 'to_ref', 'to_kind', 'type', 'confidence', 'justification'],
                      properties: {
                        from_ref: { type: 'string' },
                        from_kind: { type: 'string', enum: ['node', 'object'] },
                        to_ref: { type: 'string' },
                        to_kind: { type: 'string', enum: ['node', 'object'] },
                        type: { type: 'string' },
                        confidence: { type: 'number', minimum: 0, maximum: 1 },
                        justification: { type: 'string' },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/graph': {
      get: {
        summary:
          'Track R3: the LLM-consumable typed knowledge graph. Nodes are taxonomy (bare id) + knowledge objects (object:<id>); edges are CONFIRMED typed relations with provenance (type, confidence, justification, source, model). Also returns the active relation vocabulary (types) and embedding meta. System scope (whole corpus); dangling edges are dropped.',
      },
    },
    '/agent/v1/taxonomy/propose': {
      post: {
        summary: 'Propose a new taxonomy node (Track T). Description REQUIRED (DescGraph). Anchor-core parents refuse; votable-core queue for the moderator; free-zone auto-approve.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['parentId', 'name', 'description'],
                properties: {
                  parentId: { type: 'string' },
                  name: { type: 'string', maxLength: 120 },
                  description: { type: 'string', minLength: 20, maxLength: 2000 },
                  rationale: { type: 'string', maxLength: 1000 },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/taxonomy/describe/pending': {
      get: {
        summary:
          'K1 taxonomy-describe intake: nodes lacking a load-bearing description, with server-assembled context (path, children, siblings). Consumed by the describe ceremony.',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 100, default: 40 } },
        ],
      },
    },
    '/agent/v1/taxonomy/describe': {
      post: {
        summary:
          'K1: batch-propose curated node descriptions (en canonical + cs localization). Every item lands as a kind=desc promotion — the moderator approves; nothing writes the tree directly.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['items'],
                properties: {
                  items: {
                    type: 'array',
                    maxItems: 50,
                    items: {
                      type: 'object',
                      required: ['nodeId', 'descriptionEn'],
                      properties: {
                        nodeId: { type: 'string' },
                        descriptionEn: { type: 'string', minLength: 20, maxLength: 2000 },
                        descriptionCs: { type: 'string', minLength: 20, maxLength: 2000 },
                        rationale: { type: 'string', maxLength: 1000 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/taxonomy/brief/pending': {
      get: {
        summary:
          'taxonomy-brief intake: nodes lacking an explanatory brief, root-first (ordered by level), with server-assembled context incl. the K1 description.',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 20, default: 10 } },
          { name: 'maxLevel', in: 'query', schema: { type: 'integer' } },
        ],
      },
    },
    '/agent/v1/taxonomy/brief': {
      post: {
        summary:
          'Batch-propose node briefs (markdown paragraphs; [[node-id]] vazby validated, >=1 required; external links allowed). kind=brief promotions — the moderator disposes; approval merges into the curated note layer.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['items'],
                properties: {
                  items: {
                    type: 'array',
                    maxItems: 20,
                    items: {
                      type: 'object',
                      required: ['nodeId', 'briefEn'],
                      properties: {
                        nodeId: { type: 'string' },
                        briefEn: { type: 'string', minLength: 300, maxLength: 12000 },
                        briefCs: { type: 'string', minLength: 200, maxLength: 12000 },
                        rationale: { type: 'string', maxLength: 1000 },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/lint': {
      get: {
        summary: 'Standing knowledge-lint findings (broken refs, duplicates, deserts, substrate drift)',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 500, default: 100 } },
        ],
      },
    },
    '/agent/v1/lint/run': {
      post: {
        summary: 'Run all lint checks now and reconcile the findings lifecycle (write scope; nightly keap-lint job)',
      },
    },
    '/agent/v1/lint/verdict': {
      post: {
        summary: 'Judge a lint finding (librarian Layer 2): fine resolves it, duplicate/contradiction escalate it',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['findingId', 'verdict'],
                properties: {
                  findingId: { type: 'string' },
                  verdict: { type: 'string', enum: ['fine', 'duplicate', 'contradiction'] },
                  note: { type: 'string', maxLength: 500 },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/embeddings/pending': {
      get: {
        summary: 'Embedding sync diff: canonical texts missing or stale in the vector corpus',
        parameters: [
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 500, default: 100 } },
        ],
      },
    },
    '/agent/v1/embeddings': {
      post: {
        summary: 'Upsert computed vectors into the libSQL corpus (write scope; nOS keap-embed-sync job)',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['model', 'dim', 'items'],
                properties: {
                  model: { type: 'string' },
                  dim: { type: 'integer', const: 768 },
                  items: {
                    type: 'array',
                    items: {
                      type: 'object',
                      required: ['kind', 'refId', 'contentHash', 'vector'],
                      properties: {
                        kind: { type: 'string', enum: ['taxonomy', 'capture', 'note', 'object'] },
                        refId: { type: 'string' },
                        contentHash: { type: 'string' },
                        vector: { type: 'array', items: { type: 'number' } },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/topics': {
      get: {
        summary:
          'Topics-mode status: cluster count, assigned objects, last-run summary. ?clusters=1 adds the density view (labels, c-TF-IDF terms, member counts); +?members=1 adds sample member titles — the K5 star-formation input.',
        parameters: [
          { name: 'clusters', in: 'query', schema: { type: 'string', enum: ['1'] } },
          { name: 'members', in: 'query', schema: { type: 'string', enum: ['1'] } },
        ],
      },
    },
    '/agent/v1/topics/rebuild': {
      post: {
        summary:
          'Recluster topics now (write scope): default 202 scheduled; ?wait=1 awaits the run and returns its result; {"reset":true} breaks identities and re-seeds. 503 without the vector layer.',
        parameters: [
          { name: 'wait', in: 'query', schema: { type: 'string', enum: ['1'] }, description: 'Await the serialized run and return the TopicRunResult' },
        ],
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  reset: {
                    type: 'boolean',
                    description: 'Discard existing topic identities and re-seed from scratch (the one sanctioned identity break)',
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/fs/status': {
      get: {
        summary:
          'Filesystem-sync status: doctrine users/ tree mirror (dir, interval, last run) + mounted knowledge roots + per-mapping sync status (mapped folders)',
      },
    },
    '/agent/v1/fs/sync': {
      post: {
        summary:
          'Run one fs→objects mirror pass now (write scope): users tree + every enabled mapped folder, or one mapping via {"mapping":"m-…"}',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                properties: {
                  mapping: {
                    type: 'string',
                    description: 'Sync only this fs_mappings id (404 unknown, 409 disabled); omit for the full pass',
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/objects': {
      get: {
        summary: 'List/filter knowledge objects (OKF index cards) — id, type, title, resource',
        parameters: [
          { name: 'type', in: 'query', schema: { type: 'string' }, description: 'Filter by object type, e.g. "query", "recipe"' },
          { name: 'q', in: 'query', schema: { type: 'string' }, description: 'Substring filter over title/description/body' },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 50, default: 20 } },
          { name: 'offset', in: 'query', schema: { type: 'integer', default: 0 }, description: 'Page start; page until offset >= total (total is the unpaged count)' },
        ],
      },
      post: {
        summary:
          'Preserve durable knowledge as an OKF index card (write scope). type + title required; resource is a content ref/URN; frontmatter carries per-type structured data; markdown body links ([[node-id]]) become graph edges.',
        requestBody: {
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['type', 'title'],
                properties: {
                  id: { type: 'string' },
                  type: { type: 'string' },
                  title: { type: 'string' },
                  description: { type: 'string' },
                  resource: { type: 'string' },
                  tags: { type: 'array', items: { type: 'string' } },
                  frontmatter: { type: 'object' },
                  body: { type: 'string' },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/objects/{id}': {
      get: {
        summary: 'Object detail: full card + resolved content link',
        parameters: [{ name: 'id', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/agent/v1/validate': {
      post: {
        summary:
          'Typecheck a Cortex pipeline program against the live ontology. Zero side effects. Returns an AST or typed errors as DATA inside a 200 — a 400 means the request envelope was malformed, never that the program was. tax:/rel: resolve at system scope; kg:/ent: return a constant namespace_not_resolvable; db:/svc:/doc: are deferred to Wing. Never authorizes anything (data.scope.authorizes is always false).',
        requestBody: {
          required: true,
          content: {
            'application/json': {
              schema: {
                type: 'object',
                required: ['source'],
                properties: {
                  source: {
                    type: 'string',
                    description: 'the pipeline program, e.g. "@input | classify(tax:01.01)"',
                  },
                  ttlSeconds: {
                    type: 'integer',
                    minimum: 60,
                    maximum: 3600,
                    default: 900,
                    description: 'clamped, never rejected; stamped into ast.binding',
                  },
                },
              },
            },
          },
        },
      },
    },
    '/agent/v1/validate/opcodes': {
      get: {
        summary:
          'The published Cortex opcode registry + its hash. Wing compares this against its handler map at boot and in CI.',
      },
    },
    '/agent/v1/openapi.json': { get: { summary: 'This contract', security: [] } },
    '/agent/v1/context': {
      post: {
        summary:
          'The LLM context injector (Track D v1, tier S): one budget-bounded assembly — focus (taxonomy hits with paths), rules (CONFIRMED typed edges touching the focus; proposed only under includeProposed), evidence (recall-ranked cards). Every item citable by stable id. Body: { query, budget_tokens?, depth?: facts|rules, includeProposed? }.',
      },
    },
    // ── Tables (R2′..v1.43): registry, rows, meaning-search, cooperative lease ─
    '/agent/v1/tables': {
      get: { summary: 'List data tables (id, slug, title, driver, schema, row_count)' },
      post: {
        summary:
          'Create a table, or RECONCILE an existing one by slug (idempotent seed; 409 on a destructive schema change — dropped column / kind change / stored rows would be invalid). sharedWith principals: user:<uid> | agent:<name> | group:<authentik-group>',
      },
    },
    '/agent/v1/tables/{slug}/sharing': {
      post: {
        summary:
          "Set a table's sharedWith ACL and nothing else (RW). Body: { sharedWith: [{ principal: user:<uid>|agent:<name>|group:<authentik-group>, access: read|write }] } ([] clears). Agent-owned (seeded) tables only. 200 { changed, sharedWith, changedBy, changedAt }; changed is order-blind; changedBy is the agent that last changed the ACL here. 403 not an agent-owned table, 404 unknown table, 400 invalid ACL.",
        parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/agent/v1/tables/{slug}': {
      get: {
        summary: 'One table: schema, capabilities, row count',
        parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/agent/v1/tables/{slug}/rows': {
      get: {
        summary:
          'List rows. Query: filter (JSON RowFilter[]), sort_column, sort_dir (asc|desc), order (stable), cursor, limit (default and max 500), expand (comma list, max 4; resolves rowRef display values). Every row carries __id — the key the write and the sibling row routes are addressed by. nextCursor is always present: pass it back as cursor (with the same order), null on the last page. The default order is newest first, for display: a row rewritten after it was read comes back, and a row written mid-walk can be missed. To walk a table use order=stable (not with sort_column): an order no write moves (oldest first by creation), every row present for the whole walk exactly once, a row inserted mid-walk at most once.',
        parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
      },
      post: {
        summary:
          'Upsert one row. Identity: body __id (PATCH-merge an existing row) else the row slug else a minted UUID; __id is peeled off, never stored as a column. Ids match [A-Za-z0-9_-]{1,128}. Optional, also peeled: __mode \'update\' (404 when the row is absent, never creates) and __if_match {column: expected} (409 naming the first column that no longer holds the expected value; null = absent cell).',
        parameters: [{ name: 'slug', in: 'path', required: true, schema: { type: 'string' } }],
      },
    },
    '/agent/v1/tables/{slug}/rows/{rowId}': {
      get: {
        summary: 'One row by __id — the tail of search → get → patch',
        parameters: [
          { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'rowId', in: 'path', required: true, schema: { type: 'string' } },
        ],
      },
    },
    '/agent/v1/tables/{slug}/rows/{rowId}/referrers': {
      get: {
        summary: 'Which rows point AT this one (rowRef back-references) — the is-delete-safe probe',
        parameters: [
          { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'rowId', in: 'path', required: true, schema: { type: 'string' } },
        ],
      },
    },
    '/agent/v1/tables/{slug}/search': {
      get: {
        summary:
          'Find rows by MEANING — a resolver over the projected row-objects, floored on a real cosine distance; can (and should) return NONE. projected:false marks a table that does not project rows.',
        parameters: [
          { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'q', in: 'query', required: true, schema: { type: 'string' } },
          { name: 'limit', in: 'query', schema: { type: 'integer', maximum: 50, default: 20 } },
        ],
      },
    },
    '/agent/v1/tables/{slug}/rows/{rowId}/claim': {
      post: {
        summary:
          'Cooperative row lease for parallel agents: one row = one claim; a held row 409s so the loser backs off. Advisory (never blocks the write door), TTL-stealable (crashed holder self-heals).',
        parameters: [
          { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'rowId', in: 'path', required: true, schema: { type: 'string' } },
        ],
      },
    },
    '/agent/v1/tables/{slug}/rows/{rowId}/release': {
      post: {
        summary: 'Release a held row lease (no-op unless the caller is the holder)',
        parameters: [
          { name: 'slug', in: 'path', required: true, schema: { type: 'string' } },
          { name: 'rowId', in: 'path', required: true, schema: { type: 'string' } },
        ],
      },
    },
    // ── Curator (the frontier loop: anchor → frontier → start → visit → finish) ─
    '/agent/v1/curator/anchor': { get: { summary: 'The curator’s standing brief: doctrine + policy for a curation run' } },
    '/agent/v1/curator/frontier': {
      get: {
        summary: 'Ranked least-recently-visited taxonomy frontier (staleness-driven work queue)',
        parameters: [{ name: 'limit', in: 'query', schema: { type: 'integer' } }],
      },
    },
    '/agent/v1/curator/run/start': { post: { summary: 'Open a curation run (returns runId for visits)' } },
    '/agent/v1/curator/run/finish': { post: { summary: 'Close a curation run with its summary' } },
    '/agent/v1/curator/visit': { post: { summary: 'Record one node visit (content hash → staleness signal) within a run' } },
    // ── Derived features (host-side semantic-lens jobs) ─
    '/agent/v1/features/vectors': {
      get: { summary: 'All taxonomy embeddings as {id, vector} — input for host-side axis projection' },
    },
    '/agent/v1/features': { post: { summary: 'Write back derived per-node scalar features (semantic-lens axes)' } },
    '/agent/v1/metadata': {
      post: { summary: 'Curated per-node metadata write (schema_type etc.) — the node_metadata channel' },
    },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
  },
  security: [{ bearerAuth: [] }],
} as const;

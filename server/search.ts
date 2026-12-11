/**
 * Hybrid corpus search — S4 (ROADMAP Track S), the retrieval recipe the
 * substrate research converged on:
 *
 *   lexical (FTS5/BM25 over the whole corpus)
 * ⊕ vector  (libSQL ANN, when the query can be embedded live)
 * ⊕ one-hop graph expansion (taxonomy parents/children of top hits,
 *   plus object⇄anchor hops via extracted links)
 *
 * fused by Reciprocal Rank Fusion: score(item) = Σ 1/(K + rank_in_leg).
 * RRF beats naive context concatenation (HybridRAG's precision collapse)
 * and needs no score calibration between legs.
 *
 * The lexical index is rebuilt lazily: write paths call markCorpusDirty()
 * and the next search re-derives corpus_fts from the SAME canonical texts
 * the embedding pipeline serves — the two legs always describe one corpus.
 * At personal-corpus scale (~1–10k rows) a full rebuild is a few ms.
 */
import * as db from './db';
import { allSources, embedText, EMBED_MODEL } from './embeddings';
import { getNode, nodeLevel } from './taxonomy';
import { anchorNodeIds, type ObjectRef } from './objects';

const RRF_K = 60;
const LEG_FETCH = 40; // per-leg over-fetch before fusion

/** S2 — navigation-hub demotion. Levels 0-1 of any taxonomy tree (roots and
 *  stack hubs — `nos`, `nos.observability`, the seed categories) exist to
 *  navigate, not to answer: their texts are broad enough to score well on
 *  EVERY leg for any query in their domain, so they crowd out the specific
 *  node/card one rank below. S1 (hop order) fixed the graph leg's share of
 *  that bias; this bounds the lexical+vector share the same gate caught next
 *  ("push time-series data" et al., 2026-09-06 — forbid half, ancestor at
 *  rank 1). A bounded factor, never an exclusion: a hub still wins when it is
 *  the only strong answer (genuinely categorical queries).
 *  ponytail: one flat factor; per-level curve only if the gate measures short. */
const HUB_DEMOTE = 0.5;
const HUB_MAX_LEVEL = 1;

/** Exported for the gate test; not part of any public surface. */
export function isNavHub(h: { kind: db.EmbeddingKind; refId: string }): boolean {
  // getNode guard: nodeLevel(unknown) is 0, which would demote strays.
  return h.kind === 'taxonomy' && !!getNode(h.refId) && nodeLevel(h.refId) <= HUB_MAX_LEVEL;
}

let corpusDirty = true;

/** Call after any write to objects / captures / curated metadata. */
export function markCorpusDirty(): void {
  corpusDirty = true;
}

/** Exported for the row erase, which cannot wait for the next search. */
export function ensureCorpusFts(): void {
  if (!corpusDirty) return;
  db.rebuildCorpusFts(allSources());
  corpusDirty = false;
}

export interface SearchHit {
  kind: db.EmbeddingKind;
  refId: string;
  score: number;
  legs: string[]; // which legs contributed — explains WHY a hit ranks
}

type LegHit = { kind: db.EmbeddingKind; refId: string };

export interface SearchViewer {
  userId: string;
  seeAll: boolean;
  /** Authentik tier groups — threaded into the object-read ladder (S2⁶ §4). */
  groups: string[];
}

function visibleTo(h: LegHit, viewer?: SearchViewer): boolean {
  if (!viewer || h.kind === 'taxonomy' || h.kind === 'note') return true;
  if (h.kind === 'capture') return db.canReadCapture(h.refId, viewer.userId, viewer.seeAll);
  return db.canReadObject(h.refId, viewer.userId, viewer.seeAll, viewer.groups);
}

function key(h: LegHit): string {
  return `${h.kind}:${h.refId}`;
}

/** One-hop neighbours of a hit, split by DIRECTION: `down` = children and an
 *  object's anchor nodes (specific or lateral), `up` = the taxonomy parent
 *  (strictly more generic). The split exists because the graph leg's rank is
 *  its RRF weight, and an UPWARD hop must never outrank a downward one. */
function hop(h: LegHit): { down: LegHit[]; up: LegHit[] } {
  const down: LegHit[] = [];
  const up: LegHit[] = [];
  if (h.kind === 'taxonomy') {
    const n = getNode(h.refId);
    if (!n) return { down, up };
    if (n.parentId) up.push({ kind: 'taxonomy', refId: n.parentId });
    for (const c of n.childIds.slice(0, 5)) down.push({ kind: 'taxonomy', refId: c });
  } else if (h.kind === 'object') {
    const o = db.getObject(h.refId);
    if (!o) return { down, up };
    for (const a of anchorNodeIds((o.links ?? []) as ObjectRef[]).slice(0, 3)) {
      down.push({ kind: 'taxonomy', refId: a });
    }
  }
  return { down, up };
}

/** The graph leg, ranked: every downward/lateral hop from every seed BEFORE any
 *  upward hop. The leg used to rank by bare iteration order with the parent
 *  pushed FIRST per seed — so the #1 seed's parent took graph-rank 1 for
 *  merely existing, and since a parent is reachable from every sibling seed
 *  while hop() only ever emits taxonomy (a card can never receive graph help),
 *  stack-level ancestors systematically outranked the specific answer by one
 *  or two slots. That is the `_stack.md` failure class arising from inside the
 *  ranker; the recall gate's forbid half is what caught it (2026-09-05:
 *  "read time-series data", "which containers are logging"). Exported for the
 *  gate test; not part of any public surface. */
export function orderedHops(seeds: LegHit[]): LegHit[] {
  const seen = new Set(seeds.map(key));
  const out: LegHit[] = [];
  const ups: LegHit[] = [];
  const take = (list: LegHit[], n: LegHit) => {
    if (seen.has(key(n))) return;
    seen.add(key(n));
    list.push(n);
  };
  const hopped = seeds.map(hop);
  for (const { down } of hopped) for (const n of down) take(out, n);
  for (const { up } of hopped) for (const n of up) take(ups, n);
  return [...out, ...ups];
}

export async function hybridSearch(
  query: string,
  kinds: db.EmbeddingKind[],
  limit: number,
  viewer?: SearchViewer,
): Promise<{ hits: SearchHit[]; legs: { lexical: boolean; vector: boolean; graph: boolean } }> {
  ensureCorpusFts();

  const legLists: Array<{ name: string; hits: LegHit[] }> = [];

  // Lexical leg — always available.
  const lexical = db.searchCorpusFts(query, kinds, LEG_FETCH).filter((hit) => visibleTo(hit, viewer));
  legLists.push({ name: 'lexical', hits: lexical });

  // Vector leg — only when the operator wired a live embedder.
  let vectorOk = false;
  const vec = await embedText(query);
  if (vec) {
    const hits = db
      // The query vector is EMBED_MODEL's — compare only against rows of the
      // same model (a mixed-model table is a sanctioned sidekick state).
      .vectorNeighborsOf(JSON.stringify(vec), 'related', kinds, LEG_FETCH, undefined, EMBED_MODEL)
      .filter((hit) => visibleTo(hit, viewer));
    if (hits.length) {
      vectorOk = true;
      legLists.push({ name: 'vector', hits });
    }
  }

  // Graph leg — one hop out from the top hits of the other legs. Taxonomy
  // hops are always in-scope (they ARE the map); other kinds respect the
  // caller's kind filter.
  const hopSeeds = legLists.flatMap((l) => l.hits.slice(0, 5));
  const hopHits: LegHit[] = [];
  for (const n of orderedHops(hopSeeds)) {
    if (n.kind !== 'taxonomy' && !kinds.includes(n.kind)) continue;
    if (!visibleTo(n, viewer)) continue;
    hopHits.push(n);
  }
  if (hopHits.length) legLists.push({ name: 'graph', hits: hopHits });

  // Reciprocal Rank Fusion.
  const fused = new Map<string, SearchHit>();
  for (const leg of legLists) {
    leg.hits.forEach((h, rank) => {
      const k = key(h);
      const entry = fused.get(k) ?? { kind: h.kind, refId: h.refId, score: 0, legs: [] };
      entry.score += 1 / (RRF_K + rank + 1);
      entry.legs.push(leg.name);
      fused.set(k, entry);
    });
  }

  const hits = [...fused.values()]
    .map((h) => (isNavHub(h) ? { ...h, score: h.score * HUB_DEMOTE } : h))
    .filter((h) => h.kind === 'taxonomy' ? kinds.includes('taxonomy') : true)
    .sort((a, b) => b.score - a.score)
    .slice(0, limit);

  return { hits, legs: { lexical: true, vector: vectorOk, graph: hopHits.length > 0 } };
}

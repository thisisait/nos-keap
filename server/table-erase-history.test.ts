import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * `history: { onDelete: 'erase' }` — a deleted row leaves ONE tombstone.
 *
 * MEASURED in v2.1.0 (review 2026-12-11): deleteRow wrote a data-NULL history
 * row and kept every earlier insert/update copy, and the history route kept
 * serving them for the deleted row to any table reader. For a table holding
 * personal data an erasure request never reached KEAP's own history. The flag
 * is opt-in: an accounting journal must keep its lineage, so the default
 * table below is the control and must stay exactly as it was.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-erase-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
process.env.KEAP_AGENT_TOKEN_RW = 'rw-test-token';
delete process.env.KEAP_PROXY_SHARED_SECRET;
delete process.env.KEAP_RUSTFS_ENDPOINT; // the rustfs case must never reach a bucket

let server: http.Server;
let base: string;
let dbm: typeof import('./db');

const ROOT = { 'x-authentik-username': 'root', 'x-authentik-groups': 'nos-admins' };
const AGENT = { authorization: 'Bearer rw-test-token' };

async function call(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: unknown; error?: string };
  return { status: res.status, data: json.data, error: json.error };
}

type HistoryEntry = { op: string; values: unknown; actor: string; at: number };

const COLUMNS = [
  { key: 'title', label: 'Title', kind: 'text' },
  { key: 'opinion', label: 'Opinion', kind: 'text' },
];
const GRAPH = { mode: 'rows', node: { labelColumn: 'title' } };

function historyRows(table: string, row: string) {
  return dbm
    .getDb()
    .prepare('SELECT op, data, actor FROM table_row_history WHERE table_id = ? AND row_id = ? ORDER BY id')
    .all(table, row) as Array<{ op: string; data: string | null; actor: string }>;
}

function ftsHits(text: string): number {
  return (
    dbm.getDb().prepare('SELECT COUNT(*) AS c FROM corpus_fts WHERE corpus_fts MATCH ?').get(`"${text}"`) as {
      c: number;
    }
  ).c;
}

/** Every file in the data dir (db, -wal, -shm) whose raw bytes hold `text`. */
function filesHolding(text: string): string[] {
  return fs
    .readdirSync(TMP)
    .filter((f) => fs.statSync(path.join(TMP, f)).isFile() && fs.readFileSync(path.join(TMP, f)).includes(text));
}

/** insert → update through the agent door, exactly as a mirror writes. */
async function writeTwice(table: string, row: string) {
  expect((await call(AGENT, 'POST', `/agent/v1/tables/${table}/rows`, { __id: row, title: 'Ballot', opinion: 'zelenomodra' })).status).toBe(200);
  expect((await call(AGENT, 'POST', `/agent/v1/tables/${table}/rows`, { __id: row, opinion: 'oranzovocerna' })).status).toBe(200);
}

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
  dbm = db;
  // Boot as index.ts does: after it, the writers alone keep corpus_fts, so the
  // FTS assertions below see the production path, not a test-time rebuild.
  (await import('./search')).ensureCorpusFts();
  const { default: express } = await import('express');
  const { registerAgentRoutes } = await import('./agent');
  const { registerApiRoutes } = await import('./routes');
  const { identityMiddleware } = await import('./identity');
  const app = express();
  app.use(express.json());
  registerAgentRoutes(app);
  app.use(identityMiddleware);
  registerApiRoutes(app);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server?.close();
});

describe('a table that declares history.onDelete erase', () => {
  it('keeps only a tombstone after delete, and no derived copy of the row', async () => {
    const created = await call(AGENT, 'POST', '/agent/v1/tables', {
      slug: 'news-mirror',
      title: 'News mirror',
      columns: COLUMNS,
      graph: GRAPH,
      history: { onDelete: 'erase' },
    });
    expect(created.status).toBe(200);
    await writeTwice('news-mirror', 'a1');
    expect(historyRows('news-mirror', 'a1')).toHaveLength(2);

    // The row's projected knowledge object, its vector and its FTS text exist
    // before the delete — so their absence after it is the erase, not a no-op.
    const objId = 'table-news-mirror:row-a1';
    expect(dbm.getObject(objId)).toBeTruthy();
    if (dbm.vectorSearchAvailable()) {
      dbm.upsertEmbeddings('test', 768, [
        { kind: 'object', refId: objId, contentHash: 'x', vector: Array(768).fill(0.01) },
      ]);
    }
    expect(ftsHits('oranzovocerna')).toBe(1);

    expect((await call(ROOT, 'DELETE', '/api/tables/news-mirror/rows/a1')).status).toBe(200);

    const h = await call(ROOT, 'GET', '/api/tables/news-mirror/rows/a1/history');
    expect(h.status).toBe(200);
    const entries = h.data as HistoryEntry[];
    expect(entries, 'earlier insert/update copies survived the delete').toHaveLength(1);
    expect(entries[0]).toMatchObject({ op: 'delete', values: null, actor: 'root' });
    expect(entries[0].at).toBeTypeOf('number');
    expect(historyRows('news-mirror', 'a1')).toEqual([{ op: 'delete', data: null, actor: 'root' }]);
    // The declaration is readable back, not only accepted.
    expect((created.data as { schema: { history?: unknown } }).schema.history).toEqual({ onDelete: 'erase' });

    // Bytes, not rows: no file in the data dir (db, -wal, -shm) still holds
    // either value the row ever carried.
    expect(filesHolding('zelenomodra')).toEqual([]);
    expect(filesHolding('oranzovocerna')).toEqual([]);
    expect(dbm.getObject(objId)).toBeFalsy();
    expect(ftsHits('oranzovocerna'), 'the row text is still in the search index').toBe(0);
    if (dbm.vectorSearchAvailable()) {
      const v = dbm.getDb().prepare("SELECT COUNT(*) AS c FROM embeddings WHERE kind = 'object' AND ref_id = ?").get(objId) as { c: number };
      expect(v.c, 'the row vector outlived the row').toBe(0);
    }
  });
});

describe('a value an earlier update overwrote', () => {
  // The update frees the old cell; a much shorter new value leaves its head
  // (with SECRET-A) in the page unless secure_delete was on at that write.
  it('is gone from every file after the erase delete', async () => {
    expect((await call(AGENT, 'POST', '/agent/v1/tables', { slug: 'overwrite', title: 'Overwrite', columns: COLUMNS, history: { onDelete: 'erase' } })).status).toBe(200);
    expect((await call(AGENT, 'POST', '/agent/v1/tables/overwrite/rows', { __id: 'o1', title: 'T', opinion: 'SECRET-A' + '.'.repeat(400) })).status).toBe(200);
    expect((await call(AGENT, 'POST', '/agent/v1/tables/overwrite/rows', { __id: 'o1', opinion: 'B' })).status).toBe(200);
    expect((await call(ROOT, 'DELETE', '/api/tables/overwrite/rows/o1')).status).toBe(200);
    expect(filesHolding('SECRET-A')).toEqual([]);
  });
});

describe('a default table (no history block)', () => {
  it('keeps its full lineage after delete, as before', async () => {
    expect((await call(AGENT, 'POST', '/agent/v1/tables', { slug: 'journal', title: 'Journal', columns: COLUMNS })).status).toBe(200);
    await writeTwice('journal', 'j1');
    expect((await call(ROOT, 'DELETE', '/api/tables/journal/rows/j1')).status).toBe(200);
    const entries = (await call(ROOT, 'GET', '/api/tables/journal/rows/j1/history')).data as HistoryEntry[];
    expect(entries.map((e) => e.op)).toEqual(['delete', 'update', 'insert']);
    expect(entries[1].values).toMatchObject({ opinion: 'oranzovocerna' });
    // Control for the byte scan above: kept history IS visible to it.
    expect(filesHolding('oranzovocerna').length).toBeGreaterThan(0);
  });
});

describe('the option rides the reconcile', () => {
  it('an options-only re-POST turns erase on for an existing table; absent keeps it', async () => {
    const on = await call(AGENT, 'POST', '/agent/v1/tables', {
      slug: 'journal',
      title: 'Journal',
      columns: COLUMNS,
      history: { onDelete: 'erase' },
    });
    expect(on.status, on.error).toBe(200);
    expect((on.data as { schema: { history?: unknown } }).schema.history).toEqual({ onDelete: 'erase' });

    // A re-seed that does not mention history must not silently turn it off.
    const again = await call(AGENT, 'POST', '/agent/v1/tables', { slug: 'journal', title: 'Journal', columns: COLUMNS });
    expect((again.data as { schema: { history?: unknown } }).schema.history).toEqual({ onDelete: 'erase' });

    await writeTwice('journal', 'j2');
    expect((await call(ROOT, 'DELETE', '/api/tables/journal/rows/j2')).status).toBe(200);
    expect(historyRows('journal', 'j2')).toEqual([{ op: 'delete', data: null, actor: 'root' }]);

    // A typo is refused, never read as 'keep'.
    for (const history of [{}, { onDelte: 'keep' }]) {
      const typo = await call(AGENT, 'POST', '/agent/v1/tables', { slug: 'journal', title: 'Journal', columns: COLUMNS, history });
      expect(typo.status, JSON.stringify(history)).toBe(400);
    }
    expect(dbm.getDb().prepare("SELECT schema_json FROM data_tables WHERE id = 'journal'").get()).toMatchObject({
      schema_json: expect.stringContaining('"erase"'),
    });

    // ...and it switches back only when said so.
    const off = await call(AGENT, 'POST', '/agent/v1/tables', {
      slug: 'journal',
      title: 'Journal',
      columns: COLUMNS,
      history: { onDelete: 'keep' },
    });
    expect((off.data as { schema: { history?: unknown } }).schema.history).toEqual({ onDelete: 'keep' });
  });

  it('the human PATCH accepts it as a schema change', async () => {
    const r = await call(ROOT, 'PATCH', '/api/tables/journal', {
      schema: { columns: COLUMNS, history: { onDelete: 'erase' } },
    });
    expect(r.status, r.error).toBe(200);
    expect((r.data as { schema: { history?: unknown } }).schema.history).toEqual({ onDelete: 'erase' });
  });

  it('a driver that cannot erase refuses the flag instead of pretending', async () => {
    const r = await call(ROOT, 'POST', '/api/tables', {
      title: 'Bucket',
      driver: 'rustfs',
      schema: { columns: COLUMNS, history: { onDelete: 'erase' } },
    });
    expect(r.status).toBe(400);
    expect(r.error).toMatch(/erase/);
  });
});

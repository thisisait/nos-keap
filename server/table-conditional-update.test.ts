import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * Conditional row writes: mode 'update' (404 when the row is absent) and
 * ifMatch {col: expected} (409 naming the first mismatching column).
 *
 * Thalamus re-read the row and then POSTed it: a write in between landed under
 * the approval. The check now runs inside upsertRow's transaction. Neither
 * field = today's upsert, unchanged.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-cond-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
process.env.KEAP_AGENT_TOKEN_RW = 'rw-test-token';
process.env.KEAP_AGENT_TOKEN_RO = 'ro-test-token';
delete process.env.KEAP_PROXY_SHARED_SECRET;

let server: http.Server;
let base: string;
let dbm: typeof import('./db');

const USERS = {
  alice: { 'x-authentik-username': 'alice', 'x-authentik-groups': 'nos-users' },
  bob: { 'x-authentik-username': 'bob', 'x-authentik-groups': 'nos-users' },
} as const;
type Reply = { status: number; data: unknown; error?: string };

async function call(who: keyof typeof USERS | 'agent', method: string, p: string, body?: unknown): Promise<Reply> {
  const auth = who === 'agent' ? { authorization: 'Bearer rw-test-token', 'x-keap-agent': 'tester' } : USERS[who];
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: unknown; error?: string };
  return { status: res.status, data: json.data, error: json.error };
}

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const COLS = {
  columns: [
    { key: 'status', label: 'Status', kind: 'text', role: 'attribute' },
    { key: 'note', label: 'Note', kind: 'text', role: 'attribute' },
    { key: 'mode', label: 'Mode', kind: 'text', role: 'attribute' },
    { key: 'if_match', label: 'If match', kind: 'text', role: 'attribute' },
  ],
};

const stored = (t: string, rid: string) =>
  dbm.getDb().prepare('SELECT data FROM table_rows WHERE table_id = ? AND row_id = ?').get(t, rid) as
    | { data: string }
    | undefined;
const ops = (t: string, rid: string) =>
  (
    dbm
      .getDb()
      .prepare('SELECT op FROM table_row_history WHERE table_id = ? AND row_id = ? ORDER BY rowid')
      .all(t, rid) as { op: string }[]
  ).map((r) => r.op);
const rowCount = (t: string) =>
  (dbm.getDb().prepare('SELECT COUNT(*) AS n FROM table_rows WHERE table_id = ?').get(t) as { n: number }).n;

let t: string;

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
  dbm = db;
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
  const a = await call('alice', 'POST', '/api/tables', { title: 'Cond', schema: COLS, visibility: 'private' });
  t = rec(a.data).id as string;
  expect(t, a.error).toBeTruthy();
});

afterAll(() => {
  server?.close();
});

describe('human door: POST /api/tables/:id/rows', () => {
  const post = (body: unknown) => call('alice', 'POST', `/api/tables/${t}/rows`, body);

  it('mode update on an absent row is 404 and creates nothing', async () => {
    const before = rowCount(t);
    const r = await post({ id: 'ghost', mode: 'update', values: { status: 'open' } });
    expect(r.status).toBe(404);
    expect(stored(t, 'ghost')).toBeUndefined();
    expect(ops(t, 'ghost')).toEqual([]);
    expect(rowCount(t)).toBe(before);
  });

  it('mode update without an id is 404 (no minted row)', async () => {
    const before = rowCount(t);
    const r = await post({ mode: 'update', values: { status: 'open' } });
    expect(r.status).toBe(404);
    expect(rowCount(t)).toBe(before);
  });

  it('a stale ifMatch is 409 naming the first mismatching column; nothing changes', async () => {
    expect((await post({ id: 'h1', values: { status: 'open', note: 'a' } })).status).toBe(200);
    const r = await post({ id: 'h1', ifMatch: { status: 'done', note: 'b' }, values: { status: 'closed' } });
    expect(r.status).toBe(409);
    expect(r.error).toContain('status');
    expect(r.error).not.toContain('open'); // the stored value is not leaked
    expect(JSON.parse(stored(t, 'h1')!.data)).toEqual({ status: 'open', note: 'a' });
    expect(ops(t, 'h1')).toEqual(['insert']);
  });

  it('a matching ifMatch (null = absent cell) is 200 and writes', async () => {
    const r = await post({ id: 'h1', mode: 'update', ifMatch: { status: 'open', mode: null }, values: { status: 'closed' } });
    expect(r.status).toBe(200);
    expect(JSON.parse(stored(t, 'h1')!.data)).toEqual({ status: 'closed', note: 'a' });
    expect(ops(t, 'h1')).toEqual(['insert', 'update']);
  });

  it('a malformed condition is 400 and writes nothing', async () => {
    expect((await post({ id: 'h2', mode: 'replace', values: { status: 'x' } })).status).toBe(400);
    expect((await post({ id: 'h2', ifMatch: 'open', values: { status: 'x' } })).status).toBe(400);
    expect(stored(t, 'h2')).toBeUndefined();
  });

  it('neither field: the plain upsert inserts then merges, as before', async () => {
    expect((await post({ id: 'h3', values: { status: 'open', note: 'n' } })).status).toBe(200);
    expect(stored(t, 'h3')!.data).toBe('{"status":"open","note":"n"}');
    expect((await post({ id: 'h3', values: { note: null, status: 'done' } })).status).toBe(200);
    expect(stored(t, 'h3')!.data).toBe('{"status":"done"}');
    expect(ops(t, 'h3')).toEqual(['insert', 'update']);
  });
});

it('a row-only grantee gets 404, not 403, for mode update on an absent row', async () => {
  const p = await call('alice', 'POST', `/api/tables/${t}/rows`, {
    id: 'g1',
    values: { status: 'open', __shared_with: [{ principal: 'user:bob', access: 'write' }] },
  });
  expect(p.status).toBe(200);
  const own = await call('bob', 'POST', `/api/tables/${t}/rows`, { id: 'g1', mode: 'update', values: { status: 'x' } });
  expect(own.status).toBe(200);
  const r = await call('bob', 'POST', `/api/tables/${t}/rows`, { id: 'g-none', mode: 'update', values: { status: 'x' } });
  expect(r.status).toBe(404);
  expect(stored(t, 'g-none')).toBeUndefined();
});

describe('agent door: POST /agent/v1/tables/:slug/rows', () => {
  const post = (body: unknown) => call('agent', 'POST', `/agent/v1/tables/${t}/rows`, body);

  it('__mode update on an absent row is 404 and creates nothing', async () => {
    const r = await post({ __id: 'a-ghost', __mode: 'update', status: 'open' });
    expect(r.status).toBe(404);
    expect(stored(t, 'a-ghost')).toBeUndefined();
  });

  it('a stale __if_match is 409; a matching one is 200', async () => {
    expect((await post({ __id: 'a1', status: 'open' })).status).toBe(200);
    const stale = await post({ __id: 'a1', __if_match: { status: 'done' }, status: 'closed' });
    expect(stale.status).toBe(409);
    expect(stale.error).toContain('status');
    expect(JSON.parse(stored(t, 'a1')!.data)).toEqual({ status: 'open' });
    const ok = await post({ __id: 'a1', __mode: 'update', __if_match: { status: 'open' }, status: 'closed' });
    expect(ok.status).toBe(200);
    expect(rec(ok.data).status).toBe('closed');
  });

  it('columns named mode and if_match stay plain cells on a plain upsert', async () => {
    const r = await post({ __id: 'a2', mode: 'update', if_match: 'x' });
    expect(r.status).toBe(200);
    expect(stored(t, 'a2')!.data).toBe('{"mode":"update","if_match":"x"}');
    expect(ops(t, 'a2')).toEqual(['insert']);
  });
});

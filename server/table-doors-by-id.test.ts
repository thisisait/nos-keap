import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * The table doors look a row up BY ID, not by scanning the first page.
 *
 * MEASURED 2026-12-11 (review probes A/E + an HTTP repro): every row door
 * (human POST/DELETE/history, agent GET row) found "the existing row" by
 * listing 500 rows newest-first. Row 501+ was invisible to them, so its
 * narrowing was skipped (history served to a reader it was hidden from), an
 * admin DELETE answered 404, and the agent could not fetch it. Seeded by SQL
 * with explicit updated_at so the victim is provably the oldest.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-doors-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
process.env.KEAP_AGENT_TOKEN_RW = 'rw-test-token';
process.env.KEAP_AGENT_TOKEN_RO = 'ro-test-token';
delete process.env.KEAP_PROXY_SHARED_SECRET;

let server: http.Server;
let base: string;
let dbm: typeof import('./db');
let tbl: typeof import('./tables');

const USERS = {
  alice: { 'x-authentik-username': 'alice', 'x-authentik-groups': 'nos-users' },
  bob: { 'x-authentik-username': 'bob', 'x-authentik-groups': 'nos-users' },
  eve: { 'x-authentik-username': 'eve', 'x-authentik-groups': 'nos-guests' },
  carl: { 'x-authentik-username': 'carl', 'x-authentik-groups': 'nos-users' },
  root: { 'x-authentik-username': 'root', 'x-authentik-groups': 'nos-admins' },
} as const;

type Reply = { status: number; data: unknown; error?: string; raw: string };

async function call(who: keyof typeof USERS | 'agent', method: string, p: string, body?: unknown): Promise<Reply> {
  const auth = who === 'agent' ? { authorization: 'Bearer rw-test-token', 'x-keap-agent': 'seeder' } : USERS[who];
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const raw = await res.text();
  const json = (() => {
    try {
      return JSON.parse(raw) as { data?: unknown; error?: string };
    } catch {
      return {};
    }
  })();
  return { status: res.status, data: json.data, error: json.error, raw };
}

const rec = (v: unknown) => (v && typeof v === 'object' ? (v as Record<string, unknown>) : {});
const COLS = { columns: [{ key: 'note', label: 'Note', kind: 'text', role: 'attribute' }] };

/** Rows r0000..r(n-1); r0000 is the OLDEST (lowest updated_at). */
function seedRows(tableId: string, n: number, sharing: Record<string, unknown> = {}) {
  const ins = dbm
    .getDb()
    .prepare(
      'INSERT INTO table_rows (table_id, row_id, data, created_at, updated_at, updated_by, sharing) VALUES (?, ?, ?, ?, ?, ?, ?)',
    );
  dbm.getDb().transaction(() => {
    for (let i = 0; i < n; i++) {
      const id = `r${String(i).padStart(4, '0')}`;
      const s = sharing[id];
      ins.run(tableId, id, JSON.stringify({ note: `n${i}` }), 1000 + i, 1000 + i, 'alice', s ? JSON.stringify(s) : null);
    }
  })();
  tbl.refreshRowCount(tableId);
}

let shared: string; // 502 rows, tier-users; r0000 narrowed to private
let priv: string; // private; r0000 granted to eve, r0001 deleted later

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
  dbm = db;
  tbl = await import('./tables');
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

  const a = await call('alice', 'POST', '/api/tables', { title: 'Shared', schema: COLS, visibility: 'tier-users' });
  shared = rec(a.data).id as string;
  seedRows(shared, 502, { r0000: { owner: 'user:alice', visibility: 'private' } });
  const b = await call('alice', 'POST', '/api/tables', { title: 'Mine', schema: COLS, visibility: 'private' });
  priv = rec(b.data).id as string;
  seedRows(priv, 3, { r0000: { owner: 'user:alice', sharedWith: [{ principal: 'user:eve', access: 'read' }] } });
});

afterAll(() => {
  server?.close();
});

describe('a 502-row table: the doors reach past the first page', () => {
  it('agent list honours limit and pages with nextCursor', async () => {
    const p1 = await call('agent', 'GET', `/agent/v1/tables/${shared}/rows?limit=500`);
    expect(p1.status).toBe(200);
    const next = rec(p1.data).nextCursor;
    expect(typeof next).toBe('string');
    const p2 = await call('agent', 'GET', `/agent/v1/tables/${shared}/rows?limit=500&cursor=${next}`);
    expect((rec(p2.data).rows as unknown[]).length).toBe(2);
  });

  it('agent GET of the oldest row answers 200', async () => {
    const r = await call('agent', 'GET', `/agent/v1/tables/${shared}/rows/r0000`);
    expect(r.status).toBe(200);
    expect(rec(r.data).__id).toBe('r0000');
  });

  it("a write grantee may not widen the oldest row's sharing", async () => {
    await call('alice', 'PATCH', `/api/tables/${shared}`, { sharedWith: [{ principal: 'user:carl', access: 'write' }] });
    const widen = await call('carl', 'POST', `/api/tables/${shared}/rows`, { id: 'r0000', values: { __visibility: null } });
    expect(widen.status).toBe(403);
  });

  it('the narrowed oldest row: bob is refused its history, admin can delete it', async () => {
    expect((await call('bob', 'GET', `/api/tables/${shared}/rows/r0001/history`)).status).toBe(200);
    expect((await call('bob', 'GET', `/api/tables/${shared}/rows/r0000/history`)).status).toBe(404);
    expect((await call('root', 'DELETE', `/api/tables/${shared}/rows/r0000`)).status).toBe(200);
  });
});

describe('row grants reach rows, not the table', () => {
  it('a row-only grantee may not aggregate the table', async () => {
    const body = { measures: [{ column: 'note', fn: 'count' }] };
    expect((await call('eve', 'GET', `/api/tables/${priv}/rows`)).status).toBe(200);
    expect((await call('eve', 'POST', `/api/tables/${priv}/aggregate`, body)).status).toBe(403);
    expect((await call('alice', 'POST', `/api/tables/${priv}/aggregate`, body)).status).toBe(200);
  });

  it("a deleted row's history: 404 to a grantee of another row, 200 to the owner", async () => {
    expect((await call('alice', 'DELETE', `/api/tables/${priv}/rows/r0001`)).status).toBe(200);
    expect((await call('eve', 'GET', `/api/tables/${priv}/rows/r0001/history`)).status).toBe(404);
    const own = await call('alice', 'GET', `/api/tables/${priv}/rows/r0001/history`);
    expect(own.status).toBe(200);
    expect((own.data as Array<{ op: string }>)[0].op).toBe('delete');
  });
});

describe('create with a taken id', () => {
  it('409s, names the id only to a reader, and a bad body stays 400', async () => {
    const dup = { id: priv, title: 'Again', schema: COLS };
    const mine = await call('alice', 'POST', '/api/tables', dup);
    expect(mine.status).toBe(409);
    expect(rec(mine.data).id).toBe(priv);
    const theirs = await call('bob', 'POST', '/api/tables', dup);
    expect(theirs.status).toBe(409);
    expect(theirs.raw).not.toContain(priv);
    expect((await call('alice', 'POST', '/api/tables', { title: '' })).status).toBe(400);
  });
});

describe('a 501-row table already projecting rows', () => {
  it('re-POSTing its graph reconciles (200) and GET returns the graph', async () => {
    const def = { slug: 'proj-501', title: 'Proj', columns: COLS.columns, graph: { mode: 'rows', node: { labelColumn: 'note' } } };
    expect((await call('agent', 'POST', '/agent/v1/tables', def)).status).toBe(200);
    seedRows('proj-501', 501);
    expect((await call('agent', 'POST', '/agent/v1/tables', def)).status).toBe(200);
    const got = await call('root', 'GET', '/api/tables/proj-501');
    expect(rec(rec(got.data).graph).mode).toBe('rows');
    // Turning projection ON over the cap is still refused.
    const off = { ...def, slug: 'proj-off', graph: { mode: 'card' } };
    expect((await call('agent', 'POST', '/agent/v1/tables', off)).status).toBe(200);
    seedRows('proj-off', 501);
    expect((await call('agent', 'POST', '/agent/v1/tables', { ...off, graph: def.graph })).status).toBe(409);
  });
});

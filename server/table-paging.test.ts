import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * A walk over a table's rows sees every row exactly once, even when a row it
 * has not reached yet is written mid-walk (review KF2, 2026-12-11).
 *
 * The libsql store paged with OFFSET over `updated_at DESC`: a write moved the
 * row to the top, every later row shifted by one, so the walker (nOS erasure)
 * read one row twice and never read the moved one. Both doors also dropped the
 * nextCursor key on the last page, so a caller could not tell a paging door
 * from an old one.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-paging-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
process.env.KEAP_AGENT_TOKEN_RW = 'rw-test-token';
process.env.KEAP_AGENT_TOKEN_RO = 'ro-test-token';
delete process.env.KEAP_PROXY_SHARED_SECRET;

let server: http.Server;
let base: string;
const ALICE = { 'x-authentik-username': 'alice', 'x-authentik-groups': 'nos-users' };
const AGENT = { authorization: 'Bearer rw-test-token', 'x-keap-agent': 'seeder' };

async function call(agent: boolean, method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...(agent ? AGENT : ALICE), ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  return { status: res.status, data: json.data ?? {} };
}

// One table per door: a row written in the second a walk starts is read twice
// (at least once, never skipped), so the doors must not share a write.
const tables: Record<'agent' | 'human' | 'tail' | 'stableAgent' | 'stableHuman', string> = {
  agent: '',
  human: '',
  tail: '',
  stableAgent: '',
  stableHuman: '',
};

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
  const tbl = await import('./tables');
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
  const schema = { columns: [{ key: 'note', label: 'Note', kind: 'text', role: 'attribute' }] };
  const ins = db
    .getDb()
    .prepare(
      'INSERT INTO table_rows (table_id, row_id, data, created_at, updated_at, updated_by) VALUES (?, ?, ?, ?, ?, ?)',
    );
  for (const door of ['agent', 'human', 'tail', 'stableAgent', 'stableHuman'] as const) {
    const t = await call(false, 'POST', '/api/tables', { title: `Walk ${door}`, schema, visibility: 'tier-users' });
    const table = (tables[door] = t.data.id as string);
    // r0000 is the OLDEST; explicit updated_at so the order is known. The
    // stable tables share created_at across page edges, so the row_id tie-break bites.
    const stable = door.startsWith('stable');
    db.getDb().transaction(() => {
      for (let i = 0; i < 501; i++) {
        const created = stable ? 1000 + Math.floor(i / 150) : 1000 + i;
        ins.run(table, `r${String(i).padStart(4, '0')}`, JSON.stringify({ note: `n${i}` }), created, 1000 + i, 'alice');
      }
    })();
    tbl.refreshRowCount(table);
  }
});

afterAll(() => {
  server?.close();
});

const ids = (d: Record<string, unknown>, agent: boolean) =>
  (d.rows as Array<Record<string, unknown>>).map((r) => String(agent ? r.__id : r.id));

describe('a walk survives a write between two pages', () => {
  for (const agent of [true, false]) {
    const door = agent ? `/agent/v1/tables` : `/api/tables`;
    const table = () => tables[agent ? 'agent' : 'human'];
    it(`${agent ? 'agent' : 'human'} door: every row seen exactly once, last page says nextCursor: null`, async () => {
      const seen: string[] = [];
      let p = await call(agent, 'GET', `${door}/${table()}/rows?limit=250`);
      expect(p.status).toBe(200);
      seen.push(...ids(p.data, agent));
      // A row from page 2 is written: it moves to the top of updated_at DESC.
      const victim = 'r0100';
      expect(seen).not.toContain(victim);
      const w = await call(false, 'POST', `/api/tables/${table()}/rows`, { id: victim, values: { note: 'moved' } });
      expect(w.status).toBe(200);
      let pages = 1;
      while (p.data.nextCursor) {
        p = await call(agent, 'GET', `${door}/${table()}/rows?limit=250&cursor=${encodeURIComponent(String(p.data.nextCursor))}`);
        expect(p.status).toBe(200);
        seen.push(...ids(p.data, agent));
        if (++pages > 10) throw new Error('walk does not end');
      }
      expect(seen).toContain(victim);
      expect(new Set(seen).size).toBe(501);
      expect(seen).toHaveLength(501);
      expect('nextCursor' in p.data).toBe(true);
      expect(p.data.nextCursor).toBeNull();
    });
  }

  it('a tail longer than a page, and a row written in the second the walk starts, each read once', async () => {
    const t = tables.tail;
    const write = (rid: string) => call(false, 'POST', `/api/tables/${t}/rows`, { id: rid, values: { note: 'w' } });
    expect((await write('r0300')).status).toBe(200); // stamped (almost surely) in page 1's second
    const seen: string[] = [];
    let p = await call(true, 'GET', `/agent/v1/tables/${t}/rows?limit=5`);
    seen.push(...ids(p.data, true));
    expect(seen[0]).toBe('r0300');
    for (const rid of ['r0001', 'r0002', 'r0003', 'r0004', 'r0005', 'r0006', 'r0007']) {
      expect((await write(rid)).status).toBe(200);
    }
    let pages = 1;
    while (p.data.nextCursor) {
      p = await call(true, 'GET', `/agent/v1/tables/${t}/rows?limit=5&cursor=${encodeURIComponent(String(p.data.nextCursor))}`);
      expect(p.status).toBe(200);
      seen.push(...ids(p.data, true));
      if (++pages > 200) throw new Error('walk does not end');
    }
    expect(new Set(seen).size).toBe(501);
    expect(seen).toHaveLength(501);
    expect(seen.slice(-7).sort()).toEqual(['r0001', 'r0002', 'r0003', 'r0004', 'r0005', 'r0006', 'r0007']);
  });

  it('a single-page table still answers nextCursor: null on both doors', async () => {
    const a = await call(true, 'GET', `/agent/v1/tables/${tables.agent}/rows?limit=500&filter=${encodeURIComponent('[{"column":"note","op":"eq","value":"n7"}]')}`);
    expect(a.data.rows).toHaveLength(1);
    expect(a.data.nextCursor).toBeNull();
    const h = await call(false, 'GET', `/api/tables/${tables.human}/rows?limit=5&filter=${encodeURIComponent('[{"column":"note","op":"eq","value":"n7"}]')}`);
    expect(h.data.rows).toHaveLength(1);
    expect(h.data.nextCursor).toBeNull();
  });

  it('a cursor that is not ours is refused, not silently restarted at page 1', async () => {
    expect((await call(true, 'GET', `/agent/v1/tables/${tables.agent}/rows?cursor=250`)).status).toBe(400);
  });
});

/**
 * order=stable: the opt-in walk for tools (review KF4, 2026-12-11). The default
 * walk is at least once (a row rewritten after it was read comes back), so a
 * walker that must see each row once asks for an order no write can move.
 */
describe('order=stable walks every pre-existing row exactly once', () => {
  for (const agent of [true, false]) {
    const door = agent ? `/agent/v1/tables` : `/api/tables`;
    const table = () => tables[agent ? 'stableAgent' : 'stableHuman'];
    it(`${agent ? 'agent' : 'human'} door: mid-walk UPDATE of a read and an unread row, and an INSERT`, async () => {
      const write = (rid: string) => call(false, 'POST', `/api/tables/${table()}/rows`, { id: rid, values: { note: 'w' } });
      const seen: string[] = [];
      let p = await call(agent, 'GET', `${door}/${table()}/rows?order=stable&limit=100`);
      expect(p.status).toBe(200);
      const first = ids(p.data, agent);
      seen.push(...first);
      const unread = ['r0000', 'r0250', 'r0499'].find((r) => !first.includes(r))!;
      const read = first[0];
      expect((await write(unread)).status).toBe(200);
      expect((await write(read)).status).toBe(200);
      expect((await write('new-row')).status).toBe(200);
      let pages = 1;
      while (p.data.nextCursor) {
        p = await call(agent, 'GET', `${door}/${table()}/rows?order=stable&limit=100&cursor=${encodeURIComponent(String(p.data.nextCursor))}`);
        expect(p.status).toBe(200);
        seen.push(...ids(p.data, agent));
        if (++pages > 20) throw new Error('walk does not end');
      }
      const pre = seen.filter((r) => r !== 'new-row');
      expect(pre, 'a pre-existing row was read twice or skipped').toHaveLength(501);
      expect(new Set(pre).size).toBe(501);
      expect(seen.filter((r) => r === 'new-row').length).toBeLessThanOrEqual(1);
      expect(p.data.nextCursor).toBeNull();
    });
  }

  it('order=stable refuses a sort, an unknown order, and a default-walk cursor', async () => {
    const t = tables.stableAgent;
    expect((await call(true, 'GET', `/agent/v1/tables/${t}/rows?order=stable&sort_column=note`)).status).toBe(400);
    expect((await call(true, 'GET', `/agent/v1/tables/${t}/rows?order=newest`)).status).toBe(400);
    const d = await call(true, 'GET', `/agent/v1/tables/${t}/rows?limit=5`);
    const c = encodeURIComponent(String(d.data.nextCursor));
    expect((await call(true, 'GET', `/agent/v1/tables/${t}/rows?order=stable&cursor=${c}`)).status).toBe(400);
    const s = await call(true, 'GET', `/agent/v1/tables/${t}/rows?order=stable&limit=5`);
    const sc = encodeURIComponent(String(s.data.nextCursor));
    expect((await call(true, 'GET', `/agent/v1/tables/${t}/rows?cursor=${sc}`)).status).toBe(400);
  });
});

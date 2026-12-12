import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * B3 narrow reach — GATE, because the defect leaks data. A narrow principal
 * reads and writes only what a grant names (no tier ladder), sees everything
 * else as absent (404 / unlisted), and every route that crosses tables or
 * reads the corpus is 403 through one allow-list in agentAuth.
 *
 * Table A grants agent:x write. Table B is visibility 'shared' with no grant —
 * the tier ladder would open it to any caller, which is exactly the leak.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-narrow-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_AGENT_TOKEN_RW = 'shared-rw';
process.env.KEAP_AGENT_TOKEN_RO = 'shared-ro';
const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
process.env.KEAP_AGENT_PRINCIPALS = [`x:rw:narrow:${sha('narrow-x')}`, `est:rw:estate:${sha('estate-e')}`].join(',');

// Pass-through spies: the unit env has no vector layer, so the search test
// stands in the ANN read and the embedder for one call.
vi.mock('./db', async (importOriginal) => {
  const m = await importOriginal<typeof import('./db')>();
  return { ...m, getObject: vi.fn(m.getObject), vectorNeighborsOf: vi.fn(m.vectorNeighborsOf) };
});
vi.mock('./embeddings', async (importOriginal) => {
  const m = await importOriginal<typeof import('./embeddings')>();
  return { ...m, embedText: vi.fn(m.embedText) };
});

let server: http.Server;
let base: string;

async function call(token: string, method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: unknown };
  return { status: res.status, data: json.data as Record<string, unknown> };
}

const rowsOf = (d: Record<string, unknown>) => (d?.rows ?? []) as Array<Record<string, unknown>>;
const NOTE = { key: 'note', label: 'Note', kind: 'text', role: 'attribute' };

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
  const { default: express } = await import('express');
  const { registerAgentRoutes } = await import('./agent');
  const app = express();
  app.use(express.json());
  registerAgentRoutes(app);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const mk = async (body: Record<string, unknown>) => expect((await call('shared-rw', 'POST', '/agent/v1/tables', body)).status).toBe(200);
  await mk({ slug: 'tb', title: 'B', visibility: 'shared', columns: [NOTE] });
  await mk({
    slug: 'ta',
    title: 'A',
    visibility: 'shared',
    sharedWith: [{ principal: 'agent:x', access: 'write' }],
    columns: [NOTE, { key: 'peer', label: 'Peer', kind: 'rowRef', role: 'dimension', required: false, refTable: 'tb', refDisplay: 'note' }],
  });
  await mk({ slug: 'tc', title: 'C', visibility: 'shared', columns: [NOTE] });
  expect((await call('shared-rw', 'POST', '/agent/v1/tables/tb/rows', { __id: 'b1', note: 'secret' })).status).toBe(200);
  expect((await call('shared-rw', 'POST', '/agent/v1/tables/ta/rows', { __id: 'a1', note: 'mine', peer: 'b1' })).status).toBe(200);
  // Table C: one row shared with x by a row grant, one not.
  expect((await call('shared-rw', 'POST', '/agent/v1/tables/tc/rows', { __id: 'c1', note: 'given', __shared_with: [{ principal: 'agent:x', access: 'read' }] })).status).toBe(200);
  expect((await call('shared-rw', 'POST', '/agent/v1/tables/tc/rows', { __id: 'c2', note: 'hidden' })).status).toBe(200);
});

afterAll(() => server?.close());

describe('a narrow principal reaches only its grants', () => {
  it('whoami says narrow', async () => {
    const w = await call('narrow-x', 'GET', '/agent/v1/whoami');
    expect(w.data).toEqual({ name: 'x', scope: 'rw', reach: 'narrow', named: true });
  });

  it('the listing holds A and the row-granted C, never B', async () => {
    const l = await call('narrow-x', 'GET', '/agent/v1/tables');
    expect(l.status).toBe(200);
    const ids = (l.data as unknown as Array<{ id: string }>).map((t) => t.id).sort();
    expect(ids).toEqual(['ta', 'tc']);
  });

  it('B is absent: 404 on the table, its rows, a row, search and every write', async () => {
    for (const [m, p, b] of [
      ['GET', '/agent/v1/tables/tb'],
      ['GET', '/agent/v1/tables/tb/rows'],
      ['GET', '/agent/v1/tables/tb/rows/b1'],
      ['GET', '/agent/v1/tables/tb/search?q=secret'],
      ['POST', '/agent/v1/tables/tb/rows', { __id: 'b1', note: 'pwned' }],
      ['POST', '/agent/v1/tables/tb/rows', { note: 'new' }],
      ['POST', '/agent/v1/tables/tb/rows/b1/claim'],
      ['POST', '/agent/v1/tables/tb/rows/b1/release'],
    ] as Array<[string, string, unknown?]>) {
      expect((await call('narrow-x', m, p, b)).status, `${m} ${p}`).toBe(404);
    }
  });

  it('A answers 200 for read and write', async () => {
    expect((await call('narrow-x', 'GET', '/agent/v1/tables/ta')).status).toBe(200);
    const r = await call('narrow-x', 'GET', '/agent/v1/tables/ta/rows');
    expect(r.status).toBe(200);
    expect(rowsOf(r.data).map((x) => x.__id)).toEqual(['a1']);
    expect((await call('narrow-x', 'GET', '/agent/v1/tables/ta/rows/a1')).status).toBe(200);
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/ta/rows', { __id: 'a1', note: 'edited' })).status).toBe(200);
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/ta/rows', { __id: 'a2', note: 'new' })).status).toBe(200);
    const c = await call('narrow-x', 'POST', '/agent/v1/tables/ta/rows/a1/claim');
    expect(c.status).toBe(200);
    expect(c.data.holder).toBe('agent:x');
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/ta/rows/a1/release')).status).toBe(200);
  });

  it('a row grant opens that row only, read-only', async () => {
    const r = await call('narrow-x', 'GET', '/agent/v1/tables/tc/rows');
    expect(rowsOf(r.data).map((x) => x.__id)).toEqual(['c1']);
    expect((await call('narrow-x', 'GET', '/agent/v1/tables/tc/rows/c1')).status).toBe(200);
    expect((await call('narrow-x', 'GET', '/agent/v1/tables/tc/rows/c2')).status).toBe(404);
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/tc/rows', { __id: 'c1', note: 'no' })).status).toBe(403);
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/tc/rows', { note: 'no' })).status).toBe(403);
  });

  it('a hidden row and a missing one answer alike (no existence oracle)', async () => {
    for (const p of ['/rows/c2/claim', '/rows/nope/claim', '/rows/c2/release', '/rows/nope/release']) {
      expect((await call('narrow-x', 'POST', `/agent/v1/tables/tc${p}`)).status, p).toBe(404);
    }
    for (const id of ['c2', 'nope']) {
      expect((await call('narrow-x', 'POST', '/agent/v1/tables/tc/rows', { __id: id, note: 'x' })).status, id).toBe(404);
    }
  });

  it('a write grantee may not change a row\'s sharing', async () => {
    const w = await call('narrow-x', 'POST', '/agent/v1/tables/ta/rows', { __id: 'a1', note: 'x', __shared_with: [{ principal: 'agent:y', access: 'write' }] });
    expect(w.status).toBe(403);
  });

  it('expand and referrers are 403, even on a granted table', async () => {
    const e = await call('narrow-x', 'GET', '/agent/v1/tables/ta/rows?expand=peer');
    expect(e.status).toBe(403);
    expect(JSON.stringify(e.data ?? {})).not.toContain('secret');
    expect((await call('narrow-x', 'GET', '/agent/v1/tables/ta/rows/a1/referrers')).status).toBe(403);
    expect((await call('narrow-x', 'GET', '/agent/v1/tables/tb/rows/b1/referrers')).status).toBe(403);
  });

  it('table declaration and sharing routes are 403', async () => {
    expect((await call('narrow-x', 'POST', '/agent/v1/tables', { slug: 'tz', title: 'Z', columns: [NOTE] })).status).toBe(403);
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/ta/sharing', { sharedWith: [] })).status).toBe(403);
  });

  it('every corpus route is 403', async () => {
    for (const [m, p, b] of [
      ['GET', '/agent/v1/health'],
      ['GET', '/agent/v1/search/semantic?q=secret'],
      ['GET', '/agent/v1/graph'],
      ['POST', '/agent/v1/context', { q: 'secret' }],
      ['GET', '/agent/v1/objects'],
      ['GET', '/agent/v1/objects/table-tb'],
      ['GET', '/agent/v1/captures'],
      ['POST', '/agent/v1/captures', { title: 'x' }],
      ['GET', '/agent/v1/taxonomy/search?q=x'],
      ['GET', '/agent/v1/lint'],
      ['GET', '/agent/v1/relations'],
      ['GET', '/agent/v1/curator/anchor'],
      ['GET', '/agent/v1/fs/status'],
      ['POST', '/agent/v1/validate', {}],
    ] as Array<[string, string, unknown?]>) {
      expect((await call('narrow-x', m, p, b)).status, `${m} ${p}`).toBe(403);
    }
  });

  it('a row-only grantee pages only its rows: no cursor over hidden ones', async () => {
    for (const q of ['order=stable', '', 'sort_column=note&sort_dir=desc', 'sort_column=note']) {
      const r = await call('narrow-x', 'GET', `/agent/v1/tables/tc/rows?limit=1&${q}`);
      expect(r.status, q).toBe(200);
      expect(rowsOf(r.data).map((x) => x.__id), q).toEqual(['c1']);
      expect(r.data.nextCursor, q).toBeNull();
    }
    const f = encodeURIComponent(JSON.stringify([{ column: 'note', op: 'eq', value: 'hidden' }]));
    const h = await call('narrow-x', 'GET', `/agent/v1/tables/tc/rows?limit=1&filter=${f}`);
    expect(rowsOf(h.data)).toEqual([]);
    expect(h.data.nextCursor).toBeNull();
  });

  it('a rowRef into a row it cannot read answers like a missing one', async () => {
    for (const id of ['b1', 'nope']) {
      const res = await fetch(`${base}/agent/v1/tables/ta/rows`, {
        method: 'POST',
        headers: { authorization: 'Bearer narrow-x', 'content-type': 'application/json' },
        body: JSON.stringify({ note: 'probe', peer: id }),
      });
      expect(res.status, id).toBe(400);
      expect(((await res.json()) as { error?: string }).error, id).toBe(`column 'peer' references tb.${id}, which does not exist`);
    }
    // a1 already points at b1: re-sending the value it holds is no probe
    expect((await call('narrow-x', 'POST', '/agent/v1/tables/ta/rows', { __id: 'a1', note: 'again', peer: 'b1' })).status).toBe(200);
  });

  it('search cuts to limit after the readability filter: hidden near-matches cost no slot', async () => {
    const db = await import('./db');
    const { embedText } = await import('./embeddings');
    const getObject = vi.mocked(db.getObject);
    const real = getObject.getMockImplementation()!;
    const embed = vi.mocked(embedText).getMockImplementation()!;
    const ann = vi.mocked(db.vectorNeighborsOf).getMockImplementation()!;
    vi.mocked(embedText).mockImplementation(async () => [1]);
    vi.mocked(db.vectorNeighborsOf).mockImplementation(
      () => ['c2', 'c1'].map((r, i) => ({ refId: `table-tc:row-${r}`, distance: 0.1 * (i + 1) })) as never,
    );
    getObject.mockImplementation((id) =>
      id === 'table-tc'
        ? ({ frontmatter: { graph: { mode: 'rows' } } } as never)
        : id.startsWith('table-tc:row-')
          ? ({ title: id, frontmatter: { row: id.slice('table-tc:row-'.length) } } as never)
          : real(id),
    );
    try {
      const r = await call('narrow-x', 'GET', '/agent/v1/tables/tc/search?q=x&limit=1');
      expect(r.status).toBe(200);
      expect((r.data.results as Array<{ __id: string }>).map((x) => x.__id)).toEqual(['c1']);
    } finally {
      getObject.mockImplementation(real);
      vi.mocked(embedText).mockImplementation(embed);
      vi.mocked(db.vectorNeighborsOf).mockImplementation(ann);
    }
  });
});

describe('an estate principal behaves exactly as before', () => {
  it('lists, reads and writes every table, expands and follows referrers', async () => {
    const l = await call('estate-e', 'GET', '/agent/v1/tables');
    expect((l.data as unknown as Array<{ id: string }>).map((t) => t.id).sort()).toEqual(['ta', 'tb', 'tc']);
    expect((await call('estate-e', 'GET', '/agent/v1/tables/tb/rows/b1')).status).toBe(200);
    expect(rowsOf((await call('estate-e', 'GET', '/agent/v1/tables/tc/rows')).data)).toHaveLength(2);
    const e = await call('estate-e', 'GET', '/agent/v1/tables/ta/rows?expand=peer');
    expect(e.status).toBe(200);
    expect(rowsOf(e.data).find((x) => x.__id === 'a1')?.peer__display).toBe('secret');
    expect((await call('estate-e', 'GET', '/agent/v1/tables/tb/rows/b1/referrers')).status).toBe(200);
    expect((await call('estate-e', 'POST', '/agent/v1/tables/tb/rows', { __id: 'b2', note: 'ok' })).status).toBe(200);
    expect((await call('estate-e', 'GET', '/agent/v1/objects')).status).toBe(200);
    const w = await call('estate-e', 'GET', '/agent/v1/whoami');
    expect(w.data).toEqual({ name: 'est', scope: 'rw', reach: 'estate', named: true });
  });
});

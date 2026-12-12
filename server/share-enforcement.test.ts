import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * dtt-share-model ENFORCEMENT, behavioural over HTTP through the real doors.
 *
 * Human door: the full model — table grades + grants, row narrowing + grants,
 * absence-safe reads (404/filtered, never a leaking 403), owner-class-only
 * sharing changes, restricted rows never aggregate. Agent door: phase-1
 * plumbing — stamps row owners, stores patches, returns __sharing, refuses
 * nothing (the face BFF serves user tables through it; see visibility.ts).
 *
 * Identity is real: KEAP_TRUSTED_PROXY=1 + X-Authentik-* headers through
 * identityMiddleware, exactly the production path (minus the proxy secret,
 * unset here).
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-share-'));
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
  root: { 'x-authentik-username': 'root', 'x-authentik-groups': 'nos-admins' },
  carol: { 'x-authentik-username': 'carol', 'x-authentik-groups': 'nos-users,nos-managers' },
  // The Authentik proxy outpost joins groups with '|' (the face splits /[|,]/ too).
  dave: { 'x-authentik-username': 'dave', 'x-authentik-groups': 'nos-users|nos-managers' },
} as const;

async function call(
  who: keyof typeof USERS,
  method: string,
  p: string,
  body?: unknown,
): Promise<{ status: number; data: unknown }> {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      ...USERS[who],
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: unknown };
  return { status: res.status, data: json.data };
}

function rec(v: unknown): Record<string, unknown> {
  return v && typeof v === 'object' && !Array.isArray(v) ? (v as Record<string, unknown>) : {};
}
function tables(v: unknown): Array<{ id: string }> {
  return Array.isArray(v) ? (v as Array<{ id: string }>) : [];
}
function rows(v: unknown): Array<{ id?: string; __id?: string; __sharing?: { owner?: string; visibility?: string } }> {
  const list = rec(v).rows;
  return Array.isArray(list) ? list : [];
}

const COLS = {
  columns: [{ key: 'note', label: 'Note', kind: 'text', role: 'attribute' }],
};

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
  registerAgentRoutes(app); // pre-identity, like index.ts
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

describe('table-level grades and grants (human door)', () => {
  let tid: string;

  it('a private table is ABSENT for a non-owner, visible to its owner and admin', async () => {
    const created = await call('alice', 'POST', '/api/tables', {
      title: 'Alice diary',
      schema: COLS,
      visibility: 'private',
    });
    expect(created.status).toBe(200);
    tid = rec(created.data).id as string;
    expect((await call('bob', 'GET', `/api/tables/${tid}`)).status).toBe(404);
    expect((await call('alice', 'GET', `/api/tables/${tid}`)).status).toBe(200);
    expect((await call('root', 'GET', `/api/tables/${tid}`)).status).toBe(200);
    const bobList = await call('bob', 'GET', '/api/tables');
    expect(tables(bobList.data).some((t) => t.id === tid)).toBe(false);
  });

  it('a READ grant opens reads, not writes — and never the declaration', async () => {
    await call('alice', 'PATCH', `/api/tables/${tid}`, {
      sharedWith: [{ principal: 'user:bob', access: 'read' }],
    });
    expect((await call('bob', 'GET', `/api/tables/${tid}`)).status).toBe(200);
    expect(tables((await call('bob', 'GET', '/api/tables')).data).some((t) => t.id === tid)).toBe(true);
    expect((await call('bob', 'POST', `/api/tables/${tid}/rows`, { values: { note: 'hi' } })).status).toBe(403);
    // a grantee never edits the shares (owner-class only)
    expect(
      (await call('bob', 'PATCH', `/api/tables/${tid}`, { sharedWith: [] })).status,
    ).toBe(403);
  });

  it('a WRITE grant writes rows; the declaration still refuses', async () => {
    await call('alice', 'PATCH', `/api/tables/${tid}`, {
      sharedWith: [{ principal: 'user:bob', access: 'write' }],
    });
    const w = await call('bob', 'POST', `/api/tables/${tid}/rows`, { id: 'b1', values: { note: 'from bob' } });
    expect(w.status).toBe(200);
    expect(rec(rec(w.data).sharing).owner, 'row owner stamps from the creating principal').toBe('user:bob');
    expect((await call('bob', 'DELETE', `/api/tables/${tid}`)).status).toBe(403);
  });

  it("the 'system' grade is owner/admin-only on the human door", async () => {
    const created = await call('alice', 'POST', '/api/tables', {
      title: 'Machine ledger',
      schema: COLS,
      visibility: 'system',
    });
    expect(created.status).toBe(200);
    expect((await call('bob', 'GET', `/api/tables/${rec(created.data).id}`)).status).toBe(404);
    expect((await call('root', 'GET', `/api/tables/${rec(created.data).id}`)).status).toBe(200);
  });
});

describe('group grants through the human door', () => {
  it('a group:<name> grant lists, reads and (with write) writes for members only', async () => {
    const created = await call('alice', 'POST', '/api/tables', {
      title: 'Managers board',
      schema: COLS,
      visibility: 'private',
      sharedWith: [{ principal: 'group:nos-managers', access: 'read' }],
    });
    expect(created.status, JSON.stringify(created.data)).toBe(200);
    const gid = rec(created.data).id as string;
    expect(tables((await call('carol', 'GET', '/api/tables')).data).some((t) => t.id === gid)).toBe(true);
    expect((await call('carol', 'GET', `/api/tables/${gid}/rows`)).status).toBe(200);
    expect((await call('dave', 'GET', `/api/tables/${gid}/rows`)).status, 'pipe-joined header').toBe(200);
    expect((await call('carol', 'POST', `/api/tables/${gid}/rows`, { values: { note: 'x' } })).status).toBe(403);
    expect((await call('bob', 'GET', `/api/tables/${gid}`)).status, 'not a member').toBe(404);
    await call('alice', 'PATCH', `/api/tables/${gid}`, {
      sharedWith: [{ principal: 'group:nos-managers', access: 'write' }],
    });
    expect((await call('carol', 'POST', `/api/tables/${gid}/rows`, { values: { note: 'x' } })).status).toBe(200);
  });

  it('a row-level group grant lights up a private table for members', async () => {
    const created = await call('alice', 'POST', '/api/tables', { title: 'One row out', schema: COLS, visibility: 'private' });
    const pid = rec(created.data).id as string;
    await call('alice', 'POST', `/api/tables/${pid}/rows`, {
      id: 'mgr',
      values: { note: 'for managers', __shared_with: [{ principal: 'group:nos-managers', access: 'read' }] },
    });
    expect(tables((await call('carol', 'GET', '/api/tables')).data).some((t) => t.id === pid)).toBe(true);
    expect(rows((await call('carol', 'GET', `/api/tables/${pid}/rows`)).data).map((r) => r.id)).toEqual(['mgr']);
    expect((await call('bob', 'GET', `/api/tables/${pid}/rows`)).status).toBe(404);
  });
});

describe('row-level narrowing, grants and the __ meta keys (human door)', () => {
  let tid: string;

  beforeAll(async () => {
    const created = await call('alice', 'POST', '/api/tables', {
      title: 'Team notes',
      schema: COLS,
      visibility: 'tier-users',
    });
    tid = rec(created.data).id as string;
    await call('alice', 'POST', `/api/tables/${tid}/rows`, { id: 'open1', values: { note: 'public note' } });
    await call('alice', 'POST', `/api/tables/${tid}/rows`, {
      id: 'secret1',
      values: { note: 'alice only', __visibility: 'private' },
    });
  });

  it('a row narrows below its table: absent for the tier reader, present for the owner', async () => {
    const bobRows = rows((await call('bob', 'GET', `/api/tables/${tid}/rows`)).data).map((r) => r.id);
    expect(bobRows).toContain('open1');
    expect(bobRows).not.toContain('secret1');
    const aliceRows = rows((await call('alice', 'GET', `/api/tables/${tid}/rows`)).data).map((r) => r.id);
    expect(aliceRows).toContain('secret1');
  });

  it('restricted rows never aggregate, for ANYONE — including the owner', async () => {
    const agg = await call('alice', 'POST', `/api/tables/${tid}/aggregate`, {
      dimensions: [],
      measures: [{ fn: 'count', column: 'note' }],
      filter: [],
    });
    expect(agg.status).toBe(200);
    expect((agg.data as Array<{ count_note?: number }>)[0]?.count_note).toBe(1); // secret1 excluded by law
  });

  it('__owner is refused; row sharing changes are owner-class only', async () => {
    expect(
      (
        await call('alice', 'POST', `/api/tables/${tid}/rows`, {
          id: 'open1',
          values: { __owner: 'user:alice' },
        })
      ).status,
    ).toBe(400);
    await call('alice', 'PATCH', `/api/tables/${tid}`, {
      sharedWith: [{ principal: 'user:bob', access: 'write' }],
    });
    // bob holds table WRITE, edits values fine — but may not re-share the row
    expect(
      (await call('bob', 'POST', `/api/tables/${tid}/rows`, { id: 'open1', values: { note: 'edited' } }))
        .status,
    ).toBe(200);
    expect(
      (
        await call('bob', 'POST', `/api/tables/${tid}/rows`, {
          id: 'open1',
          values: { __visibility: 'private' },
        })
      ).status,
    ).toBe(403);
    await call('alice', 'PATCH', `/api/tables/${tid}`, { sharedWith: [] });
  });

  it('a ROW grant on a private table: existence + exactly the granted rows', async () => {
    const created = await call('alice', 'POST', '/api/tables', {
      title: 'Mostly secret',
      schema: COLS,
      visibility: 'private',
    });
    const pid = rec(created.data).id as string;
    await call('alice', 'POST', `/api/tables/${pid}/rows`, { id: 'hidden', values: { note: 'no' } });
    await call('alice', 'POST', `/api/tables/${pid}/rows`, {
      id: 'forBob',
      values: { note: 'yes', __shared_with: [{ principal: 'user:bob', access: 'write' }] },
    });
    // the row grant lights the table up in bob's listing…
    expect(tables((await call('bob', 'GET', '/api/tables')).data).some((t) => t.id === pid)).toBe(true);
    // …but only the granted row is in the page
    const granted = rows((await call('bob', 'GET', `/api/tables/${pid}/rows`)).data).map((r) => r.id);
    expect(granted).toEqual(['forBob']);
    // write grant on the row lets bob edit IT, not create siblings
    expect(
      (await call('bob', 'POST', `/api/tables/${pid}/rows`, { id: 'forBob', values: { note: 'edited' } }))
        .status,
    ).toBe(200);
    expect(
      (await call('bob', 'POST', `/api/tables/${pid}/rows`, { id: 'new', values: { note: 'x' } })).status,
    ).toBe(403);
    // absence-safe: the hidden row's delete reads as unknown, not forbidden
    expect((await call('bob', 'DELETE', `/api/tables/${pid}/rows/hidden`)).status).toBe(404);
  });

  it('a row-only grantee pages only its rows: no cursor over hidden ones', async () => {
    const pid = rec((await call('alice', 'POST', '/api/tables', { title: 'Paged', schema: COLS, visibility: 'private' })).data).id as string;
    await call('alice', 'POST', `/api/tables/${pid}/rows`, { id: 'h1', values: { note: 'no' } });
    await call('alice', 'POST', `/api/tables/${pid}/rows`, {
      id: 'g1',
      values: { note: 'yes', __shared_with: [{ principal: 'user:bob', access: 'read' }] },
    });
    await call('alice', 'POST', `/api/tables/${pid}/rows`, { id: 'h2', values: { note: 'no' } });
    for (const q of ['order=stable', '', 'sort_column=note']) {
      const r = await call('bob', 'GET', `/api/tables/${pid}/rows?limit=1&${q}`);
      expect(rows(r.data).map((x) => x.id), q).toEqual(['g1']);
      expect(rec(r.data).nextCursor, q).toBeNull();
    }
  });

  it('a tier reader pages only readable rows: no cursor over a narrowed one', async () => {
    const pid = rec((await call('alice', 'POST', '/api/tables', { title: 'Graded', schema: COLS, visibility: 'tier-users' })).data).id as string;
    await call('alice', 'POST', `/api/tables/${pid}/rows`, { id: 'h1', values: { note: 'no', __visibility: 'private' } });
    await call('alice', 'POST', `/api/tables/${pid}/rows`, { id: 'g1', values: { note: 'yes' } });
    await call('alice', 'POST', `/api/tables/${pid}/rows`, { id: 'h2', values: { note: 'no', __visibility: 'tier-managers' } });
    for (const q of ['order=stable', '', 'sort_column=note']) {
      const r = await call('bob', 'GET', `/api/tables/${pid}/rows?limit=1&${q}`);
      expect(rows(r.data).map((x) => x.id), q).toEqual(['g1']);
      expect(rec(r.data).nextCursor, q).toBeNull();
    }
    // carol (managers) reads h2 too, never the private h1
    const all = await call('carol', 'GET', `/api/tables/${pid}/rows?order=stable`);
    expect(rows(all.data).map((x) => x.id)).toEqual(['g1', 'h2']);
  });

  it('a rowRef into a row it cannot read answers like a missing one', async () => {
    const target = rec((await call('alice', 'POST', '/api/tables', { title: 'Target', schema: COLS, visibility: 'tier-users' })).data).id as string;
    await call('alice', 'POST', `/api/tables/${target}/rows`, { id: 't1', values: { note: 'open' } });
    await call('alice', 'POST', `/api/tables/${target}/rows`, { id: 'tp', values: { note: 'mine', __visibility: 'private' } });
    const peer = { key: 'peer', label: 'Peer', kind: 'rowRef', role: 'dimension', required: false, refTable: target, refDisplay: 'note' };
    const created = await call('bob', 'POST', '/api/tables', { title: 'Refs', schema: { columns: [...COLS.columns, peer] }, visibility: 'tier-users' });
    expect(created.status).toBe(200);
    const refs = rec(created.data).id as string;
    for (const id of ['tp', 'nope']) {
      const res = await fetch(`${base}/api/tables/${refs}/rows`, {
        method: 'POST',
        headers: { ...USERS.bob, 'content-type': 'application/json' },
        body: JSON.stringify({ values: { note: 'probe', peer: id } }),
      });
      expect(res.status, id).toBe(400);
      expect(((await res.json()) as { error?: string }).error, id).toBe(`column 'peer' references ${target}.${id}, which does not exist`);
    }
    expect((await call('bob', 'POST', `/api/tables/${refs}/rows`, { values: { peer: 't1' } })).status).toBe(200);
    // root (admin) stored tp on r1: bob re-sending the value it holds is no probe
    expect((await call('root', 'POST', `/api/tables/${refs}/rows`, { id: 'r1', values: { peer: 'tp' } })).status).toBe(200);
    expect((await call('bob', 'POST', `/api/tables/${refs}/rows`, { id: 'r1', values: { note: 'again', peer: 'tp' } })).status).toBe(200);
  });
});

describe('declaration PATCH keeps the CORPUS in sync (card + projected rows)', () => {
  let tid: string;

  beforeAll(async () => {
    const created = await call('alice', 'POST', '/api/tables', {
      title: 'Projected notes',
      schema: COLS,
      visibility: 'shared',
      anchors: ['04.11'],
      graph: { mode: 'rows', node: { labelColumn: 'note', kind: 'record' }, edges: [] },
    });
    expect(created.status).toBe(200);
    tid = rec(created.data).id as string;
    await call('alice', 'POST', `/api/tables/${tid}/rows`, { id: 'p1', values: { note: 'projected row' } });
  });

  it('a visibility-only PATCH to private removes card AND rows from getVisibleObjects', async () => {
    // The card and each projected row object carry their OWN visibility
    // column; a bare data_tables UPDATE left them on the old scope — the
    // narrowed table stayed readable in /explore, search and the agent
    // surface until an unrelated schema write happened to resync.
    const visibleTo = (userId: string) =>
      dbm.getVisibleObjects(userId, false, ['nos-users']).map((o) => o.id);
    expect(visibleTo('bob')).toContain(`table-${tid}`);
    expect(visibleTo('bob')).toContain(`table-${tid}:row-p1`);

    const patched = await call('alice', 'PATCH', `/api/tables/${tid}`, { visibility: 'private' });
    expect(patched.status).toBe(200);

    const bobSees = visibleTo('bob');
    expect(bobSees).not.toContain(`table-${tid}`);
    expect(bobSees).not.toContain(`table-${tid}:row-p1`);
    // …while the owner keeps their own objects.
    const ownerId = dbm.getObject(`table-${tid}`)!.userId!;
    expect(visibleTo(ownerId)).toContain(`table-${tid}:row-p1`);
  });

  it('a view-only PATCH preserves the card anchors', async () => {
    const nodeRefs = () =>
      ((dbm.getObject(`table-${tid}`)!.links ?? []) as Array<{ kind: string; ref: string }>)
        .filter((l) => l.kind === 'node')
        .map((l) => l.ref);
    expect(nodeRefs()).toContain('04.11');
    // Passing [] here (instead of undefined) made syncCard REPLACE the
    // anchors with nothing — the table and all its rows dropped to unfiled.
    const patched = await call('alice', 'PATCH', `/api/tables/${tid}`, {
      view: { style: 'grid', titleColumn: 'note' },
    });
    expect(patched.status).toBe(200);
    expect(nodeRefs()).toContain('04.11');
  });
});

describe('agent door: phase-1 plumbing, no subtraction', () => {
  it('stamps the agent principal, stores patches, returns __sharing, refuses nothing', async () => {
    const mk = await fetch(`${base}/agent/v1/tables`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer rw-test-token',
        'x-keap-agent': 'seeder',
      },
      body: JSON.stringify({
        slug: 'agent-share-t',
        title: 'Agent table',
        columns: COLS.columns,
        visibility: 'private',
        sharedWith: [{ principal: 'agent:librarian', access: 'read' }],
      }),
    });
    expect(mk.status).toBe(200);
    const up = await fetch(`${base}/agent/v1/tables/agent-share-t/rows`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: 'Bearer rw-test-token',
        'x-keap-agent': 'seeder',
      },
      body: JSON.stringify({ note: 'row', __visibility: 'private', __id: 'r1' }),
    });
    const upJson = rec(await up.json());
    expect(up.status, JSON.stringify(upJson)).toBe(200);
    const listing = rec(
      await (
        await fetch(`${base}/agent/v1/tables/agent-share-t/rows`, {
          headers: { authorization: 'Bearer rw-test-token' },
        })
      ).json(),
    );
    const row = rows(listing.data).find((r) => r.__id === 'r1');
    expect(row?.__sharing?.owner).toBe('agent:seeder');
    expect(row?.__sharing?.visibility).toBe('private');
    expect(upJson.success).toBe(true); // phase 1: stored, never refused
  });
});

describe('agent door: the sharing-only reconcile route', () => {
  // A create_only table is never re-POSTed by the nOS seeder, so its ACL had
  // no path to change after the first converge. This route sets sharedWith
  // and nothing else, and says honestly whether anything changed.
  const share = (slug: string, body: unknown, token = 'rw-test-token', agent = 'seeder') =>
    fetch(`${base}/agent/v1/tables/${slug}/sharing`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: `Bearer ${token}`, 'x-keap-agent': agent },
      body: JSON.stringify(body),
    }).then(async (r) => ({ status: r.status, data: rec(rec(await r.json()).data) }));
  const grant = [{ principal: 'group:nos-managers', access: 'read' }];

  beforeAll(async () => {
    const mk = await fetch(`${base}/agent/v1/tables`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', authorization: 'Bearer rw-test-token' },
      body: JSON.stringify({ slug: 'seeded-only', title: 'Seeded', columns: COLS.columns, visibility: 'private' }),
    });
    expect(mk.status).toBe(200);
  });

  it('sets the ACL, reports changed, and is idempotent', async () => {
    const first = await share('seeded-only', { sharedWith: grant });
    expect(first.status).toBe(200);
    expect(first.data).toMatchObject({ changed: true, sharedWith: grant, changedBy: 'agent:seeder' });
    expect((await share('seeded-only', { sharedWith: grant })).data.changed).toBe(false);
    // the grant is live for a member on the human door
    expect((await call('carol', 'GET', '/api/tables/seeded-only')).status).toBe(200);
    expect((await call('bob', 'GET', '/api/tables/seeded-only')).status).toBe(404);
  });

  it('order of entries is not a change', async () => {
    const two = [
      { principal: 'user:bob', access: 'read' },
      { principal: 'group:nos-managers', access: 'write' },
    ];
    expect((await share('seeded-only', { sharedWith: two })).data.changed).toBe(true);
    expect((await share('seeded-only', { sharedWith: [...two].reverse() })).data.changed).toBe(false);
  });

  it('[] clears; the columns are untouched', async () => {
    const get = async () =>
      rec(
        rec(
          await (await fetch(`${base}/agent/v1/tables/seeded-only`, { headers: { authorization: 'Bearer ro-test-token' } })).json(),
        ).data,
      );
    const before = await get();
    expect((await share('seeded-only', { sharedWith: [] })).data.changed).toBe(true);
    const after = await get();
    expect(after.sharedWith).toEqual([]);
    expect(after.schema).toEqual(before.schema);
  });

  it('records which agent last changed the ACL; a no-op keeps the record', async () => {
    const g = [{ principal: 'group:nos-users', access: 'read' }];
    const set = await share('seeded-only', { sharedWith: g }, 'rw-test-token', 'curator');
    expect(set.data).toMatchObject({ changed: true, changedBy: 'agent:curator' });
    expect(typeof set.data.changedAt).toBe('number');
    const noop = await share('seeded-only', { sharedWith: g }, 'rw-test-token', 'other');
    expect(noop.data).toMatchObject({ changed: false, changedBy: 'agent:curator', changedAt: set.data.changedAt });
  });

  it("refuses a table the agent seeder does not own (a person's table)", async () => {
    const mk = await call('alice', 'POST', '/api/tables', { title: 'Alice private', schema: COLS, visibility: 'private' });
    expect(mk.status).toBe(200);
    const id = String(rec(mk.data).id);
    const r = await share(id, { sharedWith: [{ principal: 'group:nos-users', access: 'write' }] });
    expect(r.status).toBe(403);
    expect(rec((await call('alice', 'GET', `/api/tables/${id}`)).data).sharedWith ?? []).toEqual([]);
  });

  it('refuses RO, an unknown table, a bad principal and a missing body', async () => {
    expect((await share('seeded-only', { sharedWith: grant }, 'ro-test-token')).status).toBe(403);
    expect((await share('no-such-table', { sharedWith: grant })).status).toBe(404);
    expect((await share('seeded-only', { sharedWith: [{ principal: 'group:*', access: 'read' }] })).status).toBe(400);
    expect((await share('seeded-only', {})).status).toBe(400);
  });
});

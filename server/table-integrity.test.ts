import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * Refs and schema reconcile keep rows writable (review 2026-12-11, probes D/C/REC).
 *
 * D:   dropping a table that another table restricts on removed the target rows
 *      and the edges, leaving the referrer pointing at nothing.
 * C:   'acme ' passed the existence check (trimmed) but was stored and mirrored
 *      untrimmed, so deleting party/acme was allowed under a live reference.
 * REC: tightening a column to required over rows without it left every such row
 *      unwritable — any later patch failed validation on the merged row.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-integrity-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
process.env.KEAP_AGENT_TOKEN_RW = 'rw-test-token';
process.env.KEAP_AGENT_TOKEN_RO = 'ro-test-token';
delete process.env.KEAP_PROXY_SHARED_SECRET;

let server: http.Server;
let base: string;
let tbl: typeof import('./tables');
const OWNER = 'test-owner';

async function call(who: 'agent' | 'root', method: string, p: string, body?: unknown) {
  const auth: Record<string, string> =
    who === 'agent'
      ? { authorization: 'Bearer rw-test-token', 'x-keap-agent': 'seeder' }
      : { 'x-authentik-username': 'root', 'x-authentik-groups': 'nos-admins' };
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...auth, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { error?: string };
  return { status: res.status, error: json.error ?? '' };
}

const text = (key: string, required = false) => ({ key, label: key, kind: 'text', role: 'attribute', required });
const ref = (key: string, refTable: string) => ({
  key, label: key, kind: 'rowRef', role: 'dimension', required: false, refTable, onDelete: 'restrict',
});
const seed = (slug: string, columns: unknown[]) =>
  call('agent', 'POST', '/agent/v1/tables', { slug, title: slug, columns, visibility: 'private' });

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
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
});

afterAll(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('probe D: a restricted table may not be dropped', () => {
  it('DELETE party2 while inv2 restricts answers 409 and keeps everything', async () => {
    expect((await seed('party2', [text('name')])).status).toBe(200);
    expect((await seed('inv2', [text('number'), ref('customer', 'party2')])).status).toBe(200);
    await tbl.storeFor('libsql').upsertRow('party2', 'p1', { name: 'P1' }, OWNER);
    await tbl.storeFor('libsql').upsertRow('inv2', 'i1', { number: '1', customer: 'p1' }, OWNER);

    const r = await call('root', 'DELETE', '/api/tables/party2');
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/referenced by 1 row\(s\), first: inv2\.customer/);
    expect(tbl.getTable('party2')).toBeTruthy();
    expect(await tbl.storeFor('libsql').getRow('party2', 'p1')).toBeTruthy();
    expect(tbl.referencesTo('party2', 'p1')).toHaveLength(1);
  });

  it('drops in order: the referrer first, then the target', async () => {
    expect((await call('root', 'DELETE', '/api/tables/inv2')).status).toBe(200);
    expect((await call('root', 'DELETE', '/api/tables/party2')).status).toBe(200);
    expect(tbl.getTable('party2')).toBeFalsy();
  });

  it('a self-referencing table still drops', async () => {
    expect((await seed('tree', [text('name'), ref('parent', 'tree')])).status).toBe(200);
    await tbl.storeFor('libsql').upsertRow('tree', 'root', { name: 'r' }, OWNER);
    await tbl.storeFor('libsql').upsertRow('tree', 'leaf', { name: 'l', parent: 'root' }, OWNER);
    expect((await call('root', 'DELETE', '/api/tables/tree')).status).toBe(200);
  });
});

describe('probe C: a rowRef id is trimmed before it is checked, stored and mirrored', () => {
  it("stores 'acme ' as 'acme' and then refuses to delete party/acme", async () => {
    await seed('party3', [text('name')]);
    await seed('inv3', [text('number'), ref('customer', 'party3')]);
    await tbl.storeFor('libsql').upsertRow('party3', 'acme', { name: 'ACME' }, OWNER);
    const row = await tbl.storeFor('libsql').upsertRow('inv3', 'i1', { number: '1', customer: 'acme ' }, OWNER);
    expect(row.values.customer).toBe('acme');
    expect(tbl.referencesTo('party3', 'acme')).toHaveLength(1);
    await expect(tbl.storeFor('libsql').deleteRow('party3', 'acme', OWNER)).rejects.toThrow(/referenced by 1 row/);
  });
});

describe('probe REC: a reconcile may not leave stored rows invalid', () => {
  it('tightening owner to required answers 409 naming r1, and the schema stays', async () => {
    await seed('rec', [text('name'), text('owner')]);
    await tbl.storeFor('libsql').upsertRow('rec', 'r1', { name: 'one' }, OWNER);
    await tbl.storeFor('libsql').upsertRow('rec', 'r2', { name: 'two', owner: 'me' }, OWNER);

    const r = await seed('rec', [text('name'), text('owner', true)]);
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/stored rows would be invalid/);
    expect(r.error).toContain('r1');
    expect(r.error).not.toContain('r2');
    expect(tbl.getTable('rec')!.schema.columns.find((c) => c.key === 'owner')!.required).toBe(false);
  });

  it('the human PATCH door answers the same 409', async () => {
    const r = await call('root', 'PATCH', '/api/tables/rec', {
      schema: { columns: [text('name'), text('owner', true)] },
    });
    expect(r.status).toBe(409);
    expect(r.error).toContain('r1');
  });

  // Operator ruling 2026-12-11: ANY stored row failing the new schema refuses,
  // not only errors the new schema adds.
  const status = (options: string[]) => ({ ...text('status'), kind: 'select', options });
  it('a row already invalid refuses a reseed that tightens another column', async () => {
    await seed('legacy', [status(['open', 'done']), text('note')]);
    await tbl.storeFor('libsql').upsertRow('legacy', 'ok', { status: 'open', note: 'n' }, OWNER);
    // 'stale' left the options before this check existed: seeded by SQL, the only way in.
    const { getDb } = await import('./db');
    getDb()
      .prepare('INSERT INTO table_rows (table_id, row_id, data, updated_by) VALUES (?, ?, ?, ?)')
      .run('legacy', 'old', JSON.stringify({ status: 'stale', note: 'n' }), OWNER);
    const r = await seed('legacy', [status(['open', 'done']), text('note', true)]);
    expect(r.status).toBe(409);
    expect(r.error).toMatch(/stored rows would be invalid \(old\)/);
  });

  it('an unchanged reseed over all-valid rows stays 200', async () => {
    await seed('clean', [status(['open', 'done']), text('note')]);
    await tbl.storeFor('libsql').upsertRow('clean', 'c1', { status: 'done', note: 'n' }, OWNER);
    expect((await seed('clean', [status(['open', 'done']), text('note')])).status).toBe(200);
  });
});

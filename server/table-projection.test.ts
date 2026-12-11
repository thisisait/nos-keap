import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * Row projection cost and ownership (review 2026-12-11).
 *
 * MEASURED on v2.1.0: every row write re-read EVERY knowledge object (bodies
 * included) to find the table's prior projections and re-saved every row; an
 * erase forget of N rows rebuilt and checkpointed N times; a drop left the row
 * objects behind; an object pre-created at a projected id kept its creator as
 * owner; and a table past ROW_OBJECT_CAP silently projected a subset.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-projection-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_HIPPOCAMPUS_KEYS = 'alice:key-alice';
delete process.env.KEAP_OLLAMA_URL;
delete process.env.KEAP_RUSTFS_ENDPOINT;

let db: typeof import('./db');
let tables: typeof import('./tables');
let server: http.Server;
let base = '';

const OWNER = 'u-owner';
const COLUMNS = [
  { key: 'title', label: 'Title', kind: 'text', role: 'attribute' },
  { key: 'note', label: 'Note', kind: 'text', role: 'attribute' },
];
const GRAPH = { mode: 'rows', node: { labelColumn: 'title', kind: 'idea' }, edges: [] };

function create(id: string, extra: Record<string, unknown> = {}) {
  return tables.storeFor('libsql').createTable(OWNER, {
    id,
    title: id,
    schema: { columns: COLUMNS, ...extra } as never,
    graph: GRAPH as never,
    visibility: 'private',
    sharedWith: [],
  } as never);
}

/** Rows straight into table_rows — fixtures, not the write path under test. */
function seedRows(table: string, n: number) {
  const ins = db.getDb().prepare('INSERT INTO table_rows (table_id, row_id, data, updated_by) VALUES (?, ?, ?, ?)');
  db.getDb().transaction(() => {
    for (let i = 0; i < n; i++) ins.run(table, `r${i}`, JSON.stringify({ title: `Row ${i}` }), OWNER);
  })();
  tables.refreshRowCount(table);
}

beforeAll(async () => {
  db = await import('./db');
  await db.initDb();
  (await import('./search')).ensureCorpusFts();
  tables = await import('./tables');
  const { default: express } = await import('express');
  const { registerHippocampusRoutes } = await import('./hippocampus');
  const app = express();
  registerHippocampusRoutes(app);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;
});

afterAll(() => {
  server?.close();
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('a row write re-projects one row', () => {
  it('a 50-row table: one upsert saves one row object and never scans every object', async () => {
    await create('fifty');
    seedRows('fifty', 50);
    tables.syncRows(tables.getTable('fifty')!);
    expect(db.getObject('table-fifty:row-r49')).toBeTruthy();

    const save = vi.spyOn(db, 'saveObject');
    const scan = vi.spyOn(db, 'getObjects');
    try {
      await tables.storeFor('libsql').upsertRow('fifty', 'r7', { note: 'touched' }, OWNER);
      const rowSaves = save.mock.calls.filter(([, o]) => o.id.startsWith('table-fifty:row-'));
      expect(rowSaves.map(([, o]) => o.id)).toEqual(['table-fifty:row-r7']);
      expect(scan).not.toHaveBeenCalled();
    } finally {
      save.mockRestore();
      scan.mockRestore();
    }
    expect(db.getObject('table-fifty:row-r7')?.body).toContain('touched');
  });
});

describe('a projected id belongs to the table', () => {
  it('an object squatted at table-t:row-x is owned by the table owner after the sync', async () => {
    // After the create: a create-time full sync retracts unknown ids, so the
    // squat that matters is the one placed between create and first write.
    await create('t');
    db.saveObject('mallory', { id: 'table-t:row-x', type: 'note', title: 'squat', visibility: 'shared' });
    await tables.storeFor('libsql').upsertRow('t', 'x', { title: 'Real row' }, OWNER);
    const o = db.getObject('table-t:row-x');
    expect(o?.userId).toBe(OWNER);
    expect(o?.title).toBe('Real row');
    expect(o?.visibility).toBe('private');
  });
});

describe('a projected id belongs to the table (promotion door)', () => {
  it("a promotion draft may not pin an id under 'table-'", async () => {
    const { propose } = await import('./promotions');
    expect(() => propose('no-such-capture', { id: 'table-t', type: 'note', title: 'take' }, undefined, 'mallory')).toThrow(
      /table-/,
    );
  });
});

describe('drop', () => {
  it('removes the row objects with the table (probe B)', async () => {
    await create('proj');
    await tables.storeFor('libsql').upsertRow('proj', 'p1', { title: 'Probe' }, OWNER);
    expect(db.getObject('table-proj:row-p1')).toBeTruthy();
    await tables.storeFor('libsql').dropTable('proj');
    expect(db.getObject('table-proj')).toBeFalsy();
    expect(db.getObject('table-proj:row-p1'), 'a dropped table left its row object').toBeFalsy();
  });
});

describe('past ROW_OBJECT_CAP', () => {
  it('the upsert response and the card say projectionCapped', async () => {
    await create('big');
    seedRows('big', tables.ROW_OBJECT_CAP);
    const below = await tables.storeFor('libsql').upsertRow('big', 'r0', { note: 'at the cap' }, OWNER);
    expect((below as { projectionCapped?: boolean }).projectionCapped).toBeUndefined();

    const row = await tables.storeFor('libsql').upsertRow('big', 'one-more', { title: 'Over' }, OWNER);
    expect(tables.getTable('big')!.rowCount).toBe(tables.ROW_OBJECT_CAP + 1);
    expect((row as { projectionCapped?: boolean }).projectionCapped).toBe(true);
    expect(db.getObject('table-big')?.frontmatter?.projectionCapped).toBe(true);
    // The row past the cap is not projected — the flag says so instead.
    expect(db.getObject('table-big:row-one-more')).toBeFalsy();
  });
});

describe('hippocampus forget on an erase table', () => {
  it('30 rows forgotten in one request checkpoint once', async () => {
    await tables.storeFor('libsql').createTable(OWNER, {
      id: 'engram',
      title: 'Engram',
      schema: {
        columns: [
          { key: 'agent', label: 'Agent', kind: 'text', role: 'dimension', required: true },
          { key: 'scope', label: 'Scope', kind: 'text', role: 'dimension', required: true },
          { key: 'text', label: 'Text', kind: 'text', role: 'attribute', required: true },
        ],
        history: { onDelete: 'erase' },
      } as never,
      graph: { mode: 'rows', node: { labelColumn: 'text' }, edges: [] } as never,
      visibility: 'private',
      sharedWith: [],
    } as never);
    const store = tables.storeFor('libsql');
    for (let i = 0; i < 30; i++) {
      await store.upsertRow('engram', `e${i}`, { agent: 'alice', scope: 's', text: `memory ${i}` }, 'agent:alice');
    }
    expect(db.getObject('table-engram:row-e0')).toBeTruthy();

    const pragma = vi.spyOn(db.getDb(), 'pragma');
    let res: Response;
    try {
      res = await fetch(`${base}/hippocampus/v1/forget`, {
        method: 'POST',
        headers: { authorization: 'Bearer key-alice', 'content-type': 'application/json' },
        body: JSON.stringify({ scope: 's', confirm_all: true, cascade: 'redact_events' }),
      });
      const checkpoints = pragma.mock.calls.filter(([p]) => String(p).startsWith('wal_checkpoint'));
      expect(checkpoints).toHaveLength(1);
    } finally {
      pragma.mockRestore();
    }
    expect(res.status).toBe(200);
    expect(((await res.json()) as { deleted: { events: number } }).deleted.events).toBe(30);
    expect(tables.getTable('engram')!.rowCount).toBe(0);
    expect(db.getObject('table-engram:row-e0')).toBeFalsy();
    const tomb = db
      .getDb()
      .prepare("SELECT op, data FROM table_row_history WHERE table_id = 'engram' AND row_id = 'e3'")
      .all();
    expect(tomb).toEqual([{ op: 'delete', data: null }]);
  });
});

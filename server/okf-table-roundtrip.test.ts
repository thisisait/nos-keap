import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * OKF round trip with a table (review 2026-12-11, KF3): the export carried the
 * table card and projected row objects ('table-' ids); import saved a capture
 * for each, then propose() threw on the reserved id, leaving orphan captures.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-okftable-'));
process.env.KEAP_DATA_DIR = TMP;
delete process.env.KEAP_OLLAMA_URL;
delete process.env.KEAP_RUSTFS_ENDPOINT;

let db: typeof import('./db');
let okf: typeof import('./okf');

const OWNER = 'u-owner';

beforeAll(async () => {
  db = await import('./db');
  await db.initDb();
  (await import('./search')).ensureCorpusFts();
  const tables = await import('./tables');
  okf = await import('./okf');
  await tables.storeFor('libsql').createTable(OWNER, {
    id: 'ideas',
    title: 'Ideas',
    schema: { columns: [{ key: 'title', label: 'Title', kind: 'text', role: 'attribute' }] },
    graph: { mode: 'rows', node: { labelColumn: 'title', kind: 'idea' }, edges: [] },
    visibility: 'private',
    sharedWith: [],
  } as never);
  db.getDb()
    .prepare('INSERT INTO table_rows (table_id, row_id, data, updated_by) VALUES (?, ?, ?, ?)')
    .run('ideas', 'r1', JSON.stringify({ title: 'Row one' }), OWNER);
  tables.refreshRowCount('ideas');
  tables.syncRows(tables.getTable('ideas')!);
  db.saveObject(OWNER, { id: 'note-1', type: 'note', title: 'Plain note', tags: [], links: [], visibility: 'private' } as never);
});

afterAll(() => fs.rmSync(TMP, { recursive: true, force: true }));

describe('OKF round trip with a table', () => {
  it('imports without errors and leaves no capture behind a failed proposal', () => {
    expect(db.getObject('table-ideas')).toBeTruthy();
    expect(db.getObject('table-ideas:row-r1')).toBeTruthy();
    const zip = okf.exportBundle(OWNER, true);
    // A clean target: nothing of the source left in the corpus.
    for (const o of db.getObjects(OWNER, true)) db.deleteObject(o.id);

    const report = okf.importBundle(zip, 'moderator');
    expect(report.errors).toEqual([]);
    expect(report.queued).toBe(1);
    const captures = db.getAllMetadataApi('', true).filter((c) => c.id.startsWith('okf-'));
    expect(captures).toHaveLength(report.queued);
  });
});

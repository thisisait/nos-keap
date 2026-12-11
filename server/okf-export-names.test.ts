import { beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { unzipSync, strFromU8 } from 'fflate';

/**
 * OKF export names each file by the FULL id, not id.slice(0, 8): projected
 * rows ('table-…') and fs mirrors ('fsm:m-…') share their first 8 chars, so
 * same-titled cards overwrote each other in the zip while the README still
 * counted every object.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-okfnames-'));
process.env.KEAP_DATA_DIR = TMP;

let db: typeof import('./db');
let okf: typeof import('./okf');

beforeAll(async () => {
  db = await import('./db');
  await db.initDb();
  okf = await import('./okf');
  for (const id of ['table-hosting-1', 'table-hosting-2', 'table-hosting-3']) {
    db.saveObject('alice', { id, type: 'row', title: 'Hosting', tags: [], links: [], visibility: 'private' } as never);
  }
});

describe('OKF export file names', () => {
  it('writes one file per object and counts what it wrote', () => {
    const entries = unzipSync(okf.exportBundle('alice', false));
    const objects = Object.keys(entries).filter((n) => n.startsWith('objects/'));
    expect(objects).toHaveLength(3);
    expect(strFromU8(entries['README.md'])).toContain('Exported 3 knowledge object(s)');
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * corpus_fts is kept by the writers, not rebuilt per write.
 *
 * MEASURED (review 2026-12-11): every object/capture/note write marked the
 * corpus dirty and the next search re-derived the WHOLE index (and hashed
 * every text) under the write lock — a sync pass turned each search into a
 * full rebuild. And the server opened with no busy timeout, so a write that
 * met another connection's transaction (ingest, a backup) failed at once.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-fts-inc-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
delete process.env.KEAP_PROXY_SHARED_SECRET;
delete process.env.KEAP_OLLAMA_URL;

let server: http.Server;
let base: string;
let dbm: typeof import('./db');
let search: typeof import('./search');

const ROOT = { 'x-authentik-username': 'root', 'x-authentik-groups': 'nos-admins' };

async function call(method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...ROOT, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  return res.status;
}

async function hitIds(q: string): Promise<string[]> {
  return (await search.hybridSearch(q, ['object'], 10)).hits.map((h) => h.refId);
}

beforeAll(async () => {
  dbm = await import('./db');
  await dbm.initDb();
  search = await import('./search');
  search.ensureCorpusFts(); // boot
  const { default: express } = await import('express');
  const { registerApiRoutes } = await import('./routes');
  const { identityMiddleware } = await import('./identity');
  const app = express();
  app.use(express.json());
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

describe('corpus_fts after boot', () => {
  it('finds a saved object with no full rebuild, and loses it on delete', async () => {
    const rebuild = vi.spyOn(dbm, 'rebuildCorpusFts');
    expect(await call('POST', '/api/objects', { id: 'o-quokka', type: 'note', title: 'Quokka census' })).toBe(200);
    expect(await hitIds('quokka')).toEqual(['o-quokka']);

    // A second save replaces the entry: the old text no longer matches.
    expect(await call('POST', '/api/objects', { id: 'o-quokka', type: 'note', title: 'Wombat census' })).toBe(200);
    expect(await hitIds('quokka')).toEqual([]);
    expect(await hitIds('wombat')).toEqual(['o-quokka']);

    expect(await call('DELETE', '/api/objects/o-quokka')).toBe(200);
    expect(await hitIds('wombat')).toEqual([]);
    expect(rebuild, 'a write after boot re-derived the whole corpus index').not.toHaveBeenCalled();
    rebuild.mockRestore();
  });
});

describe('the server connection', () => {
  it('waits for another writer instead of failing at once', async () => {
    // A second connection in another PROCESS (the driver is synchronous: a
    // same-thread holder could never commit while this write waits).
    const holder = spawn(
      process.execPath,
      [
        '-e',
        `const D = require('libsql'); const d = new D(process.argv[1]);
         d.exec('BEGIN IMMEDIATE'); d.exec("INSERT INTO app_settings (user_id, key, value, updated_at) VALUES ('system', 'fts-inc-holder', 'x', 0)");
         console.log('ready'); setTimeout(() => { d.exec('COMMIT'); d.close(); }, 400);`,
        path.join(TMP, 'keap.db'),
      ],
      { cwd: path.resolve(__dirname, '..'), stdio: ['ignore', 'pipe', 'inherit'] },
    );
    const exited = new Promise((resolve) => holder.on('exit', resolve));
    await new Promise<void>((resolve, reject) => {
      holder.stdout.on('data', (b: Buffer) => b.toString().includes('ready') && resolve());
      holder.on('exit', () => reject(new Error('holder exited before taking the lock')));
    });
    const t0 = Date.now();
    dbm.saveObject('root', { id: 'o-busy', type: 'note', title: 'Waited write' });
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(dbm.getObject('o-busy')?.title).toBe('Waited write');
    await exited;
    // libsql returns pragma rows as objects even with { simple: true }.
    const pragma = (name: string) => Object.values((dbm.getDb().pragma(name) as object[])[0])[0];
    expect(pragma('busy_timeout')).toBe(1500);
    expect(Number(pragma('journal_size_limit'))).toBeGreaterThan(0);
  });
});

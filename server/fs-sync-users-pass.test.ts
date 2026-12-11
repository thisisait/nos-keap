import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

/**
 * The users pass on a big estate: it must not haul every object (bodies and
 * all) through getObjects on each tick, and one unreadable users/<uid> dir
 * must not throw out of the pass (it used to: boot crashed, the interval
 * tick threw, lastRun kept the previous healthy result).
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-fsusers-'));
const USERS = path.join(TMP, 'users');
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_USER_FILES_DIR = USERS;

vi.mock('./db', async (importOriginal) => {
  const m = await importOriginal<typeof import('./db')>();
  return { ...m, getObjects: vi.fn(m.getObjects) };
});

let db: typeof import('./db');
let fsSync: typeof import('./fs-sync');

const write = (rel: string, body: string) => {
  const p = path.join(USERS, rel);
  fs.mkdirSync(path.dirname(p), { recursive: true });
  fs.writeFileSync(p, body);
};

beforeAll(async () => {
  write('alice/documents/a.md', '# a');
  write('alice/documents/sub/b.txt', 'b');
  write('alice/inbox/c.md', 'c');
  db = await import('./db');
  await db.initDb();
  const seed = db.getDb().transaction(() => {
    for (let i = 0; i < 5000; i++) {
      db.saveObject('bob', { id: `note-${i}`, type: 'page', title: `n${i}`, body: 'x'.repeat(2000), frontmatter: { source: 'manual' } });
    }
  });
  seed();
  fsSync = await import('./fs-sync');
});

afterAll(() => {
  try { fs.chmodSync(path.join(USERS, 'carol'), 0o755); } catch { /* already restored */ }
  fs.rmSync(TMP, { recursive: true, force: true });
});

describe('fs-sync users pass', () => {
  it('mirrors the tree without calling getObjects, and reports phase timings', () => {
    vi.mocked(db.getObjects).mockClear();
    const r = fsSync.syncAllFs()!.users!;
    expect(db.getObjects).not.toHaveBeenCalled();
    expect(r.upserted).toBe(3);
    for (const k of ['tookMsWalk', 'tookMsIndex', 'tookMsUpsert', 'tookMsPrune'] as const) {
      expect(typeof r[k]).toBe('number');
    }
    const again = fsSync.syncAllFs()!.users!;
    expect(again.unchanged).toBe(3);
    expect(again.upserted).toBe(0);
    expect(db.getObjects).not.toHaveBeenCalled();
  });

  it.skipIf(process.getuid?.() === 0)('an unreadable users/<uid> dir does not throw; lastRun records it', () => {
    write('carol/documents/d.md', 'd');
    const carol = path.join(USERS, 'carol');
    fs.chmodSync(carol, 0o000);
    try {
      expect(() => fsSync.syncAllFs()).not.toThrow();
      const last = fsSync.fsSyncStatus().lastRun!;
      expect(last.result.error).toMatch(/carol/);
      expect(db.getObjectSyncIndex('alice').size).toBe(3); // nothing pruned
    } finally {
      fs.chmodSync(carol, 0o755);
      fs.rmSync(carol, { recursive: true, force: true });
    }
  });

  it('a vanished users/<uid> dir still trips the prune refusal (mirrors kept)', () => {
    fs.renameSync(path.join(USERS, 'alice'), path.join(TMP, 'alice-away'));
    const r = fsSync.syncAllFs()!.users!;
    expect(r.pruneRefused).toBe(true);
    expect(r.removed).toBe(0);
    expect(db.getObjectSyncIndex('alice').size).toBe(3);
  });
});

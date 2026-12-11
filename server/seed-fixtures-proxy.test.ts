import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';
// @ts-expect-error -- plain .mjs deploy script, no type declarations
import { seedHeaders } from '../deploy/seed-fixtures.mjs';

/**
 * The opt-in demo seed talks to the loopback /api door. Once nOS sets
 * KEAP_PROXY_SHARED_SECRET, that door 401s any caller without
 * x-keap-proxy-secret, so the seed must send it (same contract as nOS
 * keap_api.proxy_header()) — and must send nothing when the env is unset.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-seed-proxy-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';

let server: http.Server;
let base: string;

beforeAll(async () => {
  process.env.KEAP_PROXY_SHARED_SECRET = 's';
  const db = await import('./db');
  await db.initDb();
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
  delete process.env.KEAP_PROXY_SHARED_SECRET;
});

describe('seed-fixtures proxy secret', () => {
  it('passes the proxy door when KEAP_PROXY_SHARED_SECRET is set', async () => {
    const res = await fetch(`${base}/api/tables`, {
      method: 'POST',
      headers: seedHeaders({ KEAP_PROXY_SHARED_SECRET: 's' }),
      body: JSON.stringify({
        id: 'f1000000-0000-4000-8000-0000000000aa',
        title: 'Seed probe',
        visibility: 'private',
        driver: 'libsql',
        schema: { columns: [{ key: 'note', label: 'Note', kind: 'text', role: 'attribute' }] },
      }),
    });
    const json = (await res.json()) as { success?: boolean; error?: string };
    expect(json.error).toBeUndefined();
    expect(res.status).toBe(200);
    expect(json.success).toBe(true);
  });

  it('sends no secret header when the env is unset', () => {
    expect(seedHeaders({})).not.toHaveProperty('x-keap-proxy-secret');
  });
});

import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * B3 named principals — a bearer names its agent, KEAP holds only hashes.
 * GATE: before this, any holder of the shared RW token wrote as any agent by
 * setting X-Keap-Agent. KEAP_AGENT_PRINCIPALS="name:scope:reach:sha256hex,..."
 * binds a token to one name; the header is ignored for a registry match.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-principals-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_AGENT_TOKEN_RW = 'shared-rw';
process.env.KEAP_AGENT_TOKEN_RO = 'shared-ro';
process.env.KEAP_AGENT_TOKEN_CAPTURE = 'shared-capture';

const sha = (s: string) => crypto.createHash('sha256').update(s).digest('hex');
const REGISTRY = [
  `writer:rw:estate:${sha('named-rw')}`,
  `reader:ro:estate:${sha('named-ro')}`,
  `intake:capture:estate:${sha('named-capture')}`,
].join(',');
process.env.KEAP_AGENT_PRINCIPALS = REGISTRY;

const COLS = [{ key: 'note', label: 'Note', kind: 'text', role: 'attribute' }];

async function serve(): Promise<{ server: http.Server; base: string }> {
  const db = await import('./db');
  await db.initDb();
  const { default: express } = await import('express');
  const { registerAgentRoutes } = await import('./agent');
  const { registerIngestRoutes } = await import('./intake');
  const app = express();
  app.use(express.json());
  registerIngestRoutes(app);
  registerAgentRoutes(app);
  const server = await new Promise<http.Server>((resolve) => {
    const s = app.listen(0, '127.0.0.1', () => resolve(s));
  });
  return { server, base: `http://127.0.0.1:${(server.address() as { port: number }).port}` };
}

let main: { server: http.Server; base: string };

async function call(base: string, token: string, method: string, p: string, body?: unknown, agent?: string) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: {
      authorization: `Bearer ${token}`,
      ...(agent ? { 'x-keap-agent': agent } : {}),
      ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
    },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown> };
  return { status: res.status, data: json.data ?? {} };
}

const capture = (title: string) => ({ source: { kind: 'device', name: 'glasses' }, title });

beforeAll(async () => {
  main = await serve();
  const t = await call(main.base, 'shared-rw', 'POST', '/agent/v1/tables', { slug: 'b3t', title: 'B3', columns: COLS });
  expect(t.status).toBe(200);
});

afterAll(() => main?.server.close());

describe('a named token stamps its registry name, never the header', () => {
  it('a named rw token writes, stamped agent:<registry name> despite a spoofed X-Keap-Agent', async () => {
    const w = await call(main.base, 'named-rw', 'POST', '/agent/v1/tables/b3t/rows', { __id: 'r1', note: 'hi' }, 'mallory');
    expect(w.status, 'a named rw token was refused').toBe(200);
    const r = await call(main.base, 'named-rw', 'GET', '/agent/v1/tables/b3t/rows/r1');
    expect((r.data.__sharing as { owner?: string })?.owner).toBe('agent:writer');
  });

  it('a claim is held by the registry name, not the header', async () => {
    const c = await call(main.base, 'named-rw', 'POST', '/agent/v1/tables/b3t/rows/r1/claim', undefined, 'mallory');
    expect(c.status).toBe(200);
    expect(c.data.holder).toBe('agent:writer');
  });

  it('whoami answers the registry entry', async () => {
    const w = await call(main.base, 'named-rw', 'GET', '/agent/v1/whoami', undefined, 'mallory');
    expect(w.status).toBe(200);
    expect(w.data).toEqual({ name: 'writer', scope: 'rw', reach: 'estate', named: true });
  });

  it('a named ro principal reads, and gets 403 on POST rows', async () => {
    expect((await call(main.base, 'named-ro', 'GET', '/agent/v1/tables/b3t/rows')).status).toBe(200);
    expect((await call(main.base, 'named-ro', 'POST', '/agent/v1/tables/b3t/rows', { note: 'x' })).status).toBe(403);
  });

  it('a capture principal is 401 on /agent/v1 and 201 on ingest, attributed agent:<name>', async () => {
    expect((await call(main.base, 'named-capture', 'GET', '/agent/v1/tables')).status).toBe(401);
    const c = await call(main.base, 'named-capture', 'POST', '/ingest/v1/capture', capture('seen'));
    expect(c.status).toBe(201);
    expect(c.data.attribution).toBe('agent:intake');
  });

  it('a named rw principal may capture, attributed agent:<name>', async () => {
    const c = await call(main.base, 'named-rw', 'POST', '/ingest/v1/capture', capture('rw seen'));
    expect(c.status).toBe(201);
    expect(c.data.attribution).toBe('agent:writer');
  });

  it('the registry string, an entry and a bare hash are not bearers', async () => {
    for (const bad of [REGISTRY, REGISTRY.split(',')[0], sha('named-rw')]) {
      expect((await call(main.base, bad, 'GET', '/agent/v1/tables')).status).toBe(401);
      expect((await call(main.base, bad, 'POST', '/ingest/v1/capture', capture('x'))).status).toBe(401);
    }
  });
});

describe('the shared-token path is unchanged', () => {
  it('shared RW still writes as the header name', async () => {
    const w = await call(main.base, 'shared-rw', 'POST', '/agent/v1/tables/b3t/rows', { __id: 'r2', note: 'x' }, 'legacy');
    expect(w.status).toBe(200);
    const r = await call(main.base, 'shared-ro', 'GET', '/agent/v1/tables/b3t/rows/r2');
    expect(r.status).toBe(200);
    expect((r.data.__sharing as { owner?: string })?.owner).toBe('agent:legacy');
  });

  it('shared capture still lands with the envelope attribution', async () => {
    const c = await call(main.base, 'shared-capture', 'POST', '/ingest/v1/capture', capture('old'));
    expect(c.status).toBe(201);
    expect(c.data.attribution).toBe('device:glasses');
  });
});

describe('a registry with no shared tokens opens the doors', () => {
  let solo: { server: http.Server; base: string };
  beforeAll(async () => {
    // The shared tokens bind at import; a fresh module graph sees them unset.
    delete process.env.KEAP_AGENT_TOKEN_RW;
    delete process.env.KEAP_AGENT_TOKEN_RO;
    delete process.env.KEAP_AGENT_TOKEN_CAPTURE;
    vi.resetModules();
    solo = await serve();
  });
  afterAll(() => solo?.server.close());

  it('/agent/v1 answers a named token instead of 503', async () => {
    expect((await call(solo.base, 'named-rw', 'GET', '/agent/v1/tables')).status).toBe(200);
  });

  it('/ingest/v1/capture answers a named capture token instead of 503', async () => {
    expect((await call(solo.base, 'named-capture', 'POST', '/ingest/v1/capture', capture('solo'))).status).toBe(201);
  });

  it('with the registry blank too, both doors stay shut (503)', async () => {
    process.env.KEAP_AGENT_PRINCIPALS = '';
    try {
      expect((await call(solo.base, 'named-rw', 'GET', '/agent/v1/tables')).status).toBe(503);
      expect((await call(solo.base, 'named-capture', 'POST', '/ingest/v1/capture', capture('x'))).status).toBe(503);
    } finally {
      process.env.KEAP_AGENT_PRINCIPALS = REGISTRY;
    }
  });
});

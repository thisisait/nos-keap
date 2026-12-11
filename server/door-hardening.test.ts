import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type http from 'node:http';

/**
 * Door hardening (rows keap-door-hardening, keap-object-id-squat), 2026-12-11.
 * - `table-…` ids belong to tables.ts (cards + row-objects); an object door
 *   that accepts one lets a caller squat a table's card or a row before it exists.
 * - /agent/v1/health without a bearer answers only {status, version}.
 * - A human whose canonical uid is a reserved owner (nos-agent, local) is refused.
 */
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'keap-door-hard-'));
process.env.KEAP_DATA_DIR = TMP;
process.env.KEAP_TRUSTED_PROXY = '1';
process.env.KEAP_AGENT_TOKEN_RW = 'rw-test-token';
process.env.KEAP_AGENT_TOKEN_RO = 'ro-test-token';
delete process.env.KEAP_PROXY_SHARED_SECRET;

let server: http.Server;
let base: string;
let extToken: string;

const ALICE = { 'x-authentik-username': 'alice', 'x-authentik-groups': 'nos-admins' };

async function call(headers: Record<string, string>, method: string, p: string, body?: unknown) {
  const res = await fetch(`${base}${p}`, {
    method,
    headers: { ...headers, ...(body !== undefined ? { 'content-type': 'application/json' } : {}) },
    body: body !== undefined ? JSON.stringify(body) : undefined,
  });
  const json = (await res.json().catch(() => ({}))) as { data?: Record<string, unknown>; error?: string };
  return { status: res.status, data: json.data ?? {}, error: json.error };
}

beforeAll(async () => {
  const db = await import('./db');
  await db.initDb();
  const { default: express } = await import('express');
  const { registerAgentRoutes } = await import('./agent');
  const { registerApiRoutes } = await import('./routes');
  const { registerExtensionRoutes } = await import('./extension/routes');
  const { identityMiddleware } = await import('./identity');
  const store = await import('./extension/store');
  const app = express();
  app.use(express.json());
  registerAgentRoutes(app);
  registerExtensionRoutes(app);
  app.use(identityMiddleware);
  registerApiRoutes(app);
  await new Promise<void>((resolve) => {
    server = app.listen(0, '127.0.0.1', resolve);
  });
  base = `http://127.0.0.1:${(server.address() as { port: number }).port}`;

  const secret = 'd'.repeat(40);
  const pairing = store.createPairing({ clientName: 'test', deviceSecret: secret, scopes: ['objects:write'] });
  store.approvePairing(pairing.userCode, {
    id: 'alice',
    username: 'alice',
    email: null,
    name: null,
    groups: ['nos-admins'],
    isAdmin: true,
  });
  extToken = store.exchangePairing(pairing.id, secret)!.token;
});

afterAll(() => {
  server?.close();
});

describe('object doors refuse the reserved table- prefix', () => {
  const squat = { id: 'table-party:row-x', type: 'note', title: 'squat' };

  it('human door', async () => {
    expect((await call(ALICE, 'POST', '/api/objects', squat)).status).toBe(400);
  });
  it('agent door', async () => {
    const r = await call({ authorization: 'Bearer rw-test-token' }, 'POST', '/agent/v1/objects', squat);
    expect(r.status).toBe(400);
  });
  it('extension door', async () => {
    const r = await call({ authorization: `Bearer ${extToken}` }, 'POST', '/ext/v1/objects', squat);
    expect(r.status).toBe(400);
  });
  it('an ordinary id still writes', async () => {
    const r = await call(ALICE, 'POST', '/api/objects', { id: 'tablet-note', type: 'note', title: 'ok' });
    expect(r.status).toBe(200);
  });
});

describe('/agent/v1/health', () => {
  it('without a bearer answers only status + version', async () => {
    const r = await call({}, 'GET', '/agent/v1/health');
    expect(r.status).toBe(200);
    expect(Object.keys(r.data).sort()).toEqual(['status', 'version']);
    expect(r.data.status).toBe('OK');
  });
  it('with the RO bearer answers the full body', async () => {
    const r = await call({ authorization: 'Bearer ro-test-token' }, 'GET', '/agent/v1/health');
    expect(r.status).toBe(200);
    expect(r.data).toHaveProperty('database');
    expect(r.data).toHaveProperty('corpus');
    expect(r.data).toHaveProperty('cortex');
  });
  it('a wrong bearer is refused, not downgraded', async () => {
    expect((await call({ authorization: 'Bearer nope' }, 'GET', '/agent/v1/health')).status).toBe(401);
  });
});

describe('reserved uids are refused at the human door', () => {
  for (const username of ['nos.agent', 'nos-agent', 'Local']) {
    it(username, async () => {
      const r = await call({ 'x-authentik-username': username, 'x-authentik-groups': 'nos-users' }, 'GET', '/api/objects');
      expect(r.status).toBe(403);
    });
  }
  it('an ordinary user passes', async () => {
    expect((await call(ALICE, 'GET', '/api/objects')).status).toBe(200);
  });
});

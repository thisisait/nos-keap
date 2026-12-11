/**
 * Gate: the human /api door believes a delegation token (Txn-Token) in place of
 * the proxy secret + X-Authentik-*, and believes nothing else that comes with it.
 * Identity forging leaks data, so this is a gate (nOS identity plan B2-KEAP).
 *
 * Spec: nOS files/anatomy/contracts/delegation.yml v1 (no local copy, per
 * nOS ssot/doctrine/cross-repo-contracts.md §1). The fixture is the producer's
 * (Bone's) bytes, copied from nOS e8b3bbd42; FIXTURE_SHA256 is the pin.
 */
import crypto from 'node:crypto';
import { readFileSync } from 'node:fs';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Request, Response } from 'express';
import { identityMiddleware } from './identity';

const FIXTURE_SHA256 = 'fa370ccbf9b1e00cf9d9977cd116385a3a4bbdf266e1996899485a2fd99074b2';
const raw = readFileSync(new URL('./fixtures/delegation/delegation.fixture.json', import.meta.url));
const fx = JSON.parse(raw.toString('utf8'));
const AUD = `spiffe://${fx.trust_domain}/organ/keap`;
const DOOR = `spiffe://${fx.trust_domain}/door/face-bff`;

type Sample = { protected: string; payload: string; signature: string };
const compact = (s: Sample) => `${s.protected}.${s.payload}.${s.signature}`;
const b64 = (o: unknown) => Buffer.from(JSON.stringify(o)).toString('base64url');

// The fixture's FAKE leaf → the Ed25519 seed (contract §3), so cases the fixture
// does not carry (keap.write, a reserved sub, alg none) are signed by the same key.
const seed = crypto.createHash('sha256').update(fx.seed_leaf, 'utf8').digest();
const PRIV = crypto.createPrivateKey({
  key: Buffer.concat([Buffer.from('302e020100300506032b657004220420', 'hex'), seed]),
  format: 'der',
  type: 'pkcs8',
});
const KID = fx.jwks.keys[0].kid;

function mint(claims: Record<string, unknown> = {}, header: Record<string, unknown> = {}) {
  const h = b64({ alg: 'EdDSA', kid: KID, typ: 'txntoken+jwt', ...header });
  const p = b64({
    iss: `spiffe://${fx.trust_domain}/organ/bone`,
    aud: AUD,
    sub: 'alice',
    act: { sub: DOOR },
    tctx: { groups: ['nos-users'] },
    scope: 'keap.read',
    txn: 'FAKE-txn',
    iat: fx.verify_at - 60,
    exp: fx.verify_at + 240,
    jti: '00000000-0000-4000-8000-000000000002',
    nos_deleg: 1,
    ...claims,
  });
  const sig = crypto.sign(null, Buffer.from(`${h}.${p}`), PRIV).toString('base64url');
  return `${h}.${p}.${sig}`;
}

function call(headers: Record<string, string>, method = 'GET') {
  const req = { headers, method } as unknown as Request;
  let statusCode = 0;
  const res = {
    status(code: number) {
      statusCode = code;
      return this;
    },
    json() {
      return this;
    },
  } as unknown as Response;
  let nexted = false;
  identityMiddleware(req, res, () => {
    nexted = true;
  });
  return { statusCode, nexted, req };
}

describe('Txn-Token at the human door', () => {
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(fx.verify_at * 1000);
    process.env.KEAP_PROXY_SHARED_SECRET = 's3cret';
    process.env.KEAP_DELEGATION_JWKS = JSON.stringify(fx.jwks);
    process.env.KEAP_DELEGATION_AUD = AUD;
  });
  afterEach(() => {
    vi.useRealTimers();
    delete process.env.KEAP_PROXY_SHARED_SECRET;
    delete process.env.KEAP_DELEGATION_JWKS;
    delete process.env.KEAP_DELEGATION_AUD;
  });

  it('the vendored fixture is the pinned bytes, and its leaf derives its key', () => {
    expect(crypto.createHash('sha256').update(raw).digest('hex')).toBe(FIXTURE_SHA256);
    const jwk = crypto.createPublicKey(PRIV).export({ format: 'jwk' });
    expect(jwk.x).toBe(fx.jwks.keys[0].x);
  });

  it('a valid token without the proxy secret is the person, spoken for by the door', () => {
    const { statusCode, nexted, req } = call({ 'txn-token': compact(fx.samples.valid) });
    expect(statusCode).toBe(0);
    expect(nexted).toBe(true);
    expect(req.user.id).toBe('akadmin');
    expect(req.user.username).toBe('akadmin');
    expect(req.user.isAdmin).toBe(true);
    expect(req.actor).toBe(DOOR);
  });

  it.each(['wrong_aud', 'expired', 'bad_sig', 'unknown_kid'])('fixture %s gets 401', (name) => {
    const { statusCode, nexted } = call({ 'txn-token': compact(fx.samples[name]) });
    expect(statusCode).toBe(401);
    expect(nexted).toBe(false);
  });

  it('forged X-Authentik-* beside a valid token are ignored', () => {
    const { nexted, req } = call({
      'txn-token': compact(fx.samples.valid),
      'x-keap-proxy-secret': 's3cret',
      'x-authentik-username': 'mallory',
      'x-authentik-groups': 'nos-admins',
    });
    expect(nexted).toBe(true);
    expect(req.user.id).toBe('akadmin');
  });

  it('a bad token never falls back to the headers, even with the proxy secret', () => {
    const { statusCode, nexted } = call({
      'txn-token': compact(fx.samples.bad_sig),
      'x-keap-proxy-secret': 's3cret',
      'x-authentik-username': 'mallory',
    });
    expect(statusCode).toBe(401);
    expect(nexted).toBe(false);
  });

  it('keap.read reads but gets 403 on a write; keap.write writes', () => {
    expect(call({ 'txn-token': mint() }, 'HEAD').nexted).toBe(true);
    expect(call({ 'txn-token': mint() }, 'POST').statusCode).toBe(403);
    const w = call({ 'txn-token': mint({ scope: 'keap.read keap.write' }) }, 'DELETE');
    expect(w.nexted).toBe(true);
    expect(w.req.user.id).toBe('alice');
    expect(w.req.user.isAdmin).toBe(false);
    expect(call({ 'txn-token': mint({ scope: 'keap.writer' }) }, 'POST').statusCode).toBe(403);
  });

  it('a reserved identity gets 403; a non-canonical sub gets 401', () => {
    expect(call({ 'txn-token': mint({ sub: 'nos-agent' }) }).statusCode).toBe(403);
    expect(call({ 'txn-token': mint({ sub: 'Nos-Agent' }) }).statusCode).toBe(401);
  });

  it.each([
    ['alg none', mint({}, { alg: 'none' })],
    ['typ other', mint({}, { typ: 'JWT' })],
    ['no nos_deleg', mint({ nos_deleg: undefined })],
    ['aud array', mint({ aud: [AUD] })],
    ['no act', mint({ act: undefined })],
    ['groups not a list', mint({ tctx: { groups: 'nos-admins' } })],
    ['iat in the future', mint({ iat: fx.verify_at + 31, exp: fx.verify_at + 300 })],
    ['life over 300 s', mint({ exp: fx.verify_at + 241 })],
    ['two segments', mint().split('.').slice(0, 2).join('.')],
    ['empty', ''],
  ])('%s gets 401', (_name, token) => {
    expect(call({ 'txn-token': token }).statusCode).toBe(401);
  });

  it('HS256 keyed with the public key bytes gets 401', () => {
    const h = b64({ alg: 'HS256', kid: KID, typ: 'txntoken+jwt' });
    const p = compact(fx.samples.valid).split('.')[1];
    const key = Buffer.from(fx.jwks.keys[0].x, 'base64url');
    const sig = crypto.createHmac('sha256', key).update(`${h}.${p}`).digest('base64url');
    expect(call({ 'txn-token': `${h}.${p}.${sig}` }).statusCode).toBe(401);
  });

  it('30 s of skew is tolerated, not more', () => {
    const t = mint({ iat: fx.verify_at - 300, exp: fx.verify_at - 29 });
    expect(call({ 'txn-token': t }).nexted).toBe(true);
    const late = mint({ iat: fx.verify_at - 300, exp: fx.verify_at - 31 });
    expect(call({ 'txn-token': late }).statusCode).toBe(401);
  });

  it('no keyset configured: a token is refused, not believed and not ignored', () => {
    delete process.env.KEAP_DELEGATION_JWKS;
    expect(call({ 'txn-token': compact(fx.samples.valid) }).statusCode).toBe(401);
    process.env.KEAP_DELEGATION_JWKS = JSON.stringify(fx.jwks);
    delete process.env.KEAP_DELEGATION_AUD;
    expect(call({ 'txn-token': compact(fx.samples.valid) }).statusCode).toBe(401);
  });

  it('without a token the proxy-secret path is unchanged', () => {
    expect(call({ 'x-authentik-username': 'mallory' }).statusCode).toBe(401);
    const { nexted, req } = call({ 'x-authentik-username': 'mallory', 'x-keap-proxy-secret': 's3cret' });
    expect(nexted).toBe(true);
    expect(req.user.id).toBe('mallory');
    expect(req.actor).toBeUndefined();
  });

  it('KEAP_DELEGATION_ISS set: iss must match; unset: iss is not read', () => {
    const ISS = `spiffe://${fx.trust_domain}/organ/bone`;
    const other = mint({ iss: `spiffe://${fx.trust_domain}/organ/wing` });
    expect(call({ 'txn-token': other }).nexted).toBe(true);
    process.env.KEAP_DELEGATION_ISS = ISS;
    try {
      expect(call({ 'txn-token': mint() }).nexted).toBe(true);
      expect(call({ 'txn-token': other }).statusCode).toBe(401);
      expect(call({ 'txn-token': mint({ iss: undefined }) }).statusCode).toBe(401);
    } finally {
      delete process.env.KEAP_DELEGATION_ISS;
    }
  });
});

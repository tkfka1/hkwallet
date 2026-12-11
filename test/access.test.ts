import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import { test } from 'node:test';
import { AccessError, AccessVerifier } from '../src/access.ts';

const ISS = 'https://team.cloudflareaccess.com';
const AUD = 'aud-hkwallet';
const OWNER = 'owner@example.com';
const good = generateKeyPairSync('rsa', { modulusLength: 2048 });
const other = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...good.publicKey.export({ format: 'jwk' }), kid: 'k1' };

function token(over: Record<string, unknown> = {}, key = good.privateKey, header: Record<string, unknown> = {}) {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT', ...header })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: ISS, aud: [AUD], sub: 'u1', email: OWNER, iat: now, exp: now + 600, ...over })).toString(
    'base64url',
  );
  return `${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), key).toString('base64url')}`;
}

const verifier = (required = true) =>
  new AccessVerifier({ issuer: ISS, audience: AUD, owners: [OWNER], required, fetchKeys: async () => [jwk] });

test('맞는 토큰은 통과하고 이메일을 돌려준다', async () => {
  assert.deepEqual(await verifier().verify(token()), { email: OWNER, sub: 'u1' });
  assert.deepEqual(await verifier().verify(token({ aud: AUD })), { email: OWNER, sub: 'u1' });
  assert.deepEqual(await verifier().verify(token({ email: 'OWNER@Example.com' })), { email: OWNER, sub: 'u1' });
});

test('틀린 토큰은 모두 거절한다', async () => {
  const v = verifier();
  const now = Math.floor(Date.now() / 1000);
  for (const t of [
    token({}, other.privateKey),
    token({ aud: ['other'] }),
    token({ iss: 'https://evil.example' }),
    token({ exp: now - 10 }),
    token({ iat: now + 3600 }),
    token({ nbf: now + 3600 }),
    token({}, good.privateKey, { alg: 'HS256' }),
    token({}, good.privateKey, { kid: 'nope' }),
    'garbage',
    `${token()}x`,
  ]) {
    await assert.rejects(v.verify(t), AccessError);
  }
  await assert.rejects(v.verify(token({ email: 'stranger@example.com' })), /쓸 수 없습니다/);
});

test('없는 토큰: 필수면 거절, 아니면 통과', async () => {
  await assert.rejects(verifier(true).verify(null), /로그인이 필요합니다/);
  assert.equal(await verifier(false).verify(undefined), null);
});

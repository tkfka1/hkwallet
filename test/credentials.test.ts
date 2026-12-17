import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { CredentialError, Credentials } from '../src/credentials.ts';
import { Ledger } from '../src/ledger.ts';
import { toJsonable } from '../src/money.ts';
import { looseEqual } from './golden.ts';

const fx = JSON.parse(readFileSync(new URL('./golden/credentials-from-python.json', import.meta.url), 'utf8'));
const env = { HKWALLET_ENCRYPTION_KEY: fx.key, HKWALLET_UPBIT_ACCESS_KEY: 'env-access', HKWALLET_UPBIT_SECRET_KEY: 'env-secret-1234' };

async function loaded(e: Record<string, string> = env) {
  const L = await Ledger.open(':memory:');
  await L.addAccount('토스', 'brokerage');
  const c = await new Credentials(L, e).init();
  for (const r of fx.rows) {
    await L.run(
      'INSERT INTO credentials(provider, data, account_id, options, updated_at, last_sync, last_status) VALUES (?,?,?,?,?,?,?)',
      r.provider,
      r.data,
      r.account_id,
      r.options,
      r.updated_at,
      r.last_sync,
      r.last_status,
    );
  }
  return { L, c };
}

test('Python이 암호화해 둔 연결 키를 읽는다', async () => {
  const { c } = await loaded();
  for (const p of ['toss', 'kis', 'upbit']) assert.deepEqual(await c.get(p), fx.get[p], p);
});

test('상태 화면 값이 Python과 같다 (끝 4자리만 보인다)', async () => {
  const { c } = await loaded();
  const got = (toJsonable(await c.status()) as Record<string, unknown>[]).map(({ updated_at: _u, ...r }) => r);
  looseEqual(got, fx.status);
  assert.ok(!JSON.stringify(got).includes('toss-secret-9999'));
});

test('암호화 키가 다르거나 없으면 저장한 값은 읽지 않는다', async () => {
  await assert.rejects(async () => (await loaded({ HKWALLET_ENCRYPTION_KEY: 'other' })).c.get('toss'), CredentialError);
  await assert.rejects(async () => (await loaded({})).c.get('toss'), /암호화 키가 없어/);
  assert.equal(await (await loaded({})).c.ready('toss'), false);
});

test('저장하면 암호문으로 들어가고, 빈 비밀값은 기존 값을 지키며, 끝 4자리만 돌려준다', async () => {
  const { L, c } = await loaded();
  await c.save('toss', { client_id: 'new-id', client_secret: '' }, null, {}, 'test');
  assert.deepEqual(await c.get('toss'), { client_id: 'new-id', client_secret: 'toss-secret-9999' });
  const raw = await L.get("SELECT data FROM credentials WHERE provider = 'toss'");
  assert.ok(String(raw?.data).startsWith('gAAAAA'));
  assert.ok(!String(raw?.data).includes('toss-secret'));
  await assert.rejects(() => c.save('llm', { base_url: 'http://x' }), /https/);
  await assert.rejects(() => c.save('kis', { account: '123' }), /12345678-01/);
  await assert.rejects(() => c.save('nope', {}), /모르는 연결/);
  assert.equal(await c.delete('toss'), true);
  assert.equal(await c.delete('toss'), false);
  // 기록에 비밀값이 남지 않는다
  assert.ok(!JSON.stringify(await L.auditLog(50)).includes('toss-secret'));
});

test('허용 IP 안내: HKWALLET_EGRESS_IP가 있으면 그 IP를 쓴다', async () => {
  const { egressIp } = await import('../src/sync.ts');
  const before = process.env.HKWALLET_EGRESS_IP;
  process.env.HKWALLET_EGRESS_IP = '203.0.113.7';
  try {
    assert.equal(egressIp(), '203.0.113.7');
  } finally {
    if (before === undefined) delete process.env.HKWALLET_EGRESS_IP;
    else process.env.HKWALLET_EGRESS_IP = before;
  }
  assert.equal(egressIp(), '이 서버의 공인 IP');
});

import assert from 'node:assert/strict';
import { randomBytes } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { seedDemo } from '../src/demo.ts';
import { createApiKeys } from '../src/keys.ts';
import { migrateIfFirstStart, migrateToPostgres } from '../src/migrate.ts';
import { createOwner } from '../src/owner.ts';
import { openRuntime } from '../src/runtime.ts';

const url = process.env.HKWALLET_TEST_DATABASE_URL;

test('SQLite 데이터 폴더를 PostgreSQL로 옮기면 모든 표의 행과 내용이 같고, 앱이 그대로 읽는다', {
  skip: !url && 'HKWALLET_TEST_DATABASE_URL 없음',
}, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hkw-mig-'));
  const name = `mig_${randomBytes(5).toString('hex')}`;
  const admin = new pg.Client({ connectionString: url });
  await admin.connect();
  await admin.query(`CREATE DATABASE ${name}`);
  const target = new URL(url as string);
  target.pathname = `/${name}`;
  try {
    // 원본: SQLite에 데모 장부, 로그인, 연결 키, 알림 받는 곳
    const src = await openRuntime(dir);
    await seedDemo(src.registry);
    const owner = await createOwner(src.authDb, false);
    await owner.setup('migrate-test-pw', 'migrate-test-pw', null);
    await (await createApiKeys(src.authDb, 'hkw')).create('키');
    await src.registry.svc.notifier.emit('security', '시험', '본문');
    // JSON이 아닌 data 열(암호화한 연결 키)도 그대로 옮긴다
    await src.ledger.run("INSERT INTO credentials(provider, data, updated_at) VALUES ('toss', 'gAAAAA-not-json', '2026-12-01')");
    const netWorth = (await src.ledger.netWorth()).net_worth.toFixed();
    await src.close();

    // 서버를 켤 때 자동으로: 처음 한 번만 옮기고, 옮긴 때를 남긴다.
    assert.equal(await migrateIfFirstStart(dir, target.toString()), true);
    assert.equal(await migrateIfFirstStart(dir, target.toString()), false, '두 번째는 하지 않는다');
    const logs: string[] = [];
    const report = await migrateToPostgres(dir, target.toString(), { replace: true, log: (s) => logs.push(s) });
    assert.ok(report.every((r) => r.same && r.source === r.target));
    assert.ok(report.find((r) => r.table === 'transactions')?.source);
    await assert.rejects(migrateToPostgres(dir, target.toString(), { log: () => {} }), /이미 장부가 있습니다/);

    // 옮긴 PostgreSQL로 앱을 열면 같은 값이 나오고, 새로 넣는 번호가 이어진다.
    const dst = await openRuntime(dir, { databaseUrl: target.toString() });
    assert.equal((await dst.ledger.netWorth()).net_worth.toFixed(), netWorth);
    const maxId = Number((await dst.ledger.get('SELECT MAX(id) AS m FROM transactions'))?.m);
    const id = await dst.ledger.addTransaction('가상 카드', '2026-12-01', -1000, { payee: '이어서', actor: 'test' });
    assert.equal(id, maxId + 1);
    assert.equal((await (await createOwner(dst.authDb, false)).login('migrate-test-pw', null)) !== undefined, true);
    assert.equal(
      (await dst.registry.svc.notifier.history(10)).some((e) => e.title === '시험'),
      true,
    );
    await assert.rejects(dst.ledger.run('DELETE FROM activity'), /append-only/);
    await dst.close();
  } finally {
    await admin.query(`DROP DATABASE IF EXISTS ${name} WITH (FORCE)`);
    await admin.end();
    rmSync(dir, { recursive: true, force: true });
  }
});

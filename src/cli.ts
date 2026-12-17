/**
 * 서버 안에서 쓰는 명령줄. 웹을 거치지 않고 장부 도구를 직접 부른다(모든 호출은 활동 기록에 `cli`로 남는다).
 *
 *   node /app/src/cli.ts tools                       도구 목록
 *   node /app/src/cli.ts call <도구> ['{"인자":1}']   도구 실행. 예: call get_net_worth
 *   node /app/src/cli.ts reset-password              로그인 비밀번호를 지운다. 다음에 화면을 열면 비밀번호를 새로 정한다
 *   node /app/src/cli.ts migrate-to-postgres <폴더>  SQLite 데이터 폴더를 DATABASE_URL로 옮기고 행 수·지문을 견준다(--replace: 다시)
 *   node /app/src/cli.ts demo                        빈 장부에 가상 데모 데이터를 넣는다(실제 데이터가 있으면 하지 않는다)
 *
 * 장부 위치는 HKWALLET_DATA_DIR(기본 ./data)이다. 앱 연결(OAuth) 목록과 끊기는 웹의 연결 화면에서 한다.
 */
import { loadConfig } from './config.ts';
import { seedDemo } from './demo.ts';
import { LedgerError } from './money.ts';
import { createOwner } from './owner.ts';
import { ToolError } from './registry.ts';
import { openRuntime } from './runtime.ts';

const [cmd, name, raw] = process.argv.slice(2);
const config = loadConfig();
if (cmd === 'migrate-to-postgres') {
  // SQLite 데이터 폴더 → DATABASE_URL. 다른 명령과 달리 장부를 열지 않고 바로 옮긴다.
  if (!config.databaseUrl) throw new Error('DATABASE_URL(옮길 PostgreSQL)을 정해 주세요');
  const { migrateToPostgres } = await import('./migrate.ts');
  await migrateToPostgres(name ?? config.dataDir, config.databaseUrl, {
    replace: process.argv.includes('--replace'),
    ca: config.databaseCa,
  });
  process.exit(0);
}
const { ledger, registry, authDb, close } = await openRuntime(config.dataDir, {
  databaseUrl: config.databaseUrl,
  databaseCa: config.databaseCa,
});
try {
  if (cmd === 'reset-password') {
    // 서버 안에서만 쓸 수 있다(kubectl exec). 비밀번호와 모든 로그인을 지우면 다음 접속 때 처음 설정 화면이 나온다.
    await createOwner(authDb, false); // 표가 없으면 만든다
    await authDb.run('DELETE FROM hkw_owner');
    await authDb.run('DELETE FROM hkw_sessions');
    await ledger.logActivity('cli', 'cli:server', 'owner:reset', '', 'ok', {});
    console.log('로그인 비밀번호를 지웠습니다. 화면을 열면 비밀번호를 새로 정합니다.');
  } else if (cmd === 'demo') {
    const r = await seedDemo(registry);
    console.log(`가상 데모 데이터를 넣었습니다: 계좌 ${r.accounts}개, 거래 ${r.transactions}건. 모두 지어낸 값입니다.`);
  } else if (cmd === 'tools') {
    for (const t of registry.tools.values()) console.log(`${t.kind.padEnd(11)} ${t.name.padEnd(36)} ${t.title}`);
  } else if (cmd === 'call' && name) {
    let args: unknown = {};
    try {
      args = raw ? JSON.parse(raw) : {};
    } catch {
      throw new ToolError('인자는 JSON이어야 합니다');
    }
    console.log(JSON.stringify(await registry.call(name, args, 'cli:server'), null, 2));
  } else {
    console.error('사용법: cli.ts tools | cli.ts call <도구> [JSON 인자] | cli.ts demo | cli.ts reset-password');
    process.exitCode = 2;
  }
} catch (e) {
  console.error(e instanceof ToolError || e instanceof LedgerError || (e instanceof Error && cmd === 'demo') ? e.message : e);
  process.exitCode = 1;
} finally {
  await close();
}

import { createHash } from 'node:crypto';
import { serve } from '@hono/node-server';
import { AccessVerifier } from './access.ts';
import { createApp } from './app.ts';
import { loadConfig } from './config.ts';
import { openRuntime } from './runtime.ts';

const config = loadConfig();
// SQLite에서 PostgreSQL로 처음 바꿀 때: 데이터 폴더에 SQLite 장부가 있고 PostgreSQL이 비어 있으면, 서버를 열기 전에 한 번 옮긴다.
// 옮긴 뒤 모든 표의 행 수·지문을 견주고, 다르면 아무것도 남기지 않고 멈춘다(파드가 다시 뜨며 다시 시도). SQLite 파일은 그대로 둔다.
if (config.databaseUrl) {
  const { migrateIfFirstStart } = await import('./migrate.ts');
  await migrateIfFirstStart(config.dataDir, config.databaseUrl, config.databaseCa);
}
const { ledger, registry, authDb, oauthStore, close } = await openRuntime(config.dataDir, {
  databaseUrl: config.databaseUrl,
  databaseCa: config.databaseCa,
});
console.log(`storage: ${ledger.db.kind === 'postgres' ? 'PostgreSQL' : `SQLite (${config.dataDir})`}`);
// 모의 자동매매는 모두 프로필 안에서 돈다(가상 체결만, 실제 주문은 나가지 않는다). 프로필이 생기기 전의 봇은 처음 한 번 프로필로 옮긴다.
const moved = await registry.svc.profiles.migrateLegacyBots();
if (moved) console.log(`moved ${moved} legacy bots into profiles`);
const stopProfiles = registry.svc.profiles.start();
// 매매 신호와 리밸런싱 점검: 30분마다 새로 마감된 봉과 목표 비중을 보고 알린다(참고용, 주문은 나가지 않는다).
const runAdvice = () => {
  registry.svc.signals.check().catch((e) => console.error('signals check failed', e));
  registry.svc.rebalance.check(registry.svc.notifier).catch((e) => console.error('rebalance check failed', e));
};
const advice = setInterval(runAdvice, 30 * 60_000);
advice.unref();
setTimeout(runAdvice, 120_000).unref();
// 결제일이 지난 구독을 10분마다 거래로 적는다.
// 내 투자 잔고를 10분마다 읽고 평가액을 장부에 반영한다(시작 5초 뒤 첫 실행).
const stopInvest = registry.svc.invest.start();
const stopSubs = await registry.svc.subs.start(600_000, (p) => console.log(`subscription posted ${p.subscription} ${p.date}`));
const access =
  config.accessIssuer && config.accessAud
    ? new AccessVerifier({
        issuer: config.accessIssuer,
        audience: config.accessAud,
        owners: config.ownerEmails,
        required: config.accessRequired,
      })
    : null;
const { app, oauth } = await createApp({ config, ledger, registry, authDb, oauthStore, access });
// 구독 CLI가 채팅 턴마다 부를 MCP 주소(같은 파드 안).
if (registry.svc.agent) registry.svc.agent.mcpUrl = `http://127.0.0.1:${config.port}/mcp`;

// 알림: 연결(grant) 목록을 알려 주고, 10초마다 장부 변화를 훑어 만들고 보낸다. 도구 목록이 바뀌었으면 tools.list_changed를 만든다.
const notifier = registry.svc.notifier;
notifier.grants = () => oauth.grants('owner');
const specs = [...registry.tools.values()].map((t) => [t.name, t.title, t.description, t.kind, Object.keys(t.shape).sort()]);
await notifier.toolsChanged(
  specs.map((s) => s[0] as string),
  createHash('sha256').update(JSON.stringify(specs)).digest('hex').slice(0, 16),
);
const stopNotify = notifier.start();
// 한 시간마다: 끝난 OAuth 토큰, 90일 지난 알림·전송 기록, 끝난 MCP events 구독을 지운다(hkaimcp 템플릿과 같다).
const purge = setInterval(async () => {
  void oauth.purge();
  try {
    await notifier.purge(90);
  } catch (e) {
    console.error('notify purge failed', e);
  }
}, 60 * 60_000);
const server = serve({ fetch: app.fetch, port: config.port }, ({ port }) => {
  console.log(
    `hkwallet on :${port} (web ${config.webOrigin}, mcp ${config.mcpOrigin}/mcp, access ${access ? (config.accessRequired ? 'required' : 'when present') : 'off'})`,
  );
});

function shutdown() {
  clearInterval(purge);
  stopSubs();
  stopInvest();
  stopNotify();
  clearInterval(advice);
  stopProfiles();
  server.close(async () => {
    await close();
    process.exit(0);
  });
}
process.on('SIGTERM', shutdown);
process.on('SIGINT', shutdown);

// 한 곳의 오류가 서버 전체를 죽이지 않게 기록만 하고, 잡히지 않은 예외는 안전을 위해 종료해 쿠버네티스가 다시 띄우게 한다.
process.on('unhandledRejection', (reason) => console.error('unhandled rejection', reason));
process.on('uncaughtException', (error) => {
  console.error('uncaught exception', error);
  process.exit(1);
});

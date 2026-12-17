/** 서버(main.ts)와 서버 CLI(cli.ts)가 함께 쓰는 조립: 장부, 도구 모음, 자산 도우미. */
import { chmodSync, mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { type OAuthStore, sqliteStore } from 'hkaimcp';
import type { NotifyStore } from 'hkaimcp/notify';
import { postgresNotifyStore, postgresStore } from 'hkaimcp/postgres';
import { Agent } from './agent.ts';
import { AiCli } from './ai-cli.ts';
import { type Db, openPostgres, sqliteDb } from './db.ts';
import { Ledger } from './ledger.ts';
import { Notifier } from './notify.ts';
import { Registry } from './registry.ts';
import { adviceTools } from './tools/advice.ts';
import { feeTools } from './tools/fees.ts';
import { investTools } from './tools/invest.ts';
import { ledgerTools } from './tools/ledger.ts';
import { notifyTools } from './tools/notify.ts';
import { planTools } from './tools/plan.ts';
import { profileTools } from './tools/profiles.ts';
import { tradingTools } from './tools/trading.ts';

/**
 * 데이터 파일은 이 프로세스만 읽게 한다. 장부, 앱 연결(oauth.db), 알림(notify.db, 웹훅 키)이 들어 있다.
 * 새 파일은 umask로, 이미 있는 DB 파일(-wal, -shm 포함)은 chmod로 600에 맞춘다.
 */
export function protectDataFiles(dataDir: string): void {
  process.umask(0o077);
  for (const name of readdirSync(dataDir)) {
    if (/\.db(-wal|-shm)?$/.test(name)) chmodSync(join(dataDir, name), 0o600);
  }
}

export interface RuntimeOptions {
  /** postgres://… 이면 PostgreSQL에 장부·알림·앱 연결을 둔다. 없으면 데이터 폴더의 SQLite 파일 */
  databaseUrl?: string | undefined;
  /** PostgreSQL 서버 인증서를 확인할 CA(PEM 파일 경로). 주면 TLS로 붙고 이름·IP를 확인한다 */
  databaseCa?: string | undefined;
}

/**
 * 장부, 도구 모음, 자산 도우미, 앱 연결 저장소를 연다.
 * 데이터 폴더(HKWALLET_DATA_DIR)에는 늘 모의 봇 상태(state/)와 구독 AI 로그인(ai/)이 남는다.
 */
export async function openRuntime(dataDir: string, o: RuntimeOptions = {}) {
  mkdirSync(dataDir, { recursive: true });
  protectDataFiles(dataDir);
  let ledger: Ledger;
  let authDb: Db;
  let oauthStore: OAuthStore;
  let notifyStore: NotifyStore | undefined;
  if (o.databaseUrl) {
    const { db, pool } = await openPostgres(o.databaseUrl, {
      ...(o.databaseCa && { ca: readFileSync(o.databaseCa, 'utf8') }),
      // 공유 DB 서버의 연결 수가 적다(역할 한도 6). 기본 4, HKWALLET_DATABASE_POOL로 바꾼다.
      max: Number(process.env.HKWALLET_DATABASE_POOL ?? 4) || 4,
    });
    ledger = await Ledger.open(db);
    authDb = db;
    // hkaimcp 표(oauth_*, notify_*)는 따로 hkaimcp 스키마에 둔다. 장부 표와 이름이 섞이지 않게.
    oauthStore = postgresStore(pool as never, { schema: 'hkaimcp' });
    notifyStore = postgresNotifyStore(pool as never, { schema: 'hkaimcp' });
  } else {
    ledger = await Ledger.open(join(dataDir, 'ledger.db'));
    // 앱 연결은 장부와 다른 파일(oauth.db)에 둔다. hkaimcp 표 이름이 예전 Python 표와 겹치기 때문이다.
    const oauthDb = sqliteDb(join(dataDir, 'oauth.db'));
    authDb = oauthDb;
    oauthStore = sqliteStore(oauthDb.raw);
  }
  const stateRoot = join(dataDir, 'state');
  const registry = (
    await Registry.create(ledger, { stateRoot, ...(notifyStore && { notifier: new Notifier(ledger, { stateRoot, store: notifyStore }) }) })
  ).add(...ledgerTools, ...planTools, ...feeTools, ...investTools, ...adviceTools, ...profileTools, ...notifyTools, ...tradingTools);
  // 자산 도우미(채팅). 분류 제안의 AI 단계도 이것을 쓴다.
  // API 키가 없으면 구독 AI CLI(Claude Code, Codex, Grok Build)로 돈다. 로그인 정보는 <데이터 폴더>/ai/에 둔다.
  registry.svc.agent = new Agent(registry, { credentials: registry.svc.credentials, cli: new AiCli(dataDir) });
  protectDataFiles(dataDir); // 방금 만든 oauth.db·notify.db까지
  const close = async () => {
    await ledger.close();
    if (authDb !== ledger.db) await authDb.close();
  };
  return { ledger, registry, stateRoot, authDb, oauthStore, close };
}

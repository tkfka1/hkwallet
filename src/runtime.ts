/** 서버(main.ts)와 서버 CLI(cli.ts)가 함께 쓰는 조립: 장부, 도구 모음, 자산 도우미. */
import { chmodSync, mkdirSync, readdirSync } from 'node:fs';
import { join } from 'node:path';
import { Agent } from './agent.ts';
import { AiCli } from './ai-cli.ts';
import { Ledger } from './ledger.ts';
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

export function openRuntime(dataDir: string) {
  mkdirSync(dataDir, { recursive: true });
  protectDataFiles(dataDir);
  const ledger = new Ledger(join(dataDir, 'ledger.db'));
  const stateRoot = join(dataDir, 'state');
  const registry = new Registry(ledger, { stateRoot }).add(
    ...ledgerTools,
    ...planTools,
    ...feeTools,
    ...investTools,
    ...adviceTools,
    ...profileTools,
    ...notifyTools,
    ...tradingTools,
  );
  // 자산 도우미(채팅). 분류 제안의 AI 단계도 이것을 쓴다.
  // API 키가 없으면 구독 AI CLI(Claude Code, Codex, Grok Build)로 돈다. 로그인 정보는 <데이터 폴더>/ai/에 둔다.
  registry.svc.agent = new Agent(registry, { credentials: registry.svc.credentials, cli: new AiCli(dataDir) });
  return { ledger, registry, stateRoot };
}

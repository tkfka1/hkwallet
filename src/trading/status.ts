/** 자동매매 현황: 상태 폴더의 `<종목>/state.json`을 읽어 보여 준다(코인 봇과 주식 봇이 같은 폴더를 쓴다). Python `_paper_status`와 같다. */
import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { marketOf } from '../invest-base.ts';

const PROFILE_DIR = /^p(\d+)$/;

/** `names`는 프로필 번호 → 이름(없으면 '프로필 N'). 기본 프로필(0)은 상태 폴더 바로 아래, 나머지는 `p<번호>/` 아래에 있다. */
export function tradingStatus(root: string | null, names: Map<number, string> = new Map()) {
  if (!root || !existsSync(root)) return [];
  const out: Record<string, unknown>[] = [];
  const read = (dir: string, profile: number) => {
    if (!existsSync(join(dir, 'state.json'))) return;
    // biome-ignore lint/suspicious/noExplicitAny: 저장된 JSON
    let s: any;
    try {
      s = JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8'));
    } catch {
      return;
    }
    const pf = s.portfolio;
    const mk = marketOf(s.symbol);
    out.push({
      symbol: s.symbol,
      profile,
      profile_name: profile === 0 ? '기본' : (names.get(profile) ?? `프로필 ${profile}`),
      mode: '모의매매(가상 체결)',
      state: s.risk.state,
      market: mk,
      currency: mk === 'us' ? 'USD' : 'KRW',
      start_cash: s.start_cash ?? null,
      strategy: s.strategy ?? null,
      interval: s.interval ?? null,
      equity: s.equity ?? null,
      cash: pf.cash,
      positions: pf.positions,
      closed_trades: (pf.trades ?? []).length,
      last_price: s.last_price ?? null,
      last_closed_bar: s.last_closed ?? null,
    });
  };
  for (const name of readdirSync(root).sort()) {
    const dir = join(root, name);
    if (!statSync(dir).isDirectory()) continue;
    const m = PROFILE_DIR.exec(name);
    if (m) {
      for (const sym of readdirSync(dir).sort()) {
        if (statSync(join(dir, sym)).isDirectory()) read(join(dir, sym), Number(m[1]));
      }
    } else read(dir, 0);
  }
  return out;
}

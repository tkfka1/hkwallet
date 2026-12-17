/**
 * 매매 신호 알림. 내가 가진 종목(과 지켜볼 종목)에 전략을 돌려서, 가장 최근에 마감된 일봉에서 진입·청산 신호가 났으면 알린다.
 * 신호는 참고용이다. 주문은 나가지 않는다.
 *
 * 기본 전략은 추세(trend): 종가가 100일 이동평균 위로 올라오면 진입, 아래로 내려가면 청산 신호.
 * 신호가 '지금 상태'인지('진입 상태', '청산 상태')도 같은 규칙으로 과거를 되짚어 알려 준다.
 */
import { createHash } from 'node:crypto';
import type { Invest } from './invest.ts';
import { marketOf } from './invest-base.ts';
import type { Ledger } from './ledger.ts';
import { type Decimal, LedgerError } from './money.ts';
import type { Notifier } from './notify.ts';
import type { Candle } from './trading/domain.ts';
import type { CandleSource } from './trading/marketdata.ts';
import { build, REGISTRY, type Strategy } from './trading/strategies.ts';
import { commas } from './util.ts';

export class SignalError extends LedgerError {}

const KEY = 'signal_config';
const DAY = 86_400_000;

export interface SignalConfig {
  strategy: string;
  params: Record<string, number>;
  /** 보유 종목 말고도 지켜볼 종목 */
  watch: string[];
}
const DEFAULT: SignalConfig = { strategy: 'trend', params: { period: 100, band: 0 }, watch: [] };

export interface SignalState {
  symbol: string;
  name: string;
  held: boolean;
  strategy: string;
  params: Record<string, number>;
  /** 전략이 지금 '들어가 있어야 한다'고 보는지 */
  in_position: boolean;
  state_label: string;
  last_signal: { action: 'ENTER' | 'EXIT'; date: string; reason: string } | null;
  /** 가장 최근에 마감된 봉에서 난 신호인가 */
  fresh: boolean;
  close: Decimal | null;
  bar_date: string | null;
  bars: number;
  error?: string;
}

const label = (a: 'ENTER' | 'EXIT') => (a === 'ENTER' ? '진입(매수) 신호' : '청산(매도) 신호');

/** 마감된 봉만으로 전략을 되짚어 지금 상태와 마지막 신호를 구한다. 최근 `warmup × 3`봉 안에서 센다. */
export function replay(strat: Strategy, candles: Candle[]) {
  const n = candles.length;
  const start = Math.max(strat.warmup, n - (strat.warmup * 3 + 5));
  let inPos = false;
  let last: { action: 'ENTER' | 'EXIT'; ts: Date; reason: string } | null = null;
  for (let i = start; i <= n; i++) {
    const sig = strat.onCandle(candles.slice(0, i), inPos);
    // 첫 봉에서 난 신호는 되짚기를 시작한 자리일 뿐이라 상태만 맞추고 '마지막 신호'로 기록하지 않는다.
    const record = i > start;
    if (sig.action === 'ENTER' && !inPos) {
      inPos = true;
      if (record) last = { action: 'ENTER', ts: (candles[i - 1] as Candle).ts, reason: sig.reason };
    } else if (sig.action === 'EXIT' && inPos) {
      inPos = false;
      if (record) last = { action: 'EXIT', ts: (candles[i - 1] as Candle).ts, reason: sig.reason };
    }
  }
  return { inPos, last };
}

export class Signals {
  readonly L: Ledger;
  readonly invest: Invest;
  readonly md: CandleSource;
  readonly notifier: Notifier | null;
  readonly now: () => Date;

  constructor(ledger: Ledger, invest: Invest, md: CandleSource, notifier: Notifier | null = null, now: () => Date = () => new Date()) {
    this.L = ledger;
    this.invest = invest;
    this.md = md;
    this.notifier = notifier;
    this.now = now;
  }

  async config(): Promise<SignalConfig> {
    const r = await this.L.get('SELECT value FROM settings WHERE key = ?', KEY);
    const c = r ? (JSON.parse(r.value as string) as Partial<SignalConfig>) : {};
    return { strategy: c.strategy ?? DEFAULT.strategy, params: c.params ?? DEFAULT.params, watch: c.watch ?? [] };
  }

  async setConfig(
    p: { strategy?: string | null; params?: Record<string, unknown> | null; watch?: string[] | null },
    actor = 'web',
  ): Promise<SignalConfig> {
    const cur = await this.config();
    const strategy = p.strategy ?? cur.strategy;
    if (!(strategy in REGISTRY)) throw new SignalError(`전략은 ${Object.keys(REGISTRY).sort().join(', ')} 중 하나입니다`);
    const params = p.params
      ? Object.fromEntries(Object.entries(p.params).map(([k, v]) => [k, Math.trunc(Number(v))]))
      : p.strategy && p.strategy !== cur.strategy
        ? {}
        : cur.params;
    build(strategy, params); // 인자 검사
    const watch = p.watch ? [...new Set(p.watch.map((s) => s.trim().toUpperCase()).filter(Boolean))] : cur.watch;
    for (const s of watch) marketOf(s);
    if (watch.length > 30) throw new SignalError('지켜볼 종목은 30개까지입니다');
    const out = { strategy, params, watch };
    await this.L.run(
      'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      KEY,
      JSON.stringify(out),
    );
    await this.L.audit(actor, 'signal_config', out);
    return out;
  }

  /** 보유 종목(내 투자)과 지켜볼 종목. */
  async symbols(): Promise<{ symbol: string; name: string; held: boolean }[]> {
    const held = await this.L.all("SELECT symbol, name FROM invest_holdings WHERE mode = 'real' ORDER BY symbol");
    const out = new Map<string, { symbol: string; name: string; held: boolean }>();
    for (const h of held)
      out.set(h.symbol as string, { symbol: h.symbol as string, name: (h.name as string) || (h.symbol as string), held: true });
    for (const s of (await this.config()).watch) if (!out.has(s)) out.set(s, { symbol: s, name: s, held: false });
    return [...out.values()];
  }

  async state(symbol: string, name = symbol, held = false): Promise<SignalState> {
    const c = await this.config();
    const strat = build(c.strategy, c.params);
    const base = { symbol, name, held, strategy: c.strategy, params: c.params };
    try {
      const all = await this.md.fetchCandles(symbol, 'day', strat.warmup * 3 + 40);
      const nowMs = this.now().getTime();
      const closed = all.filter((x) => x.ts.getTime() + DAY <= nowMs); // 아직 진행 중인 오늘 봉은 뺀다
      if (closed.length <= strat.warmup)
        throw new SignalError(`일봉이 ${closed.length}개뿐이라 ${strat.warmup}일 지표를 계산할 수 없습니다`);
      const { inPos, last } = replay(strat, closed);
      const lastBar = closed[closed.length - 1] as Candle;
      const sig = last ? { action: last.action, date: last.ts.toISOString().slice(0, 10), reason: last.reason } : null;
      return {
        ...base,
        in_position: inPos,
        state_label: inPos ? '진입 상태(추세 위)' : '청산 상태(추세 아래)',
        last_signal: sig,
        fresh: !!last && last.ts.getTime() === lastBar.ts.getTime(),
        close: lastBar.close,
        bar_date: lastBar.ts.toISOString().slice(0, 10),
        bars: closed.length,
      };
    } catch (e) {
      if (!(e instanceof Error)) throw e;
      return {
        ...base,
        in_position: false,
        state_label: '계산 못 함',
        last_signal: null,
        fresh: false,
        close: null,
        bar_date: null,
        bars: 0,
        error: e.message,
      };
    }
  }

  async states(): Promise<SignalState[]> {
    const out: SignalState[] = [];
    for (const s of await this.symbols()) out.push(await this.state(s.symbol, s.name, s.held));
    return out;
  }

  /** 새로 마감된 봉에서 신호가 난 종목을 알린다. 같은 봉의 같은 신호는 한 번만 알린다. 만든 알림 수를 돌려준다. */
  async check(): Promise<number> {
    if (!this.notifier) return 0;
    let made = 0;
    for (const s of await this.states()) {
      if (!s.fresh || !s.last_signal) continue;
      const a = s.last_signal;
      const h = s.held
        ? await this.L.get("SELECT qty FROM invest_holdings WHERE mode = 'real' AND symbol = ? LIMIT 1", s.symbol)
        : undefined;
      const text = `${a.date} 종가 ${commas(s.close ?? 0)}원 기준 ${a.reason}.${h ? ` 보유 ${h.qty}.` : ''} 참고용 신호이고 주문은 나가지 않습니다.`;
      const dedupe = `signal:${createHash('sha1').update(`${s.symbol}:${s.strategy}:${a.date}:${a.action}`).digest('hex')}`;
      made += (await this.notifier.emit(
        'signal',
        `${s.name}(${s.symbol}) ${label(a.action)}`,
        text,
        { symbol: s.symbol, action: a.action, date: a.date, strategy: s.strategy, held: s.held },
        dedupe,
      ))
        ? 1
        : 0;
    }
    return made;
  }
}

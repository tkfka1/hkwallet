/**
 * 전략. 전략은 마감된 봉만 보고 '들어가라/나와라'만 말한다. Python `strategies.py`와 같다.
 * 수량, 리스크, 주문 방식은 엔진이 정한다 (LEAN의 Alpha / Portfolio / Risk / Execution 분리).
 */
import { Decimal, LedgerError } from '../money.ts';
import type { Candle } from './domain.ts';
import { fixed } from './fmt.ts';
import { rsi, sma } from './indicators.ts';

/** 전략 이름이나 인자가 잘못됐다(화면에는 400으로 나간다). */
export class StrategyError extends LedgerError {}

export type Action = 'HOLD' | 'ENTER' | 'EXIT';
export interface Signal {
  action: Action;
  reason: string;
}
const HOLD: Signal = { action: 'HOLD', reason: '' };

export interface Strategy {
  name: string;
  warmup: number;
  /** 마감된 봉 목록(오래된 것부터)과 현재 보유 여부를 받는다. 엔진은 반환된 신호를 다음 봉 시가에 집행한다. */
  onCandle(candles: Candle[], inPosition: boolean): Signal;
  /** 설정에 저장되는 숫자 인자 */
  params(): Record<string, string>;
}

/** 단기 이동평균이 장기 이동평균을 위로 뚫으면 진입, 아래로 뚫으면 청산. */
export class SmaCross implements Strategy {
  readonly name = 'sma_cross';
  readonly warmup: number;
  readonly fast: number;
  readonly slow: number;
  constructor(fast = 5, slow = 20) {
    if (fast >= slow) throw new StrategyError('fast must be shorter than slow');
    this.fast = fast;
    this.slow = slow;
    this.warmup = slow + 1;
  }
  params() {
    return { fast: String(this.fast), slow: String(this.slow) };
  }
  onCandle(candles: Candle[], inPosition: boolean): Signal {
    const closes = candles.map((c) => c.close);
    if (closes.length < this.warmup) return HOLD;
    const fNow = sma(closes, this.fast) as Decimal;
    const sNow = sma(closes, this.slow) as Decimal;
    const prev = closes.slice(0, -1);
    const fPrev = sma(prev, this.fast) as Decimal;
    const sPrev = sma(prev, this.slow) as Decimal;
    if (!inPosition && fPrev.lte(sPrev) && fNow.gt(sNow)) return { action: 'ENTER', reason: `SMA${this.fast} > SMA${this.slow} 상향 돌파` };
    if (inPosition && fPrev.gte(sPrev) && fNow.lt(sNow)) return { action: 'EXIT', reason: `SMA${this.fast} < SMA${this.slow} 하향 돌파` };
    return HOLD;
  }
}

/** RSI가 과매도 아래로 내려갔다가 다시 올라오면 진입, 과매수에 닿으면 청산. */
export class RsiReversion implements Strategy {
  readonly name = 'rsi_reversion';
  readonly warmup: number;
  readonly lowD: Decimal;
  readonly highD: Decimal;
  readonly period: number;
  constructor(period = 14, low = 30, high = 70) {
    this.period = period;
    this.lowD = new Decimal(low);
    this.highD = new Decimal(high);
    this.warmup = period + 2;
  }
  params() {
    return { period: String(this.period), low: this.lowD.toFixed(), high: this.highD.toFixed() };
  }
  onCandle(candles: Candle[], inPosition: boolean): Signal {
    const closes = candles.map((c) => c.close);
    if (closes.length < this.warmup) return HOLD;
    const now = rsi(closes, this.period) as Decimal;
    const prev = rsi(closes.slice(0, -1), this.period) as Decimal;
    if (!inPosition && prev.lt(this.lowD) && this.lowD.lte(now))
      return { action: 'ENTER', reason: `RSI ${fixed(prev, 1)} -> ${fixed(now, 1)} 과매도 탈출` };
    if (inPosition && now.gte(this.highD)) return { action: 'EXIT', reason: `RSI ${fixed(now, 1)} 과매수` };
    return HOLD;
  }
}

/**
 * 종가가 `period`일 이동평균보다 `band`(%의 10분의 1 단위)만큼 위면 진입, 그만큼 아래면 청산.
 * 가장 단순한 추세 추종이다. `band`는 이동평균 근처에서 자주 사고파는 것을 줄인다. band=20이면 2%.
 */
export class TrendFilter implements Strategy {
  readonly name = 'trend';
  readonly warmup: number;
  private readonly bandD: Decimal;
  readonly period: number;
  readonly band: number;
  constructor(period = 50, band = 0) {
    this.period = period;
    this.band = band;
    this.bandD = new Decimal(band).div(1000);
    this.warmup = period;
  }
  params() {
    return { period: String(this.period), band: String(this.band) };
  }
  onCandle(candles: Candle[], inPosition: boolean): Signal {
    const closes = candles.map((c) => c.close);
    if (closes.length < this.warmup) return HOLD;
    const ma = sma(closes, this.period) as Decimal;
    const px = closes[closes.length - 1] as Decimal;
    if (!inPosition && px.gt(ma.times(new Decimal(1).plus(this.bandD)))) return { action: 'ENTER', reason: `종가 > SMA${this.period}` };
    if (inPosition && px.lt(ma.times(new Decimal(1).minus(this.bandD)))) return { action: 'EXIT', reason: `종가 < SMA${this.period}` };
    return HOLD;
  }
}

/** 전략 이름과 인자 이름(Python 생성자 인자 순서와 같다). */
export const REGISTRY: Record<string, { args: string[]; make: (p: Record<string, number>) => Strategy }> = {
  sma_cross: { args: ['fast', 'slow'], make: (p) => new SmaCross(p.fast, p.slow) },
  rsi_reversion: { args: ['period', 'low', 'high'], make: (p) => new RsiReversion(p.period, p.low, p.high) },
  trend: { args: ['period', 'band'], make: (p) => new TrendFilter(p.period, p.band) },
};

export function build(name: string, params: Record<string, number> = {}): Strategy {
  const r = REGISTRY[name];
  if (!r)
    throw new Error(
      `unknown strategy '${name}'; choose from [${Object.keys(REGISTRY)
        .sort()
        .map((k) => `'${k}'`)
        .join(', ')}]`,
    );
  for (const k of Object.keys(params)) {
    if (!r.args.includes(k)) throw new StrategyError(`__init__() got an unexpected keyword argument '${k}'`);
  }
  return r.make(params);
}

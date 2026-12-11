/** 백테스트와 성과 지표. Python `backtest.py`와 같다. */
import { Decimal } from '../money.ts';
import type { Candle, Instrument } from './domain.ts';
import { Engine } from './engine.ts';
import { type ClosedTrade, Portfolio } from './portfolio.ts';
import { type RiskConfig, RiskManager, riskConfig } from './risk.ts';
import { SimBroker } from './sim.ts';
import type { Strategy } from './strategies.ts';

export interface BacktestResult {
  start_cash: Decimal;
  final_equity: Decimal;
  buy_and_hold_equity: Decimal;
  equity_curve: [string, Decimal][];
  trades: ClosedTrade[];
  fees: Decimal;
  taxes: Decimal;
  bars: number;
  bars_in_position: number;
  events: string[];
}

export const totalReturn = (r: BacktestResult) => r.final_equity.div(r.start_cash).minus(1);
export const buyAndHoldReturn = (r: BacktestResult) => r.buy_and_hold_equity.div(r.start_cash).minus(1);
export function maxDrawdown(r: BacktestResult): Decimal {
  let peak = new Decimal(0);
  let mdd = new Decimal(0);
  for (const [, eq] of r.equity_curve) {
    peak = Decimal.max(peak, eq);
    if (peak.gt(0)) mdd = Decimal.max(mdd, new Decimal(1).minus(eq.div(peak)));
  }
  return mdd;
}
export const winRate = (r: BacktestResult): Decimal | null =>
  r.trades.length ? new Decimal(r.trades.filter((t) => t.pnl.gt(0)).length).div(r.trades.length) : null;
export function profitFactor(r: BacktestResult): Decimal | null {
  const gains = r.trades.filter((t) => t.pnl.gt(0)).reduce((a, t) => a.plus(t.pnl), new Decimal(0));
  const losses = r.trades
    .filter((t) => t.pnl.lt(0))
    .reduce((a, t) => a.plus(t.pnl), new Decimal(0))
    .neg();
  return losses.isZero() ? null : gains.div(losses);
}
export const exposure = (r: BacktestResult) => (r.bars ? new Decimal(r.bars_in_position).div(r.bars) : new Decimal(0));

/** 봉 i가 마감될 때 낸 주문은 봉 i+1 시가에 체결된다. 미래 봉은 보지 않는다. warmupCandles는 지표 계산에만 쓰고 거래와 성과에는 넣지 않는다. */
export function runBacktest(
  candles: Candle[],
  instrument: Instrument,
  strategy: Strategy,
  cash: Decimal,
  risk: RiskConfig = riskConfig(),
  slippage: Decimal = new Decimal('0.0005'),
  warmupCandles: Candle[] | null = null,
): BacktestResult {
  if (!candles.length) throw new Error('no candles');
  const portfolio = new Portfolio(cash);
  const broker = new SimBroker(portfolio, slippage);
  const engine = new Engine(instrument, strategy, broker, portfolio, new RiskManager(risk));
  if (warmupCandles?.length) engine.warmUp(warmupCandles);
  const curve: [string, Decimal][] = [];
  let inPos = 0;
  for (const c of candles) {
    engine.onOpen(c);
    engine.onClosedBar(c);
    if (portfolio.position(instrument.symbol)) inPos += 1;
    curve.push([c.ts.toISOString().slice(0, 10), engine.equity()]);
  }
  const first = candles[0] as Candle;
  const last = candles[candles.length - 1] as Candle;
  const one = new Decimal(1);
  const bhQty = instrument.roundQty(cash.div(first.open.times(one.plus(instrument.fee_rate))));
  const bhCash = cash.minus(bhQty.times(first.open).times(one.plus(instrument.fee_rate)));
  const bhExit = bhQty.times(last.close).times(one.minus(instrument.fee_rate).minus(instrument.sell_tax_rate));
  return {
    start_cash: cash,
    final_equity: engine.equity(),
    buy_and_hold_equity: bhCash.plus(bhExit),
    equity_curve: curve,
    trades: [...portfolio.trades],
    fees: portfolio.fees_paid,
    taxes: portfolio.taxes_paid,
    bars: candles.length,
    bars_in_position: inPos,
    events: engine.events,
  };
}

/**
 * 전략 실험장. 어떤 종목이든 일봉으로 전략을 되돌려 보고(백테스트) 여러 전략을 나란히 비교한다. Python `lab.py`와 같다.
 * 백테스트는 과거에 맞춘 결과라서 앞으로를 보장하지 않는다. 단순 보유(buy & hold)와 늘 같이 보여 준다.
 */
import { Decimal, LedgerError } from '../money.ts';
import {
  type BacktestResult,
  buyAndHoldReturn,
  exposure,
  maxDrawdown,
  profitFactor,
  runBacktest,
  totalReturn,
  winRate,
} from './backtest.ts';
import { type CandleSource, currencyOf, stockInstrument } from './marketdata.ts';
import { returnPct } from './portfolio.ts';
import { riskConfig } from './risk.ts';
import { build, REGISTRY } from './strategies.ts';

export const DEFAULTS: Record<string, Record<string, number>[]> = {
  trend: [
    { period: 50, band: 0 },
    { period: 100, band: 0 },
    { period: 200, band: 0 },
  ],
  sma_cross: [
    { fast: 10, slow: 30 },
    { fast: 20, slow: 60 },
  ],
  rsi_reversion: [{ period: 14, low: 30, high: 70 }],
};
export const LABEL: Record<string, string> = {
  trend: '추세 (이동평균 위에서 보유)',
  sma_cross: '이동평균 교차',
  rsi_reversion: 'RSI 되돌림',
};

/** 값이 잘못됐다는 뜻의 오류(화면에는 400으로 나간다). */
export class LabError extends LedgerError {}

const q2 = (x: Decimal) => x.toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
const q1 = (x: Decimal) => x.toDecimalPlaces(1, Decimal.ROUND_HALF_EVEN);
const q0 = (x: Decimal) => x.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN);

function curveOf(r: BacktestResult, points = 120) {
  const c = r.equity_curve;
  const step = Math.max(1, Math.floor(c.length / points));
  const pick = c.filter((_, i) => i % step === 0);
  if (c.length && (c.length - 1) % step) pick.push(c[c.length - 1] as [string, Decimal]);
  return pick.map(([date, equity]) => ({ date, equity }));
}

function resultOf(r: BacktestResult, name: string, params: Record<string, number>) {
  const pf = profitFactor(r);
  const wr = winRate(r);
  const first = r.equity_curve[0];
  const last = r.equity_curve[r.equity_curve.length - 1];
  return {
    strategy: name,
    label: LABEL[name] ?? name,
    params,
    total_return_pct: q2(totalReturn(r).times(100)),
    buy_hold_pct: q2(buyAndHoldReturn(r).times(100)),
    max_drawdown_pct: q2(maxDrawdown(r).times(100)),
    trades: r.trades.length,
    win_rate_pct: wr === null ? null : q1(wr.times(100)),
    profit_factor: pf === null ? null : q2(pf),
    exposure_pct: q1(exposure(r).times(100)),
    fees: q0(r.fees),
    taxes: q0(r.taxes),
    start_cash: r.start_cash,
    final_equity: q0(r.final_equity),
    bars: r.bars,
    first: first ? first[0] : null,
    last: last ? last[0] : null,
    beats_hold: totalReturn(r).gt(buyAndHoldReturn(r)),
  };
}

export async function backtest(
  md: CandleSource,
  symbolIn: string,
  strategy = 'trend',
  params: Record<string, unknown> | null = null,
  daysIn = 730,
  stopLossPct: number | null = null,
  takeProfitPct: number | null = null,
  withCurve = true,
) {
  const symbol = symbolIn.trim().toUpperCase();
  if (!(strategy in REGISTRY)) throw new LabError(`전략은 ${Object.keys(REGISTRY).sort().join(', ')} 중 하나입니다`);
  const days = Math.max(60, Math.min(Math.trunc(daysIn), 3000));
  const p = Object.fromEntries(
    Object.entries(
      (params && Object.keys(params).length ? params : (DEFAULTS[strategy] as Record<string, number>[])[0]) as Record<string, unknown>,
    ).map(([k, v]) => [k, Math.trunc(Number(v))]),
  );
  const strat = build(strategy, p);
  const candles = await md.fetchCandles(symbol, 'day', days + strat.warmup);
  const warm = candles.slice(0, strat.warmup);
  const test = candles.slice(strat.warmup);
  if (test.length < 30)
    throw new LabError(`${symbol}의 일봉이 ${candles.length}개뿐이라 ${strat.warmup}일 지표를 계산한 뒤 돌려 볼 기간이 모자랍니다`);
  const cash = currencyOf(symbol) === 'USD' ? new Decimal(10_000) : new Decimal(10_000_000);
  const risk = riskConfig({
    max_order_krw: cash,
    max_position_pct: new Decimal(1),
    stop_loss_pct: stopLossPct ? new Decimal(String(stopLossPct)).div(100) : null,
    take_profit_pct: takeProfitPct ? new Decimal(String(takeProfitPct)).div(100) : null,
  });
  const r = runBacktest(test, stockInstrument(symbol), strat, cash, risk, undefined, warm);
  const out: Record<string, unknown> = { ...resultOf(r, strategy, p), symbol, currency: currencyOf(symbol), days: test.length };
  if (withCurve) {
    const first = test[0];
    const bh = test.map((c) => ({
      date: c.ts.toISOString().slice(0, 10),
      equity: cash.times(c.close).div((first as (typeof test)[0]).open),
    }));
    const step = Math.max(1, Math.floor(bh.length / 120));
    out.curve = curveOf(r);
    out.hold_curve = bh.filter((_, i) => i % step === 0);
  }
  out.trade_list = r.trades
    .map((t) => ({
      entry: t.entry_ts.toISOString().slice(0, 10),
      exit: t.exit_ts.toISOString().slice(0, 10),
      return_pct: q2(returnPct(t).times(100)),
      pnl: q0(t.pnl),
      reason: t.reason,
    }))
    .slice(-40);
  return out;
}

export async function compare(md: CandleSource, symbol: string, days = 730) {
  const rows: Record<string, unknown>[] = [];
  for (const [name, grid] of Object.entries(DEFAULTS)) {
    for (const p of grid) {
      try {
        rows.push(await backtest(md, symbol, name, p, days, null, null, false));
      } catch (e) {
        if (!(e instanceof LedgerError)) throw e;
        rows.push({ strategy: name, label: LABEL[name], params: p, error: e.message });
      }
    }
  }
  const ok = rows.filter((r) => !('error' in r));
  ok.sort((a, b) => (b.total_return_pct as Decimal).cmp(a.total_return_pct as Decimal));
  return {
    symbol: symbol.toUpperCase(),
    days,
    currency: currencyOf(symbol),
    results: [...ok, ...rows.filter((r) => 'error' in r)],
    buy_hold_pct: ok.length ? (ok[0] as Record<string, unknown>).buy_hold_pct : null,
    note: '과거 성적입니다. 가장 좋았던 것을 고르면 과거에만 맞춘 것일 수 있어, 기간을 나눠 다시 확인하세요.',
  };
}

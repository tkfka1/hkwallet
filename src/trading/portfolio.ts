/** 현금과 포지션. 체결(Fill)만이 상태를 바꾼다. Python `portfolio.py`와 같다(저장 모양도 같아서 서로 읽는다). */
import { Decimal } from '../money.ts';
import { type Fill, isoformat, ZERO } from './domain.ts';

export interface Position {
  symbol: string;
  qty: Decimal;
  /** 수수료를 포함한 1단위당 평균 매입 원가 */
  avg_cost: Decimal;
  entry_bar: number;
  entry_ts: Date;
}

export interface ClosedTrade {
  symbol: string;
  entry_ts: Date;
  exit_ts: Date;
  qty: Decimal;
  avg_cost: Decimal;
  exit_price: Decimal;
  pnl: Decimal;
  reason: string;
}

export const returnPct = (t: ClosedTrade): Decimal => {
  const cost = t.avg_cost.times(t.qty);
  return cost.isZero() ? ZERO : t.pnl.div(cost);
};

export class Portfolio {
  cash: Decimal;
  positions = new Map<string, Position>();
  trades: ClosedTrade[] = [];
  fees_paid: Decimal = ZERO;
  taxes_paid: Decimal = ZERO;

  constructor(cash: Decimal) {
    this.cash = cash;
  }

  position(symbol: string): Position | undefined {
    return this.positions.get(symbol);
  }

  equity(prices: Record<string, Decimal>): Decimal {
    let total = this.cash;
    for (const [sym, pos] of this.positions) total = total.plus(pos.qty.times(prices[sym] ?? pos.avg_cost));
    return total;
  }

  /** 체결을 반영한다. 매도면 이번 체결의 실현 손익을 돌려준다. */
  apply(symbol: string, fill: Fill, barIndex: number, reason = ''): Decimal | null {
    const notional = fill.qty.times(fill.price);
    this.fees_paid = this.fees_paid.plus(fill.fee);
    this.taxes_paid = this.taxes_paid.plus(fill.tax);
    const pos = this.positions.get(symbol);
    if (fill.side === 'BUY') {
      const cost = notional.plus(fill.fee);
      this.cash = this.cash.minus(cost);
      if (!pos) this.positions.set(symbol, { symbol, qty: fill.qty, avg_cost: cost.div(fill.qty), entry_bar: barIndex, entry_ts: fill.ts });
      else {
        const total = pos.qty.plus(fill.qty);
        pos.avg_cost = pos.avg_cost.times(pos.qty).plus(cost).div(total);
        pos.qty = total;
      }
      return null;
    }
    if (!pos || fill.qty.gt(pos.qty)) throw new Error(`sell ${fill.qty} ${symbol} exceeds position ${pos ? pos.qty : 0}`);
    const proceeds = notional.minus(fill.fee).minus(fill.tax);
    this.cash = this.cash.plus(proceeds);
    const pnl = proceeds.minus(pos.avg_cost.times(fill.qty));
    this.trades.push({
      symbol,
      entry_ts: pos.entry_ts,
      exit_ts: fill.ts,
      qty: fill.qty,
      avg_cost: pos.avg_cost,
      exit_price: fill.price,
      pnl,
      reason,
    });
    pos.qty = pos.qty.minus(fill.qty);
    if (pos.qty.isZero()) this.positions.delete(symbol);
    return pnl;
  }

  toDict() {
    return {
      cash: this.cash.toFixed(),
      fees_paid: this.fees_paid.toFixed(),
      taxes_paid: this.taxes_paid.toFixed(),
      positions: Object.fromEntries(
        [...this.positions].map(([s, p]) => [
          s,
          { qty: p.qty.toFixed(), avg_cost: p.avg_cost.toFixed(), entry_bar: p.entry_bar, entry_ts: isoformat(p.entry_ts) },
        ]),
      ),
      trades: this.trades.map((t) => ({
        symbol: t.symbol,
        entry_ts: isoformat(t.entry_ts),
        exit_ts: isoformat(t.exit_ts),
        qty: t.qty.toFixed(),
        avg_cost: t.avg_cost.toFixed(),
        exit_price: t.exit_price.toFixed(),
        pnl: t.pnl.toFixed(),
        reason: t.reason,
      })),
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: 저장된 JSON
  static fromDict(d: any): Portfolio {
    const p = new Portfolio(new Decimal(d.cash));
    p.fees_paid = new Decimal(d.fees_paid ?? '0');
    p.taxes_paid = new Decimal(d.taxes_paid ?? '0');
    for (const [s, v] of Object.entries<{ qty: string; avg_cost: string; entry_bar: number; entry_ts: string }>(d.positions ?? {})) {
      p.positions.set(s, {
        symbol: s,
        qty: new Decimal(v.qty),
        avg_cost: new Decimal(v.avg_cost),
        entry_bar: Number(v.entry_bar),
        entry_ts: new Date(v.entry_ts),
      });
    }
    for (const t of d.trades ?? []) {
      p.trades.push({
        symbol: t.symbol,
        entry_ts: new Date(t.entry_ts),
        exit_ts: new Date(t.exit_ts),
        qty: new Decimal(t.qty),
        avg_cost: new Decimal(t.avg_cost),
        exit_price: new Decimal(t.exit_price),
        pnl: new Decimal(t.pnl),
        reason: t.reason,
      });
    }
    return p;
  }
}

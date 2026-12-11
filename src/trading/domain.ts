/** 도메인 모델: 봉, 종목, 주문과 주문 상태 기계. Python `domain.py`와 같다. */
import { randomUUID } from 'node:crypto';
import { Decimal } from '../money.ts';

export const ZERO = new Decimal(0);

export interface Candle {
  /** 봉 시작 시각 */
  ts: Date;
  open: Decimal;
  high: Decimal;
  low: Decimal;
  close: Decimal;
  volume: Decimal;
}

export type Side = 'BUY' | 'SELL';
export type OrderType = 'MARKET' | 'LIMIT';
export type OrderStatus =
  | 'PENDING_APPROVAL'
  | 'DENIED'
  | 'SUBMITTED'
  | 'ACCEPTED'
  | 'PARTIALLY_FILLED'
  | 'FILLED'
  | 'CANCELED'
  | 'REJECTED'
  | 'EXPIRED';
export type Venue = 'UPBIT' | 'KIS' | 'TOSS';

export const TERMINAL = new Set<OrderStatus>(['DENIED', 'FILLED', 'CANCELED', 'REJECTED', 'EXPIRED']);

const TRANSITIONS: Record<string, Set<OrderStatus>> = {
  PENDING_APPROVAL: new Set(['SUBMITTED', 'DENIED', 'EXPIRED']),
  SUBMITTED: new Set(['ACCEPTED', 'REJECTED', 'PARTIALLY_FILLED', 'FILLED', 'CANCELED']),
  ACCEPTED: new Set(['PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'EXPIRED']),
  PARTIALLY_FILLED: new Set(['PARTIALLY_FILLED', 'FILLED', 'CANCELED', 'EXPIRED']),
};

export class InvalidTransition extends Error {}

export interface InstrumentInit {
  symbol: string;
  venue: Venue;
  fee_rate: Decimal;
  sell_tax_rate?: Decimal;
  qty_step?: Decimal;
  min_notional?: Decimal;
}

/** 종목과 거래 규칙. */
export class Instrument {
  readonly symbol: string;
  readonly venue: Venue;
  readonly fee_rate: Decimal;
  readonly sell_tax_rate: Decimal;
  readonly qty_step: Decimal;
  readonly min_notional: Decimal;

  constructor(o: InstrumentInit) {
    this.symbol = o.symbol;
    this.venue = o.venue;
    this.fee_rate = o.fee_rate;
    this.sell_tax_rate = o.sell_tax_rate ?? ZERO;
    this.qty_step = o.qty_step ?? new Decimal(1);
    this.min_notional = o.min_notional ?? ZERO;
  }

  get isStock(): boolean {
    return this.venue === 'KIS' || this.venue === 'TOSS';
  }

  roundQty(qty: Decimal): Decimal {
    if (qty.lte(0)) return ZERO;
    return qty.div(this.qty_step).toDecimalPlaces(0, Decimal.ROUND_DOWN).times(this.qty_step);
  }

  tickSize(price: Decimal): Decimal {
    return this.isStock ? krxTickSize(price) : upbitKrwTickSize(price);
  }

  /** 호가 단위에 맞춘다. 매수는 내림, 매도는 올림으로 불리하지 않게 한다. */
  roundPrice(price: Decimal, side: Side): Decimal {
    const tick = this.tickSize(price);
    return price
      .div(tick)
      .toDecimalPlaces(0, side === 'BUY' ? Decimal.ROUND_FLOOR : Decimal.ROUND_CEIL)
      .times(tick);
  }
}

const D = (x: string | number) => new Decimal(x);

/** KRX 주식 호가 단위 (2023-01 코스피·코스닥 통합 기준). */
export function krxTickSize(price: Decimal): Decimal {
  const table: [Decimal, Decimal][] = [
    [D(2000), D(1)],
    [D(5000), D(5)],
    [D(20000), D(10)],
    [D(50000), D(50)],
    [D(200000), D(100)],
    [D(500000), D(500)],
  ];
  for (const [upper, tick] of table) if (price.lt(upper)) return tick;
  return D(1000);
}

/** 업비트 KRW 마켓 호가 단위. 거래소가 바꿀 수 있으니 실주문 전 확인한다. */
export function upbitKrwTickSize(price: Decimal): Decimal {
  const table: [Decimal, Decimal][] = [
    [D('0.01'), D('0.000001')],
    [D('0.1'), D('0.00001')],
    [D(1), D('0.0001')],
    [D(10), D('0.001')],
    [D(100), D('0.01')],
    [D(1000), D('0.1')],
    [D(10000), D(1)],
    [D(100000), D(10)],
    [D(500000), D(50)],
    [D(1000000), D(100)],
    [D(2000000), D(500)],
  ];
  for (const [upper, tick] of table) if (price.lt(upper)) return tick;
  return D(1000);
}

export const won = (amount: Decimal): Decimal => amount.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

export interface Fill {
  order_id: string;
  ts: Date;
  side: Side;
  qty: Decimal;
  price: Decimal;
  fee: Decimal;
  tax: Decimal;
}

export class Order {
  instrument: Instrument;
  side: Side;
  qty: Decimal;
  type: OrderType;
  limit_price: Decimal | null;
  /** 신호를 낸 봉의 종가 */
  ref_price: Decimal | null;
  reason: string;
  created_at: Date | null;
  id: string;
  status: OrderStatus;
  filled_qty: Decimal;
  venue_order_id: string | null;
  history: string[] = [];

  constructor(
    instrument: Instrument,
    side: Side,
    qty: Decimal,
    o: {
      type?: OrderType;
      limit_price?: Decimal | null;
      ref_price?: Decimal | null;
      reason?: string;
      created_at?: Date | null;
      id?: string;
      status?: OrderStatus;
      filled_qty?: Decimal;
      venue_order_id?: string | null;
    } = {},
  ) {
    this.instrument = instrument;
    this.side = side;
    this.qty = qty;
    this.type = o.type ?? 'MARKET';
    this.limit_price = o.limit_price ?? null;
    this.ref_price = o.ref_price ?? null;
    this.reason = o.reason ?? '';
    this.created_at = o.created_at ?? null;
    this.id = o.id ?? randomUUID().replaceAll('-', '').slice(0, 24);
    this.status = o.status ?? 'PENDING_APPROVAL';
    this.filled_qty = o.filled_qty ?? ZERO;
    this.venue_order_id = o.venue_order_id ?? null;
  }

  get isOpen(): boolean {
    return !TERMINAL.has(this.status);
  }

  transition(next: OrderStatus, note = ''): void {
    if (TERMINAL.has(this.status) || !TRANSITIONS[this.status]?.has(next)) throw new InvalidTransition(`${this.status} -> ${next}`);
    this.history.push(`${this.status}->${next} ${note}`.trim());
    this.status = next;
  }
}

/** Python `datetime.isoformat()`처럼(마이크로초가 0이면 생략, +00:00). */
export function isoformat(d: Date): string {
  const ms = d.getUTCMilliseconds();
  const base = d.toISOString().slice(0, 19);
  return `${base}${ms ? `.${String(ms).padStart(3, '0')}000` : ''}+00:00`;
}

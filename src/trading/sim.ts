/** 가상 체결 브로커. 백테스트와 모의매매가 함께 쓴다. 주문은 다음 봉 시가에 체결하고, 체결가는 슬리피지만큼 불리하게 밀고 호가 단위에 맞춘다. */
import { Decimal } from '../money.ts';
import { type Candle, type Fill, type Order, won } from './domain.ts';
import type { Portfolio } from './portfolio.ts';

export interface OrderUpdate {
  status: Order['status'];
  filled_qty: Decimal;
  avg_price: Decimal | null;
  fee: Decimal;
  tax: Decimal;
}

/** 주문을 보내는 곳. 이 서비스에는 가상 체결(SimBroker)만 있다. 실제 주문을 내는 브로커는 옮기지 않았다. */
export interface Broker {
  name: string;
  is_real_money: boolean;
  submit(order: Order): void;
  onOpen(candle: Candle): [Order, Fill][];
  poll(order: Order): OrderUpdate | null;
}

export class SimBroker implements Broker {
  readonly name = 'sim';
  readonly is_real_money = false;
  pending: Order[] = [];
  readonly portfolio: Portfolio;
  readonly slippage: Decimal;

  constructor(portfolio: Portfolio, slippage: Decimal = new Decimal('0.0005')) {
    this.portfolio = portfolio;
    this.slippage = slippage;
  }

  submit(order: Order): void {
    order.venue_order_id = `sim-${order.id}`;
    this.pending.push(order);
  }

  poll(): OrderUpdate | null {
    return null;
  }

  onOpen(candle: Candle): [Order, Fill][] {
    const fills: [Order, Fill][] = [];
    const pending = this.pending;
    this.pending = [];
    for (const order of pending) {
      const fill = this.fill(order, candle);
      if (!fill) {
        order.transition('REJECTED', '가상 체결 불가 (잔고 또는 최소 주문 금액)');
        continue;
      }
      fills.push([order, fill]);
    }
    return fills;
  }

  private fill(order: Order, candle: Candle): Fill | null {
    const inst = order.instrument;
    const raw =
      order.side === 'BUY' ? candle.open.times(new Decimal(1).plus(this.slippage)) : candle.open.times(new Decimal(1).minus(this.slippage));
    // 체결가는 불리한 쪽으로 호가에 맞춘다: 매수는 올림, 매도는 내림. roundPrice는 지정가 기준(매수 내림, 매도 올림)이라 방향을 뒤집어 넘긴다.
    const price = inst.roundPrice(raw, order.side === 'BUY' ? 'SELL' : 'BUY');
    let qty = order.qty;
    if (order.side === 'BUY') {
      const perUnit = price.times(new Decimal(1).plus(inst.fee_rate));
      const affordable = inst.roundQty(this.portfolio.cash.div(perUnit));
      qty = Decimal.min(qty, affordable);
    } else {
      const pos = this.portfolio.position(inst.symbol);
      qty = Decimal.min(qty, pos ? pos.qty : new Decimal(0));
    }
    const notional = qty.times(price);
    if (qty.lte(0) || notional.lt(inst.min_notional)) return null;
    let fee = notional.times(inst.fee_rate);
    let tax = new Decimal(0);
    if (inst.isStock) {
      fee = won(fee);
      if (order.side === 'SELL') tax = won(notional.times(inst.sell_tax_rate));
    }
    return { order_id: order.id, ts: candle.ts, side: order.side, qty, price, fee, tax };
  }
}

/**
 * 엔진. 백테스트와 모의매매가 같은 코드를 쓰고 브로커만 바뀐다. Python `engine.py`와 같다.
 *
 * 한 봉의 흐름
 * 1. 새 봉이 열리면 `onOpen`: 가상 브로커가 대기 주문을 시가에 체결한다.
 * 2. 봉이 마감되면 `onClosedBar`: 리스크 상태 갱신 → 청산 배리어 → 전략 신호 → 주문 제안.
 * 3. 제안된 주문은 승인 대기열을 거치거나(반자동) 바로 브로커로 간다(자동).
 */
import { Decimal } from '../money.ts';
import { type Candle, type Fill, type Instrument, InvalidTransition, isoformat, Order, type Side } from './domain.ts';
import { fixed, signed } from './fmt.ts';
import type { Portfolio } from './portfolio.ts';
import type { RiskManager } from './risk.ts';
import type { Broker } from './sim.ts';
import type { Strategy } from './strategies.ts';

/** 승인 대기열의 최소 모양. 이 서비스의 모의 봇은 자동 승인이라 쓰지 않는다. */
export interface ApprovalPort {
  add(order: Order, now: Date): void;
  collect(now: Date): Record<string, string>;
}
export interface MarketHours {
  isOpen(now: Date): boolean;
}
export const alwaysOpen: MarketHours = { isOpen: () => true };

const DAY = 86_400_000;

export interface EngineOptions {
  approvals?: ApprovalPort | null;
  historyLimit?: number;
  /** 중요한 사건이 생기면 한 줄씩 알린다. */
  notify?: ((line: string) => void) | null;
  market?: MarketHours | null;
  deferLimitMs?: number;
}

export class Engine {
  readonly instrument: Instrument;
  readonly strategy: Strategy;
  readonly broker: Broker;
  readonly portfolio: Portfolio;
  readonly risk: RiskManager;
  readonly approvals: ApprovalPort | null;
  readonly historyLimit: number;
  readonly notify: ((line: string) => void) | null;
  readonly market: MarketHours;
  readonly deferLimitMs: number;
  candles: Candle[] = [];
  barIndex = 0;
  orders = new Map<string, Order>();
  events: string[] = [];
  reported = new Map<string, [Decimal, Decimal, Decimal]>();
  notional = new Map<string, Decimal>();
  /** 승인됐지만 장이 닫혀 있어 아직 보내지 않은 주문 id → 보류 시작 시각 */
  deferred = new Map<string, Date>();

  constructor(instrument: Instrument, strategy: Strategy, broker: Broker, portfolio: Portfolio, risk: RiskManager, o: EngineOptions = {}) {
    this.instrument = instrument;
    this.strategy = strategy;
    this.broker = broker;
    this.portfolio = portfolio;
    this.risk = risk;
    this.approvals = o.approvals ?? null;
    this.historyLimit = Math.max(o.historyLimit ?? 500, strategy.warmup + 1);
    this.notify = o.notify ?? null;
    this.market = o.market ?? alwaysOpen;
    this.deferLimitMs = o.deferLimitMs ?? 4 * DAY;
  }

  // ---- 상태 ----
  get symbol(): string {
    return this.instrument.symbol;
  }

  get lastPrice(): Decimal | null {
    return this.candles.length ? (this.candles[this.candles.length - 1] as Candle).close : null;
  }

  equity(): Decimal {
    const price = this.lastPrice;
    return this.portfolio.equity(price !== null ? { [this.symbol]: price } : {});
  }

  openOrders(): Order[] {
    return [...this.orders.values()].filter((o) => o.isOpen);
  }

  /** 재시작할 때 이미 지난 봉으로 지표만 채운다. 주문은 내지 않는다. */
  warmUp(candles: Candle[]): void {
    this.candles = candles.slice(-this.historyLimit);
  }

  private event(msg: string, important = false, ts: Date | null = null): void {
    const t = ts ?? (this.candles.length ? (this.candles[this.candles.length - 1] as Candle).ts : null);
    const line = `[${t ? isoformat(t) : '-'}] ${this.symbol} ${msg}`;
    this.events.push(line);
    if (important && this.notify) this.notify(`hkwallet ${line}`);
  }

  // ---- 봉 처리 ----
  onOpen(candle: Candle): void {
    for (const [order, fill] of this.broker.onOpen(candle)) this.applyFill(order, fill, true);
  }

  onClosedBar(candle: Candle): void {
    this.candles.push(candle);
    if (this.candles.length > this.historyLimit) this.candles.splice(0, this.candles.length - this.historyLimit);
    this.barIndex += 1;

    const before = this.risk.state;
    this.risk.onEquity(candle.ts, this.equity());
    if (this.risk.state !== before) this.event(`거래 상태 ${before} -> ${this.risk.state}: ${this.risk.state_reason}`, true);

    if (this.openOrders().length) return; // 이전 주문이 끝나기 전에는 새 판단을 하지 않는다.

    const pos = this.portfolio.position(this.symbol);
    if (pos && this.risk.state === 'HALTED') {
      this.propose('SELL', pos.qty, `정지 상태 청산: ${this.risk.state_reason}`, candle);
      return;
    }
    if (pos) {
      const reason = this.risk.checkBarriers(pos, candle, this.barIndex);
      if (reason) {
        this.propose('SELL', pos.qty, reason, candle);
        return;
      }
    }

    const signal = this.strategy.onCandle(this.candles, pos !== undefined);
    if (signal.action === 'ENTER' && !pos) {
      const [ok, why] = this.risk.canEnter(this.barIndex);
      if (!ok) {
        this.event(`진입 신호 무시 (${signal.reason}): ${why}`);
        return;
      }
      const budget = this.risk.entryBudget(this.equity(), this.portfolio.cash);
      const perUnit = candle.close.times(new Decimal(1).plus(this.instrument.fee_rate));
      const qty = perUnit.gt(0) ? this.instrument.roundQty(budget.div(perUnit)) : new Decimal(0);
      if (qty.lte(0) || qty.times(candle.close).lt(this.instrument.min_notional)) {
        this.event(`진입 신호 무시 (${signal.reason}): 주문 금액 부족 ${fixed(budget, 0)}`);
        return;
      }
      this.propose('BUY', qty, signal.reason, candle);
    } else if (signal.action === 'EXIT' && pos) this.propose('SELL', pos.qty, signal.reason, candle);
  }

  // ---- 주문 ----
  private propose(side: Side, qty: Decimal, reason: string, candle: Candle): void {
    const [ok, why] = side === 'SELL' ? this.risk.canExit() : this.risk.canEnter(this.barIndex);
    if (!ok) {
      this.event(`${side} 제안 차단 (${reason}): ${why}`, true);
      return;
    }
    const order = new Order(this.instrument, side, qty, { ref_price: candle.close, reason, created_at: candle.ts });
    this.orders.set(order.id, order);
    const desc = `${side} ${qty.toFixed()} @~${candle.close.toFixed()} (${reason}) id=${order.id}`;
    if (!this.approvals) {
      this.event(`주문 ${desc}`, true);
      this.send(order, new Date());
    } else {
      this.approvals.add(order, new Date());
      this.event(`승인 대기 ${desc}\n  승인: hkwallet approve ${order.id}`, true);
    }
  }

  private send(order: Order, now: Date): void {
    if (this.market.isOpen(now)) {
      this.submit(order);
      return;
    }
    if (!this.deferred.has(order.id)) this.deferred.set(order.id, now);
    this.event(`장이 닫혀 있어 개장 후 전송 ${order.side} ${order.qty.toFixed()} id=${order.id}`);
  }

  /** 장이 열렸으면 보류 주문을 보낸다. 너무 오래된 보류 주문은 만료시킨다. */
  flushDeferred(now: Date): void {
    for (const [oid, since] of [...this.deferred]) {
      const order = this.orders.get(oid);
      if (order?.status !== 'PENDING_APPROVAL') {
        this.deferred.delete(oid);
        continue;
      }
      if (now.getTime() - since.getTime() > this.deferLimitMs) {
        this.deferred.delete(oid);
        order.transition('EXPIRED', '장 개시 대기 시간 초과');
        this.event(`보류 주문 만료 ${order.side} ${order.qty.toFixed()}`, true);
      } else if (this.market.isOpen(now)) {
        this.deferred.delete(oid);
        this.submit(order);
        this.event(`개장, 주문 전송 ${order.side} ${order.qty.toFixed()}`, true);
      }
    }
  }

  private submit(order: Order): void {
    order.transition('SUBMITTED');
    try {
      this.broker.submit(order);
    } catch (e) {
      // 브로커 오류는 주문 거부로 기록하고 계속 돈다.
      const msg = e instanceof Error ? e.message : String(e);
      order.transition('REJECTED', msg.slice(0, 200));
      this.event(`주문 거부 ${order.side} ${order.qty.toFixed()}: ${msg}`, true);
    }
  }

  processApprovals(now: Date): void {
    if (!this.approvals) return;
    for (const [oid, decision] of Object.entries(this.approvals.collect(now))) {
      const order = this.orders.get(oid);
      if (order?.status !== 'PENDING_APPROVAL') continue;
      if (decision === 'approved') {
        this.event(`승인됨 ${order.side} ${order.qty.toFixed()}`, true);
        this.send(order, now);
      } else if (decision === 'denied') {
        order.transition('DENIED', '사람이 거절');
        this.event(`거절됨 ${order.side} ${order.qty.toFixed()}`);
      } else if (decision === 'expired') {
        order.transition('EXPIRED', '승인 시간 초과');
        this.event(`승인 시간 초과 ${order.side} ${order.qty.toFixed()}`);
      }
    }
  }

  /** 실거래 브로커의 주문 상태를 가져와 체결을 반영한다. 가상 브로커는 할 일이 없다. */
  sync(): void {
    for (const order of [...this.openOrders()]) {
      if (order.status === 'PENDING_APPROVAL') continue;
      let upd: Awaited<ReturnType<Broker['poll']>>;
      try {
        upd = this.broker.poll(order);
      } catch (e) {
        console.warn(`poll ${order.id} failed: ${e}`); // 조회 실패는 다음 확인 때 다시 한다.
        continue;
      }
      if (!upd) continue;
      const [prevQty, prevFee, prevTax] = this.reported.get(order.id) ?? [new Decimal(0), new Decimal(0), new Decimal(0)];
      const newQty = upd.filled_qty.minus(prevQty);
      if (newQty.gt(0) && upd.avg_price !== null) {
        // 누적 평균가에서 이번 증분 체결가를 역산한다.
        const prevNotional = this.notional.get(order.id) ?? new Decimal(0);
        const totalNotional = upd.avg_price.times(upd.filled_qty);
        const price = totalNotional.minus(prevNotional).div(newQty);
        this.notional.set(order.id, totalNotional);
        const fill: Fill = {
          order_id: order.id,
          ts: new Date(),
          side: order.side,
          qty: newQty,
          price,
          fee: upd.fee.minus(prevFee),
          tax: upd.tax.minus(prevTax),
        };
        this.reported.set(order.id, [upd.filled_qty, upd.fee, upd.tax]);
        this.applyFill(order, fill, upd.status === 'FILLED');
      }
      if (upd.status !== order.status && order.isOpen) {
        try {
          order.transition(upd.status);
        } catch (e) {
          if (!(e instanceof InvalidTransition)) throw e;
          console.warn(`order ${order.id}: ignored venue status ${e.message}`);
        }
        if (!order.isOpen) this.event(`주문 종료 ${order.side} ${order.status} 체결 ${upd.filled_qty.toFixed()}`);
      }
    }
  }

  private applyFill(order: Order, fill: Fill, final: boolean): void {
    const pnl = this.portfolio.apply(this.symbol, fill, this.barIndex, order.reason);
    order.filled_qty = order.filled_qty.plus(fill.qty);
    if (final && order.isOpen) order.transition('FILLED');
    let msg = `체결 ${fill.side} ${fill.qty.toFixed()} @ ${fill.price.toFixed()} 수수료 ${fixed(fill.fee, 2)}`;
    if (!fill.tax.isZero()) msg += ` 세금 ${fill.tax.toFixed()}`;
    if (pnl !== null) {
      msg += ` 손익 ${signed(pnl, 0)}`;
      this.risk.onExit(pnl, this.barIndex);
    }
    this.event(msg, true, fill.ts);
  }
}

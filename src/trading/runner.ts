/**
 * 모의매매 러너. Python `runner.py`와 같다.
 *
 * 주기적으로 봉을 가져와 새로 마감된 봉만 엔진에 넣는다. 상태는 `stateDir`에 JSON으로 저장해서 재시작해도
 * 현금, 포지션, 리스크 상태, 진행 중 주문을 이어간다. 저장 모양은 Python과 같아서 두 구현이 서로의 상태 파일을 읽는다.
 * 이 서비스의 러너는 가상 체결만 하고 자동 승인이다(실제 주문을 내는 브로커와 승인 대기열은 옮기지 않았다).
 */
import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { Decimal } from '../money.ts';
import { type Candle, type Instrument, isoformat, Order, type OrderStatus, type OrderType, type Side } from './domain.ts';
import { Engine } from './engine.ts';
import type { CandleSource } from './marketdata.ts';
import { Portfolio } from './portfolio.ts';
import { type RiskConfig, RiskManager } from './risk.ts';
import { SimBroker } from './sim.ts';
import type { Strategy } from './strategies.ts';

export const INTERVALS: Record<string, number> = {
  ...Object.fromEntries([1, 3, 5, 10, 15, 30, 60, 240].map((n) => [`minute${n}`, n * 60_000])),
  day: 86_400_000,
};

export interface RunnerOptions {
  /** 중요한 사건이 생기면 한 줄씩 알린다. */
  notify?: ((line: string) => void) | null;
  now?: () => Date;
}

export class Runner {
  readonly instrument: Instrument;
  readonly source: CandleSource;
  readonly interval: string;
  readonly stateDir: string;
  readonly engine: Engine;
  readonly broker: SimBroker;
  startCash: Decimal;
  lastClosed: Date | null = null;
  lastOpened: Date | null = null;
  private readonly step: number;
  private readonly statePath: string;
  private readonly equityPath: string;
  private readonly eventsPath: string;
  private eventsWritten = 0;
  private readonly nowFn: () => Date;

  constructor(
    instrument: Instrument,
    strategy: Strategy,
    source: CandleSource,
    interval: string,
    stateDir: string,
    cash: Decimal,
    risk: RiskConfig,
    o: RunnerOptions = {},
  ) {
    this.instrument = instrument;
    this.source = source;
    this.interval = interval;
    this.step = INTERVALS[interval] as number;
    this.stateDir = stateDir;
    mkdirSync(stateDir, { recursive: true });
    this.statePath = join(stateDir, 'state.json');
    this.equityPath = join(stateDir, 'equity.csv');
    this.eventsPath = join(stateDir, 'events.log');
    this.nowFn = o.now ?? (() => new Date());
    // biome-ignore lint/suspicious/noExplicitAny: 저장된 JSON
    const saved: any = existsSync(this.statePath) ? JSON.parse(readFileSync(this.statePath, 'utf8')) : null;
    this.startCash = saved ? new Decimal(saved.start_cash ?? cash) : cash;
    const portfolio = saved ? Portfolio.fromDict(saved.portfolio) : new Portfolio(cash);
    this.broker = new SimBroker(portfolio);
    this.engine = new Engine(instrument, strategy, this.broker, portfolio, new RiskManager(risk), { notify: o.notify ?? null });
    if (saved) this.restore(saved);
  }

  // biome-ignore lint/suspicious/noExplicitAny: 저장된 JSON
  private restore(s: any): void {
    const e = this.engine;
    if (s.symbol !== this.instrument.symbol) throw new Error(`state_dir holds ${s.symbol}, not ${this.instrument.symbol}`);
    e.risk.load(s.risk);
    e.barIndex = s.bar_index;
    this.lastClosed = s.last_closed ? new Date(s.last_closed) : null;
    this.lastOpened = s.last_opened ? new Date(s.last_opened) : null;
    for (const o of s.open_orders ?? []) {
      const order = new Order(this.instrument, o.side as Side, new Decimal(o.qty), {
        type: o.type as OrderType,
        limit_price: o.limit_price ? new Decimal(o.limit_price) : null,
        ref_price: o.ref_price ? new Decimal(o.ref_price) : null,
        reason: o.reason,
        id: o.id,
        status: o.status as OrderStatus,
        filled_qty: new Decimal(o.filled_qty),
        venue_order_id: o.venue_order_id ?? null,
      });
      e.orders.set(order.id, order);
      if (o.reported) {
        e.reported.set(order.id, o.reported.map((x: string) => new Decimal(x)) as [Decimal, Decimal, Decimal]);
        e.notional.set(order.id, new Decimal(o.notional));
      }
      if (order.status === 'SUBMITTED') this.broker.pending.push(order);
    }
    for (const [oid, since] of Object.entries<string>(s.deferred ?? {})) if (e.orders.has(oid)) e.deferred.set(oid, new Date(since));
  }

  private recordEquity(ts: Date, price: Decimal): void {
    const isNew = !existsSync(this.equityPath);
    const line = `${isoformat(ts)},${this.engine.equity().toFixed()},${this.engine.portfolio.cash.toFixed()},${price.toFixed()}\n`;
    appendFileSync(this.equityPath, (isNew ? 'ts,equity,cash,price\n' : '') + line);
  }

  private flushEvents(): void {
    const events = this.engine.events;
    if (events.length > this.eventsWritten) {
      appendFileSync(
        this.eventsPath,
        `${events
          .slice(this.eventsWritten)
          .map((l) => l.replaceAll('\n', ' '))
          .join('\n')}\n`,
      );
      this.eventsWritten = events.length;
    }
  }

  save(): void {
    const e = this.engine;
    const s = {
      symbol: this.instrument.symbol,
      venue: this.instrument.venue,
      broker: this.broker.name,
      interval: this.interval,
      strategy: { name: e.strategy.name, params: e.strategy.params() },
      start_cash: this.startCash.toFixed(),
      saved_at: this.nowFn().toISOString().replace('Z', '000+00:00'),
      bar_index: e.barIndex,
      last_closed: this.lastClosed ? isoformat(this.lastClosed) : null,
      last_opened: this.lastOpened ? isoformat(this.lastOpened) : null,
      last_price: e.lastPrice === null ? null : e.lastPrice.toFixed(),
      equity: e.equity().toFixed(),
      portfolio: e.portfolio.toDict(),
      risk: e.risk.toDict(),
      deferred: Object.fromEntries([...e.deferred].map(([oid, ts]) => [oid, isoformat(ts)])),
      open_orders: e.openOrders().map((o) => ({
        id: o.id,
        side: o.side,
        qty: o.qty.toFixed(),
        type: o.type,
        limit_price: o.limit_price === null ? null : o.limit_price.toFixed(),
        ref_price: o.ref_price === null ? null : o.ref_price.toFixed(),
        reason: o.reason,
        status: o.status,
        filled_qty: o.filled_qty.toFixed(),
        venue_order_id: o.venue_order_id,
        reported: e.reported.has(o.id) ? (e.reported.get(o.id) as Decimal[]).map((x) => x.toFixed()) : null,
        notional: (e.notional.get(o.id) ?? new Decimal(0)).toFixed(),
      })),
    };
    const tmp = `${this.statePath}.tmp`;
    writeFileSync(tmp, JSON.stringify(s, null, 2));
    renameSync(tmp, this.statePath);
  }

  /** 한 번 돈다. 새로 처리한 마감 봉 수를 돌려준다. */
  async tick(nowIn?: Date): Promise<number> {
    const now = nowIn ?? this.nowFn();
    const e = this.engine;
    const count = Math.max(e.strategy.warmup + 5, 50);
    const candles = await this.source.fetchCandles(this.instrument.symbol, this.interval, count);
    const closed = candles.filter((c) => c.ts.getTime() + this.step <= now.getTime());
    const current = candles.find((c) => c.ts.getTime() <= now.getTime() && now.getTime() < c.ts.getTime() + this.step);
    let added = 0;
    if (this.lastClosed === null) {
      // 처음 시작: 지난 봉은 지표 계산에만 쓰고 주문은 내지 않는다.
      e.warmUp(closed);
      if (closed.length) {
        this.lastClosed = (closed[closed.length - 1] as Candle).ts;
        this.lastOpened = this.lastClosed;
      }
    } else {
      const last = this.lastClosed;
      if (!e.candles.length) e.warmUp(closed.filter((c) => c.ts.getTime() <= last.getTime()));
      for (const c of closed) {
        if (c.ts.getTime() <= (this.lastClosed as Date).getTime()) continue;
        if (this.lastOpened === null || c.ts.getTime() > this.lastOpened.getTime()) {
          e.onOpen(c);
          this.lastOpened = c.ts;
        }
        e.onClosedBar(c);
        this.lastClosed = c.ts;
        added += 1;
        this.recordEquity(c.ts, c.close);
      }
    }
    e.processApprovals(now);
    e.flushDeferred(now);
    // 진행 중인 봉이 새로 열렸으면 가상 브로커가 대기 주문을 그 시가에 체결한다.
    if (current && (this.lastOpened === null || current.ts.getTime() > this.lastOpened.getTime())) {
      e.onOpen(current);
      this.lastOpened = current.ts;
    }
    e.sync();
    this.flushEvents();
    this.save();
    return added;
  }
}

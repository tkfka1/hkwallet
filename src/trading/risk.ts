/**
 * 리스크 관리. Python `risk.py`와 같다.
 * - 거래 상태: ACTIVE 정상 / REDUCING 하루 손실 한도를 넘음(신규 진입 금지, 청산만, 다음 날 ACTIVE) / HALTED 최대 낙폭을 넘음(청산하고 멈춤, 사람이 풀어야 함).
 * - 청산 배리어: 손절, 익절, 최대 보유 봉 수. 봉 종가로 판단한다.
 */
import { Decimal } from '../money.ts';
import type { Candle } from './domain.ts';
import { pct } from './fmt.ts';
import type { Position } from './portfolio.ts';

export type TradingState = 'ACTIVE' | 'REDUCING' | 'HALTED';

export interface RiskConfig {
  max_order_krw: Decimal;
  max_position_pct: Decimal;
  daily_loss_pct: Decimal;
  max_drawdown_pct: Decimal;
  stop_loss_pct: Decimal | null;
  take_profit_pct: Decimal | null;
  max_hold_bars: number | null;
  /** 손실로 청산한 뒤 다시 진입하기까지 기다릴 봉 수 */
  cooldown_bars: number;
}

export const riskConfig = (o: Partial<RiskConfig> = {}): RiskConfig => ({
  max_order_krw: new Decimal(1000000),
  max_position_pct: new Decimal('0.5'),
  daily_loss_pct: new Decimal('0.03'),
  max_drawdown_pct: new Decimal('0.15'),
  stop_loss_pct: new Decimal('0.05'),
  take_profit_pct: new Decimal('0.10'),
  max_hold_bars: null,
  cooldown_bars: 3,
  ...o,
});

const KST = 9 * 3600_000;
const kstDay = (d: Date) => new Date(d.getTime() + KST).toISOString().slice(0, 10);

export class RiskManager {
  config: RiskConfig;
  state: TradingState = 'ACTIVE';
  peak_equity: Decimal | null = null;
  day: string | null = null;
  day_start_equity: Decimal | null = null;
  last_loss_exit_bar: number | null = null;
  state_reason = '';

  constructor(config: RiskConfig) {
    this.config = config;
  }

  onEquity(ts: Date, equity: Decimal): void {
    const today = kstDay(ts);
    if (today !== this.day) {
      this.day = today;
      this.day_start_equity = equity;
      if (this.state === 'REDUCING') this.set('ACTIVE', '새 거래일');
    }
    if (this.peak_equity === null || equity.gt(this.peak_equity)) this.peak_equity = equity;
    if (this.state === 'HALTED') return;
    const peak = this.peak_equity as Decimal;
    const start = this.day_start_equity as Decimal;
    const drawdown = peak.gt(0) ? new Decimal(1).minus(equity.div(peak)) : new Decimal(0);
    if (drawdown.gte(this.config.max_drawdown_pct)) {
      this.set('HALTED', `낙폭 ${pct(drawdown)} >= ${pct(this.config.max_drawdown_pct)}`);
      return;
    }
    const dayLoss = start.gt(0) ? new Decimal(1).minus(equity.div(start)) : new Decimal(0);
    if (this.state === 'ACTIVE' && dayLoss.gte(this.config.daily_loss_pct))
      this.set('REDUCING', `오늘 손실 ${pct(dayLoss)} >= ${pct(this.config.daily_loss_pct)}`);
  }

  private set(state: TradingState, reason: string): void {
    this.state = state;
    this.state_reason = reason;
  }

  resume(): void {
    this.set('ACTIVE', '수동 재개');
    this.peak_equity = null;
  }

  canEnter(barIndex: number): [boolean, string] {
    if (this.state !== 'ACTIVE') return [false, `거래 상태 ${this.state}: ${this.state_reason}`];
    const cd = this.config.cooldown_bars;
    if (this.last_loss_exit_bar !== null && barIndex - this.last_loss_exit_bar < cd) return [false, `손실 청산 후 쿨다운 ${cd}봉`];
    return [true, ''];
  }

  canExit(): [boolean, string] {
    return [true, ''];
  }

  entryBudget(equity: Decimal, cash: Decimal): Decimal {
    return Decimal.max(0, Decimal.min(equity.times(this.config.max_position_pct), this.config.max_order_krw, cash));
  }

  checkBarriers(pos: Position, candle: Candle, barIndex: number): string | null {
    const c = this.config;
    const change = candle.close.div(pos.avg_cost).minus(1);
    if (c.stop_loss_pct !== null && change.lte(c.stop_loss_pct.neg())) return `손절 ${pct(change)}`;
    if (c.take_profit_pct !== null && change.gte(c.take_profit_pct)) return `익절 ${pct(change)}`;
    if (c.max_hold_bars !== null && barIndex - pos.entry_bar >= c.max_hold_bars) return `보유 ${barIndex - pos.entry_bar}봉 한도`;
    return null;
  }

  onExit(pnl: Decimal, barIndex: number): void {
    if (pnl.lt(0)) this.last_loss_exit_bar = barIndex;
  }

  toDict() {
    return {
      state: this.state,
      state_reason: this.state_reason,
      peak_equity: this.peak_equity === null ? null : this.peak_equity.toFixed(),
      day: this.day,
      day_start_equity: this.day_start_equity === null ? null : this.day_start_equity.toFixed(),
      last_loss_exit_bar: this.last_loss_exit_bar,
    };
  }

  // biome-ignore lint/suspicious/noExplicitAny: 저장된 JSON
  load(d: any): void {
    this.state = (d.state ?? 'ACTIVE') as TradingState;
    this.state_reason = d.state_reason ?? '';
    this.peak_equity = d.peak_equity ? new Decimal(d.peak_equity) : null;
    this.day = d.day ?? null;
    this.day_start_equity = d.day_start_equity ? new Decimal(d.day_start_equity) : null;
    this.last_loss_exit_bar = d.last_loss_exit_bar ?? null;
  }
}

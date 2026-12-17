/**
 * 리밸런싱 제안. 내 투자 보유 종목의 비중이 정한 목표에서 얼마나 벗어났는지 보고, 맞추려면 얼마나 사고팔면 되는지 계산한다.
 * 제안만 한다. 주문은 내지 않는다(거래는 증권사에서 하고 `record_investment_trade`로 적는다).
 *
 * 목표는 종목별 비중(%)이다. 목표가 없는 보유 종목은 건드리지 않고 "목표 없음"으로 따로 보여 준다.
 * 비중은 보유 종목 평가액 합계(예수금 제외)를 100으로 본다.
 */
import type { Invest } from './invest.ts';
import { marketOf } from './invest-base.ts';
import type { Ledger } from './ledger.ts';
import { Decimal, LedgerError } from './money.ts';
import type { Notifier } from './notify.ts';
import { dsum, mapSeq, won } from './util.ts';

export class RebalanceError extends LedgerError {}

const KEY = 'rebalance_targets';
const DEFAULT_THRESHOLD = 3; // 목표에서 이만큼(%p) 벗어나면 알린다
const MIN_ORDER = new Decimal(10_000); // 이보다 작은 매매는 제안하지 않는다(수수료가 더 크다)

export interface Targets {
  /** 종목 → 목표 비중(%) */
  weights: Record<string, number>;
  /** 벗어남 허용폭(%p) */
  threshold: number;
}

export class Rebalance {
  readonly L: Ledger;
  readonly invest: Invest;

  constructor(ledger: Ledger, invest: Invest) {
    this.L = ledger;
    this.invest = invest;
  }

  async targets(): Promise<Targets> {
    const r = await this.L.get('SELECT value FROM settings WHERE key = ?', KEY);
    const t = r ? (JSON.parse(r.value as string) as Partial<Targets>) : {};
    return { weights: t.weights ?? {}, threshold: t.threshold ?? DEFAULT_THRESHOLD };
  }

  async setTargets(weights: Record<string, unknown> | null | undefined, threshold?: number | null, actor = 'web'): Promise<Targets> {
    const cur = await this.targets();
    let next = cur.weights;
    if (weights) {
      next = {};
      for (const [sym, w] of Object.entries(weights)) {
        const symbol = sym.trim().toUpperCase();
        marketOf(symbol); // 종목 표기 검사
        const v = Number(w);
        if (!Number.isFinite(v) || v < 0 || v > 100) throw new RebalanceError(`${symbol}의 목표 비중은 0~100 사이 숫자여야 합니다`);
        if (v > 0) next[symbol] = v;
      }
      const sum = Object.values(next).reduce((a, b) => a + b, 0);
      if (sum > 100.0001) throw new RebalanceError(`목표 비중의 합이 ${sum}%입니다. 100%를 넘을 수 없습니다`);
    }
    const th = threshold ?? cur.threshold;
    if (!(th > 0 && th <= 50)) throw new RebalanceError('벗어남 허용폭은 0보다 크고 50 이하(%p)로 넣어 주세요');
    const out: Targets = { weights: next, threshold: th };
    await this.L.run(
      'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      KEY,
      JSON.stringify(out),
    );
    await this.L.audit(actor, 'rebalance_targets', out);
    return out;
  }

  /** 지금 비중과 목표를 견줘 사고팔 양을 제안한다. */
  async plan(account: string | number | null = null, thresholdIn?: number | null) {
    const t = await this.targets();
    const threshold = thresholdIn ?? t.threshold;
    const p = await this.invest.portfolio('real', true, account);
    const items = p.items.filter((i) => i.value.gt(0));
    const total = dsum(items.map((i) => i.value));
    const bySym = new Map<string, (typeof items)[number]>();
    for (const i of items) bySym.set(i.symbol, i);
    const rows = await mapSeq(Object.entries(t.weights), async ([symbol, target]) => {
      const it = bySym.get(symbol);
      const cur = it && total.gt(0) ? it.value.div(total).times(100) : new Decimal(0);
      const drift = cur.minus(target);
      const targetValue = total.times(target).div(100);
      const diff = targetValue.minus(it?.value ?? 0); // +면 더 사야 하고, -면 팔아야 한다
      const price = it?.price ?? null;
      const mk = marketOf(symbol);
      let qty = new Decimal(0);
      let amount = new Decimal(0);
      let action: 'buy' | 'sell' | 'hold' = 'hold';
      let why = '';
      if (drift.abs().lt(threshold)) why = `목표에서 ${threshold}%p 안`;
      else if (!price) why = it ? '시세를 받지 못했습니다' : '지금 보유하지 않아 시세를 모릅니다. 가격을 알면 직접 계산해 주세요';
      else {
        const step = mk === 'crypto' ? new Decimal('0.00000001') : new Decimal(1);
        let q = diff.abs().div(price).div(step).toDecimalPlaces(0, Decimal.ROUND_DOWN).times(step);
        if (diff.lt(0) && it) q = Decimal.min(q, it.qty);
        amount = won(q.times(price));
        if (q.lte(0) || amount.lt(MIN_ORDER)) why = '맞추려는 금액이 너무 작습니다';
        else {
          qty = q;
          action = diff.gt(0) ? 'buy' : 'sell';
        }
      }
      const aid = it?.account_id ?? 0;
      const fee = action === 'hold' ? new Decimal(0) : won(amount.times((await this.invest.fees.rate(aid || null, mk))[0]));
      const tax = action === 'sell' ? won(amount.times(this.invest.fees.taxRate(mk))) : new Decimal(0);
      return {
        symbol,
        name: it?.name ?? symbol,
        market: mk,
        current_pct: cur.toDecimalPlaces(1, Decimal.ROUND_HALF_EVEN),
        target_pct: new Decimal(target),
        drift_pct: drift.toDecimalPlaces(1, Decimal.ROUND_HALF_EVEN),
        value: it?.value ?? new Decimal(0),
        target_value: won(targetValue),
        price,
        action,
        qty,
        amount,
        fee,
        tax,
        note: why,
      };
    });
    rows.sort((a, b) => b.drift_pct.abs().cmp(a.drift_pct.abs()));
    const sells = rows.filter((r) => r.action === 'sell');
    const buys = rows.filter((r) => r.action === 'buy');
    const sellNet = dsum(sells.map((r) => r.amount.minus(r.fee).minus(r.tax)));
    const buyCost = dsum(buys.map((r) => r.amount.plus(r.fee)));
    const cash = (p.cash_total as Decimal | undefined) ?? new Decimal(0);
    return {
      total,
      threshold,
      targets_sum: new Decimal(Object.values(t.weights).reduce((a, b) => a + b, 0)),
      has_targets: rows.length > 0,
      needs_action: rows.some((r) => r.action !== 'hold'),
      items: rows,
      unmanaged: items
        .filter((i) => !(i.symbol in t.weights))
        .map((i) => ({
          symbol: i.symbol,
          name: i.name,
          current_pct: total.gt(0) ? i.value.div(total).times(100).toDecimalPlaces(1, Decimal.ROUND_HALF_EVEN) : new Decimal(0),
          value: i.value,
        })),
      sell_proceeds: sellNet,
      buy_cost: buyCost,
      cash,
      cash_short: Decimal.max(0, buyCost.minus(sellNet).minus(cash)),
      note: '제안일 뿐 주문이 아닙니다. 세금·수수료는 요율로 어림한 값이고, 해외 종목은 환전 비용이 더 듭니다. 거래는 증권사에서 하고 기록해 주세요.',
    };
  }

  /** 목표에서 허용폭 넘게 벗어난 종목이 있으면 알린다. 같은 달에 같은 종목들이면 한 번만. */
  async check(notifier: Notifier, now: Date = new Date()): Promise<number> {
    const t = await this.targets();
    if (!Object.keys(t.weights).length) return 0;
    const p = await this.plan();
    const off = p.items.filter((r) => r.drift_pct.abs().gte(p.threshold));
    if (!off.length) return 0;
    const month = now.toISOString().slice(0, 7);
    const list = off
      .slice(0, 4)
      .map((r) => `${r.name} ${r.current_pct}%(목표 ${r.target_pct}%)`)
      .join(', ');
    const title = `리밸런싱 점검: ${off.length}종목이 목표에서 벗어났습니다`;
    const text = `${list}. get_rebalance_plan으로 맞추려면 얼마나 사고파는지 볼 수 있습니다. 제안일 뿐 주문이 아닙니다.`;
    return (await notifier.emit(
      'rebalance',
      title,
      text,
      { symbols: off.map((r) => r.symbol) },
      `rebalance:${month}:${off
        .map((r) => r.symbol)
        .sort()
        .join(',')}`,
    ))
      ? 1
      : 0;
  }
}

import assert from 'node:assert/strict';
import { test } from 'node:test';
import { Ledger } from '../src/ledger.ts';
import { Decimal } from '../src/money.ts';
import { Registry } from '../src/registry.ts';
import { Signals } from '../src/signals.ts';
import { adviceTools } from '../src/tools/advice.ts';
import { ledgerTools } from '../src/tools/ledger.ts';
import type { Candle } from '../src/trading/domain.ts';
import type { CandleSource } from '../src/trading/marketdata.ts';
import { notifyEvents } from './notify-events.ts';

// biome-ignore lint/suspicious/noExplicitAny: 도구 결과를 느슨하게 읽는다
type J = any;
const DAY = 86_400_000;

async function setup() {
  const L = await Ledger.open(':memory:');
  const registry = (await Registry.create(L)).add(...ledgerTools, ...adviceTools);
  const svc = registry.svc;
  await L.addAccount('토스증권', 'brokerage', { institution: '토스증권' });
  const hold = async (sym: string, qty: number, price: number) => {
    await svc.invest.setHolding('토스증권', sym, qty, price, 'test');
    await svc.invest.prices.setManual(sym, price);
  };
  return { L, registry, svc, hold };
}

test('리밸런싱: 비중이 목표에서 벗어나면 사고팔 양을 제안하고, 허용폭 안이면 그대로 둔다', async () => {
  const { registry, svc, hold } = await setup();
  await hold('005930', 10, 70_000); // 700,000
  await hold('AAPL', 3, 100_000); // 300,000
  assert.equal((await svc.rebalance.plan()).has_targets, false);
  await registry.call('set_rebalance_targets', { weights: { '005930': 50, AAPL: 50 } }, 'test');
  const p = (await registry.call('get_rebalance_plan', {}, 'test')) as J;
  assert.equal(p.total, '1000000');
  const s = p.items.find((r: J) => r.symbol === '005930');
  const a = p.items.find((r: J) => r.symbol === 'AAPL');
  assert.deepEqual([s.current_pct, s.target_pct, s.drift_pct, s.action, s.qty, s.amount], ['70', '50', '20', 'sell', '2', '140000']);
  assert.deepEqual([a.current_pct, a.action, a.qty, a.amount], ['30', 'buy', '2', '200000']);
  assert.equal(s.tax, '280', '국내 매도세 0.20%');
  assert.ok(new Decimal(p.buy_cost).gt(p.sell_proceeds) && new Decimal(p.cash_short).gt(0), '예수금이 모자라면 알려 준다');
  const wide = (await registry.call('get_rebalance_plan', { threshold_pct: 25 }, 'test')) as J;
  assert.ok(wide.items.every((r: J) => r.action === 'hold') && wide.needs_action === false);
  // 목표 없는 보유는 건드리지 않는다
  await registry.call('set_rebalance_targets', { weights: { '005930': 40 } }, 'test');
  const one = (await registry.call('get_rebalance_plan', {}, 'test')) as J;
  assert.deepEqual(
    one.unmanaged.map((u: J) => u.symbol),
    ['AAPL'],
  );
});

test('리밸런싱: 목표 입력 검사', async () => {
  const { registry } = await setup();
  const bad = async (args: object, re: RegExp) => await assert.rejects(registry.call('set_rebalance_targets', args, 'test'), re);
  await bad({ weights: { '005930': 70, AAPL: 40 } }, /100%를 넘을 수 없습니다/);
  await bad({ weights: { '??': 10 } }, /종목 표기/);
  await bad({ weights: { '005930': -5 } }, /0~100/);
  await bad({ weights: { '005930': 10 }, threshold_pct: 0 }, /./);
});

test('리밸런싱 알림: 허용폭을 넘으면 한 번만 알린다', async () => {
  const { registry, svc, hold } = await setup();
  await hold('005930', 10, 70_000);
  await hold('AAPL', 3, 100_000);
  await registry.call('set_rebalance_targets', { weights: { '005930': 50, AAPL: 50 } }, 'test');
  const when = new Date('2026-12-08T03:00:00Z');
  assert.equal(await svc.rebalance.check(svc.notifier, when), 1);
  assert.equal(await svc.rebalance.check(svc.notifier, when), 0, '같은 달 같은 종목');
  const ev = notifyEvents(svc.notifier).find((e) => e.kind === 'rebalance');
  assert.match(String(ev?.title), /2종목이 목표에서 벗어났습니다/);
  assert.match(String(ev?.text), /주문이 아닙니다/);
});

/** 100일 동안 내려가다 마지막 마감 봉에서 크게 오르는 종목, 계속 오르는 종목, 짧은 종목. */
function source(lastBar: Date): CandleSource {
  const mk = (n: number, f: (i: number) => number): Candle[] =>
    Array.from({ length: n }, (_, i) => {
      const c = new Decimal(f(i));
      return { ts: new Date(lastBar.getTime() - (n - 1 - i) * DAY), open: c, high: c, low: c, close: c, volume: new Decimal(1) };
    });
  const series: Record<string, Candle[]> = {
    '005930': mk(160, (i) => (i < 159 ? 200 - i * 0.6 : 400)), // 마지막 봉에서 이동평균 위로
    AAPL: mk(160, (i) => 100 + i), // 쭉 올라 진입 상태
    'KRW-BTC': mk(160, (i) => (i < 159 ? 100 + i : 10)), // 마지막 봉에서 이동평균 아래로(청산 신호)
    TINY: mk(30, () => 10),
  };
  return {
    fetchCandles: async (symbol: string, _i: string, count: number) => {
      const s = series[symbol];
      if (!s) throw new Error(`시세를 찾을 수 없습니다: ${symbol}`);
      return s.slice(-count);
    },
  };
}

test('매매 신호: 새로 마감된 봉의 신호를 알리고, 같은 신호는 다시 알리지 않는다', async () => {
  const { registry, svc, hold, L } = await setup();
  await hold('005930', 5, 100);
  await hold('AAPL', 2, 100);
  const now = new Date('2026-12-08T03:00:00Z');
  const lastBar = new Date('2026-12-07T00:00:00Z'); // 어제 일봉이 마감된 마지막 봉
  const src = source(lastBar);
  const signals = new Signals(L, svc.invest, src, svc.notifier, () => now);
  await signals.setConfig({ watch: ['KRW-BTC', 'TINY'] });
  const states = await signals.states();
  const by = (s: string) => states.find((x) => x.symbol === s) as (typeof states)[number];
  assert.equal(by('005930').in_position, true);
  assert.equal(by('005930').fresh, true);
  assert.equal(by('005930').last_signal?.action, 'ENTER');
  assert.equal(by('005930').last_signal?.date, '2026-12-07');
  assert.equal(by('AAPL').in_position, true);
  assert.equal(by('AAPL').fresh, false, '오래전에 올라선 종목은 새 신호가 아니다');
  assert.equal(by('KRW-BTC').in_position, false);
  assert.equal(by('KRW-BTC').last_signal?.action, 'EXIT');
  assert.equal(by('KRW-BTC').held, false);
  assert.match(by('TINY').error ?? '', /일봉이 .*개뿐/);
  assert.equal(await signals.check(), 2, '삼성전자 진입, 비트코인 청산');
  assert.equal(await signals.check(), 0, '같은 봉의 같은 신호는 한 번만');
  const titles = notifyEvents(svc.notifier)
    .filter((e) => e.kind === 'signal')
    .map((e) => e.title)
    .sort();
  assert.deepEqual(titles, ['005930(005930) 진입(매수) 신호', 'KRW-BTC(KRW-BTC) 청산(매도) 신호']);
  const text = String(notifyEvents(svc.notifier).find((e) => e.title.includes('진입'))?.text);
  assert.match(text, /참고용 신호이고 주문은 나가지 않습니다/);
  // 도구로도 읽는다
  assert.ok(registry.tools.has('get_signals') && registry.tools.has('set_signal_watch'));
});

test('매매 신호: 설정 검사, 진행 중인 오늘 봉은 쓰지 않는다', async () => {
  const { svc, L } = await setup();
  await assert.rejects(() => svc.signals.setConfig({ strategy: 'nope' }), /전략은/);
  await assert.rejects(() => svc.signals.setConfig({ watch: ['??'] }), /종목 표기/);
  assert.deepEqual((await svc.signals.setConfig({ strategy: 'sma_cross', params: { fast: 5, slow: 20 } })).params, { fast: 5, slow: 20 });
  const now = new Date('2026-12-08T03:00:00Z');
  const src = source(new Date('2026-12-08T00:00:00Z')); // 마지막 봉이 오늘(아직 진행 중)
  const sg = new Signals(L, svc.invest, src, null, () => now);
  await sg.setConfig({ strategy: 'trend', params: { period: 100, band: 0 }, watch: ['AAPL'] });
  assert.equal((await sg.state('AAPL')).bar_date, '2026-12-07', '오늘 봉은 뺀다');
});

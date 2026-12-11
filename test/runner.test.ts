import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Decimal } from '../src/money.ts';
import type { Candle } from '../src/trading/domain.ts';
import { type CandleSource, stockInstrument } from '../src/trading/marketdata.ts';
import { type RiskConfig, riskConfig } from '../src/trading/risk.ts';
import { Runner } from '../src/trading/runner.ts';
import { tradingStatus } from '../src/trading/status.ts';
import { build } from '../src/trading/strategies.ts';
import { looseEqual } from './golden.ts';

const dir = new URL('./golden/', import.meta.url);
const script = JSON.parse(readFileSync(new URL('runner-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('runner-golden.json', dir), 'utf8'));

// biome-ignore lint/suspicious/noExplicitAny: 스크립트와 저장 파일은 모양이 제각각이다
type J = any;
const ID = /\b(?=[0-9]*[a-f])[0-9a-f]{24}\b/g;

class Source implements CandleSource {
  series: Record<string, Candle[]>;
  now = new Date();
  constructor(series: J) {
    this.series = Object.fromEntries(
      Object.entries<J[]>(series).map(([s, rows]) => [
        s,
        rows.map((r) => ({
          ts: new Date(r.ts),
          open: new Decimal(r.o),
          high: new Decimal(r.h),
          low: new Decimal(r.l),
          close: new Decimal(r.c),
          volume: new Decimal(r.v),
        })),
      ]),
    );
  }
  async fetchCandles(symbol: string, _interval: string, count: number) {
    return (this.series[symbol] as Candle[]).filter((c) => c.ts <= this.now).slice(-count);
  }
}

const riskOf = (d: J): RiskConfig =>
  riskConfig(Object.fromEntries(Object.entries(d).map(([k, v]) => [k, typeof v === 'string' ? new Decimal(v) : v])));
const clean = (x: J): J => {
  if (Array.isArray(x)) return x.map(clean);
  if (x && typeof x === 'object')
    return Object.fromEntries(
      Object.entries(x)
        .filter(([k]) => k !== 'saved_at')
        .map(([k, v]) => [k, clean(v)]),
    );
  return typeof x === 'string' ? x.replace(ID, '<id>') : x;
};
/** 글 속 숫자의 모양(후행 0, 지수 표기)만 맞춘다. 같은 값이면 같은 글자가 된다. */
const nums = (line: string) => line.replace(/\d+(?:\.\d+)?(?:E[+-]?\d+)?/g, (t) => new Decimal(t).toFixed());

test('러너: 봉을 따라 주문하고, 저장한 상태에서 이어 가는 것이 Python과 같다', async (t) => {
  const src = new Source(script.series);
  for (const run of script.runs) {
    await t.test(run.name, async () => {
      const rows = script.series[run.symbol];
      const start = new Date(rows[run.start].ts).getTime() + 12 * 3600_000;
      const sd = join(mkdtempSync(join(tmpdir(), 'hkw-runner-')), run.symbol);
      const make = () =>
        new Runner(stockInstrument(run.symbol), build(run.strategy, run.params), src, 'day', sd, new Decimal(run.cash), riskOf(run.risk));
      let runner = make();
      const steps: J[] = [];
      const nDays = rows.length - run.start - 1;
      for (let i = 0; i < nDays; i++) {
        if (run.restart_at.includes(i)) runner = make(); // 저장된 상태에서 이어 간다
        src.now = new Date(start + i * 86_400_000);
        if (i % 17 === 5) continue; // 며칠 건너뛰면 여러 봉이 한꺼번에 들어온다
        const added = await runner.tick(src.now);
        if (i % 10 === 0 || added > 1)
          steps.push({ i, new: added, state: clean(JSON.parse(readFileSync(join(sd, 'state.json'), 'utf8'))) });
      }
      const g = golden[run.name];
      looseEqual(steps, g.steps, `${run.name}.steps`);
      looseEqual(clean(JSON.parse(readFileSync(join(sd, 'state.json'), 'utf8'))), g.state, `${run.name}.state`);
      const events = readFileSync(join(sd, 'events.log'), 'utf8')
        .trim()
        .split('\n')
        .map((l) => nums(l.replace(ID, '<id>')));
      assert.deepEqual(events, g.events.map(nums));
      const equity = readFileSync(join(sd, 'equity.csv'), 'utf8').trim().split('\n').map(nums);
      assert.deepEqual(equity, g.equity.map(nums));
      assert.ok(g.state.portfolio.trades.length > 0, '거래가 있는 시나리오여야 한다');
      const status = tradingStatus(join(sd, '..')) as J[];
      assert.equal(status[0].symbol, run.symbol);
      assert.equal(status[0].closed_trades, g.state.portfolio.trades.length);
      rmSync(join(sd, '..'), { recursive: true, force: true });
    });
  }
});

test('러너: Python이 저장한 상태 파일에서 이어 가도 같은 결과가 나온다(되돌릴 때도 마찬가지)', async (t) => {
  const src = new Source(script.series);
  for (const run of script.runs) {
    await t.test(run.name, async () => {
      const g = golden[run.name];
      // Python 골든의 중간 저장 상태(이 시점은 마지막이 아닌 단계 중 거래가 이미 있는 곳)
      const mid =
        [...g.steps].reverse().find((s: J) => s.i < 150 && s.state.portfolio.trades.length > 0) ?? g.steps[Math.floor(g.steps.length / 2)];
      const sd = join(mkdtempSync(join(tmpdir(), 'hkw-resume-')), run.symbol);
      mkdirSync(sd, { recursive: true });
      writeFileSync(join(sd, 'state.json'), JSON.stringify({ ...mid.state, saved_at: new Date().toISOString() }, null, 2));
      const rows = script.series[run.symbol];
      const start = new Date(rows[run.start].ts).getTime() + 12 * 3600_000;
      const runner = new Runner(
        stockInstrument(run.symbol),
        build(run.strategy, run.params),
        src,
        'day',
        sd,
        new Decimal(run.cash),
        riskOf(run.risk),
      );
      const nDays = rows.length - run.start - 1;
      for (let i = mid.i + 1; i < nDays; i++) {
        src.now = new Date(start + i * 86_400_000);
        if (i % 17 === 5) continue;
        await runner.tick(src.now);
      }
      looseEqual(clean(JSON.parse(readFileSync(join(sd, 'state.json'), 'utf8'))), g.state, `${run.name}.state`);
      rmSync(join(sd, '..'), { recursive: true, force: true });
    });
  }
});

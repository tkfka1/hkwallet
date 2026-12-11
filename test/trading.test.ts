import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { type Http, HttpError, type Resp } from '../src/http.ts';
import { LedgerError, toJsonable } from '../src/money.ts';
import { backtest, compare } from '../src/trading/lab.ts';
import { MarketData, MarketDataError } from '../src/trading/marketdata.ts';
import { looseEqual } from './golden.ts';

const dir = new URL('./golden/', import.meta.url);
const script = JSON.parse(readFileSync(new URL('trading-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('trading-golden.json', dir), 'utf8'));

// biome-ignore lint/suspicious/noExplicitAny: 시세 응답은 외부 모양이다
type J = any;

/** 업비트·Yahoo 대신 스크립트의 일봉으로 답한다. */
class FakeHttp implements Http {
  calls = 0;
  async get(url: string, o: { params?: Record<string, string | number> } = {}): Promise<Resp> {
    this.calls++;
    const params = o.params ?? {};
    const reply = (status: number, payload: J): Resp => ({ status, text: JSON.stringify(payload), json: () => structuredClone(payload) });
    if (url.includes('upbit.com/v1/candles/days')) {
      let rows: J[] | undefined = script.data.upbit[params.market as string];
      if (!rows) return reply(404, {});
      if ('to' in params) {
        const to = String(params.to).replace(/Z$/, '');
        rows = rows.filter((r) => r.candle_date_time_utc < to);
      }
      return reply(200, rows.slice(0, Number(params.count)));
    }
    if (url.includes('finance.yahoo.com/v8/finance/chart/')) {
      const body = script.data.yahoo[url.split('/').at(-1) as string];
      return body ? reply(200, body) : reply(404, {});
    }
    throw new Error(url);
  }
  async post(): Promise<Resp> {
    throw new Error('POST는 쓰지 않는다');
  }
}

test('전략·백테스트·비교가 Python과 같다(40개 조회, 거래 156건)', async (t) => {
  const md = new MarketData(new FakeHttp());
  for (const q of script.queries) {
    await t.test(q.name, async () => {
      const a = q.args;
      let r: unknown;
      try {
        r = a.compare
          ? await compare(md, a.symbol, a.days ?? 730)
          : await backtest(
              md,
              a.symbol,
              a.strategy ?? 'trend',
              a.params,
              a.days ?? 730,
              a.stop_loss_pct ?? null,
              a.take_profit_pct ?? null,
            );
      } catch (e) {
        if (e instanceof LedgerError || e instanceof MarketDataError) r = { error: e.message };
        else throw e;
      }
      looseEqual(toJsonable(r), golden[q.name], q.name);
    });
  }
});

test('시세는 1시간 동안 다시 묻지 않고, 연결이 안 되면 알려 준다', async () => {
  const http = new FakeHttp();
  let now = 1000;
  const md = new MarketData(http, () => now);
  await md.fetchCandles('005930', 'day', 300);
  const calls = http.calls;
  await md.fetchCandles('005930', 'day', 300);
  assert.equal(http.calls, calls, '캐시');
  now += 3601;
  await md.fetchCandles('005930', 'day', 300);
  assert.ok(http.calls > calls);
  await assert.rejects(md.fetchCandles('005930', 'minute1', 10), /일봉만/);
  const down = new MarketData({
    get: async () => Promise.reject(new HttpError('x')),
    post: async () => Promise.reject(new HttpError('x')),
  } as Http);
  await assert.rejects(down.fetchCandles('AAPL', 'day', 100), /시세를 받지 못했습니다\(ConnectError\)/);
});

test('업비트가 429(요청이 너무 잦음)로 답하면 쉬었다가 다시 묻는다', async () => {
  const rows = script.data.upbit['KRW-BTC'].slice(0, 5);
  let calls = 0;
  const http = {
    get: async (): Promise<Resp> => {
      calls++;
      if (calls === 1) return { status: 429, text: '{}', json: () => ({}) };
      return { status: 200, text: JSON.stringify(rows), json: () => structuredClone(rows) };
    },
    post: async () => Promise.reject(new Error('POST는 쓰지 않는다')),
  } as Http;
  const candles = await new MarketData(http, undefined, 0).fetchCandles('KRW-BTC', 'day', 5);
  assert.equal(candles.length, 5);
  assert.equal(calls, 2);
});

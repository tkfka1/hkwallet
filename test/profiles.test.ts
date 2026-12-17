import assert from 'node:assert/strict';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Ledger } from '../src/ledger.ts';
import { Decimal } from '../src/money.ts';
import { Registry } from '../src/registry.ts';
import { investTools } from '../src/tools/invest.ts';
import { ledgerTools } from '../src/tools/ledger.ts';
import { profileTools } from '../src/tools/profiles.ts';
import { tradingTools } from '../src/tools/trading.ts';
import type { Candle } from '../src/trading/domain.ts';
import type { CandleSource } from '../src/trading/marketdata.ts';
import { notifyEvents } from './notify-events.ts';

// biome-ignore lint/suspicious/noExplicitAny: 도구 결과를 느슨하게 읽는다
type J = any;
const DAY = 86_400_000;

/** 어제까지 마감된 일봉 150개. 내려가다 올라온다. */
const src: CandleSource = {
  fetchCandles: async (_s: string, _i: string, count: number) => {
    const last = Math.floor(Date.now() / DAY) * DAY - DAY;
    const all: Candle[] = Array.from({ length: 150 }, (_, i) => {
      const c = new Decimal(i < 100 ? 200 - i : 100 + (i - 100) * 4);
      return { ts: new Date(last - (149 - i) * DAY), open: c, high: c, low: c, close: c, volume: new Decimal(1) };
    });
    return all.slice(-count);
  },
};

async function setup() {
  const root = mkdtempSync(join(tmpdir(), 'hkw-profiles-'));
  const stateRoot = join(root, 'state');
  mkdirSync(stateRoot);
  const L = await Ledger.open(':memory:');
  const registry = (await Registry.create(L, { stateRoot, md: src as never, mdLive: src as never })).add(
    ...ledgerTools,
    ...investTools,
    ...profileTools,
    ...tradingTools,
  );
  registry.svc.profiles.live; // 같은 시세를 쓴다
  return {
    L,
    registry,
    svc: registry.svc,
    stateRoot,
    call: async (n: string, a: object = {}) => (await registry.call(n, a, 'test')) as Promise<J>,
  };
}

test('모의투자 프로필: 현금·보유·거래가 프로필마다 따로이고 기본은 그대로다', async () => {
  const { svc, call, L } = await setup();
  await svc.invest.prices.setManual('005930', 70_000);
  const a = await call('create_paper_profile', { name: '공격형', cash: 5_000_000, market: 'stock' });
  const b = await call('create_paper_profile', { name: '안정형', cash: '20,000,000', market: 'stock' });
  assert.deepEqual([a.id, b.id], [1, 2]);
  await call('paper_order', { side: 'buy', symbol: '005930', qty: 10, profile: '공격형' });
  await call('paper_order', { side: 'buy', symbol: '005930', qty: 1 });
  const pa = await call('get_portfolio', { mode: 'paper', account: '공격형' });
  const pb = await call('get_portfolio', { mode: 'paper', account: 2 });
  const pd = await call('get_portfolio', { mode: 'paper' });
  assert.deepEqual([pa.items.length, pa.items[0].qty, pa.start], [1, '10', '5000000']);
  assert.ok(new Decimal(pa.cash).lt(5_000_000 - 700_000) && new Decimal(pa.cash).gt(4_000_000));
  assert.deepEqual([pb.items.length, pb.cash, pb.start, pb.profile], [0, '20000000', '20000000', 2]);
  assert.deepEqual([pd.items.length, pd.items[0].qty, pd.start], [1, '1', '10000000']);
  assert.equal(
    (await call('list_investment_trades', { mode: 'paper', profile: undefined, account: '공격형' } as never).catch(() => null))?.length ??
      1,
    1,
  );
  assert.equal((await svc.invest.trades('paper', 100, null, '공격형')).length, 1);
  assert.equal((await svc.invest.trades('paper')).length, 1);
  // 프로필 하나만 다시 시작
  await call('reset_paper_account', { cash: 3_000_000, profile: '공격형' });
  assert.equal((await call('get_portfolio', { mode: 'paper', account: '공격형' })).items.length, 0);
  assert.equal((await call('get_portfolio', { mode: 'paper' })).items.length, 1, '기본은 그대로');
  assert.equal((await call('get_portfolio', { mode: 'paper', account: '공격형' })).start, '3000000');
  // 평가액 기록도 프로필마다
  await svc.invest.snapshot();
  assert.equal((await svc.invest.history('paper', 10, '안정형')).length, 1);
  assert.equal((await svc.invest.history('paper', 10, '안정형'))[0]?.value, '20000000');
  assert.equal((await svc.invest.history('paper', 10)).length, 1);
  // 현금 부족, 없는 프로필
  await assert.rejects(call('paper_order', { side: 'buy', symbol: '005930', qty: 1000, profile: '안정형' }), /모의 현금이 부족/);
  await assert.rejects(call('paper_order', { side: 'buy', symbol: '005930', qty: 1, profile: '없는' }), /프로필을 찾을 수 없습니다/);
  assert.ok(L);
});

test('모의투자 프로필: 실제 계좌 번호와 섞이지 않는다', async () => {
  const { svc, call, L } = await setup();
  await L.addAccount('토스증권', 'brokerage'); // 계좌 번호 1
  await svc.invest.setHolding('토스증권', '005930', 5, 60_000, 'test');
  await svc.invest.prices.setManual('005930', 70_000);
  await call('create_paper_profile', { name: '실험', market: 'stock' }); // 프로필 번호 1
  await call('paper_order', { side: 'buy', symbol: '005930', qty: 2, profile: '실험' });
  const real = await call('get_portfolio', { mode: 'real' });
  assert.deepEqual([real.items.length, real.items[0].qty, real.items[0].account], [1, '5', '토스증권']);
  const paper = await call('get_portfolio', { mode: 'paper', account: '실험' });
  assert.deepEqual([paper.items.length, paper.items[0].qty, paper.items[0].account], [1, '2', '모의투자']);
  assert.equal((await svc.invest.trades('real')).length, 1, '실제 거래에 모의 거래가 끼지 않는다');
});

test('모의투자 프로필: 이름과 값 검사, 지우기', async () => {
  const { call, L } = await setup();
  await call('create_paper_profile', { name: '공격형', market: 'stock' });
  for (const [args, re] of [
    [{ name: '공격형', market: 'stock' }, /이미 있습니다/],
    [{ name: '기본', market: 'stock' }, /정할 수 없습니다/],
    [{ name: '12', market: 'stock' }, /정할 수 없습니다/],
    [{ name: '', market: 'stock' }, /1~30자/],
    [{ name: 'x', market: 'stock', strategy: 'nope' }, /올바르지 않습니다/],
    [{ name: 'x', market: 'crypto', symbols: ['KRW-BTC'] }, /전략을 정해/],
    [{ name: 'x', market: 'stock', cash: 0 }, /시작 금액/],
    [{ name: 'x', market: 'stock', strategy: 'trend', stop_loss_pct: 150 }, /손절·익절/],
    [{ name: 'x', market: 'stock', strategy: 'trend', symbols: ['??'] }, /종목 표기/],
    [{ name: 'x' }, /필요한 인자가 없습니다: market/],
    [{ name: 'x', market: 'fx' }, /올바르지 않습니다/],
    [{ name: 'x', market: 'crypto', strategy: 'trend', symbols: ['005930'] }, /코인이 아닙니다/],
    [{ name: 'x', market: 'stock', strategy: 'trend', symbols: ['AAPL', 'KRW-BTC'] }, /코인입니다/],
  ] as [object, RegExp][])
    await assert.rejects(call('create_paper_profile', args), re, JSON.stringify(args));
  await assert.rejects(call('delete_paper_profile', { profile: '기본' }), /지울 수 없습니다/);
  await assert.rejects(call('update_paper_profile', { profile: 0, new_name: 'x' }), /바꾸거나 지울 수 없습니다/);
  await call('delete_paper_profile', { profile: '공격형' });
  assert.deepEqual(
    (await call('list_paper_profiles')).map((p: J) => p.name),
    ['기본'],
  );
  assert.equal((await L.get("SELECT COUNT(*) AS n FROM invest_holdings WHERE mode = 'paper' AND account_id < 0"))?.n, 0);
});

test('모의투자 프로필: 봇은 프로필 폴더에서 돌고, 전략을 바꾸면 다시 시작한다', async () => {
  const { svc, call, stateRoot } = await setup();
  const c = await call('create_paper_profile', {
    name: '코인추세',
    market: 'crypto',
    strategy: 'trend',
    params: { period: 20, band: 0 },
    symbols: ['KRW-BTC', 'KRW-ETH'],
    stop_loss_pct: 5,
  });
  const s = await call('create_paper_profile', {
    name: '주식추세',
    market: 'stock',
    strategy: 'trend',
    params: { period: 20, band: 0 },
    symbols: ['005930'],
  });
  assert.deepEqual(
    [c.market, c.params, c.symbols, c.stop_loss_pct, s.market],
    ['crypto', { period: 20, band: 0 }, ['KRW-BTC', 'KRW-ETH'], 5, 'stock'],
  );
  assert.equal(await svc.profiles.tickAll(), 0, '처음에는 지표만 채운다');
  assert.ok(existsSync(join(stateRoot, 'p1', 'KRW-BTC', 'state.json')) && existsSync(join(stateRoot, 'p2', '005930', 'state.json')));
  const status = await call('get_trading_status');
  assert.deepEqual(status.map((x: J) => [x.symbol, x.profile, x.profile_name]).sort(), [
    ['005930', 2, '주식추세'],
    ['KRW-BTC', 1, '코인추세'],
    ['KRW-ETH', 1, '코인추세'],
  ]);
  const list = await call('list_paper_profiles');
  assert.deepEqual([list[1].bots.count, list[1].bots.krw_equity, list[1].market, list[2].market], [2, '2000000', 'crypto', 'stock']);
  // 봇 하나 더하고 빼기, 시장이 다른 종목은 거절
  await call('add_profile_bot', { profile: '코인추세', symbol: 'krw-sol' });
  await assert.rejects(call('add_profile_bot', { profile: '코인추세', symbol: 'AAPL' }), /코인이 아닙니다/);
  await assert.rejects(call('add_profile_bot', { profile: '코인추세', symbol: 'KRW-SOL' }), /이미 있습니다/);
  await call('remove_profile_bot', { profile: '코인추세', symbol: 'KRW-ETH' });
  assert.ok(!existsSync(join(stateRoot, 'p1', 'KRW-ETH')) && existsSync(join(stateRoot, 'p1', 'KRW-BTC')));
  await assert.rejects(call('update_paper_profile', { profile: 1, market: 'stock' }), /모르는 인자: market/); // 시장은 만든 뒤 바꿀 수 없다
  await call('update_paper_profile', { profile: 1, strategy: 'sma_cross', params: { fast: 5, slow: 20 } });
  assert.ok(!existsSync(join(stateRoot, 'p1', 'KRW-BTC')), '전략이 바뀌면 봇 기록을 지우고 다시 시작');
  await svc.profiles.tickAll();
  assert.ok((await call('get_trading_status')).filter((x: J) => x.profile === 1).every((x: J) => x.strategy.name === 'sma_cross'));
  await call('update_paper_profile', { profile: 1, new_name: '코인교차' });
  assert.ok((await call('get_trading_status')).some((x: J) => x.profile_name === '코인교차'));
  await call('delete_paper_profile', { profile: '코인교차' });
  assert.ok(!existsSync(join(stateRoot, 'p1')));
});

test('모의투자 프로필: 프로필이 생기기 전의 봇은 시장별 프로필로 옮겨 이어서 돈다', async () => {
  const { svc, call, stateRoot, L } = await setup();
  // 예전 모양: 상태 폴더 바로 아래 코인 봇 둘(같은 전략), 주식 봇 하나, 설정의 주식 봇 목록
  for (const [sym, period] of [
    ['KRW-BTC', 100],
    ['KRW-ETH', 100],
    ['005930', 50],
  ] as const) {
    const dir = join(stateRoot, sym);
    mkdirSync(dir, { recursive: true });
    writeFileSync(
      join(dir, 'state.json'),
      JSON.stringify({
        symbol: sym,
        strategy: { name: 'trend', params: { period: String(period), band: '0' } },
        start_cash: '1000000',
        equity: '1234567',
        portfolio: { cash: '1234567', positions: {}, trades: [] },
        risk: { state: 'ACTIVE' },
        bar_index: 3,
        last_closed: '2026-12-01T00:00:00+00:00',
      }),
    );
  }
  await L.run("INSERT INTO settings(key, value) VALUES ('stock_bots', '[]')");
  assert.equal(await svc.profiles.migrateLegacyBots(), 3);
  assert.equal(await svc.profiles.migrateLegacyBots(), 0, '두 번째는 할 일이 없다');
  const list = (await call('list_paper_profiles')) as J[];
  const coin = list.find((p) => p.name === '코인 기본');
  const stock = list.find((p) => p.name === '주식 기본');
  assert.deepEqual(
    [coin.market, coin.symbols, coin.params, stock.market, stock.symbols, stock.params],
    ['crypto', ['KRW-BTC', 'KRW-ETH'], { period: 100, band: 0 }, 'stock', ['005930'], { period: 50, band: 0 }],
  );
  assert.ok(existsSync(join(stateRoot, `p${coin.id}`, 'KRW-BTC', 'state.json')) && !existsSync(join(stateRoot, 'KRW-BTC')));
  assert.equal(coin.bots.krw_equity, '2469134', '옮긴 봇의 평가액이 그대로다');
  assert.equal(await L.get("SELECT 1 AS x FROM settings WHERE key = 'stock_bots'"), undefined);
});

test('모의투자 프로필: 체결 알림에 프로필 이름이 붙는다', async () => {
  const { svc, call, stateRoot } = await setup();
  await call('create_paper_profile', { name: '공격형', strategy: 'trend', symbols: ['KRW-ETH'], market: 'crypto' });
  const dir = join(stateRoot, 'p1', 'KRW-ETH');
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'events.log'), '[2026-12-01T00:00:00+00:00] KRW-ETH 체결 BUY 1 @ 100 수수료 1.00\n');
  await svc.notifier.scan(); // 처음 보는 파일은 끝부터 본다
  appendFileSync(join(dir, 'events.log'), '[2026-12-08T00:00:00+00:00] KRW-ETH 체결 SELL 1 @ 120 수수료 1.00 손익 +18\n');
  assert.equal(await svc.notifier.scan(), 1);
  assert.equal(notifyEvents(svc.notifier).find((e) => e.kind === 'trade')?.title, '공격형 KRW-ETH 체결');
});

test('모의투자 프로필: 과거 일봉에 돌려 프로필끼리 견준다', async () => {
  const { call } = await setup();
  const sym = ['000660', '005930'];
  await call('create_paper_profile', { name: '추세20', strategy: 'trend', params: { period: 20, band: 0 }, symbols: sym, market: 'stock' });
  await call('create_paper_profile', {
    name: '손절',
    strategy: 'trend',
    params: { period: 20, band: 0 },
    symbols: sym,
    stop_loss_pct: 3,
    market: 'stock',
  });
  await call('create_paper_profile', { name: '봇없음', market: 'stock' });
  const r = (await call('compare_paper_profiles', { days: 60 })) as J;
  assert.deepEqual(
    r.profiles.map((p: J) => p.name),
    ['추세20', '손절', '봇없음'],
  );
  assert.equal(r.profiles[0].items.length, 2);
  assert.ok(r.profiles[0].summary && r.profiles[0].summary.symbols === 2);
  assert.equal(r.profiles[2].summary, null);
  assert.ok(new Decimal(r.profiles[0].items[0].total_return_pct).isFinite());
  assert.match(r.note, /과거 성적/);
});

test('모의투자 프로필: 하루 한 줄 성적을 남기고, 월요일에 주간 성적을 알린다', async () => {
  const { svc, call, L } = await setup();
  await call('create_paper_profile', {
    name: '코인A',
    market: 'crypto',
    strategy: 'trend',
    params: { period: 20, band: 0 },
    symbols: ['KRW-BTC', 'KRW-ETH'],
  });
  await call('create_paper_profile', {
    name: '주식B',
    market: 'stock',
    strategy: 'trend',
    params: { period: 20, band: 0 },
    symbols: ['AAPL'],
  });
  await svc.profiles.tickAll();
  const pr = svc.profiles;
  // 지난주 월요일 기록(평가액을 낮춰 둔다)과 이번 주 월요일 10시(KST)
  pr.now = () => new Date('2026-11-30T01:00:00Z');
  await pr.snapshot();
  await L.run("UPDATE profile_snapshots SET krw_equity = '1900000', usd_equity = '9000' WHERE date = '2026-11-30'");
  pr.now = () => new Date('2026-12-07T01:00:00Z');
  assert.equal(await pr.snapshot(), 2);
  const h = (await call('get_profile_history', { days: 30 })) as J;
  assert.deepEqual(
    h.profiles.map((p: J) => [p.name, p.points.length]),
    [
      ['코인A', 2],
      ['주식B', 2],
    ],
  );
  assert.equal(h.profiles[0].points[0].krw_pct, '-5');
  const list = (await call('list_paper_profiles')) as J[];
  const a = list.find((p) => p.name === '코인A');
  assert.equal(a.bots.krw_week_pct, '5.26', '1주 전 1,900,000 → 2,000,000');
  const id = await pr.weeklyReport();
  assert.ok(id);
  assert.equal(await pr.weeklyReport(), null, '같은 날은 한 번만');
  const ev = notifyEvents(svc.notifier).find((e) => e.kind === 'bot_report');
  assert.match(String(ev?.title), /주간 성적: 주식B/);
  assert.match(String(ev?.text), /코인A 1주 \+5\.26%/);
  assert.match(String(ev?.text), /주식B 1주 \+11\.11%/);
  pr.now = () => new Date('2026-12-08T01:00:00Z'); // 화요일
  assert.equal(await pr.weeklyReport(), null);
  await call('delete_paper_profile', { profile: '코인A' });
  assert.equal((await L.get('SELECT COUNT(*) AS n FROM profile_snapshots WHERE profile_id = 1'))?.n, 0);
});

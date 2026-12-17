import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Credentials } from '../src/credentials.ts';
import { type Http, HttpError, type Resp } from '../src/http.ts';
import { type Env, Invest, InvestError, Prices } from '../src/invest.ts';
import { Ledger, type Row } from '../src/ledger.ts';
import { Decimal, LedgerError, toJsonable } from '../src/money.ts';
import { check } from '../src/riskcheck.ts';
import { looseEqual } from './golden.ts';

process.env.TZ = 'Asia/Seoul'; // 날짜 경계(자정)를 서버와 같은 기준으로 본다

const dir = new URL('./golden/', import.meta.url);
const script = JSON.parse(readFileSync(new URL('invest-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('invest-golden.json', dir), 'utf8'));

// biome-ignore lint/suspicious/noExplicitAny: 동작 스크립트(JSON)의 인자는 동작마다 모양이 다르다
type Args = Record<string, any>;

/** 시계와 무작위 값을 고정한다 (Python 쪽 골든 실행기와 같은 규칙). */
function fixedEnv() {
  const base = Date.UTC(2026, 11, 8, 3, 0, 0) / 1000;
  const s = { offset: 0, ticks: 0, uuid: 0 };
  const env: Env = {
    now: () => new Date((base + s.offset + ++s.ticks) * 1000),
    seconds: () => base + s.offset,
    uuid: () => `${(++s.uuid).toString(16).padStart(16, '0')}-0000-4000-8000-000000000000`,
  };
  return { env, s };
}

/** 바깥 서버 대신 스크립트의 응답으로 답한다. */
class FakeHttp implements Http {
  table: Record<string, Args>;
  constructor(table: Record<string, Args>) {
    this.table = structuredClone(table);
  }
  private answer(method: string, url: string, params?: Record<string, string | number>): Resp {
    const base = `${method} ${url.split('?')[0]}`;
    const key =
      base +
      (params && Object.keys(params).length
        ? ` ${Object.keys(params)
            .sort()
            .map((k) => `${k}=${params[k]}`)
            .join('&')}`
        : '');
    const e0 = this.table[key] ?? this.table[base];
    if (!e0) throw new Error(`fixture 없음: ${key}`);
    const e: Args = e0.seq ? (e0.seq.length > 1 ? e0.seq.shift() : e0.seq[0]) : e0;
    if (e.error) throw new HttpError('fake', 'ConnectError');
    const text: string = e.text ?? JSON.stringify(e.json);
    return { status: e.status, text, json: () => (e.json !== undefined ? structuredClone(e.json) : JSON.parse(text)) };
  }
  async get(url: string, o: { params?: Record<string, string | number> } = {}) {
    return this.answer('GET', url, o.params);
  }
  async post(url: string) {
    return this.answer('POST', url);
  }
}

const NUMCOLS = new Set([
  'qty',
  'avg_cost',
  'price',
  'fee',
  'tax',
  'amount',
  'realized',
  'value',
  'cost',
  'cash',
  'native',
  'change_pct',
  'rate',
]);
const NUM = /^[+-]?\d+(\.\d*)?([eE][+-]?\d+)?$/;
function normRow(r: Row): Row {
  const out: Row = {};
  for (const [k, v] of Object.entries(r)) {
    if (k === 'created_at' || k === 'updated_at') continue;
    out[k] = NUMCOLS.has(k) && typeof v === 'string' && NUM.test(v) ? new Decimal(v).toFixed() : v;
  }
  return out;
}

async function table(L: Ledger, name: string) {
  const order: Record<string, string> = {
    invest_holdings: 'mode, account_id, symbol',
    invest_trades: L.db.kind === 'postgres' ? 'ctid' : 'rowid',
    invest_prices: 'symbol',
    invest_snapshots: 'date, mode',
    settings: 'key',
    account_fees: 'account_id, market',
  };
  const rows = (await L.all(`SELECT * FROM ${name} ORDER BY ${order[name]}`)).map(normRow);
  if (name !== 'settings') return rows;
  return rows.map((r) => {
    if (String(r.key).startsWith('synced:')) return { ...r, value: '<time>' };
    return r.key === 'account_cash' ? { ...r, value: JSON.parse(String(r.value)) } : r;
  });
}

test('내 투자·모의투자·증권사 동기화가 Python 결과와 같다', async (t) => {
  const L = await Ledger.open(':memory:');
  const { env, s } = fixedEnv();
  const creds = await new Credentials(L, { HKWALLET_ENCRYPTION_KEY: script.credkey }).init();
  const http = new FakeHttp(script.http);
  const inv = await new Invest(L, { prices: new Prices(L, http, env), credentials: creds, env }).init();
  const results: unknown[] = [];
  const resolve = (a: Args): Args =>
    Object.fromEntries(
      Object.entries(a).map(([k, v]) => [k, v && typeof v === 'object' && '$ref' in v ? (results[v.$ref] as { id: string }).id : v]),
    );

  async function apply(op: { op: string; args: Args }): Promise<unknown> {
    const a = resolve(op.args);
    try {
      switch (op.op) {
        case 'add_account':
          return await L.addAccount(a.name, a.kind, { institution: a.institution, actor: 'golden' });
        case 'trade':
          return await inv.trade({
            mode: a.mode,
            side: a.side,
            symbol: a.symbol,
            qty: a.qty,
            price: a.price,
            account: a.account,
            on: a.on,
            fee: a.fee,
            memo: a.memo,
            actor: 'golden',
            tax: a.tax,
          });
        case 'delete_trade':
          return await inv.deleteTrade(a.id, 'golden');
        case 'set_holding':
          return await inv.setHolding(a.account, a.symbol, a.qty, a.avg_cost, 'golden');
        case 'set_account_cash':
          return await inv.setAccountCash(a.account, a.cash, 'golden');
        case 'reset_paper':
          return await inv.resetPaper(a.cash, 'golden');
        case 'price_manual':
          return await inv.prices.setManual(a.symbol, a.price);
        case 'fee_paper':
          return await inv.fees.setPaperPreset(a.market, a.institution, 'golden');
        case 'http':
          http.table[a.key] = structuredClone(a.resp);
          return null;
        case 'clock':
          s.offset += a.seconds;
          return null;
        case 'cred_save':
          return await creds.save(a.provider, a.fields, a.account, a.options, 'golden');
        case 'sync':
          return await inv.sync(a.provider, a.account, 'golden');
        case 'auto_sync':
          return await inv.autoSync();
        case 'snapshot':
          return await inv.snapshot();
        default:
          throw new Error(`알 수 없는 동작: ${op.op}`);
      }
    } catch (e) {
      if (e instanceof LedgerError) return { error: e.message };
      throw e;
    }
  }

  for (const [i, op] of script.ops.entries()) {
    const r = toJsonable(await apply(op));
    results.push(r);
    looseEqual(r ?? null, golden.results[i] ?? null, `ops[${i}] ${op.op} ${op.args.provider ?? op.args.symbol ?? ''}`);
  }

  async function query(q: { fn: string; args: Args }): Promise<unknown> {
    const a = q.args;
    try {
      switch (q.fn) {
        case 'portfolio':
          return await inv.portfolio(a.mode, a.refresh ?? true, a.account);
        case 'trades':
          return (await inv.trades(a.mode, a.limit ?? 100, a.symbol, a.account)).map(normRow);
        case 'history':
          return (await inv.history(a.mode, a.days ?? 180)).map(normRow);
        case 'risk':
          return check((await inv.portfolio('real', true)) as never);
        case 'settings':
          return {
            account_cash: JSON.parse((await inv.getSetting('account_cash')) ?? 'null'),
            paper_cash: await inv.getSetting('paper_cash'),
          };
        case 'raw':
          return await table(L, a.table);
        case 'accounts':
          return (await L.accounts(true)).map(({ created_at: _c, ...r }: Record<string, unknown>) => r);
        case 'net_worth':
          return await L.netWorth();
        case 'creds':
          return (await creds.status()).map(({ updated_at: _u, last_sync: _l, ...r }) => r);
        default:
          throw new Error(`알 수 없는 조회: ${q.fn}`);
      }
    } catch (e) {
      if (e instanceof LedgerError) return { error: e.message };
      throw e;
    }
  }
  for (const q of script.queries) {
    await t.test(q.name, async () => {
      let got = toJsonable(await query(q));
      let want = golden.queries[q.name];
      // PostgreSQL에는 SQLite의 rowid(넣은 순서)가 없다. 거래 표는 id로 줄을 맞춰 견준다.
      if (L.db.kind === 'postgres' && q.name === 'raw_invest_trades') {
        const byId = (rows: unknown) => [...(rows as { id: string }[])].sort((x, y) => (x.id < y.id ? -1 : 1));
        got = byId(got);
        want = byId(want);
      }
      looseEqual(got, want, q.name);
    });
  }
  assert.ok(InvestError);
  await L.close();
});

/**
 * 투자: 내 투자(실제 보유 기록)와 모의투자(가상 현금으로 직접 사고팔기). Python `invest.py`와 같은 표, 같은 규칙이다.
 *
 * - real: 내 증권·코인 계좌의 보유 종목. 매수·매도·배당을 기록하거나 증권사·거래소 잔고를 읽어 온다(조회 전용 키).
 *   실제 주문은 내지 않는다. 계좌별 보유 평가액은 장부 계좌의 평가액으로 반영해 순자산에 들어간다.
 * - paper: 가상 현금(기본 1,000만 원)으로 지금 시세에 바로 체결한다. 수수료를 뺀다. 돈은 움직이지 않는다.
 *
 * 평균 단가 방식: 매수하면 (기존 원가 + 새 원가) / 수량, 매도하면 평균 단가는 그대로 두고 실현 손익을 남긴다.
 * 금액은 모두 원화 Decimal 문자열이다.
 */
import { randomUUID } from 'node:crypto';
import { Credentials } from './credentials.ts';
import { Fees } from './fees.ts';
import { fetchHttp, type Http, HttpError } from './http.ts';
import { d, InvestError, marketOf, plain } from './invest-base.ts';
import type { Ledger, Row } from './ledger.ts';
import { Decimal, nowIso, parseDate, todayIso } from './money.ts';
import { syncProvider } from './sync.ts';
import { commas, dsum, won } from './util.ts';

export { InvestError, marketOf };

export const MODES: Record<string, string> = { real: '내 투자', paper: '모의투자' };
export const PAPER_START = new Decimal(10_000_000);
const PRICE_TTL = 60;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);
CREATE TABLE IF NOT EXISTS invest_holdings (
  mode TEXT NOT NULL, account_id INTEGER NOT NULL DEFAULT 0, symbol TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '', market TEXT NOT NULL, qty TEXT NOT NULL, avg_cost TEXT NOT NULL,
  updated_at TEXT NOT NULL, PRIMARY KEY (mode, account_id, symbol)
);
CREATE TABLE IF NOT EXISTS invest_trades (
  id TEXT PRIMARY KEY, mode TEXT NOT NULL, account_id INTEGER NOT NULL DEFAULT 0, date TEXT NOT NULL,
  symbol TEXT NOT NULL, side TEXT NOT NULL, qty TEXT NOT NULL, price TEXT NOT NULL, fee TEXT NOT NULL DEFAULT '0',
  tax TEXT NOT NULL DEFAULT '0', amount TEXT NOT NULL, realized TEXT, source TEXT NOT NULL, memo TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS invest_trades_mode ON invest_trades(mode, date);
CREATE TABLE IF NOT EXISTS invest_prices (
  symbol TEXT PRIMARY KEY, price TEXT NOT NULL, native TEXT NOT NULL, currency TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '', change_pct TEXT, source TEXT NOT NULL, ts REAL NOT NULL
);
CREATE TABLE IF NOT EXISTS paper_profiles (
  id INTEGER PRIMARY KEY, name TEXT NOT NULL UNIQUE, cash TEXT NOT NULL, strategy TEXT, params TEXT NOT NULL DEFAULT '{}',
  symbols TEXT NOT NULL DEFAULT '[]', stop_loss_pct TEXT, take_profit_pct TEXT, created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS invest_snapshots (
  date TEXT NOT NULL, mode TEXT NOT NULL, value TEXT NOT NULL, cost TEXT NOT NULL, cash TEXT NOT NULL,
  PRIMARY KEY (date, mode)
);`;

/** 시험에서 시계와 무작위 값을 고정하려고 나눠 둔 것. */
export interface Env {
  now: () => Date;
  uuid: () => string;
  /** 초 단위 시각(시세 캐시) */
  seconds: () => number;
}
export const realEnv: Env = { now: () => new Date(), uuid: () => randomUUID(), seconds: () => Date.now() / 1000 };

export interface Quote {
  symbol: string;
  price: string;
  native: string;
  currency: string;
  name: string;
  change_pct: string | null;
  source: string;
  ts: number;
  stale?: boolean;
}

const quoteOf = (r: Row): Quote => ({ ...(r as unknown as Quote) });

/** 시세. 업비트(코인), Yahoo(국내·해외 주식, 환율). 1분 캐시. */
export class Prices {
  readonly L: Ledger;
  readonly http: Http;
  readonly env: Env;

  constructor(ledger: Ledger, http: Http = fetchHttp(), env: Env = realEnv) {
    this.L = ledger;
    this.http = http;
    this.env = env;
  }

  private async cached(symbol: string, ttl: number): Promise<Quote | null> {
    const r = await this.L.get('SELECT * FROM invest_prices WHERE symbol = ?', symbol);
    return r && this.env.seconds() - Number(r.ts) < ttl ? quoteOf(r) : null;
  }

  private async store(
    symbol: string,
    price: Decimal,
    native: Decimal,
    currency: string,
    name: string,
    change: Decimal | null,
    source: string,
  ): Promise<Quote> {
    const row: Quote = {
      symbol,
      price: plain(price),
      native: plain(native),
      currency,
      name,
      change_pct: change === null ? null : change.toFixed(),
      source,
      ts: this.env.seconds(),
    };
    await this.L.run(
      "INSERT INTO invest_prices VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(symbol) DO UPDATE SET price=excluded.price, native=excluded.native, currency=excluded.currency, name=CASE WHEN excluded.name != '' THEN excluded.name ELSE invest_prices.name END, change_pct=excluded.change_pct, source=excluded.source, ts=excluded.ts",
      row.symbol,
      row.price,
      row.native,
      row.currency,
      row.name,
      row.change_pct,
      row.source,
      row.ts,
    );
    return row;
  }

  private async yahoo(ticker: string): Promise<Record<string, unknown>> {
    const r = await this.http.get(`https://query1.finance.yahoo.com/v8/finance/chart/${ticker}`, {
      params: { range: '5d', interval: '1d' },
    });
    if (r.status === 404) throw new InvestError(`시세를 찾을 수 없습니다: ${ticker}`);
    if (r.status >= 400) throw new HttpError(`status ${r.status}`, 'HTTPStatusError');
    const res = ((r.json() as { chart?: { result?: { meta: Record<string, unknown> }[] } }).chart?.result ?? []) as {
      meta: Record<string, unknown>;
    }[];
    if (!res.length || (res[0] as { meta: Record<string, unknown> }).meta.regularMarketPrice == null)
      throw new InvestError(`시세를 찾을 수 없습니다: ${ticker}`);
    return (res[0] as { meta: Record<string, unknown> }).meta;
  }

  async usdkrw(): Promise<Decimal> {
    const c = await this.cached('USDKRW', 600);
    if (c) return new Decimal(c.price);
    const m = await this.yahoo('KRW=X');
    const v = d(m.regularMarketPrice);
    await this.store('USDKRW', v, v, 'KRW', '원/달러', null, 'yahoo');
    return v;
  }

  async quote(symbolIn: string, ttl = PRICE_TTL): Promise<Quote> {
    const symbol = symbolIn.toUpperCase();
    const c = await this.cached(symbol, ttl);
    if (c) return c;
    const mk = marketOf(symbol);
    try {
      if (mk === 'crypto') {
        const r = await this.http.get('https://api.upbit.com/v1/ticker', { params: { markets: symbol } });
        if (r.status === 404 || r.status === 400) throw new InvestError(`업비트에 없는 종목입니다: ${symbol}`);
        if (r.status >= 400) throw new HttpError(`status ${r.status}`, 'HTTPStatusError');
        const t = (r.json() as Record<string, unknown>[])[0] as Record<string, unknown>;
        const p = d(t.trade_price);
        return await this.store(symbol, p, p, 'KRW', symbol.replace(/^KRW-/, ''), d(t.signed_change_rate).times(100), 'upbit');
      }
      if (mk === 'kr') {
        let m: Record<string, unknown> | null = null;
        let last: InvestError | null = null;
        for (const suffix of ['.KS', '.KQ']) {
          try {
            m = await this.yahoo(symbol + suffix);
            break;
          } catch (e) {
            if (!(e instanceof InvestError)) throw e;
            last = e;
          }
        }
        if (!m) throw last ?? new InvestError(symbol);
        const p = d(m.regularMarketPrice);
        const prev = m.chartPreviousClose || m.previousClose;
        const ch = prev ? p.div(d(prev)).minus(1).times(100) : null;
        return await this.store(symbol, p, p, 'KRW', String(m.longName || m.shortName || symbol), ch, 'yahoo');
      }
      const m = await this.yahoo(symbol);
      const native = d(m.regularMarketPrice);
      const cur = String(m.currency ?? 'USD');
      const fx = cur === 'USD' ? await this.usdkrw() : new Decimal(1);
      const prev = m.chartPreviousClose || m.previousClose;
      const ch = prev ? native.div(d(prev)).minus(1).times(100) : null;
      return await this.store(symbol, won(native.times(fx)), native, cur, String(m.shortName || m.longName || symbol), ch, 'yahoo');
    } catch (e) {
      if (!(e instanceof HttpError)) throw e;
      const old = await this.L.get('SELECT * FROM invest_prices WHERE symbol = ?', symbol);
      if (old) return { ...quoteOf(old), stale: true };
      throw new InvestError(`시세를 받지 못했습니다(${e.name}). 잠시 뒤 다시 시도해 주세요`);
    }
  }

  async setManual(symbol: string, price: unknown): Promise<Quote> {
    const p = d(price);
    if (p.lte(0)) throw new InvestError('가격은 0보다 커야 합니다');
    return this.store(symbol.toUpperCase(), p, p, 'KRW', '', null, 'manual');
  }
}

export interface TradeOpts {
  mode: string;
  side: string;
  symbol: string;
  qty: unknown;
  price?: unknown;
  account?: string | number | null;
  on?: string | null;
  fee?: unknown;
  memo?: string;
  actor?: string;
  source?: string;
  tax?: unknown;
}

const blank = (x: unknown) => x === null || x === undefined || x === '';

export class Invest {
  readonly L: Ledger;
  readonly credentials: Credentials;
  readonly fees: Fees;
  readonly prices: Prices;
  readonly env: Env;
  private stopFn: (() => void) | null = null;

  constructor(ledger: Ledger, o: { prices?: Prices; credentials?: Credentials; fees?: Fees; env?: Env } = {}) {
    this.L = ledger;
    this.env = o.env ?? realEnv;
    this.credentials = o.credentials ?? new Credentials(ledger);
    this.fees = o.fees ?? new Fees(ledger);
    this.prices = o.prices ?? new Prices(ledger, fetchHttp(), this.env);
  }

  async init(): Promise<this> {
    const ledger = this.L;
    await this.credentials.init();
    await this.fees.init();
    await ledger.schema(SCHEMA);
    // 예전 SQLite 장부에 1.1E+2처럼 저장된 수량을 110으로 고친다(PostgreSQL로는 고친 값이 옮겨진다).
    if (ledger.db.kind === 'sqlite')
      for (const [table, cols] of [
        ['invest_holdings', ['qty', 'avg_cost']],
        ['invest_trades', ['qty', 'price']],
      ] as const) {
        for (const c of cols) {
          for (const r of await ledger.all(`SELECT rowid AS rid, ${c} AS v FROM ${table} WHERE ${c} LIKE '%E%'`)) {
            await ledger.run(`UPDATE ${table} SET ${c} = ? WHERE rowid = ?`, plain(new Decimal(String(r.v))), r.rid);
          }
        }
      }
    return this;
  }

  today(): string {
    return todayIso(this.env.now());
  }

  now(): string {
    return nowIso(this.env.now());
  }

  // ---- 설정 ----
  async getSetting(key: string): Promise<string | null> {
    const r = await this.L.get('SELECT value FROM settings WHERE key = ?', key);
    return r ? (r.value as string) : null;
  }

  async setSetting(key: string, value: string): Promise<void> {
    await this.L.run('INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value', key, value);
  }

  // ---- 모의투자 프로필 ----
  // 프로필 0은 '기본'이다(예전부터 있던 모의투자). 새 프로필은 번호 N(1, 2, …)이고, 보유·거래 표에는 account_id = -N으로 적는다.
  // (음수라서 실제 계좌 번호와 겹치지 않는다.)

  /** 프로필 이름이나 번호 → 번호. 비우거나 '기본'이면 0. */
  async paperProfile(ref: unknown): Promise<number> {
    if (blank(ref) || ref === 0 || ref === '0' || ref === '기본') return 0;
    const r =
      typeof ref === 'number' || /^\d+$/.test(String(ref))
        ? await this.L.get('SELECT id FROM paper_profiles WHERE id = ?', Number(ref))
        : await this.L.get('SELECT id FROM paper_profiles WHERE name = ?', String(ref).trim());
    if (!r) throw new InvestError(`모의투자 프로필을 찾을 수 없습니다: ${String(ref)}`);
    return r.id as number;
  }

  /** 모의투자 현금·시작 금액·평가액 기록에 쓰는 이름표. */
  private paperKeys(profile: number) {
    return profile === 0
      ? { cash: 'paper_cash', start: 'paper_start', snap: 'paper' }
      : { cash: `paper_cash:${profile}`, start: `paper_start:${profile}`, snap: `paper:${profile}` };
  }

  async paperStartCash(profile = 0): Promise<Decimal> {
    if (profile === 0) return new Decimal((await this.getSetting('paper_start')) ?? PAPER_START.toFixed());
    return new Decimal(
      (await this.getSetting(this.paperKeys(profile).start)) ??
        ((await this.L.get('SELECT cash FROM paper_profiles WHERE id = ?', profile))?.cash as string) ??
        PAPER_START.toFixed(),
    );
  }

  async paperCash(profile = 0): Promise<Decimal> {
    const k = this.paperKeys(profile);
    const v = await this.getSetting(k.cash);
    if (v === null) {
      const start = profile === 0 ? PAPER_START : await this.paperStartCash(profile);
      await this.setSetting(k.cash, start.toFixed());
      await this.setSetting(k.start, start.toFixed());
      return start;
    }
    return new Decimal(v);
  }

  async resetPaper(cash: unknown = PAPER_START, actor = 'web', profileRef: unknown = null) {
    const profile = await this.paperProfile(profileRef);
    const c = won(d(cash));
    if (c.lte(0) || c.gt(new Decimal(10).pow(12))) throw new InvestError('시작 금액은 1원 이상 1조 원 이하로 넣어 주세요');
    const k = this.paperKeys(profile);
    await this.L.tx(async () => {
      await this.L.run("DELETE FROM invest_holdings WHERE mode = 'paper' AND account_id = ?", -profile);
      await this.L.run('DELETE FROM invest_snapshots WHERE mode = ?', k.snap);
      await this.setSetting(k.cash, c.toFixed());
      await this.setSetting(k.start, c.toFixed());
      await this.L.audit(actor, 'reset_paper', { cash: c.toFixed(), ...(profile && { profile }) });
    });
    return { cash: c };
  }

  // ---- 거래 ----
  async account(mode: string, account: unknown): Promise<number> {
    if (mode === 'paper') return -(await this.paperProfile(account));
    if (blank(account)) throw new InvestError('어느 계좌의 거래인지 골라 주세요');
    const aid = await this.L.accountId(account as string | number);
    const kind = ((await this.L.get('SELECT kind FROM accounts WHERE id = ?', aid)) as Row).kind as string;
    if (!['brokerage', 'crypto', 'pension', 'other'].includes(kind))
      throw new InvestError('투자 종목은 증권·코인·연금 계좌에만 넣을 수 있습니다');
    return aid;
  }

  /** 매수·매도·배당 한 건. paper는 지금 시세로 바로 체결한다(price를 주면 무시). */
  async trade(o: TradeOpts) {
    const { mode, side } = o;
    const memo = o.memo ?? '';
    const actor = o.actor ?? 'web';
    if (!(mode in MODES)) throw new InvestError('mode는 real(내 투자) 또는 paper(모의투자)입니다');
    if (!['buy', 'sell', 'dividend'].includes(side)) throw new InvestError('side는 buy, sell, dividend 중 하나입니다');
    const symbol = o.symbol.trim().toUpperCase();
    const mk = marketOf(symbol);
    const aid = await this.account(mode, o.account);
    const q = side !== 'dividend' ? d(o.qty) : new Decimal(0);
    if (side !== 'dividend' && q.lte(0)) throw new InvestError('수량은 0보다 커야 합니다');
    if (mk !== 'crypto' && side !== 'dividend' && !q.isInteger()) throw new InvestError('주식은 1주 단위로 거래합니다');
    let quote: Quote | null = null;
    let p: Decimal;
    let day: string;
    if (mode === 'paper') {
      if (side === 'dividend') throw new InvestError('모의투자에는 배당 기록이 없습니다');
      quote = await this.prices.quote(symbol, 30);
      if (quote.stale) throw new InvestError('지금 시세를 받지 못해 모의 주문을 낼 수 없습니다. 잠시 뒤 다시 시도해 주세요');
      p = new Decimal(quote.price);
      day = this.today();
    } else {
      if (blank(o.price)) throw new InvestError('체결 가격(배당이면 받은 금액)을 넣어 주세요');
      p = d(o.price);
      if (p.lte(0)) throw new InvestError('가격은 0보다 커야 합니다');
      day = o.on ? parseDate(o.on) : this.today();
    }
    const gross = side === 'dividend' ? p : q.times(p);
    // 수수료: 비우면 계좌(모의투자는 고른 회사)의 요율. 세금: 비우면 매도 때 시장별 세율.
    const autoFee = mode === 'paper' || blank(o.fee);
    const rate = (await this.fees.rate(aid, mk, mode))[0];
    let f = side === 'dividend' ? new Decimal(0) : autoFee ? won(gross.times(rate)) : won(d(o.fee));
    // 미국 주식은 원화를 달러로(또는 반대로) 바꾸는 환전 스프레드가 더 붙는다. 체결 내역의 수수료를 직접 넣었으면 이미 들어 있다고 본다.
    let fxCost = new Decimal(0);
    if (mk === 'us' && side !== 'dividend' && autoFee) {
      fxCost = won(gross.times((await this.fees.rate(aid, 'fx', mode))[0]));
      f = f.plus(fxCost);
    }
    let tax: Decimal;
    if (side !== 'sell') tax = new Decimal(0);
    else if (mode === 'paper' || blank(o.tax)) tax = won(gross.times(this.fees.taxRate(mk)));
    else tax = won(d(o.tax));
    return this.L.tx(async () => {
      const h = await this.L.get('SELECT * FROM invest_holdings WHERE mode = ? AND account_id = ? AND symbol = ?', mode, aid, symbol);
      const hq = h ? new Decimal(h.qty as string) : new Decimal(0);
      const hc = h ? new Decimal(h.avg_cost as string) : new Decimal(0);
      let realized: Decimal | null = null;
      let nq: Decimal;
      let avg: Decimal;
      let amount: Decimal;
      if (side === 'buy') {
        const cost = gross.plus(f);
        if (mode === 'paper') {
          const cash = await this.paperCash(-aid);
          if (cost.gt(cash)) throw new InvestError(`모의 현금이 부족합니다. 필요한 금액 ${commas(cost)}원, 남은 현금 ${commas(cash)}원`);
          await this.setSetting(this.paperKeys(-aid).cash, cash.minus(cost).toFixed());
        }
        nq = hq.plus(q);
        avg = hq.times(hc).plus(cost).div(nq);
        amount = cost.neg();
      } else if (side === 'sell') {
        if (q.gt(hq)) throw new InvestError(`가진 수량(${hq.toFixed()})보다 많이 팔 수 없습니다`);
        const proceeds = gross.minus(f).minus(tax);
        realized = won(proceeds.minus(q.times(hc)));
        if (mode === 'paper') await this.setSetting(this.paperKeys(-aid).cash, (await this.paperCash(-aid)).plus(proceeds).toFixed());
        nq = hq.minus(q);
        avg = hc;
        amount = proceeds;
      } else {
        realized = won(gross.minus(f));
        nq = hq;
        avg = hc;
        amount = gross.minus(f);
      }
      if (nq.gt(0)) {
        const name = quote?.name || (h ? (h.name as string) : '');
        await this.L.run(
          "INSERT INTO invest_holdings VALUES (?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(mode, account_id, symbol) DO UPDATE SET qty=excluded.qty, avg_cost=excluded.avg_cost, name=CASE WHEN excluded.name != '' THEN excluded.name ELSE invest_holdings.name END, updated_at=excluded.updated_at",
          mode,
          aid,
          symbol,
          name,
          mk,
          plain(nq),
          avg.toFixed(),
          this.now(),
        );
      } else if (h) await this.L.run('DELETE FROM invest_holdings WHERE mode = ? AND account_id = ? AND symbol = ?', mode, aid, symbol);
      const tid = `it_${this.env.uuid().replaceAll('-', '').slice(0, 16)}`;
      await this.L.run(
        'INSERT INTO invest_trades VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        tid,
        mode,
        aid,
        day,
        symbol,
        side,
        plain(q),
        p.toFixed(),
        f.toFixed(),
        tax.toFixed(),
        won(amount).toFixed(),
        realized === null ? null : realized.toFixed(),
        o.source ?? 'manual',
        memo.slice(0, 200),
        this.now(),
      );
      await this.L.audit(actor, `invest_${side}`, { mode, account_id: aid, symbol, qty: q.toFixed(), price: p.toFixed(), id: tid });
      return { id: tid, mode, side, symbol, qty: q, price: p, fee: f, fx_cost: fxCost, tax, realized, amount: won(amount) };
    });
  }

  /** 잘못 넣은 거래를 지운다. 보유 수량을 그 거래 전으로 다시 계산한다(내 투자만). */
  async deleteTrade(tradeId: string, actor = 'web') {
    const t = await this.L.get('SELECT * FROM invest_trades WHERE id = ?', tradeId);
    if (!t) throw new InvestError('거래를 찾을 수 없습니다');
    if (t.mode !== 'real') throw new InvestError('모의투자 거래는 지울 수 없습니다. 모의투자를 처음부터 다시 시작해 주세요');
    await this.L.tx(async () => {
      await this.L.run('DELETE FROM invest_trades WHERE id = ?', tradeId);
      await this.rebuild(t.account_id as number, t.symbol as string);
      await this.L.audit(actor, 'invest_delete', t);
    });
    return { deleted: tradeId };
  }

  private async rebuild(aid: number, symbol: string): Promise<void> {
    let q = new Decimal(0);
    let avg = new Decimal(0);
    const h = await this.L.get("SELECT name, market FROM invest_holdings WHERE mode='real' AND account_id=? AND symbol=?", aid, symbol);
    const name = h ? (h.name as string) : '';
    for (const t of await this.L.all(
      "SELECT * FROM invest_trades WHERE mode='real' AND account_id=? AND symbol=? AND side != 'snapshot' ORDER BY date, created_at",
      aid,
      symbol,
    )) {
      const tq = new Decimal(t.qty as string);
      const tp = new Decimal(t.price as string);
      const tf = new Decimal(t.fee as string);
      if (t.side === 'buy') {
        avg = q.times(avg).plus(tq.times(tp)).plus(tf).div(q.plus(tq));
        q = q.plus(tq);
      } else if (t.side === 'sell') q = q.minus(tq);
    }
    await this.L.run("DELETE FROM invest_holdings WHERE mode='real' AND account_id=? AND symbol=?", aid, symbol);
    if (q.gt(0))
      await this.L.run(
        "INSERT INTO invest_holdings VALUES ('real', ?, ?, ?, ?, ?, ?, ?)",
        aid,
        symbol,
        name,
        marketOf(symbol),
        plain(q),
        avg.toFixed(),
        this.now(),
      );
  }

  /** 보유 종목을 그대로 적는다(처음 등록하거나 증권사 화면과 맞출 때). 거래 기록에는 '맞춤'으로 남는다. */
  async setHolding(account: unknown, symbolIn: string, qty: unknown, avgCost: unknown, actor = 'web', source = 'manual') {
    const symbol = symbolIn.trim().toUpperCase();
    const mk = marketOf(symbol);
    const aid = await this.account('real', account);
    const q = d(qty);
    const c = d(avgCost);
    if (q.lt(0) || c.lt(0)) throw new InvestError('수량과 평균 단가는 0 이상이어야 합니다');
    await this.L.tx(async () => {
      if (q.isZero()) await this.L.run("DELETE FROM invest_holdings WHERE mode='real' AND account_id=? AND symbol=?", aid, symbol);
      else {
        await this.L.run(
          "INSERT INTO invest_holdings VALUES ('real', ?, ?, '', ?, ?, ?, ?) ON CONFLICT(mode, account_id, symbol) DO UPDATE SET qty=excluded.qty, avg_cost=excluded.avg_cost, updated_at=excluded.updated_at",
          aid,
          symbol,
          mk,
          plain(q),
          c.toFixed(),
          this.now(),
        );
      }
      await this.L.run(
        "INSERT INTO invest_trades VALUES (?, 'real', ?, ?, ?, 'snapshot', ?, ?, '0', '0', '0', NULL, ?, '보유 맞춤', ?)",
        `it_${this.env.uuid().replaceAll('-', '').slice(0, 16)}`,
        aid,
        this.today(),
        symbol,
        plain(q),
        c.toFixed(),
        source,
        this.now(),
      );
      await this.L.audit(actor, 'invest_set_holding', { account_id: aid, symbol, qty: q.toFixed(), avg_cost: c.toFixed() });
    });
    return { account_id: aid, symbol, qty: q, avg_cost: c };
  }

  // ---- 조회 ----
  async portfolio(mode: string, refresh = true, account: unknown = null) {
    if (!(mode in MODES)) throw new InvestError('mode는 real 또는 paper입니다');
    const profile = mode === 'paper' ? await this.paperProfile(account) : 0;
    const only = mode === 'paper' ? -profile : !blank(account) ? await this.account(mode, account) : null;
    const rows = await this.L.all(
      `SELECT h.*, a.name AS account FROM invest_holdings h LEFT JOIN accounts a ON a.id = h.account_id AND h.mode = 'real' WHERE h.mode = ?${only !== null ? ' AND h.account_id = ?' : ''} ORDER BY h.account_id, h.symbol`,
      mode,
      ...(only !== null ? [only] : []),
    );
    const ZERO = new Decimal(0);
    let value = ZERO;
    let cost = ZERO;
    let dayChange = ZERO;
    const errors: string[] = [];
    type Item = {
      account_id: number;
      account: string;
      symbol: string;
      name: string;
      market: string;
      qty: Decimal;
      avg_cost: Decimal;
      price: Decimal | null;
      currency: string;
      native: string | null;
      value: Decimal;
      cost: Decimal;
      pnl: Decimal;
      pnl_pct: Decimal | null;
      change_pct: Decimal | null;
      stale: boolean;
      weight: Decimal;
    };
    const items: Item[] = [];
    for (const r of rows) {
      const q = new Decimal(r.qty as string);
      const c = new Decimal(r.avg_cost as string);
      let pq: Quote | null = null;
      try {
        if (refresh) pq = await this.prices.quote(r.symbol as string);
        else {
          const row = await this.L.get('SELECT * FROM invest_prices WHERE symbol = ?', r.symbol);
          pq = row ? quoteOf(row) : null;
        }
      } catch (e) {
        if (!(e instanceof InvestError)) throw e;
        pq = null;
        errors.push(`${r.symbol}: ${e.message}`);
      }
      const price = pq ? new Decimal(pq.price) : null;
      const costWon = won(q.times(c));
      const mv = price !== null ? won(q.times(price)) : costWon;
      const pnl = mv.minus(costWon);
      const ch = pq && pq.change_pct !== null && pq.change_pct !== '' ? new Decimal(pq.change_pct) : null;
      if (ch !== null && price !== null) dayChange = dayChange.plus(mv.minus(mv.div(ch.div(100).plus(1))));
      value = value.plus(mv);
      cost = cost.plus(costWon);
      items.push({
        account_id: r.account_id as number,
        account: (r.account as string | null) || (mode === 'paper' ? '모의투자' : ''),
        symbol: r.symbol as string,
        name: (r.name as string) || pq?.name || (r.symbol as string),
        market: r.market as string,
        qty: q,
        avg_cost: c.toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN),
        price,
        currency: pq?.currency ?? 'KRW',
        native: pq?.native ?? null,
        value: mv,
        cost: costWon,
        pnl,
        pnl_pct: q.times(c).isZero() ? null : pnl.div(costWon).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN),
        change_pct: ch === null ? null : ch.toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN),
        stale: !!pq?.stale || pq === null,
        weight: ZERO,
      });
    }
    const realized = dsum(
      (
        await this.L.all(
          `SELECT realized FROM invest_trades WHERE mode = ? AND realized IS NOT NULL${only !== null ? ' AND account_id = ?' : ''}`,
          mode,
          ...(only !== null ? [only] : []),
        )
      ).map((x) => new Decimal(x.realized as string)),
    );
    for (const it of items) it.weight = value.isZero() ? ZERO : it.value.div(value).times(100).toDecimalPlaces(1, Decimal.ROUND_HALF_EVEN);
    const byMarket: Record<string, Decimal> = {};
    for (const it of items) byMarket[it.market] = (byMarket[it.market] ?? ZERO).plus(it.value);
    const out: Record<string, unknown> & { items: Item[]; value: Decimal; cost: Decimal } = {
      mode,
      mode_label: MODES[mode],
      items,
      value,
      cost,
      pnl: value.minus(cost),
      pnl_pct: cost.isZero() ? null : value.minus(cost).div(cost).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN),
      day_change: won(dayChange),
      realized,
      errors,
      by_market: byMarket,
    };
    if (mode === 'real') {
      const cash = JSON.parse((await this.getSetting('account_cash')) ?? '{}') as Record<string, string>;
      type Acc = {
        account_id: number;
        account: string;
        value: Decimal;
        cost: Decimal;
        count: number;
        cash: Decimal;
        pnl: Decimal;
        pnl_pct: Decimal | null;
        total: Decimal;
      };
      const accts = new Map<number, Acc>();
      const mk = (id: number, name: string): Acc => ({
        account_id: id,
        account: name,
        value: ZERO,
        cost: ZERO,
        count: 0,
        cash: ZERO,
        pnl: ZERO,
        pnl_pct: null,
        total: ZERO,
      });
      for (const it of items) {
        let a = accts.get(it.account_id);
        if (!a) {
          a = mk(it.account_id, it.account);
          accts.set(it.account_id, a);
        }
        a.value = a.value.plus(it.value);
        a.cost = a.cost.plus(it.cost);
        a.count += 1;
      }
      for (const aidS of Object.keys(cash)) {
        const aid = Number(aidS);
        if (only && aid !== only) continue; // 종목이 없어도 예수금이 있는 계좌
        if (!accts.has(aid)) {
          const nm = await this.L.get('SELECT name FROM accounts WHERE id = ?', aid);
          accts.set(aid, mk(aid, nm ? (nm.name as string) : String(aid)));
        }
      }
      for (const [aid, a] of accts) {
        a.cash = new Decimal(cash[String(aid)] ?? '0');
        a.pnl = a.value.minus(a.cost);
        a.pnl_pct = a.cost.isZero() ? null : a.pnl.div(a.cost).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN);
        a.total = a.value.plus(a.cash);
      }
      out.by_account = [...accts.values()].sort((x, y) => y.total.cmp(x.total));
      out.cash_total = dsum([...accts.values()].map((a) => a.cash)); // cash는 모의투자 전용(스냅샷이 더한다)
      out.account_id = only;
    }
    if (mode === 'paper') {
      const cash = await this.paperCash(profile);
      const start = await this.paperStartCash(profile);
      const total = cash.plus(value);
      Object.assign(out, {
        profile,
        cash,
        start,
        total,
        total_return_pct: total.div(start).minus(1).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN),
      });
    }
    return out;
  }

  async trades(mode: string, limit = 100, symbol: string | null = null, account: unknown = null) {
    const only = mode === 'paper' ? -(await this.paperProfile(account)) : !blank(account) ? await this.account(mode, account) : null;
    const sql = `SELECT t.*, a.name AS account FROM invest_trades t LEFT JOIN accounts a ON a.id = t.account_id AND t.mode = 'real' WHERE t.mode = ?${symbol ? ' AND t.symbol = ?' : ''}${only !== null ? ' AND t.account_id = ?' : ''} ORDER BY t.date DESC, t.created_at DESC LIMIT ?`;
    return this.L.all(sql, mode, ...(symbol ? [symbol.toUpperCase()] : []), ...(only !== null ? [only] : []), Math.min(limit, 500));
  }

  /** 평가액 추이. 모의투자는 프로필을 고를 수 있다. */
  async history(mode: string, days = 180, profileRef: unknown = null) {
    const key = mode === 'paper' ? this.paperKeys(await this.paperProfile(profileRef)).snap : mode;
    return (await this.L.all('SELECT * FROM invest_snapshots WHERE mode = ? ORDER BY date DESC LIMIT ?', key, days)).reverse();
  }

  // ---- 매일 할 일 ----
  /** 오늘 평가액을 기록하고, 내 투자 계좌의 평가액을 장부에 반영한다(보유 종목이 있는 계좌만). */
  async snapshot(syncValuations = true) {
    const today = this.today();
    const out: Record<string, Decimal> = {};
    for (const mode of Object.keys(MODES)) {
      const p = await this.portfolio(mode);
      const cash = (p.cash as Decimal | undefined) ?? new Decimal(0);
      await this.L.run(
        'INSERT INTO invest_snapshots VALUES (?, ?, ?, ?, ?) ON CONFLICT(date, mode) DO UPDATE SET value=excluded.value, cost=excluded.cost, cash=excluded.cash',
        today,
        mode,
        p.value.plus(cash).toFixed(),
        p.cost.toFixed(),
        cash.toFixed(),
      );
      out[mode] = p.value.plus(cash);
      if (mode === 'paper') {
        // 프로필마다 따로 기록한다.
        for (const pr of await this.L.all('SELECT id FROM paper_profiles ORDER BY id')) {
          const id = pr.id as number;
          const pp = await this.portfolio('paper', true, id);
          const c = pp.cash as Decimal;
          await this.L.run(
            'INSERT INTO invest_snapshots VALUES (?, ?, ?, ?, ?) ON CONFLICT(date, mode) DO UPDATE SET value=excluded.value, cost=excluded.cost, cash=excluded.cash',
            today,
            this.paperKeys(id).snap,
            pp.value.plus(c).toFixed(),
            pp.cost.toFixed(),
            c.toFixed(),
          );
          out[this.paperKeys(id).snap] = pp.value.plus(c);
        }
      }
      if (mode === 'real' && syncValuations) {
        const per = new Map<number, Decimal>();
        for (const it of p.items) if (!it.stale) per.set(it.account_id, (per.get(it.account_id) ?? new Decimal(0)).plus(it.value));
        const extra = JSON.parse((await this.getSetting('account_cash')) ?? '{}') as Record<string, string>;
        for (const [aid, v] of per)
          await this.L.setValuation(aid, v.plus(new Decimal(extra[String(aid)] ?? '0')), {
            on: today,
            note: '보유 종목 시세로 자동 반영',
            actor: 'invest',
          });
      }
    }
    return out;
  }

  /** 증권 계좌 안의 예수금. 평가액 자동 반영 때 보유 종목 평가액에 더한다. */
  async setAccountCash(account: unknown, cash: unknown, actor = 'web') {
    const aid = await this.account('real', account);
    const c = won(d(cash));
    const extra = JSON.parse((await this.getSetting('account_cash')) ?? '{}') as Record<string, string>;
    extra[String(aid)] = c.toFixed();
    await this.setSetting('account_cash', JSON.stringify(extra));
    await this.L.audit(actor, 'invest_account_cash', { account_id: aid, cash: c.toFixed() });
    return { account_id: aid, cash: c };
  }

  // ---- 증권사·거래소 잔고 읽기 (조회만) ----
  async applySync(
    aid: number,
    marketFilter: string[],
    rows: [string, Decimal, Decimal, string][],
    cash: Decimal | null,
    actor: string,
    source: string,
  ) {
    const seen = new Set<string>();
    for (const [sym, q, avg, name] of rows) {
      if (q.lte(0)) continue;
      seen.add(sym);
      await this.setHolding(aid, sym, q, avg, actor, source);
      if (name) await this.L.run("UPDATE invest_holdings SET name = ? WHERE mode='real' AND account_id=? AND symbol=?", name, aid, sym);
    }
    for (const h of await this.L.all("SELECT symbol, market FROM invest_holdings WHERE mode='real' AND account_id=?", aid)) {
      if (marketFilter.includes(h.market as string) && !seen.has(h.symbol as string))
        await this.setHolding(aid, h.symbol as string, 0, 0, actor, source);
    }
    if (cash !== null) await this.setAccountCash(aid, cash, actor);
    return { account_id: aid, symbols: [...seen].sort(), cash: cash === null ? null : won(cash) } as Record<string, unknown> & {
      symbols: string[];
    };
  }

  /** 설정에 넣은 키(또는 환경변수)로 잔고를 읽어 내 투자 보유 종목을 맞춘다. 주문 권한은 쓰지 않는다. */
  async sync(provider: string, account: unknown = null, actor = 'web', http?: Http) {
    let acc = account;
    if (blank(acc)) acc = await this.credentials.accountId(provider);
    if (blank(acc)) throw new InvestError('어느 계좌에 맞출지 관리 → 연결에서 골라 주세요');
    const aid = await this.account('real', acc);
    const c = http ?? this.prices.http;
    let out: Awaited<ReturnType<typeof syncProvider>>;
    try {
      out = await syncProvider(this, provider, aid, c, actor);
    } catch (e) {
      if (e instanceof InvestError) {
        await this.credentials.mark(provider, `실패: ${e.message}`);
        throw e;
      }
      if (e instanceof HttpError) {
        await this.credentials.mark(provider, `실패: 연결 오류 ${e.name}`);
        throw new InvestError(`${provider} 서버에 연결하지 못했습니다`);
      }
      throw e;
    }
    await this.credentials.mark(provider, `성공: 종목 ${(out.symbols as string[]).length}개`);
    await this.setSetting(`synced:${provider}`, this.now());
    return out;
  }

  /** 연결 키와 계좌가 정해진 곳을 모두 읽는다(10분마다). */
  async autoSync() {
    const out: Record<string, unknown> = {};
    for (const p of ['toss', 'kis', 'kiwoom', 'upbit', 'bithumb', 'coinone', 'digitalx']) {
      if ((await this.credentials.ready(p)) && (await this.credentials.accountId(p))) {
        try {
          out[p] = await this.sync(p, null, 'auto-sync');
        } catch (e) {
          if (!(e instanceof InvestError)) throw e;
          console.warn(`auto sync ${p}: ${e.message}`);
          out[p] = { error: e.message };
        }
      }
    }
    return out;
  }

  /** 시작 5초 뒤 한 번, 이후 10분마다 동기화와 평가액 기록. 멈추는 함수를 돌려준다. */
  start(intervalMs = 600_000): () => void {
    let stopped = false;
    let timer: NodeJS.Timeout | null = null;
    const run = async () => {
      try {
        await this.autoSync();
        await this.snapshot();
      } catch (e) {
        console.error('invest snapshot failed', e);
      }
      if (!stopped) {
        timer = setTimeout(run, intervalMs);
        timer.unref();
      }
    };
    timer = setTimeout(run, 5000);
    timer.unref();
    this.stopFn = () => {
      stopped = true;
      if (timer) clearTimeout(timer);
    };
    return this.stopFn;
  }
}

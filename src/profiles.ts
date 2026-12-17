/**
 * 모의투자 프로필. 이름을 붙인 가상 계좌 묶음이다. 프로필마다
 *  - 직접 사고파는 모의 계좌(가상 현금, 보유 종목, 거래)와
 *  - 전략이 자동으로 사고파는 모의 봇(종목 목록, 전략, 손절·익절)
 * 을 따로 가진다. 그래서 "공격형"과 "안정형"처럼 서로 다른 방식을 나란히 돌려서 성적을 견줄 수 있다.
 * 모두 가상 체결이고 실제 주문은 나가지 않는다. 프로필 0('기본')은 예전부터 있던 모의투자다.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, statSync } from 'node:fs';
import { join } from 'node:path';
import type { Invest } from './invest.ts';
import { marketOf } from './invest-base.ts';
import type { Ledger, Row } from './ledger.ts';
import { Decimal, LedgerError, nowIso } from './money.ts';
import type { Notifier } from './notify.ts';
import { backtest } from './trading/lab.ts';
import { type CandleSource, currencyOf, stockInstrument } from './trading/marketdata.ts';
import { riskConfig } from './trading/risk.ts';
import { Runner } from './trading/runner.ts';
import { tradingStatus } from './trading/status.ts';
import { build, REGISTRY } from './trading/strategies.ts';
import { mapSeq } from './util.ts';

export class ProfileError extends LedgerError {}

/** 봇 하나의 시작 가상 자금: 국내·코인 100만 원, 미국 1만 달러(단위는 그 나라 통화). */
export const START = { KRW: new Decimal(1_000_000), USD: new Decimal(10_000) };
export type Market = 'crypto' | 'stock';
export const MARKET_LABEL: Record<Market, string> = { crypto: '코인', stock: '주식(국내·미국)' };

const MAX_PROFILES = 20;
const MAX_SYMBOLS = 20;

export interface Profile {
  id: number;
  name: string;
  cash: Decimal;
  /** 이 프로필이 다루는 시장: 코인(업비트 KRW 마켓)이나 주식(국내·미국). 예전에 만든 섞인 프로필은 null */
  market: Market | null;
  strategy: string | null;
  params: Record<string, number>;
  symbols: string[];
  stop_loss_pct: number | null;
  take_profit_pct: number | null;
  /** 이 프로필 봇의 체결을 알림으로 보낼지(기본 켬) */
  notify_trades: boolean;
  created_at: string;
}

export interface ProfileInput {
  name?: string;
  market?: Market;
  cash?: unknown;
  strategy?: string | null;
  params?: Record<string, unknown> | null;
  symbols?: string[] | null;
  stop_loss_pct?: number | null;
  take_profit_pct?: number | null;
  notify_trades?: boolean;
}

const num = (x: unknown) => (x === null || x === undefined ? null : Number(x));

export class PaperProfiles {
  readonly L: Ledger;
  readonly invest: Invest;
  readonly stateRoot: string | null;
  readonly md: CandleSource;
  readonly live: CandleSource;
  private timer: NodeJS.Timeout | null = null;
  /** 주간 성적 알림을 보낼 곳(없으면 보내지 않는다) */
  notifier: Notifier | null = null;
  now: () => Date = () => new Date();

  /** md: 주식 시세(1시간 캐시), live: 코인 시세(캐시 없음) */
  constructor(ledger: Ledger, invest: Invest, stateRoot: string | null, md: CandleSource, live: CandleSource) {
    this.L = ledger;
    this.invest = invest;
    this.stateRoot = stateRoot;
    this.md = md;
    this.live = live;
  }

  /** 표를 만든다(Invest가 paper_profiles를 먼저 만든다). */
  async init(): Promise<this> {
    const ledger = this.L;
    // 프로필마다 하루 한 줄 성적(봇 평가액 합계)을 남겨 기간별 변화를 본다.
    await ledger.schema(
      'CREATE TABLE IF NOT EXISTS profile_snapshots (date TEXT NOT NULL, profile_id INTEGER NOT NULL, krw_equity TEXT NOT NULL, krw_start TEXT NOT NULL, usd_equity TEXT NOT NULL, usd_start TEXT NOT NULL, holding INTEGER NOT NULL, trades INTEGER NOT NULL, PRIMARY KEY (date, profile_id))',
    );
    const cols = new Set(await ledger.columns('paper_profiles'));
    if (!cols.has('market')) await ledger.schema('ALTER TABLE paper_profiles ADD COLUMN market TEXT');
    if (!cols.has('notify_trades')) await ledger.schema('ALTER TABLE paper_profiles ADD COLUMN notify_trades INTEGER NOT NULL DEFAULT 1');
    return this;
  }

  private row(r: Row): Profile {
    return {
      id: r.id as number,
      name: r.name as string,
      cash: new Decimal(r.cash as string),
      market: (r.market as Market | null) ?? null,
      strategy: (r.strategy as string | null) ?? null,
      params: JSON.parse(r.params as string),
      symbols: JSON.parse(r.symbols as string),
      stop_loss_pct: num(r.stop_loss_pct),
      take_profit_pct: num(r.take_profit_pct),
      notify_trades: r.notify_trades !== 0,
      created_at: r.created_at as string,
    };
  }

  async profiles(): Promise<Profile[]> {
    return (await this.L.all('SELECT * FROM paper_profiles ORDER BY id')).map((r) => this.row(r));
  }

  async names(): Promise<Map<number, string>> {
    return new Map((await this.profiles()).map((p) => [p.id, p.name]));
  }

  async get(ref: unknown): Promise<Profile> {
    const id = await this.invest.paperProfile(ref);
    if (id === 0) throw new ProfileError("'기본' 프로필은 이름을 바꾸거나 지울 수 없습니다");
    return this.row((await this.L.get('SELECT * FROM paper_profiles WHERE id = ?', id)) as Row);
  }

  /** 종목이 프로필의 시장에 맞는지 본다. */
  checkSymbol(symbol: string, market: Market | null): void {
    const mk = marketOf(symbol);
    if (market === 'crypto' && mk !== 'crypto')
      throw new ProfileError(`${symbol}은 코인이 아닙니다. 이 프로필은 코인(KRW-BTC처럼) 전용입니다`);
    if (market === 'stock' && mk === 'crypto')
      throw new ProfileError(`${symbol}은 코인입니다. 이 프로필은 주식(국내 005930, 미국 AAPL) 전용입니다`);
  }

  private async check(p: ProfileInput, cur?: Profile) {
    const name = (p.name ?? cur?.name ?? '').trim();
    if (!name || [...name].length > 30) throw new ProfileError('프로필 이름은 1~30자로 넣어 주세요');
    if (name === '기본' || /^\d+$/.test(name)) throw new ProfileError("프로필 이름은 '기본'이나 숫자만으로 정할 수 없습니다");
    const dup = await this.L.get('SELECT id FROM paper_profiles WHERE name = ?', name);
    if (dup && dup.id !== cur?.id) throw new ProfileError(`같은 이름의 프로필이 이미 있습니다: ${name}`);
    const strategy = p.strategy === undefined ? (cur?.strategy ?? null) : p.strategy;
    if (strategy && !(strategy in REGISTRY)) throw new ProfileError(`전략은 ${Object.keys(REGISTRY).sort().join(', ')} 중 하나입니다`);
    let params = p.params
      ? Object.fromEntries(Object.entries(p.params).map(([k, v]) => [k, Math.trunc(Number(v))]))
      : cur && strategy === cur.strategy
        ? cur.params
        : {};
    if (strategy && !Object.keys(params).length && strategy === 'trend') params = { period: 100, band: 0 };
    if (strategy) build(strategy, params); // 인자 검사
    const symbols = p.symbols ? [...new Set(p.symbols.map((s) => s.trim().toUpperCase()).filter(Boolean))] : (cur?.symbols ?? []);
    const market = cur ? cur.market : (p.market ?? null);
    if (!cur && market !== 'crypto' && market !== 'stock')
      throw new ProfileError('프로필의 시장을 정해 주세요: crypto(코인) 또는 stock(주식)');
    if (cur && p.market && p.market !== cur.market)
      throw new ProfileError('프로필의 시장은 만든 뒤에 바꿀 수 없습니다. 새 프로필을 만들어 주세요');
    for (const s of symbols) this.checkSymbol(s, market);
    if (symbols.length > MAX_SYMBOLS) throw new ProfileError(`프로필마다 봇은 ${MAX_SYMBOLS}개까지입니다`);
    if (symbols.length && !strategy) throw new ProfileError('봇을 돌리려면 전략을 정해 주세요');
    const cash =
      p.cash === undefined || p.cash === null
        ? (cur?.cash ?? new Decimal(10_000_000))
        : new Decimal(String(p.cash).replace(/[,\s원]/g, ''));
    if (!cash.isFinite() || cash.lte(0) || cash.gt(new Decimal(10).pow(12)))
      throw new ProfileError('시작 금액은 1원 이상 1조 원 이하로 넣어 주세요');
    const pctOf = (v: number | null | undefined, cur0: number | null | undefined) => {
      const x = v === undefined ? (cur0 ?? null) : v;
      if (x !== null && !(x > 0 && x < 100)) throw new ProfileError('손절·익절은 0보다 크고 100보다 작은 %로 넣어 주세요');
      return x;
    };
    return {
      name,
      market,
      cash,
      strategy,
      params,
      symbols,
      stop: pctOf(p.stop_loss_pct, cur?.stop_loss_pct),
      take: pctOf(p.take_profit_pct, cur?.take_profit_pct),
    };
  }

  async create(p: ProfileInput, actor = 'web'): Promise<Profile> {
    if ((await this.profiles()).length >= MAX_PROFILES) throw new ProfileError(`프로필은 ${MAX_PROFILES}개까지입니다`);
    const v = await this.check(p);
    const id = await this.L.tx(async () => {
      const id = (
        await this.L.run(
          'INSERT INTO paper_profiles(name, market, cash, strategy, params, symbols, stop_loss_pct, take_profit_pct, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
          v.name,
          v.market,
          v.cash.toFixed(),
          v.strategy,
          JSON.stringify(v.params),
          JSON.stringify(v.symbols),
          v.stop === null ? null : String(v.stop),
          v.take === null ? null : String(v.take),
          nowIso(),
        )
      ).lastId;
      if (p.notify_trades === false) await this.L.run('UPDATE paper_profiles SET notify_trades = 0 WHERE id = ?', id);
      await this.L.audit(actor, 'paper_profile_create', { id, name: v.name, market: v.market, strategy: v.strategy, symbols: v.symbols });
      return id;
    });
    return this.get(id);
  }

  async update(ref: unknown, p: ProfileInput & { new_name?: string }, actor = 'web'): Promise<Profile> {
    const cur = await this.get(ref);
    const v = await this.check({ ...p, name: p.new_name ?? cur.name }, cur);
    // 전략·인자·손절·익절이 바뀌면 봇을 처음부터 다시 시작하고, 빠진 종목의 봇은 지운다.
    const changed =
      v.strategy !== cur.strategy ||
      JSON.stringify(v.params) !== JSON.stringify(cur.params) ||
      v.stop !== cur.stop_loss_pct ||
      v.take !== cur.take_profit_pct;
    for (const s of cur.symbols) if (changed || !v.symbols.includes(s)) this.dropBot(cur.id, s);
    await this.L.tx(async () => {
      await this.L.run(
        'UPDATE paper_profiles SET name = ?, strategy = ?, params = ?, symbols = ?, stop_loss_pct = ?, take_profit_pct = ? WHERE id = ?',
        v.name,
        v.strategy,
        JSON.stringify(v.params),
        JSON.stringify(v.symbols),
        v.stop === null ? null : String(v.stop),
        v.take === null ? null : String(v.take),
        cur.id,
      );
      // 시작 금액은 다시 시작할 때(reset_paper_account) 바뀐다. 여기서는 새 프로필의 기본값만 바꾼다.
      if (p.cash !== undefined && p.cash !== null)
        await this.L.run('UPDATE paper_profiles SET cash = ? WHERE id = ?', v.cash.toFixed(), cur.id);
      // 체결 알림 켜기·끄기는 봇을 다시 시작하지 않는다.
      if (p.notify_trades !== undefined)
        await this.L.run('UPDATE paper_profiles SET notify_trades = ? WHERE id = ?', p.notify_trades ? 1 : 0, cur.id);
      await this.L.audit(actor, 'paper_profile_update', {
        id: cur.id,
        name: v.name,
        strategy: v.strategy,
        symbols: v.symbols,
        bots_restarted: changed,
        ...(p.notify_trades !== undefined && { notify_trades: p.notify_trades }),
      });
    });
    return this.get(cur.id);
  }

  async delete(ref: unknown, actor = 'web'): Promise<boolean> {
    const cur = await this.get(ref);
    await this.L.tx(async () => {
      await this.L.run("DELETE FROM invest_holdings WHERE mode = 'paper' AND account_id = ?", -cur.id);
      await this.L.run("DELETE FROM invest_trades WHERE mode = 'paper' AND account_id = ?", -cur.id);
      await this.L.run('DELETE FROM invest_snapshots WHERE mode = ?', `paper:${cur.id}`);
      await this.L.run('DELETE FROM settings WHERE key IN (?, ?)', `paper_cash:${cur.id}`, `paper_start:${cur.id}`);
      await this.L.run('DELETE FROM profile_snapshots WHERE profile_id = ?', cur.id);
      await this.L.run('DELETE FROM paper_profiles WHERE id = ?', cur.id);
      await this.L.audit(actor, 'paper_profile_delete', { id: cur.id, name: cur.name });
    });
    if (this.stateRoot) rmSync(join(this.stateRoot, `p${cur.id}`), { recursive: true, force: true });
    return true;
  }

  private botDir(profile: number, symbol: string): string {
    return join(this.stateRoot as string, `p${profile}`, symbol);
  }

  private dropBot(profile: number, symbol: string): void {
    if (this.stateRoot) rmSync(this.botDir(profile, symbol), { recursive: true, force: true });
  }

  /** 프로필 목록과 성적 요약: 직접 하는 모의 계좌와 봇. */
  async list() {
    const defaults = {
      id: 0,
      name: '기본',
      market: null,
      cash: await this.invest.paperStartCash(0),
      strategy: null,
      params: {},
      symbols: [],
      stop_loss_pct: null,
      take_profit_pct: null,
      notify_trades: true,
      created_at: null,
    };
    const status = await this.status();
    const weekAgo = this.kstDate(new Date(this.now().getTime() - 7 * 86_400_000));
    const out = [];
    for (const p of [defaults, ...(await this.profiles())]) {
      const pf = await this.invest.portfolio('paper', true, p.id || null);
      const bots = this.botsOf(status, p.id);
      // 1주 전(또는 그 뒤 첫날) 기록과 견준 변화
      const base = await this.L.get(
        'SELECT krw_equity, usd_equity FROM profile_snapshots WHERE profile_id = ? AND date >= ? ORDER BY date LIMIT 1',
        p.id,
        weekAgo,
      );
      const change = (now: Decimal, then: unknown) => {
        const t = then === undefined || then === null ? null : new Decimal(String(then));
        return t?.gt(0) ? now.div(t).minus(1).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN) : null;
      };
      out.push({
        ...p,
        manual: { total: pf.total, start: pf.start, return_pct: pf.total_return_pct, holdings: pf.items.length, cash: pf.cash },
        bots: { ...bots, krw_week_pct: change(bots.krw_equity, base?.krw_equity), usd_week_pct: change(bots.usd_equity, base?.usd_equity) },
      });
    }
    return out;
  }

  private kstDate(d: Date): string {
    return new Date(d.getTime() + 9 * 3600_000).toISOString().slice(0, 10);
  }

  private async status() {
    return tradingStatus(this.stateRoot, await this.names()) as {
      profile: number;
      currency: string;
      equity: string | null;
      start_cash: string | null;
      closed_trades: number;
      positions: Record<string, unknown>;
    }[];
  }

  /** 프로필 봇들의 합계: 봇 수, 보유 중, 끝난 거래 수, 원화·달러 평가액과 시작 금액, 원화 수익률 */
  private botsOf(status: Awaited<ReturnType<PaperProfiles['status']>>, id: number) {
    const bots = status.filter((b) => b.profile === id);
    const sum = (cur: string, f: (b: (typeof bots)[number]) => string | null) =>
      bots.filter((b) => b.currency === cur).reduce((a, b) => a.plus(f(b) ?? 0), new Decimal(0));
    const eq = sum('KRW', (b) => b.equity);
    const st = sum('KRW', (b) => b.start_cash);
    const ueq = sum('USD', (b) => b.equity);
    const ust = sum('USD', (b) => b.start_cash);
    const pct = (a: Decimal, b: Decimal) => (b.gt(0) ? a.div(b).minus(1).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN) : null);
    return {
      count: bots.length,
      holding: bots.filter((b) => Object.keys(b.positions).length).length,
      closed_trades: bots.reduce((a, b) => a + b.closed_trades, 0),
      krw_equity: eq,
      krw_start: st,
      krw_return_pct: pct(eq, st),
      usd_equity: ueq,
      usd_start: ust,
      usd_return_pct: pct(ueq, ust),
    };
  }

  /** 오늘(KST) 성적을 한 줄로 남긴다. 같은 날 다시 부르면 덮어쓴다. */
  async snapshot(): Promise<number> {
    const today = this.kstDate(this.now());
    const status = await this.status();
    let n = 0;
    for (const p of await this.profiles()) {
      if (!p.strategy) continue;
      const b = this.botsOf(status, p.id);
      if (!b.count) continue;
      await this.L.run(
        'INSERT INTO profile_snapshots VALUES (?,?,?,?,?,?,?,?) ON CONFLICT(date, profile_id) DO UPDATE SET krw_equity=excluded.krw_equity, krw_start=excluded.krw_start, usd_equity=excluded.usd_equity, usd_start=excluded.usd_start, holding=excluded.holding, trades=excluded.trades',
        today,
        p.id,
        b.krw_equity.toFixed(),
        b.krw_start.toFixed(),
        b.usd_equity.toFixed(),
        b.usd_start.toFixed(),
        b.holding,
        b.closed_trades,
      );
      n += 1;
    }
    return n;
  }

  /** 프로필별 날짜별 성적(원화 수익률 %). 그래프와 표에 쓴다. */
  async history(days = 90) {
    const from = this.kstDate(new Date(this.now().getTime() - days * 86_400_000));
    const names = await this.names();
    const series = new Map<
      number,
      {
        id: number;
        name: string;
        points: { date: string; krw_pct: Decimal | null; usd_pct: Decimal | null; holding: number; trades: number }[];
      }
    >();
    const pct = (a: string, b: string) =>
      new Decimal(b).gt(0) ? new Decimal(a).div(b).minus(1).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN) : null;
    for (const r of await this.L.all('SELECT * FROM profile_snapshots WHERE date >= ? ORDER BY profile_id, date', from)) {
      const id = r.profile_id as number;
      if (!names.has(id)) continue;
      const s = series.get(id) ?? { id, name: names.get(id) as string, points: [] };
      s.points.push({
        date: r.date as string,
        krw_pct: pct(r.krw_equity as string, r.krw_start as string),
        usd_pct: pct(r.usd_equity as string, r.usd_start as string),
        holding: r.holding as number,
        trades: r.trades as number,
      });
      series.set(id, s);
    }
    return { days, profiles: [...series.values()] };
  }

  /** 월요일 오전 9시(KST) 이후 한 번, 지난주 프로필 성적을 알린다. */
  async weeklyReport(): Promise<string | null> {
    if (!this.notifier) return null;
    const now = this.now();
    const local = new Date(now.getTime() + 9 * 3600_000);
    if (local.getUTCDay() !== 1 || local.getUTCHours() < 9) return null;
    const today = this.kstDate(now);
    const weekAgo = this.kstDate(new Date(now.getTime() - 7 * 86_400_000));
    const status = await this.status();
    const rows = (
      await mapSeq(
        (await this.profiles()).filter((p) => p.strategy),
        async (p) => {
          const b = this.botsOf(status, p.id);
          const base = await this.L.get(
            'SELECT krw_equity, usd_equity FROM profile_snapshots WHERE profile_id = ? AND date >= ? ORDER BY date LIMIT 1',
            p.id,
            weekAgo,
          );
          const eq = p.market === 'stock' && b.krw_start.isZero() ? b.usd_equity : b.krw_equity;
          const then = base ? new Decimal(String(p.market === 'stock' && b.krw_start.isZero() ? base.usd_equity : base.krw_equity)) : null;
          const week = then?.gt(0) ? eq.div(then).minus(1).times(100).toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN) : null;
          return {
            name: p.name,
            total: b.krw_return_pct ?? b.usd_return_pct,
            week,
            trades: b.closed_trades,
            holding: b.holding,
            count: b.count,
          };
        },
      )
    ).filter((r) => r.count);
    if (!rows.length) return null;
    rows.sort((a, b) => (b.week ?? new Decimal(-1e9)).cmp(a.week ?? new Decimal(-1e9)));
    const sign = (x: Decimal | null) => (x === null ? '-' : `${x.gte(0) ? '+' : ''}${x.toFixed(2)}%`);
    const text = rows
      .map((r) => `${r.name} 1주 ${sign(r.week)}, 시작 이후 ${sign(r.total)} (보유 ${r.holding}/${r.count}, 거래 ${r.trades})`)
      .join(' · ');
    return this.notifier.emit(
      'bot_report',
      `자동매매 주간 성적: ${rows[0]?.name}이 가장 좋았습니다`,
      `${text}. 모두 가상 체결입니다.`,
      {
        date: today,
        profiles: rows.map((r) => ({
          name: r.name,
          week: r.week === null ? null : r.week.toFixed(),
          total: r.total === null ? null : r.total.toFixed(),
        })),
      },
      `botweek:${today}`,
    );
  }

  /**
   * 프로필마다 정해 둔 전략·종목·손절·익절을 과거 일봉에 돌려서 견준다. 아직 쌓인 성적이 없는 새 프로필도 바로 비교해 볼 수 있다.
   * 과거 성적이라 앞으로를 보장하지 않는다. 종목마다 같은 기간의 단순 보유와 함께 보여 준다.
   */
  async compareBacktests(days = 730) {
    const out = [];
    for (const p of await this.profiles()) {
      if (!p.strategy || !p.symbols.length) {
        out.push({ id: p.id, name: p.name, strategy: p.strategy, params: p.params, items: [], summary: null });
        continue;
      }
      const items: Record<string, unknown>[] = [];
      for (const symbol of p.symbols) {
        try {
          const r = await backtest(
            marketOf(symbol) === 'crypto' ? this.live : this.md,
            symbol,
            p.strategy,
            p.params,
            days,
            p.stop_loss_pct,
            p.take_profit_pct,
            false,
          );
          items.push({ symbol, ...(r as Record<string, unknown>) });
        } catch (e) {
          if (!(e instanceof Error)) throw e;
          items.push({ symbol, error: e.message });
        }
      }
      const ok = items.filter((i) => !('error' in i)) as unknown as {
        total_return_pct: Decimal;
        buy_hold_pct: Decimal;
        max_drawdown_pct: Decimal;
        trades: number;
      }[];
      const avg = (f: (x: (typeof ok)[number]) => Decimal) =>
        ok.length
          ? ok
              .reduce((a, x) => a.plus(f(x)), new Decimal(0))
              .div(ok.length)
              .toDecimalPlaces(2, Decimal.ROUND_HALF_EVEN)
          : null;
      out.push({
        id: p.id,
        name: p.name,
        strategy: p.strategy,
        params: p.params,
        items,
        summary: ok.length
          ? {
              symbols: ok.length,
              avg_return_pct: avg((x) => x.total_return_pct),
              avg_hold_pct: avg((x) => x.buy_hold_pct),
              avg_drawdown_pct: avg((x) => x.max_drawdown_pct),
              trades: ok.reduce((a, x) => a + x.trades, 0),
            }
          : null,
      });
    }
    return {
      days,
      profiles: out,
      note: '과거 성적입니다. 같은 기간 단순 보유와 견주고, 가장 좋았던 방식을 고르면 과거에만 맞춘 것일 수 있습니다.',
    };
  }

  /** 프로필에 봇 종목 하나를 더한다(전략은 프로필 것을 쓴다). */
  async addBot(ref: unknown, symbolIn: string, actor = 'web'): Promise<Profile> {
    const cur = await this.get(ref);
    const symbol = symbolIn.trim().toUpperCase();
    if (cur.symbols.includes(symbol)) throw new ProfileError(`${symbol} 봇이 이미 있습니다`);
    return this.update(cur.id, { symbols: [...cur.symbols, symbol] }, actor);
  }

  /** 프로필에서 봇 종목 하나를 뺀다(그 봇의 가상 체결 기록도 지운다). */
  async removeBot(ref: unknown, symbolIn: string, actor = 'web'): Promise<Profile> {
    const cur = await this.get(ref);
    const symbol = symbolIn.trim().toUpperCase();
    if (!cur.symbols.includes(symbol)) throw new ProfileError(`${symbol} 봇이 없습니다`);
    return this.update(cur.id, { symbols: cur.symbols.filter((s) => s !== symbol) }, actor);
  }

  /**
   * 프로필이 생기기 전의 봇(상태 폴더 바로 아래 `<종목>/`와 설정의 주식 봇 목록)을 프로필로 옮긴다.
   * 코인 봇은 '코인 기본', 주식 봇은 '주식 기본'(전략이 다르면 번호를 붙인다)으로 묶고, 상태 폴더를 그대로 옮겨 이어서 돈다.
   * 옮길 것이 없으면 아무 일도 하지 않는다.
   */
  async migrateLegacyBots(): Promise<number> {
    const root = this.stateRoot;
    if (!root || !existsSync(root)) return 0;
    // biome-ignore lint/suspicious/noExplicitAny: 저장된 JSON
    const legacy: { symbol: string; dir: string; state: any }[] = [];
    for (const name of readdirSync(root).sort()) {
      const dir = join(root, name);
      if (/^p\d+$/.test(name) || !statSync(dir).isDirectory() || !existsSync(join(dir, 'state.json'))) continue;
      try {
        legacy.push({ symbol: name, dir, state: JSON.parse(readFileSync(join(dir, 'state.json'), 'utf8')) });
      } catch {
        /* 읽을 수 없는 상태는 건드리지 않는다 */
      }
    }
    if (!legacy.length) return 0;
    const groups = new Map<
      string,
      { market: Market; strategy: string; params: Record<string, number>; symbols: string[]; dirs: Map<string, string> }
    >();
    for (const l of legacy) {
      const market: Market = marketOf(l.symbol) === 'crypto' ? 'crypto' : 'stock';
      const strategy = String(l.state.strategy?.name ?? 'trend');
      const params = Object.fromEntries(
        Object.entries((l.state.strategy?.params ?? {}) as Record<string, string>).map(([k, v]) => [k, Math.trunc(Number(v))]),
      );
      const key = `${market}|${strategy}|${JSON.stringify(params)}`;
      const g = groups.get(key) ?? { market, strategy, params, symbols: [] as string[], dirs: new Map<string, string>() };
      g.symbols.push(l.symbol);
      g.dirs.set(l.symbol, l.dir);
      groups.set(key, g);
    }
    let moved = 0;
    const used = new Map<Market, number>();
    for (const g of groups.values()) {
      const n = (used.get(g.market) ?? 0) + 1;
      used.set(g.market, n);
      const base = g.market === 'crypto' ? '코인 기본' : '주식 기본';
      const p = await this.create(
        {
          name: n === 1 ? base : `${base} ${n}`,
          market: g.market,
          cash: 10_000_000,
          strategy: g.strategy,
          params: g.params,
          symbols: g.symbols,
        },
        'migration',
      );
      for (const [sym, dir] of g.dirs) {
        mkdirSync(join(root, `p${p.id}`), { recursive: true });
        renameSync(dir, this.botDir(p.id, sym));
        moved += 1;
      }
    }
    await this.L.run("DELETE FROM settings WHERE key = 'stock_bots'");
    return moved;
  }

  // ---- 봇 돌리기 ----
  private runnerFor(p: Profile, symbol: string): Runner {
    const cur = currencyOf(symbol);
    const risk = riskConfig({
      max_order_krw: START[cur],
      max_position_pct: new Decimal(1),
      stop_loss_pct: p.stop_loss_pct === null ? null : new Decimal(p.stop_loss_pct).div(100),
      take_profit_pct: p.take_profit_pct === null ? null : new Decimal(p.take_profit_pct).div(100),
      max_drawdown_pct: new Decimal(1),
      daily_loss_pct: new Decimal(1),
    });
    const source = marketOf(symbol) === 'crypto' ? this.live : this.md;
    return new Runner(
      stockInstrument(symbol),
      build(p.strategy as string, p.params),
      source,
      'day',
      this.botDir(p.id, symbol),
      START[cur],
      risk,
    );
  }

  async tickAll(): Promise<number> {
    if (!this.stateRoot) return 0;
    let n = 0;
    for (const p of await this.profiles()) {
      if (!p.strategy) continue;
      for (const s of p.symbols) {
        try {
          n += await this.runnerFor(p, s).tick();
        } catch (e) {
          console.error(`profile bot ${p.name}/${s} tick failed`, e);
        }
      }
    }
    return n;
  }

  /** 시작 20초 뒤 첫 실행, 이후 5분마다. 멈추는 함수를 돌려준다. */
  start(everyMs = 300_000): () => void {
    let stopped = false;
    const run = async () => {
      try {
        await this.tickAll();
        await this.snapshot();
        await this.weeklyReport();
      } catch (e) {
        console.error('profile bots loop failed', e);
      }
      if (!stopped) {
        this.timer = setTimeout(run, everyMs);
        this.timer.unref();
      }
    };
    this.timer = setTimeout(run, 20_000);
    this.timer.unref();
    return () => {
      stopped = true;
      if (this.timer) clearTimeout(this.timer);
    };
  }

  /** 봇 상태 파일이 있는지(시험용). */
  hasBot(profile: number, symbol: string): boolean {
    return (
      !!this.stateRoot &&
      existsSync(join(this.botDir(profile, symbol), 'state.json')) &&
      !!readFileSync(join(this.botDir(profile, symbol), 'state.json'), 'utf8')
    );
  }
}

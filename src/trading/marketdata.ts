/**
 * 일봉 시세. 코인은 업비트, 국내·해외 주식은 Yahoo. Python `marketdata.py`와 같다.
 * - 일봉 시각은 그날 0시(UTC)로 맞춘다. 국내(장 마감 06:30 UTC)와 미국(21:00 UTC 전후) 모두 다음 날 0시(UTC)에는 마감돼 있다.
 * - 1시간 캐시. 같은 종목을 여러 번 불러도 서버에 다시 묻지 않는다.
 */
import { fetchHttp, type Http, HttpError } from '../http.ts';
import { marketOf } from '../invest-base.ts';
import { Decimal } from '../money.ts';
import { type Candle, Instrument } from './domain.ts';

const TTL = 3600;

export class MarketDataError extends Error {}

/** 백테스트·모의 봇용 종목 규칙. 수수료와 세금은 보수적인 기본값이다(실제 계좌 요율은 투자 → 수수료·세금). */
export function stockInstrument(symbol: string): Instrument {
  const mk = marketOf(symbol);
  if (mk === 'crypto')
    return new Instrument({
      symbol,
      venue: 'UPBIT',
      fee_rate: new Decimal('0.0005'),
      qty_step: new Decimal('0.00000001'),
      min_notional: new Decimal(5000),
    });
  if (mk === 'kr')
    return new Instrument({
      symbol,
      venue: 'KIS',
      fee_rate: new Decimal('0.00015'),
      sell_tax_rate: new Decimal('0.0020'),
      qty_step: new Decimal(1),
    });
  return new Instrument({
    symbol,
    venue: 'TOSS',
    fee_rate: new Decimal('0.001'),
    sell_tax_rate: new Decimal('0.0000206'),
    qty_step: new Decimal(1),
  });
}

export const currencyOf = (symbol: string): 'USD' | 'KRW' => (marketOf(symbol) === 'us' ? 'USD' : 'KRW');

/** 러너와 백테스트가 쓰는 시세 출처의 모양. 오래된 것부터, 마지막 봉은 아직 진행 중일 수 있다. */
export interface CandleSource {
  fetchCandles(symbol: string, interval: string, count: number): Promise<Candle[]>;
}

const dedupeSorted = (candles: Candle[], count: number): Candle[] => {
  const byTs = new Map<number, Candle>();
  for (const c of candles) byTs.set(c.ts.getTime(), c);
  return [...byTs.values()].sort((a, b) => a.ts.getTime() - b.ts.getTime()).slice(-count);
};

export class MarketData implements CandleSource {
  private readonly http: Http;
  private readonly cache = new Map<string, [number, Candle[]]>();
  private readonly seconds: () => number;

  private readonly ttl: number;
  private lastUpbit = 0;

  /** ttl: 캐시 유지 초(기본 1시간). 코인 봇은 5분마다 새 봉을 봐야 해서 0으로 쓴다. */
  constructor(http: Http = fetchHttp(15_000), seconds: () => number = () => Date.now() / 1000, ttl = TTL) {
    this.http = http;
    this.seconds = seconds;
    this.ttl = ttl;
  }

  async fetchCandles(symbolIn: string, interval: string, count: number): Promise<Candle[]> {
    if (interval !== 'day') throw new MarketDataError('일봉만 지원합니다');
    const symbol = symbolIn.trim().toUpperCase();
    const key = `${symbol}:${count}`;
    const hit = this.cache.get(key);
    if (hit && this.seconds() - hit[0] < this.ttl) return hit[1];
    const mk = marketOf(symbol);
    const out = mk === 'crypto' ? await this.upbit(symbol, count) : await this.yahoo(symbol, count);
    if (!out.length) throw new MarketDataError(`시세를 찾을 수 없습니다: ${symbol}`);
    this.cache.set(key, [this.seconds(), out]);
    return out;
  }

  /** 업비트 시세는 초당 요청 수 제한이 있어서(429) 요청 사이를 150ms 띄우고, 429를 받으면 쉬었다 두 번까지 다시 묻는다. */
  private async upbitGet(params: Record<string, string | number>) {
    for (let attempt = 0; ; attempt++) {
      const wait = this.lastUpbit + 150 - Date.now();
      this.lastUpbit = Math.max(Date.now(), this.lastUpbit) + (wait > 0 ? 150 : 0);
      if (wait > 0) await new Promise((r) => setTimeout(r, wait));
      const r = await this.http.get('https://api.upbit.com/v1/candles/days', { params });
      if (r.status !== 429 || attempt >= 2) return r;
      await new Promise((res) => setTimeout(res, 1000 * (attempt + 1)));
    }
  }

  private async upbit(symbol: string, count: number): Promise<Candle[]> {
    const out: Candle[] = [];
    let to: string | null = null;
    while (out.length < count) {
      const want = Math.min(200, count - out.length);
      const r = await this.upbitGet({ market: symbol, count: want, ...(to && { to }) });
      if (r.status === 400 || r.status === 404) throw new MarketDataError(`업비트에 없는 종목입니다: ${symbol}`);
      if (r.status >= 400) throw new HttpError(`status ${r.status}`, 'HTTPStatusError');
      const rows = r.json() as Record<string, unknown>[];
      if (!rows.length) break;
      const page = rows.map(parseUpbitCandle);
      out.push(...page);
      to = `${(page[page.length - 1] as Candle).ts.toISOString().slice(0, 19)}Z`;
      if (rows.length < want) break;
    }
    return dedupeSorted(out, count);
  }

  private async yahooOne(ticker: string, count: number): Promise<Candle[]> {
    const years = count <= 250 ? 1 : count <= 500 ? 2 : count <= 1250 ? 5 : 10;
    const r = await this.http.get(`https://query1.finance.yahoo.com/v8/finance/chart/${ticker}`, {
      params: { range: `${years}y`, interval: '1d' },
    });
    if (r.status === 404) return [];
    if (r.status >= 400) throw new HttpError(`status ${r.status}`, 'HTTPStatusError');
    // biome-ignore lint/suspicious/noExplicitAny: 외부 응답
    const res = ((r.json() as any).chart?.result ?? []) as any[];
    if (!res.length || !res[0].timestamp?.length) return [];
    const meta = res[0].meta;
    const q = res[0].indicators.quote[0];
    const off = Number(meta.gmtoffset || 0);
    const out: Candle[] = [];
    (res[0].timestamp as number[]).forEach((t, i) => {
      const [o, h, lo, c] = ['open', 'high', 'low', 'close'].map((k) => q[k][i]);
      if ([o, h, lo, c].some((x) => x === null || x === undefined)) return;
      const day = new Date(Math.floor((t + off) / 86400) * 86400 * 1000);
      out.push({
        ts: day,
        open: new Decimal(String(o)),
        high: new Decimal(String(h)),
        low: new Decimal(String(lo)),
        close: new Decimal(String(c)),
        volume: new Decimal(String(q.volume[i] || 0)),
      });
    });
    return dedupeSorted(out, count);
  }

  private async yahoo(symbol: string, count: number): Promise<Candle[]> {
    try {
      for (const ticker of marketOf(symbol) === 'kr' ? [`${symbol}.KS`, `${symbol}.KQ`] : [symbol]) {
        const got = await this.yahooOne(ticker, count);
        if (got.length) return got;
      }
    } catch (e) {
      if (e instanceof HttpError) throw new MarketDataError(`시세를 받지 못했습니다(${e.name}). 잠시 뒤 다시 시도해 주세요`);
      throw e;
    }
    return [];
  }
}

export function parseUpbitCandle(row: Record<string, unknown>): Candle {
  return {
    ts: new Date(`${String(row.candle_date_time_utc)}Z`),
    open: new Decimal(String(row.opening_price)),
    high: new Decimal(String(row.high_price)),
    low: new Decimal(String(row.low_price)),
    close: new Decimal(String(row.trade_price)),
    volume: new Decimal(String(row.candle_acc_trade_volume)),
  };
}

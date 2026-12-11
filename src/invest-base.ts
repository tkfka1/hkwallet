/** 투자 모듈이 함께 쓰는 작은 도구들. */
import { Decimal, LedgerError, pyRepr } from './money.ts';

export class InvestError extends LedgerError {}

export function marketOf(symbol: string): 'crypto' | 'kr' | 'us' {
  const s = symbol.toUpperCase();
  if (/^KRW-[A-Z0-9]{1,15}$/.test(s)) return 'crypto';
  if (/^[0-9][0-9A-Z]{5}$/.test(s)) return 'kr';
  if (/^[A-Z][A-Z0-9.-]{0,9}$/.test(s)) return 'us';
  throw new InvestError(`종목 표기를 알 수 없습니다: ${symbol}. 코인은 KRW-BTC, 국내 주식은 005930, 해외 주식은 AAPL처럼 써 주세요`);
}

/** 숫자 읽기. 쉼표는 지운다. */
export function d(x: unknown): Decimal {
  const text = String(x).replaceAll(',', '').trim();
  try {
    const v = new Decimal(text);
    if (!v.isFinite()) throw new Error('nan');
    return v;
  } catch {
    throw new InvestError(`숫자를 읽을 수 없습니다: ${pyRepr(String(x))}`);
  }
}

/** 저장·표시용 숫자 문자열. 110을 1.1E+2로 적지 않는다. */
export const plain = (x: Decimal): string => new Decimal(x).toFixed();

/** 1984000.0 → 1984000, 0.01230 → 0.0123 */
export const clean = (x: Decimal): Decimal => new Decimal(x);

export const ZERO = new Decimal(0);

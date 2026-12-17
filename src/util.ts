import { Decimal, LedgerError } from './money.ts';

/** Python `int(x)`: 소수는 버리고, 숫자가 아니면 오류. */
export function pyInt(x: unknown, what = '값'): number {
  if (typeof x === 'number' && Number.isFinite(x)) return Math.trunc(x);
  if (typeof x === 'boolean') return x ? 1 : 0;
  if (typeof x === 'string' && /^\s*[+-]?\d+\s*$/.test(x)) return Number(x);
  throw new LedgerError(`${what}은(는) 정수여야 합니다: ${String(x)}`);
}

/** Python `x or default`: 비어 있는 값(null, '', 0, false)이면 기본값. */
export function orElse<T>(x: unknown, dflt: T): T {
  return (x === null || x === undefined || x === '' || x === 0 || x === false ? dflt : x) as T;
}

/** 원 단위로 반올림 (은행식: 정확히 .5면 짝수 쪽). Python `quantize(Decimal(1))`. */
export const q0 = (x: Decimal): Decimal => x.toDecimalPlaces(0, Decimal.ROUND_HALF_EVEN);
export const q1 = (x: Decimal): Decimal => x.toDecimalPlaces(1, Decimal.ROUND_HALF_EVEN);
/** 원 단위 반올림 (정확히 .5면 올림) */
export const won = (x: Decimal): Decimal => x.toDecimalPlaces(0, Decimal.ROUND_HALF_UP);

/** 천 단위 쉼표. 정수만 받는다. */
export function commas(n: Decimal | number): string {
  const s = (n instanceof Decimal ? n.trunc() : new Decimal(Math.trunc(n))).toFixed();
  return s.replace(/\B(?=(\d{3})+(?!\d))/g, ',');
}

export const dsum = (xs: Decimal[]): Decimal => xs.reduce((a, b) => a.plus(b), new Decimal(0));

/** Python `max(items, key=f)`: 같으면 먼저 나온 것. */
export function maxBy<T>(items: T[], f: (x: T) => number | string | Decimal): T | undefined {
  let best: T | undefined;
  let bk: number | string | Decimal | undefined;
  for (const it of items) {
    const k = f(it);
    if (bk === undefined || cmp(k, bk) > 0) {
      best = it;
      bk = k;
    }
  }
  return best;
}

export function minBy<T>(items: T[], f: (x: T) => number | string | Decimal): T | undefined {
  let best: T | undefined;
  let bk: number | string | Decimal | undefined;
  for (const it of items) {
    const k = f(it);
    if (bk === undefined || cmp(k, bk) < 0) {
      best = it;
      bk = k;
    }
  }
  return best;
}

export function cmp(a: number | string | Decimal, b: number | string | Decimal): number {
  if (a instanceof Decimal) return a.cmp(b as Decimal);
  return a < b ? -1 : a > b ? 1 : 0;
}

/** Python `Counter.most_common(1)`: 가장 많은 것, 같으면 먼저 센 것. */
export function mostCommon(c: Map<string, number>): [string, number] {
  let best: [string, number] | undefined;
  for (const [k, n] of c) if (!best || n > best[1]) best = [k, n];
  return best as [string, number];
}

export function bump(c: Map<string, number>, k: string, by = 1): void {
  c.set(k, (c.get(k) ?? 0) + by);
}

/** 배열을 차례로(앞의 것이 끝난 뒤 다음) 바꾼다. 장부 쓰기처럼 순서가 중요한 곳에서 Promise.all 대신 쓴다. */
export async function mapSeq<T, R>(items: readonly T[], fn: (item: T, index: number) => Promise<R> | R): Promise<R[]> {
  const out: R[] = [];
  for (const [i, item] of items.entries()) out.push(await fn(item, i));
  return out;
}

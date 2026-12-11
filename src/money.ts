/**
 * 돈·날짜 도우미. Python 장부(ledger.py)와 같은 규칙이다.
 *
 * - 계산은 decimal.js(`Decimal`)로 한다.
 * - 저장된 문자열 모양(`9000.50`처럼 소수 자릿수를 지킨 것)이 필요한 곳, 곧 CSV 중복 판단 해시(import_hash)에는
 *   Python `str(Decimal)`과 같은 글자를 만드는 `Dec`를 쓴다. 해시가 달라지면 이미 가져온 거래가 다시 들어온다.
 */
import { Decimal } from 'decimal.js';

// Python 기본 Decimal 문맥과 같게: 유효숫자 28자리, 반올림은 가까운 짝수(은행식). 명시한 곳만 다른 방식을 쓴다.
Decimal.set({ precision: 28, rounding: Decimal.ROUND_HALF_EVEN, toExpNeg: -30, toExpPos: 30 });

/** Python `repr(str)`에 가깝게: 작은따옴표로 감싼다. 오류 문구를 Python과 같게 맞춘다. */
export function pyRepr(v: unknown): string {
  if (typeof v !== 'string') return String(v);
  return `'${v.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;
}

export class LedgerError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'LedgerError';
  }
}

/** 소수 자릿수를 지키는 아주 작은 고정소수점. Python `Decimal`의 str, 부호 반전, 뺄셈만 흉내 낸다. */
export class Dec {
  readonly int: bigint;
  readonly scale: number;

  constructor(int: bigint, scale: number) {
    this.int = int;
    this.scale = scale;
  }

  static parse(text: string): Dec {
    const m = /^([+-]?)(\d*)(?:\.(\d*))?$/.exec(text);
    if (m && (m[2] || m[3])) {
      const frac = m[3] ?? '';
      return new Dec(BigInt(`${m[1] === '-' ? '-' : ''}${m[2] || '0'}${frac}`), frac.length);
    }
    // 1e3 같은 지수 표기는 평범한 소수로 바꾼다(Python은 '1E+3'으로 적지만 은행 CSV에는 없다).
    if (/^[+-]?(\d+\.?\d*|\.\d+)[eE][+-]?\d+$/.test(text)) return Dec.parse(new Decimal(text).toFixed());
    throw new LedgerError(`금액을 읽을 수 없습니다: ${pyRepr(text)}`);
  }

  static zero(): Dec {
    return new Dec(0n, 0);
  }

  neg(): Dec {
    return this.int === 0n ? new Dec(0n, this.scale) : new Dec(-this.int, this.scale);
  }

  add(o: Dec): Dec {
    return this.sub(o.neg());
  }

  sub(o: Dec): Dec {
    const s = Math.max(this.scale, o.scale);
    const a = this.int * 10n ** BigInt(s - this.scale);
    const b = o.int * 10n ** BigInt(s - o.scale);
    return new Dec(a - b, s);
  }

  /** Python `str(Decimal)`: 소수 자릿수를 그대로 둔다 (`9000.50`, `-3`, `0.00`). */
  toString(): string {
    const neg = this.int < 0n;
    const digits = (neg ? -this.int : this.int).toString().padStart(this.scale + 1, '0');
    const body = this.scale ? `${digits.slice(0, -this.scale)}.${digits.slice(-this.scale)}` : digits;
    return neg ? `-${body}` : body;
  }

  toDecimal(): Decimal {
    return new Decimal(this.toString());
  }
}

function stripParens(s: string): string {
  let a = 0;
  let b = s.length;
  while (a < b && (s[a] === '(' || s[a] === ')')) a++;
  while (b > a && (s[b - 1] === '(' || s[b - 1] === ')')) b--;
  return s.slice(a, b);
}

/** `'1,234'`, `'₩-5,000'`, `'(3,000)'`, `1234.0` → Dec. */
export function moneyDec(x: unknown): Dec {
  if (x instanceof Decimal) return Dec.parse(x.toFixed());
  let s = String(x).trim().replaceAll(',', '').replaceAll('₩', '').replaceAll('원', '').replaceAll(' ', '');
  const neg = s.startsWith('(') && s.endsWith(')');
  s = stripParens(s);
  if (s === '' || s === '-' || s === '+') throw new LedgerError(`금액이 비어 있습니다: ${pyRepr(x)}`);
  const v = Dec.parse(s);
  return neg ? v.neg() : v;
}

export function money(x: unknown): Decimal {
  return x instanceof Decimal ? x : moneyDec(x).toDecimal();
}

const pad2 = (n: number) => String(n).padStart(2, '0');

function validDate(y: number, m: number, d: number): string {
  const t = new Date(Date.UTC(y, m - 1, d));
  if (t.getUTCFullYear() !== y || t.getUTCMonth() !== m - 1 || t.getUTCDate() !== d || y < 1) {
    throw new LedgerError(`날짜를 읽을 수 없습니다: ${y}-${pad2(m)}-${pad2(d)}`);
  }
  return `${String(y).padStart(4, '0')}-${pad2(m)}-${pad2(d)}`;
}

/** strptime 서식 일부(%Y %y %m %d %H %M %S와 글자 그대로)만 지원한다. 은행 CSV에서 쓰는 것은 이 정도다. */
function strptimeDate(s: string, fmt: string): string {
  let re = '';
  const order: string[] = [];
  for (let i = 0; i < fmt.length; i++) {
    const c = fmt[i] as string;
    if (c !== '%') {
      re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      continue;
    }
    const f = fmt[++i];
    const spec: Record<string, string> = {
      Y: '(\\d{4})',
      y: '(\\d{2})',
      m: '(\\d{1,2})',
      d: '(\\d{1,2})',
      H: '\\d{1,2}',
      M: '\\d{1,2}',
      S: '\\d{1,2}',
    };
    if (f === '%') re += '%';
    else if (f && spec[f]) {
      re += spec[f];
      if ('Ymyd'.includes(f)) order.push(f);
    } else throw new LedgerError(`지원하지 않는 날짜 서식입니다: %${f ?? ''}`);
  }
  const m = new RegExp(`^${re}$`).exec(s);
  if (!m) throw new LedgerError(`날짜를 읽을 수 없습니다: ${pyRepr(s)}`);
  const v: Record<string, number> = {};
  order.forEach((k, i) => {
    v[k] = Number(m[i + 1]);
  });
  const year = v.Y ?? (v.y === undefined ? 1900 : v.y + (v.y < 69 ? 2000 : 1900));
  return validDate(year, v.m ?? 1, v.d ?? 1);
}

export function parseDate(input: string, fmt?: string | null): string {
  const s = String(input).trim();
  if (fmt) return strptimeDate(s, fmt);
  let m = /^(\d{4})[-./년 ]\s*(\d{1,2})[-./월 ]\s*(\d{1,2})/.exec(s);
  if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
  m = /^(\d{4})(\d{2})(\d{2})/.exec(s);
  if (m) return validDate(Number(m[1]), Number(m[2]), Number(m[3]));
  throw new LedgerError(`날짜를 읽을 수 없습니다: ${pyRepr(s)}`);
}

/** Python `datetime.now(UTC).isoformat(timespec="seconds")`: `2026-12-08T08:51:22+00:00` */
export function nowIso(d: Date = new Date()): string {
  return `${d.toISOString().slice(0, 19)}+00:00`;
}

/** Python `isoformat(timespec="milliseconds")` */
export function nowIsoMs(d: Date = new Date()): string {
  return `${d.toISOString().slice(0, 23)}+00:00`;
}

/** 오늘(서버 시간대 기준). Python `date.today()`처럼 컨테이너의 TZ를 따른다. */
export function todayIso(d: Date = new Date()): string {
  return `${String(d.getFullYear()).padStart(4, '0')}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function monthOf(m: string | null | undefined, today: string = todayIso()): string {
  if (!m) return today.slice(0, 7);
  if (!/^\d{4}-\d{2}$/.test(m)) throw new LedgerError(`월은 YYYY-MM 형식입니다: ${pyRepr(m)}`);
  return m;
}

export function nextMonth(m: string): string {
  const y = Number(m.slice(0, 4));
  const mo = Number(m.slice(5));
  return mo === 12 ? `${y + 1}-01` : `${y}-${pad2(mo + 1)}`;
}

/** Python `json.dumps(list, ensure_ascii=False)`: 항목 사이는 `, `. import_hash가 이 글자 그대로의 sha256이다. */
export function pyJsonList(items: (string | number)[]): string {
  return `[${items.map((v) => (typeof v === 'number' ? String(v) : JSON.stringify(v))).join(', ')}]`;
}

/** Decimal을 JSON에 넣을 문자열로(지수 표기 없이). Python `to_jsonable`. */
export function toJsonable(x: unknown): unknown {
  if (x instanceof Decimal) return x.toFixed();
  if (Array.isArray(x)) return x.map(toJsonable);
  if (x && typeof x === 'object') return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, toJsonable(v)]));
  return x;
}

export { Decimal };

/** 날짜 문자열(YYYY-MM-DD) 계산. 시간대와 무관하게 UTC 달력으로 셈한다. */
const DAY = 86_400_000;

export interface Ymd {
  y: number;
  m: number;
  d: number;
}

export function parts(s: string): Ymd {
  return { y: Number(s.slice(0, 4)), m: Number(s.slice(5, 7)), d: Number(s.slice(8, 10)) };
}

export function ymd(y: number, m: number, d: number): string {
  return `${String(y).padStart(4, '0')}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
}

function ms(s: string): number {
  const { y, m, d } = parts(s);
  const t = new Date(0);
  t.setUTCFullYear(y, m - 1, d); // Date.UTC는 0~99년을 1900년대로 바꾸므로 쓰지 않는다
  return t.getTime();
}

export function addDays(s: string, n: number): string {
  return new Date(ms(s) + n * DAY).toISOString().slice(0, 10);
}

/** a - b (일) */
export function diffDays(a: string, b: string): number {
  return Math.round((ms(a) - ms(b)) / DAY);
}

const DIM = [31, 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31];

export function daysInMonth(y: number, m: number): number {
  return m === 2 && isLeap(y) ? 29 : (DIM[m - 1] as number);
}

function isLeap(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

/** 월요일 = 0 (Python `date.weekday()`) */
export function weekday(s: string): number {
  return (new Date(ms(s)).getUTCDay() + 6) % 7;
}

/** n개월 뒤. 그 달에 없는 날이면 말일. day를 주면 그 날로 맞춘다. */
export function addMonths(s: string, n: number, day?: number): string {
  const { y, m, d } = parts(s);
  const t = y * 12 + m - 1 + n;
  const yy = Math.floor(t / 12);
  const mm = t - yy * 12 + 1;
  return ymd(yy, mm, Math.min(day ?? d, daysInMonth(yy, mm)));
}

export function isValidIso(s: string): boolean {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  const { y, m, d } = parts(s);
  return m >= 1 && m <= 12 && d >= 1 && d <= daysInMonth(y, m);
}

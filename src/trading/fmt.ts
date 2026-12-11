/** Python 서식(`:.2%`, `:+.0f`, `:.1f`)과 같은 글자를 만든다. Decimal 서식은 가까운 짝수로 반올림한다. */
import { Decimal } from '../money.ts';

const R = Decimal.ROUND_HALF_EVEN;

/** `f"{x:.{n}f}"` */
export const fixed = (x: Decimal, n: number): string => x.toFixed(n, R);

/** `f"{x:.2%}"` */
export const pct = (x: Decimal, n = 2): string => `${x.times(100).toFixed(n, R)}%`;

/** `f"{x:+.0f}"` */
export function signed(x: Decimal, n = 0): string {
  const s = x.toFixed(n, R);
  return s.startsWith('-') ? s : `+${s}`;
}

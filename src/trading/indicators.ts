/** 지표. 입력은 오래된 것부터 최신 순서의 종가 목록이다. Python `indicators.py`와 같다. */
import { Decimal } from '../money.ts';

const sum = (xs: Decimal[]) => xs.reduce((a, b) => a.plus(b), new Decimal(0));

export function sma(values: Decimal[], period: number): Decimal | null {
  if (period <= 0 || values.length < period) return null;
  return sum(values.slice(-period)).div(period);
}

export function ema(values: Decimal[], period: number): Decimal | null {
  if (period <= 0 || values.length < period) return null;
  const k = new Decimal(2).div(period + 1);
  let out = sum(values.slice(0, period)).div(period);
  for (const v of values.slice(period)) out = v.times(k).plus(out.times(new Decimal(1).minus(k)));
  return out;
}

/** Wilder 방식 RSI. */
export function rsi(values: Decimal[], period = 14): Decimal | null {
  if (period <= 0 || values.length < period + 1) return null;
  let gains = new Decimal(0);
  let losses = new Decimal(0);
  const head = values.slice(0, period + 1);
  for (let i = 1; i < head.length; i++) {
    const d = (head[i] as Decimal).minus(head[i - 1] as Decimal);
    if (d.gt(0)) gains = gains.plus(d);
    else losses = losses.minus(d);
  }
  let avgGain = gains.div(period);
  let avgLoss = losses.div(period);
  const tail = values.slice(period);
  for (let i = 1; i < tail.length; i++) {
    const d = (tail[i] as Decimal).minus(tail[i - 1] as Decimal);
    avgGain = avgGain
      .times(period - 1)
      .plus(Decimal.max(d, 0))
      .div(period);
    avgLoss = avgLoss
      .times(period - 1)
      .plus(Decimal.max(d.neg(), 0))
      .div(period);
  }
  if (avgLoss.isZero()) return new Decimal(100);
  const rs = avgGain.div(avgLoss);
  return new Decimal(100).minus(new Decimal(100).div(rs.plus(1)));
}

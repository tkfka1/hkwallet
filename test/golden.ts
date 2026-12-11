/** 골든 비교 도우미: Python이 만든 결과와 같은지 본다. 숫자는 값으로 비교한다(9000.50과 9000.5는 같다). */
import assert from 'node:assert/strict';
import { Decimal, todayIso } from '../src/money.ts';

/** 기준 결과를 만든 날. 그날의 '오늘'이 찍힌 값(as_of)은 시험하는 날의 오늘과 같은 뜻이다. */
const GOLDEN_DAY = '2026-12-08';

const NUM = /^-?\d+(\.\d+)?$/;

export function looseEqual(actual: unknown, expected: unknown, path = '$'): void {
  if (typeof expected === 'string' && typeof actual === 'string' && NUM.test(expected) && NUM.test(actual)) {
    assert.ok(new Decimal(actual).eq(expected), `${path}: ${actual} != ${expected}`);
    return;
  }
  if (Array.isArray(expected)) {
    assert.ok(Array.isArray(actual), `${path}: 배열이어야 합니다`);
    assert.equal(actual.length, expected.length, `${path}: 길이 ${actual.length} != ${expected.length}`);
    expected.forEach((e, i) => {
      looseEqual(actual[i], e, `${path}[${i}]`);
    });
    return;
  }
  if (expected && typeof expected === 'object') {
    assert.ok(actual && typeof actual === 'object', `${path}: 객체여야 합니다`);
    const a = actual as Record<string, unknown>;
    const e = expected as Record<string, unknown>;
    assert.deepEqual(Object.keys(a).sort(), Object.keys(e).sort(), `${path}: 키가 다릅니다`);
    for (const k of Object.keys(e)) {
      if (k === 'as_of' && e[k] === GOLDEN_DAY && a[k] === todayIso()) continue;
      looseEqual(a[k], e[k], `${path}.${k}`);
    }
    return;
  }
  assert.deepEqual(actual, expected, `${path}: ${JSON.stringify(actual)} != ${JSON.stringify(expected)}`);
}

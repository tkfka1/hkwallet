import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Fees } from '../src/fees.ts';
import { Ledger } from '../src/ledger.ts';
import { toJsonable } from '../src/money.ts';
import { Plans } from '../src/plans.ts';
import { Subscriptions } from '../src/subs.ts';
import { looseEqual } from './golden.ts';
import { apply, query, VIEW_OPS } from './modules-ops.ts';

const dir = new URL('./golden/', import.meta.url);
const script = JSON.parse(readFileSync(new URL('modules-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('modules-golden.json', dir), 'utf8'));

test('구독·목표·대출·소비 분석·분류 제안·위험 점검이 Python 결과와 같다', async (t) => {
  const L = await Ledger.open(':memory:');
  const S = await new Subscriptions(L).init();
  const P = await new Plans(L).init();
  const F = await new Fees(L).init();
  let i = 0;
  for (const op of script.ops) {
    let r = toJsonable(await apply(L, S, P, F, op)) as unknown;
    if (VIEW_OPS.has(op.op) && r && typeof r === 'object' && !('error' in r)) r = { id: (r as { id: number }).id };
    // 거래 id 등 순서에 따른 값도 Python과 같아야 한다.
    looseEqual(r ?? null, golden.results[i] ?? null, `ops[${i}] ${op.op}`);
    i++;
  }
  for (const q of script.queries) {
    await t.test(q.name, async () => {
      looseEqual(toJsonable(await query(L, S, P, F, q)), golden.queries[q.name], q.name);
    });
  }
  await L.close();
});

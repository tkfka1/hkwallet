import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { seedDemo } from '../src/demo.ts';
import { openRuntime } from '../src/runtime.ts';

test('데모 데이터: 빈 장부에만 넣고, 시세 없이 돌며, 미래 거래를 만들지 않는다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hkw-demo-'));
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => Promise.reject(new Error('데모는 네트워크를 쓰지 않는다'));
  const { ledger, registry } = await openRuntime(dir);
  try {
    const now = new Date('2026-12-11T12:00:00Z');
    const r = await seedDemo(registry, now);
    assert.equal(r.accounts, 4);
    assert.ok(r.transactions > 50);
    const txs = (await ledger.transactions({ limit: 10000 })) as unknown as { date: string }[];
    assert.equal(txs.length, r.transactions);
    assert.ok(txs.every((t) => t.date <= '2026-12-11'));
    const acts = (await ledger.all("SELECT DISTINCT actor FROM activity WHERE action LIKE 'tool:%'")) as { actor: string }[];
    assert.deepEqual(
      acts.map((a) => a.actor),
      ['cli:demo'],
    );
    await assert.rejects(seedDemo(registry, now), /이미 계좌가 있어/);
  } finally {
    globalThis.fetch = realFetch;
    await ledger.close();
    rmSync(dir, { recursive: true, force: true });
  }
});

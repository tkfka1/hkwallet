import assert from 'node:assert/strict';
import { appendFileSync, mkdirSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { Fees } from '../src/fees.ts';
import { type CsvMapping, Ledger } from '../src/ledger.ts';
import { LedgerError, toJsonable } from '../src/money.ts';
import { AlertError, Notifier } from '../src/notify.ts';
import { Plans } from '../src/plans.ts';
import { Registry } from '../src/registry.ts';
import { Subscriptions } from '../src/subs.ts';
import { looseEqual } from './golden.ts';
import { apply } from './modules-ops.ts';
import { notifyEvents } from './notify-events.ts';

const dir = new URL('./golden/', import.meta.url);
const base = JSON.parse(readFileSync(new URL('modules-script.json', dir), 'utf8'));
const script = JSON.parse(readFileSync(new URL('notify-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('notify-golden.json', dir), 'utf8'));

test('알림 만들기(훑기)가 Python과 같은 알림을 만든다', () => {
  const L = new Ledger(':memory:');
  const root = join(mkdtempSync(join(tmpdir(), 'hkw-notify-')), 'state');
  mkdirSync(root);
  const notifier = new Notifier(L, { stateRoot: root });
  const S = new Subscriptions(L);
  const P = new Plans(L);
  const F = new Fees(L);
  notifier.subs = S;
  for (const op of base.ops) apply(L, S, P, F, op);
  const results: unknown[] = [];
  for (const op of script.ops) {
    const a = op.args;
    try {
      switch (op.op) {
        case 'scan':
          results.push(notifier.scan(new Date(a.now)));
          break;
        case 'tools':
          results.push(!!notifier.toolsChanged(a.names, a.digest));
          break;
        case 'rules':
          results.push(toJsonable(notifier.setRules(a.large_expense_krw, a.enabled)));
          break;
        case 'log':
          L.logActivity(a.channel, a.actor, a.action, a.target, a.status, a.detail, a.ip);
          results.push(null);
          break;
        case 'events_log':
          mkdirSync(join(root, a.symbol), { recursive: true });
          appendFileSync(join(root, a.symbol, 'events.log'), a.text);
          results.push(null);
          break;
        case 'csv':
          L.importCsv(a.account, a.data, { date: 'date', payee: 'payee', amount: 'amount' } as CsvMapping, 'golden');
          results.push(null);
          break;
        default:
          results.push(toJsonable(apply(L, S, P, F, op)));
      }
    } catch (e) {
      if (e instanceof AlertError || e instanceof LedgerError) results.push({ error: e.message });
      else throw e;
    }
  }
  looseEqual(results, golden.results, 'results');
  const events = notifyEvents(notifier).map((r) => ({
    kind: r.kind,
    dedupe: String(r.dedupe ?? '').replace(/^security:.*/, 'security:<hour>') || null,
    title: r.title,
    text: r.text,
    data: r.data,
  }));
  looseEqual(events, golden.events, 'events');
  assert.ok(events.length > 5);
  L.close();
});

test('프로필에서 체결 알림을 끄면 그 프로필 봇의 체결은 알림을 만들지 않는다(켜면 그 뒤부터 다시)', () => {
  const root = mkdtempSync(join(tmpdir(), 'hkw-mute-'));
  const L = new Ledger(':memory:');
  const reg = new Registry(L, { stateRoot: root });
  const n = reg.svc.notifier;
  const p = reg.svc.profiles.create({ name: '조용한 봇', market: 'crypto', notify_trades: false }, 'test');
  assert.equal(p.notify_trades, false);
  const dir = join(root, `p${p.id}`, 'KRW-BTC');
  mkdirSync(dir, { recursive: true });
  appendFileSync(join(dir, 'events.log'), '');
  n.scan();
  appendFileSync(join(dir, 'events.log'), '2026-12-11 체결 BUY 0.001 @ 100\n');
  n.scan();
  assert.equal(n.history(50).filter((e) => e.kind === 'trade').length, 0);
  reg.svc.profiles.update(p.id, { notify_trades: true }, 'test');
  assert.equal(reg.svc.profiles.get(p.id).notify_trades, true);
  appendFileSync(join(dir, 'events.log'), '2026-12-11 체결 SELL 0.001 @ 110\n');
  n.scan();
  const trades = n.history(50).filter((e) => e.kind === 'trade');
  assert.deepEqual(
    trades.map((e) => [e.title, (e.data as { profile?: string }).profile]),
    [['조용한 봇 KRW-BTC 체결', '조용한 봇']],
  );
  L.close();
});

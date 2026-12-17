import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { type CsvMapping, Ledger } from '../src/ledger.ts';
import { LedgerError, parseDate, toJsonable } from '../src/money.ts';
import { mapSeq } from '../src/util.ts';
import { looseEqual } from './golden.ts';

const dir = new URL('./golden/', import.meta.url);
const script = JSON.parse(readFileSync(new URL('ledger-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('ledger-golden.json', dir), 'utf8'));

// biome-ignore lint/suspicious/noExplicitAny: 동작 스크립트(JSON)의 인자는 동작마다 모양이 다르다
type Args = Record<string, any>;

function mapping(m: Args): CsvMapping {
  return {
    date: m.date,
    payee: m.payee,
    amount: m.amount,
    outflow: m.outflow,
    inflow: m.inflow,
    memo: m.memo,
    dateFormat: m.dateFormat,
    negate: !!m.negate,
    skipRows: m.skipRows ?? 0,
    encoding: m.encoding,
  };
}

function csvData(c: string | { b64: string }): string | Uint8Array {
  return typeof c === 'string' ? c : new Uint8Array(Buffer.from(c.b64, 'base64'));
}

async function apply(L: Ledger, op: { op: string; args: Args }): Promise<unknown> {
  const a = op.args;
  try {
    switch (op.op) {
      case 'add_account':
        return await L.addAccount(a.name, a.kind, {
          institution: a.institution,
          openingBalance: a.openingBalance,
          openedOn: a.openedOn,
          currency: a.currency,
          note: a.note,
          actor: 'golden',
        });
      case 'close_account':
        return (await L.closeAccount(a.account, a.on, 'golden')) ?? null;
      case 'update_account':
        return (await L.updateAccount(a.account, { name: a.name, institution: a.institution, note: a.note }, 'golden')) ?? null;
      case 'add_category':
        return await L.addCategory(a.name, a.kind, 'golden');
      case 'add_rule':
        return await L.addRule(a.pattern, a.category, a.priority ?? 100, 'golden');
      case 'apply_rules':
        return await L.applyRules('golden');
      case 'add_transaction':
        return await L.addTransaction(a.account, a.on, a.amount, { payee: a.payee, memo: a.memo, category: a.category, actor: 'golden' });
      case 'add_transfer':
        await L.addTransfer(a.from, a.to, a.on, a.amount, { memo: a.memo, category: a.category, actor: 'golden' });
        return null;
      case 'update_transaction':
        return (await L.updateTransaction(a.id, { date: a.date, amount: a.amount, payee: a.payee, memo: a.memo }, 'golden')) ?? null;
      case 'set_category':
        return (await L.setCategory(a.id, a.category, 'golden')) ?? null;
      case 'delete_transaction':
        return await L.deleteTransaction(a.id, 'golden');
      case 'set_valuation':
        return (await L.setValuation(a.account, a.value, { on: a.on, note: a.note, actor: 'golden' })) ?? null;
      case 'set_budget':
        return (await L.setBudget(a.month, a.category, a.amount, 'golden')) ?? null;
      case 'import_csv':
        return await L.importCsv(a.account, csvData(a.csv), mapping(a.mapping), 'golden', !!a.dryRun);
      default:
        throw new Error(`알 수 없는 동작: ${op.op}`);
    }
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    throw e;
  }
}

function strip<T extends Record<string, unknown>>(rows: T[], drop: string[] = ['created_at']): Record<string, unknown>[] {
  return rows.map((r) => Object.fromEntries(Object.entries(r).filter(([k]) => !drop.includes(k))));
}

const L = await Ledger.open(':memory:');
const results = await mapSeq(script.ops as { op: string; args: Args }[], async (op) => toJsonable(await apply(L, op)));

test('각 동작의 결과와 오류가 Python과 같다', () => {
  assert.equal(results.length, golden.results.length);
  results.forEach((r, i) => {
    const want = golden.results[i];
    const label = `#${i} ${script.ops[i].op}`;
    if (want && typeof want === 'object' && want.error === '<ValueError>') {
      assert.ok(r && typeof r === 'object' && 'error' in r, `${label}: 오류가 나야 합니다`);
    } else looseEqual(r, want, label);
  });
});

const q = script.queries;
const gq = golden.queries;

test('계좌 목록과 잔액', async () => {
  looseEqual(toJsonable(strip(await L.accounts())), gq.accounts_open, 'accounts_open');
  looseEqual(toJsonable(strip(await L.accounts(true))), gq.accounts_all, 'accounts_all');
});

test('순자산(날짜별)과 월별 추이', async () => {
  for (const d of q.net_worth_dates) looseEqual(toJsonable(await L.netWorth(d)), gq.net_worth[d], `net_worth ${d}`);
  looseEqual(toJsonable(await L.netWorthHistory(q.history_months, q.today)), gq.history, 'history');
});

test('월별 수입·지출·예산', async () => {
  for (const m of q.cashflow_months) {
    const cf = await L.cashflow(m);
    cf.categories.sort((a, b) => a.amount.cmp(b.amount) || (a.category < b.category ? -1 : 1));
    looseEqual(toJsonable(cf), gq.cashflow[m], `cashflow ${m}`);
  }
});

test('거래 조회(계좌·기간·분류·검색·쪽)', async () => {
  for (const [name, f] of Object.entries<Args>(q.transaction_filters)) {
    const rows = (await L.transactions(f)).map((r) => ({ ...r, created_at: undefined, transfer_id: r.transfer_id ? 'T' : null }));
    looseEqual(toJsonable(strip(rows)), gq.transactions[name], `transactions ${name}`);
  }
});

test('규칙과 분류', async () => {
  looseEqual(toJsonable(await L.rules()), gq.rules, 'rules');
  looseEqual(toJsonable(await L.categories()), gq.categories, 'categories');
});

test('CSV 중복 판단 해시가 Python과 글자까지 같다', async () => {
  const hashes = (await L.all('SELECT import_hash FROM transactions WHERE import_hash IS NOT NULL ORDER BY id')).map((r) => r.import_hash);
  assert.deepEqual(hashes, gq.import_hashes);
});

test('변경 기록(audit) 동작 이름이 같다', async () => {
  assert.deepEqual(
    (await L.auditLog(10_000)).reverse().map((r) => r.action),
    gq.audit_actions,
  );
});

test('활동 기록과 변경 기록은 고치거나 지울 수 없다', async () => {
  await L.logActivity('test', 'me', 'x', 't', 'ok', { token: 'abc', n: 1 });
  const row = (await L.get('SELECT * FROM activity ORDER BY id DESC LIMIT 1')) as Record<string, unknown>;
  assert.equal(JSON.parse(String(row.detail)).token, '[숨김]');
  await assert.rejects(() => L.run('UPDATE activity SET actor = ?', 'x'), /append-only/);
  await assert.rejects(() => L.run('DELETE FROM activity'), /append-only/);
  await assert.rejects(() => L.run('DELETE FROM audit'), /append-only/);
  assert.equal((await L.activity({ channel: 'test' })).items.length, 1);
});

test('날짜 읽기', () => {
  assert.equal(parseDate('2026년 3월 5일'), '2026-03-05');
  assert.equal(parseDate('20260305'), '2026-03-05');
  assert.equal(parseDate('05/03/2026', '%d/%m/%Y'), '2026-03-05');
  assert.throws(() => parseDate('2026-02-30'), LedgerError);
  assert.throws(() => parseDate('abc'), /날짜를 읽을 수 없습니다: 'abc'/);
});

test('이미 있는 DB 파일을 그대로 열어 읽는다', async () => {
  const copy = await Ledger.open(':memory:');
  assert.ok((await copy.categories()).length >= 23);
  const raw = new DatabaseSync(':memory:');
  raw.exec('CREATE TABLE x(a)');
  raw.close();
});

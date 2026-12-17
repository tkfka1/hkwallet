import { byLabel, type Fees } from '../src/fees.ts';
import { allocation, monthlyReport, payeeKey, recurring, spendingTrend } from '../src/insights.ts';
import type { Ledger } from '../src/ledger.ts';
import { Decimal, LedgerError } from '../src/money.ts';
import { type Plans, schedule } from '../src/plans.ts';
import { check, isLeveraged } from '../src/riskcheck.ts';
import type { Subscriptions } from '../src/subs.ts';
import { suggest } from '../src/suggest.ts';

// biome-ignore lint/suspicious/noExplicitAny: 동작 스크립트(JSON)의 인자는 동작마다 모양이 다르다
type Args = Record<string, any>;
export const VIEW_OPS = new Set(['sub_add', 'sub_update', 'goal_add', 'goal_update', 'goal_contribute', 'loan_add', 'loan_update']);

function rest(a: Args): Args {
  const { id: _id, ...r } = a;
  return r;
}

export async function apply(L: Ledger, S: Subscriptions, P: Plans, F: Fees, op: { op: string; args: Args }): Promise<unknown> {
  const a = op.args;
  const actor = 'golden';
  try {
    switch (op.op) {
      case 'add_account':
        return await L.addAccount(a.name, a.kind, {
          institution: a.institution,
          openingBalance: a.openingBalance,
          openedOn: a.openedOn,
          actor,
        });
      case 'add_transaction':
        return await L.addTransaction(a.account, a.on, a.amount, { payee: a.payee, memo: a.memo, category: a.category, actor });
      case 'add_transfer':
        await L.addTransfer(a.from, a.to, a.on, a.amount, { category: '이체', actor });
        return null;
      case 'set_valuation':
        return (await L.setValuation(a.account, a.value, { on: a.on, actor })) ?? null;
      case 'set_budget':
        return (await L.setBudget(a.month, a.category, a.amount, actor)) ?? null;
      case 'sql':
        await (/^\s*CREATE/i.test(a.sql) ? L.schema(a.sql) : L.exec(a.sql));
        return null;
      case 'fee_set':
        return await F.setRate(await L.accountId(a.account), a.market, a.rate, a.source ?? 'manual', a.note ?? '', actor);
      case 'fee_reset':
        return await F.reset(await L.accountId(a.account), a.market, actor);
      case 'fee_paper':
        return await F.setPaperPreset(a.market, a.institution, actor);
      case 'sub_add':
        return await S.add(a, actor);
      case 'sub_update':
        return await S.update(a.id, rest(a), actor);
      case 'sub_delete':
        return await S.delete(a.id, actor);
      case 'sub_post_due':
        return await S.postDue(a.today, actor);
      case 'goal_add':
        return await P.addGoal(
          { name: a.name, target: a.target, deadline: a.deadline, source: a.source, account: a.account, saved: a.saved, note: a.note },
          actor,
        );
      case 'goal_update':
        return await P.updateGoal(a.id, rest(a), actor);
      case 'goal_contribute':
        return await P.contribute(a.id, a.amount, actor);
      case 'goal_delete':
        return await P.deleteGoal(a.id, actor);
      case 'loan_add':
        return await P.addLoan(
          {
            name: a.name,
            principal: a.principal,
            rate: a.rate,
            months: a.months,
            method: a.method,
            start_on: a.start_on,
            account: a.account,
            note: a.note,
          },
          actor,
        );
      case 'loan_update':
        return await P.updateLoan(a.id, rest(a), actor);
      case 'loan_delete':
        return await P.deleteLoan(a.id, actor);
      default:
        throw new Error(`알 수 없는 동작: ${op.op}`);
    }
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    throw e;
  }
}

export async function query(L: Ledger, S: Subscriptions, P: Plans, F: Fees, q: { fn: string; args: Args }): Promise<unknown> {
  const a = q.args;
  try {
    switch (q.fn) {
      case 'fees_overview': {
        const ov = await F.overview();
        for (const acc of ov.accounts) for (const f of acc.fees) f.updated_at = null; // 시각은 비교하지 않는다
        return ov;
      }
      case 'fee_rate': {
        const aid = a.account ? await L.accountId(a.account) : null;
        const [rate, source] = await F.rate(aid, a.market, a.mode ?? 'real');
        return { rate, source, inst: await F.institutionOf(aid) };
      }
      case 'by_label':
        return byLabel(a.name);
      case 'sub_list':
        return await S.list(a.today);
      case 'loan':
        return await P.loan(a.id, a.extra_monthly ?? 0, a.lump ?? 0, a.today);
      case 'loans':
        return await P.loans(a.today);
      case 'goals':
        return await P.goals(a.today);
      case 'recurring':
        return await recurring(L, a.months ?? 6, a.today);
      case 'trend':
        return await spendingTrend(L, 6, a.today);
      case 'allocation':
        return await allocation(L);
      case 'report':
        return await monthlyReport(L, a.month, a.today);
      case 'suggest':
        return await suggest(L);
      case 'schedule':
        return schedule(
          new Decimal(a.principal),
          new Decimal(a.rate),
          a.months,
          a.method,
          a.start,
          new Decimal(a.extra_monthly ?? 0),
          new Decimal(a.lump ?? 0),
        );
      case 'payee_key':
        return payeeKey(a.payee);
      case 'risk':
        return check(a.p);
      case 'lev':
        return isLeveraged(a.symbol, a.name);
      default:
        throw new Error(`알 수 없는 조회: ${q.fn}`);
    }
  } catch (e) {
    if (e instanceof LedgerError) return { error: e.message };
    throw e;
  }
}

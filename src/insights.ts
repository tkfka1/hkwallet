/** 소비 분석: 고정비·구독 찾기, 분류별 월 추이, 계좌 종류별 자산 배분, 월간 리포트. Python `insights.py`와 같은 규칙이다. */
import { addDays, parts, ymd } from './dates.ts';
import { ACCOUNT_KINDS, type Ledger, type Row } from './ledger.ts';
import { Decimal, LedgerError, pyRepr, todayIso } from './money.ts';
import { dsum, mapSeq, maxBy, minBy, q0, q1 } from './util.ts';

const COMPANY = /주식회사|㈜|\(주\)|\(유\)/gu;
const NOISE = /[\p{Nd}\-_/().*#:]+/gu;

/** '넷플릭스 12/08', '넷플릭스코리아(주)' 같은 변형을 한 거래처로 묶는 열쇠. */
export function payeeKey(payee: string): string {
  const s = (payee || '').toLowerCase().replace(COMPANY, ' ').replace(NOISE, ' ').replace(/\s+/gu, ' ').trim();
  return Array.from(s).slice(0, 24).join('');
}

function monthsBack(today: string, n: number): string[] {
  let { y, m } = parts(today);
  const out: string[] = [];
  for (let i = 0; i < n; i++) {
    out.push(`${y}-${String(m).padStart(2, '0')}`);
    if (m === 1) {
      y -= 1;
      m = 12;
    } else m -= 1;
  }
  return out.reverse();
}

function median(xs: Decimal[]): Decimal {
  const s = [...xs].sort((a, b) => a.cmp(b));
  const n = s.length;
  const mid = n >> 1;
  return n % 2 ? (s[mid] as Decimal) : (s[mid - 1] as Decimal).plus(s[mid] as Decimal).div(2);
}

function medianInt(xs: number[]): number {
  const s = [...xs].sort((a, b) => a - b);
  const n = s.length;
  const mid = n >> 1;
  return n % 2 ? (s[mid] as number) : Math.trunc(((s[mid - 1] as number) + (s[mid] as number)) / 2);
}

const num = (r: Row, k: string) => new Decimal(String(r[k]));

/** 최근 몇 달 동안 매달(또는 거의 매달) 나간 비슷한 금액을 찾는다. */
export async function recurring(L: Ledger, months = 6, today: string = todayIso()) {
  const t = parts(today);
  const startDay = addDays(ymd(t.y, t.m, 1), -31 * (months - 1));
  const rows = await L.all(
    "SELECT t.date, t.amount, t.payee, t.account_id, a.name AS account, c.name AS category FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id WHERE t.date >= ? AND t.transfer_id IS NULL AND CAST(t.amount AS REAL) < 0 AND (c.kind IS NULL OR c.kind != 'transfer') ORDER BY t.date, t.id",
    `${startDay.slice(0, 8)}01`,
  );
  const groups = new Map<string, Row[]>();
  for (const r of rows) {
    const k = payeeKey(String(r.payee));
    if (k) groups.set(k, [...(groups.get(k) ?? []), r]);
  }
  const items: {
    payee: string;
    key: string;
    monthly: Decimal;
    months: number;
    last_date: string;
    next_date: string;
    day_of_month: number;
    category: string | null;
    account: string;
    kind: string;
  }[] = [];
  for (const [k, rs] of groups) {
    const byMonth = new Map<string, Row[]>();
    for (const r of rs) {
      const mo = String(r.date).slice(0, 7);
      byMonth.set(mo, [...(byMonth.get(mo) ?? []), r]);
    }
    if (byMonth.size < 3) continue;
    // 고정비·구독은 한 달에 한두 번 나간다. 자주 가는 가게(마트, 카페)는 뺀다.
    if (rs.length / byMonth.size > 1.5) continue;
    const med = median(rs.map((r) => num(r, 'amount').neg()));
    const amounts = [...byMonth.values()].map(
      (v) =>
        minBy(
          v.map((x) => num(x, 'amount').neg()),
          (a) => a.minus(med).abs(),
        ) as Decimal,
    );
    if (med.lte(0)) continue;
    const tol = Decimal.max(med.times('0.15'), new Decimal(1000));
    const steady = amounts.filter((a) => a.minus(med).abs().lte(tol)).length;
    if (steady < 3 || steady / amounts.length < 0.6) continue;
    const dom = medianInt(rs.map((r) => Number(String(r.date).slice(8, 10))));
    const last = rs.map((r) => String(r.date)).sort()[rs.length - 1] as string;
    const ly = parts(last);
    const [ny, nm] = ly.m === 12 ? [ly.y + 1, 1] : [ly.y, ly.m + 1];
    const cat = (rs.find((r) => r.category) as Row | undefined)?.category as string | undefined;
    items.push({
      payee: (maxBy(rs, (r) => String(r.date)) as Row).payee as string,
      key: k,
      monthly: q0(med),
      months: byMonth.size,
      last_date: last,
      next_date: ymd(ny, nm, Math.min(dom, 28)),
      day_of_month: dom,
      category: cat ?? null,
      account: (rs[rs.length - 1] as Row).account as string,
      kind: cat === '구독' || med.lt(50000) ? '구독' : '고정비',
    });
  }
  items.sort((a, b) => b.monthly.cmp(a.monthly));
  const total = dsum(items.map((i) => i.monthly));
  return { items, monthly_total: total, yearly_total: total.times(12), months_checked: months };
}

export async function spendingTrend(L: Ledger, months = 6, today: string = todayIso()) {
  const ms = monthsBack(today, months);
  const data = new Map(await mapSeq(ms, async (m) => [m, await L.cashflow(m)] as const));
  const cats = new Map<string, Map<string, Decimal>>();
  for (const [m, cf] of data) {
    for (const c of cf.categories) {
      if (c.amount.lt(0)) {
        if (!cats.has(c.category)) cats.set(c.category, new Map());
        (cats.get(c.category) as Map<string, Decimal>).set(m, c.amount.neg());
      }
    }
  }
  const rows = [...cats].map(([name, vals]) => {
    const series = ms.map((m) => vals.get(m) ?? new Decimal(0));
    const prev = series.slice(0, -1);
    const avg = prev.length ? dsum(prev).div(prev.length) : new Decimal(0);
    const cur = series[series.length - 1] as Decimal;
    const avgQ = q0(avg);
    return { category: name, series, avg: avgQ, current: cur, change_pct: avgQ.isZero() ? null : q0(cur.div(avgQ).minus(1).times(100)) };
  });
  rows.sort((a, b) => dsum(b.series).cmp(dsum(a.series)));
  return {
    months: ms,
    income: ms.map((m) => (data.get(m) as { income: Decimal }).income),
    expense: ms.map((m) => (data.get(m) as { expense: Decimal }).expense.neg()),
    categories: rows,
  };
}

export async function allocation(L: Ledger) {
  const nw = await L.netWorth();
  const groups = Object.entries(nw.by_kind)
    .sort(([, a], [, b]) => b.abs().cmp(a.abs()))
    .map(([kind, v]) => ({
      kind,
      label: ACCOUNT_KINDS[kind] ?? kind,
      amount: v,
      share: !nw.assets.isZero() && v.gt(0) ? q1(v.div(nw.assets).times(100)) : null,
    }));
  return {
    assets: nw.assets,
    liabilities: nw.liabilities,
    net_worth: nw.net_worth,
    groups,
    debt_ratio: nw.assets.isZero() ? null : q1(nw.liabilities.neg().div(nw.assets).times(100)),
  };
}

/** 한 달 요약. month를 안 주면 지난달. 지난달과 비교하고, 새로 생긴 고정비와 투자 실현 손익을 더한다. */
export async function monthlyReport(L: Ledger, month?: string | null, today: string = todayIso()) {
  const t = parts(today);
  if (!month) {
    month = addDays(ymd(t.y, t.m, 1), -1).slice(0, 7);
  }
  if (!/^\d{4}-\d{2}$/.test(month)) throw new LedgerError(`월은 YYYY-MM 형식입니다: ${pyRepr(month)}`);
  const y = Number(month.slice(0, 4));
  const m = Number(month.slice(5));
  const prev = `${m === 1 ? y - 1 : y}-${String(m === 1 ? 12 : m - 1).padStart(2, '0')}`;
  const cf = await L.cashflow(month);
  const pcf = await L.cashflow(prev);
  const income = cf.income;
  const expense = cf.expense.neg();
  const pIncome = pcf.income;
  const pExpense = pcf.expense.neg();
  const delta = (cur: Decimal, old: Decimal) => ({
    amount: cur.minus(old),
    pct: old.isZero() ? null : q1(cur.div(old).minus(1).times(100)),
  });
  const prevCat = new Map(pcf.categories.filter((c) => c.amount.lt(0)).map((c) => [c.category, c.amount.neg()]));
  const cats = cf.categories
    .map((c) => ({ c, amt: c.amount.neg() }))
    .filter(({ amt }) => amt.gt(0))
    .map(({ c, amt }) => {
      const old = prevCat.get(c.category) ?? new Decimal(0);
      return {
        category: c.category,
        amount: amt,
        prev: old,
        change: amt.minus(old),
        share: expense.isZero() ? null : q1(amt.div(expense).times(100)),
        budget: c.budget !== null ? c.budget.neg() : null,
        over: c.remaining?.lt(0) ?? false,
      };
    });
  cats.sort((a, b) => b.amount.cmp(a.amount));
  const start = `${month}-01`;
  const end = `${m === 12 ? y + 1 : y}-${String(m === 12 ? 1 : m + 1).padStart(2, '0')}-01`;
  const top = await L.all(
    "SELECT t.date, t.amount, t.payee, a.name AS account, c.name AS category FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id WHERE t.date >= ? AND t.date < ? AND t.transfer_id IS NULL AND CAST(t.amount AS REAL) < 0 AND (c.kind IS NULL OR c.kind != 'transfer') ORDER BY CAST(t.amount AS REAL), t.date, t.id LIMIT 5",
    start,
    end,
  );
  const uncategorized = Number(
    (
      (await L.get(
        'SELECT COUNT(*) AS n FROM transactions WHERE date >= ? AND date < ? AND category_id IS NULL AND transfer_id IS NULL',
        start,
        end,
      )) as Row
    ).n,
  );
  // 새로 생긴 고정비: 이번 달에 처음 잡힌 반복 거래처(지난 5달에는 없던 곳)
  let newFixed: { payee: string; monthly: Decimal }[] = [];
  try {
    const now = new Map((await recurring(L, 6, ymd(y, m, 28))).items.map((i) => [i.payee, i]));
    const old = new Set((await recurring(L, 6, ymd(m <= 3 ? y - 1 : y, ((((m - 4) % 12) + 12) % 12) + 1, 28))).items.map((i) => i.payee));
    newFixed = [...now].filter(([p]) => !old.has(p)).map(([p, i]) => ({ payee: p, monthly: i.monthly }));
  } catch {
    newFixed = []; // 거래가 모자라면 비워 둔다
  }
  const hasInvest = await L.db.hasTable('invest_trades');
  const inv = hasInvest
    ? ((await L.get(
        "SELECT COALESCE(SUM(CAST(realized AS REAL)), 0) AS s, COUNT(*) AS n FROM invest_trades WHERE mode = 'real' AND date >= ? AND date < ? AND realized IS NOT NULL",
        start,
        end,
      )) as Row)
    : { s: 0, n: 0 };
  const div = hasInvest
    ? Number(
        (
          (await L.get(
            "SELECT COALESCE(SUM(CAST(amount AS REAL)), 0) AS s FROM invest_trades WHERE mode = 'real' AND side = 'dividend' AND date >= ? AND date < ?",
            start,
            end,
          )) as Row
        ).s,
      )
    : 0;
  const hist = await L.netWorthHistory(2, ymd(y, m, 28));
  const nw = (hist[hist.length - 1] as { net_worth: Decimal }).net_worth;
  const nwPrev = (hist[0] as { net_worth: Decimal }).net_worth;
  const net = income.minus(expense);
  return {
    month,
    prev_month: prev,
    income,
    expense,
    net,
    savings_rate: income.gt(0) ? q1(net.div(income).times(100)) : null,
    income_vs_prev: delta(income, pIncome),
    expense_vs_prev: delta(expense, pExpense),
    net_worth: nw,
    net_worth_change: nw.minus(nwPrev),
    categories: cats,
    top_expenses: top,
    uncategorized,
    new_fixed: newFixed,
    realized_pnl: q0(new Decimal(String(inv.s))),
    realized_count: Number(inv.n),
    dividends: q0(new Decimal(String(div))),
    over_budget: cats.filter((c) => c.over).map((c) => c.category),
    has_data: !income.isZero() || !expense.isZero(),
  };
}

/**
 * 계획: 목표·저축과 대출 상환 일정. Python `plans.py`와 같은 규칙이다.
 *
 * 목표(goals): source가 manual이면 직접 모은 금액을 더해 가고, account면 계좌 잔액, networth면 순자산이 곧 진행 금액이다.
 * 대출(loans): 원리금균등(annuity), 원금균등(equal), 만기일시(bullet). 이자는 매달 잔액 × 연이율/12.
 *   첫 납부는 시작일 한 달 뒤. 계산만 하고, 실제 납부는 거래로 직접 기록한다.
 */
import { addMonths, diffDays } from './dates.ts';
import type { Ledger, Row } from './ledger.ts';
import { Dec, Decimal, LedgerError, money, moneyDec, nowIso, parseDate, todayIso } from './money.ts';
import { dsum, mapSeq, pyInt, q1, won } from './util.ts';

export const METHODS: Record<string, string> = { annuity: '원리금균등', equal: '원금균등', bullet: '만기일시' };
export const SOURCES: Record<string, string> = { manual: '직접 모으기', account: '계좌 잔액', networth: '순자산' };

export class PlanError extends LedgerError {}

export interface ScheduleRow {
  n: number;
  date: string;
  payment: Decimal;
  principal: Decimal;
  interest: Decimal;
  balance: Decimal;
}

const ZERO = new Decimal(0);

/** 상환표. annual_rate는 퍼센트(예: 4.5). 마지막 회차는 남은 원금을 모두 갚는다. */
export function schedule(
  principal: Decimal,
  annualRate: Decimal,
  months: number,
  method: string,
  start: string,
  extraMonthly: Decimal = ZERO,
  lump: Decimal = ZERO,
): ScheduleRow[] {
  if (!(method in METHODS)) throw new PlanError('상환 방식은 annuity(원리금균등), equal(원금균등), bullet(만기일시) 중 하나입니다');
  if (principal.lte(0) || months < 1 || months > 600) throw new PlanError('원금은 0보다 크고 기간은 1~600개월이어야 합니다');
  const r = annualRate.div(100).div(12);
  let bal = principal.minus(Decimal.min(principal, lump));
  const rows: ScheduleRow[] = [];
  let pay = ZERO;
  if (method === 'annuity') {
    if (r.gt(0)) {
      const f = r.plus(1).pow(months);
      pay = won(bal.times(r).times(f).div(f.minus(1)));
    } else pay = won(bal.div(months));
  }
  for (let n = 1; n <= months; n++) {
    if (bal.lte(0)) break;
    const interest = won(bal.times(r));
    let part: Decimal;
    if (method === 'annuity') part = pay.minus(interest);
    else if (method === 'equal') part = lump.isZero() ? won(principal.div(months)) : won(bal.div(months - n + 1));
    else part = ZERO;
    part = part.plus(extraMonthly);
    if (n === months || part.gt(bal)) part = bal; // 마지막 회차(또는 남은 원금보다 많이 갚는 회차)
    bal = bal.minus(part);
    rows.push({ n, date: addMonths(start, n), payment: part.plus(interest), principal: part, interest, balance: bal });
  }
  return rows;
}

export function summarize(rows: ScheduleRow[]) {
  return {
    months: rows.length,
    total_interest: dsum(rows.map((r) => r.interest)),
    total_paid: dsum(rows.map((r) => r.payment)),
    first_payment: rows[0]?.payment ?? ZERO,
    last_date: rows.length ? (rows[rows.length - 1] as ScheduleRow).date : null,
  };
}

type Input = Record<string, unknown>;
const has = (x: unknown) => x !== null && x !== undefined && x !== '';
const rateOf = (x: unknown) => new Decimal(String(x).replaceAll('%', '').trim() || '0');
const rateDec = (x: unknown) => Dec.parse(String(x).replaceAll('%', '').trim() || '0');

export class Plans {
  readonly L: Ledger;

  constructor(ledger: Ledger) {
    this.L = ledger;
  }

  async init(): Promise<this> {
    await this.L.schema(`
      CREATE TABLE IF NOT EXISTS goals (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, target TEXT NOT NULL, deadline TEXT, source TEXT NOT NULL DEFAULT 'manual',
        account_id INTEGER, saved TEXT NOT NULL DEFAULT '0', start_amount TEXT NOT NULL DEFAULT '0', start_on TEXT NOT NULL,
        note TEXT NOT NULL DEFAULT '', done_at TEXT, created_at TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS loans (
        id INTEGER PRIMARY KEY, name TEXT NOT NULL, principal TEXT NOT NULL, rate TEXT NOT NULL, months INTEGER NOT NULL,
        method TEXT NOT NULL, start_on TEXT NOT NULL, account_id INTEGER, note TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL);`);
    return this;
  }

  // ---- 목표 ----
  private async networth(): Promise<Decimal> {
    const h = await this.L.netWorthHistory(1);
    return (h[h.length - 1] as { net_worth: Decimal }).net_worth;
  }

  private async gview(r: Row, today: string) {
    const target = new Decimal(String(r.target));
    let cur: Decimal;
    if (r.source === 'account' && r.account_id) cur = await this.L.balance(r.account_id as number);
    else if (r.source === 'networth') cur = await this.networth();
    else cur = new Decimal(String(r.saved));
    const gained = r.source !== 'manual' ? cur.minus(String(r.start_amount)) : cur;
    const elapsed = Math.max(diffDays(today, r.start_on as string) / 30.4375, 0);
    const pace = elapsed >= 0.5 ? gained.div(new Decimal(String(elapsed))) : null; // 한 달에 얼마나 늘었나(반 달 이상 지나야 의미 있다)
    const remaining = Decimal.max(target.minus(cur), ZERO);
    const done = cur.gte(target);
    const out = {
      id: r.id as number,
      name: r.name as string,
      target,
      current: cur,
      remaining,
      pct: target.isZero() ? null : q1(Decimal.min(cur.div(target).times(100), new Decimal(999))),
      source: r.source as string,
      source_label: SOURCES[r.source as string] ?? (r.source as string),
      account_id: (r.account_id as number | null) ?? null,
      deadline: (r.deadline as string | null) ?? null,
      start_on: r.start_on as string,
      note: r.note as string,
      done,
      pace_per_month: pace !== null ? won(pace) : null,
      needed_per_month: null as Decimal | null,
      months_left: null as number | null,
      projected: null as string | null,
      on_track: null as boolean | null,
      account: null as string | null,
    };
    if (r.account_id) {
      const a = await this.L.get('SELECT name FROM accounts WHERE id = ?', r.account_id);
      out.account = a ? (a.name as string) : null;
    }
    if (r.deadline && !done) {
      const ml = Math.max(Math.ceil(diffDays(r.deadline as string, today) / 30.4375), 0);
      out.months_left = ml;
      out.needed_per_month = ml ? won(remaining.div(ml)) : remaining;
    }
    if (!done && pace && pace.gt(0)) {
      const monthsTo = remaining.div(pace).ceil().toNumber();
      out.projected = addMonths(today, monthsTo);
      if (r.deadline) out.on_track = out.projected <= (r.deadline as string);
    } else if (r.deadline && !done && pace !== null) out.on_track = false;
    return out;
  }

  async goals(today: string = todayIso()) {
    const items = await mapSeq(await this.L.all('SELECT * FROM goals ORDER BY done_at IS NOT NULL, deadline IS NULL, deadline, id'), (r) =>
      this.gview(r, today),
    );
    const act = items.filter((g) => !g.done);
    return {
      items,
      active: act.length,
      done: items.length - act.length,
      needed_per_month: dsum(act.map((g) => g.needed_per_month ?? ZERO)),
    };
  }

  async addGoal(
    p: { name: string; target: unknown; deadline?: string | null; source?: string; account?: unknown; saved?: unknown; note?: string },
    actor = 'web',
  ) {
    const name = (p.name ?? '').trim();
    if (!name || [...name].length > 60) throw new PlanError('목표 이름을 60자 안으로 넣어 주세요');
    const t = moneyDec(p.target);
    if (t.int <= 0n) throw new PlanError('목표 금액은 0보다 커야 합니다');
    const source = p.source ?? 'manual';
    if (!(source in SOURCES)) throw new PlanError('source는 manual, account, networth 중 하나입니다');
    const aid = has(p.account) ? await this.L.accountId(p.account as string | number) : null;
    if (source === 'account' && !aid) throw new PlanError('계좌 잔액을 목표로 하려면 계좌를 골라 주세요');
    const dl = p.deadline ? parseDate(p.deadline) : null;
    if (dl && dl <= todayIso()) throw new PlanError('기한은 오늘 이후여야 합니다');
    let startAmount = ZERO;
    if (source === 'account') startAmount = await this.L.balance(aid as number);
    else if (source === 'networth') startAmount = await this.networth();
    const gid = await this.L.tx(async () => {
      const id = (
        await this.L.run(
          'INSERT INTO goals(name, target, deadline, source, account_id, saved, start_amount, start_on, note, created_at) VALUES (?,?,?,?,?,?,?,?,?,?)',
          name,
          t.toString(),
          dl,
          source,
          aid,
          source === 'manual' ? moneyDec(p.saved ?? 0).toString() : '0',
          startAmount.toFixed(),
          todayIso(),
          (p.note ?? '').slice(0, 200),
          nowIso(),
        )
      ).lastId;
      await this.L.audit(actor, 'goal_add', { id, name, target: t.toString(), source });
      return id;
    });
    return this.getGoal(gid);
  }

  private async grow(gid: number): Promise<Row> {
    const r = await this.L.get('SELECT * FROM goals WHERE id = ?', pyInt(gid));
    if (!r) throw new PlanError(`목표를 찾을 수 없습니다: ${gid}`);
    return r;
  }

  async getGoal(gid: number, today: string = todayIso()) {
    return this.gview(await this.grow(gid), today);
  }

  async updateGoal(gid: number, d: Input, actor = 'web') {
    const cur = await this.grow(gid);
    const name = String('name' in d ? d.name : cur.name).trim();
    const target = moneyDec('target' in d ? d.target : cur.target);
    if (!name || target.int <= 0n) throw new PlanError('이름과 목표 금액을 확인해 주세요');
    const dl = d.deadline ? parseDate(String(d.deadline)) : 'deadline' in d ? null : ((cur.deadline as string | null) ?? null);
    await this.L.tx(async () => {
      await this.L.run(
        'UPDATE goals SET name = ?, target = ?, deadline = ?, note = ? WHERE id = ?',
        name,
        target.toString(),
        dl,
        String('note' in d ? d.note : cur.note).slice(0, 200),
        pyInt(gid),
      );
      await this.L.audit(actor, 'goal_update', { id: pyInt(gid), name, target: target.toString(), deadline: dl });
    });
    return this.getGoal(gid);
  }

  async contribute(gid: number, amount: unknown, actor = 'web') {
    const cur = await this.grow(gid);
    if (cur.source !== 'manual') throw new PlanError('이 목표는 계좌 잔액이나 순자산으로 계산해서 직접 더할 수 없습니다');
    const add = moneyDec(amount);
    const next = Dec.parse(String(cur.saved)).add(add);
    if (next.int < 0n) throw new PlanError('모은 금액이 0보다 작아질 수 없습니다');
    await this.L.tx(async () => {
      await this.L.run('UPDATE goals SET saved = ? WHERE id = ?', next.toString(), pyInt(gid));
      await this.L.audit(actor, 'goal_contribute', { id: pyInt(gid), amount: add.toString(), saved: next.toString() });
    });
    const g = await this.getGoal(gid);
    if (g.done && !cur.done_at) await this.L.run('UPDATE goals SET done_at = ? WHERE id = ?', nowIso(), pyInt(gid));
    return g;
  }

  async deleteGoal(gid: number, actor = 'web'): Promise<boolean> {
    const cur = await this.grow(gid);
    await this.L.tx(async () => {
      await this.L.run('DELETE FROM goals WHERE id = ?', pyInt(gid));
      await this.L.audit(actor, 'goal_delete', { id: pyInt(gid), name: cur.name });
    });
    return true;
  }

  // ---- 대출 ----
  private async lrow(lid: number): Promise<Row> {
    const r = await this.L.get('SELECT * FROM loans WHERE id = ?', pyInt(lid));
    if (!r) throw new PlanError(`대출을 찾을 수 없습니다: ${lid}`);
    return r;
  }

  private lview(r: Row, today: string, extraMonthly: Decimal = ZERO, lump: Decimal = ZERO, full = false) {
    const principal = new Decimal(String(r.principal));
    const rate = new Decimal(String(r.rate));
    const months = Number(r.months);
    const method = r.method as string;
    const base = schedule(principal, rate, months, method, r.start_on as string);
    const paid = base.filter((x) => x.date <= today);
    const nxt = base.find((x) => x.date > today) ?? null;
    const sum = summarize(base);
    const out: Record<string, unknown> & { total_interest: Decimal } = {
      id: r.id as number,
      name: r.name as string,
      principal,
      rate,
      method,
      method_label: METHODS[method] as string,
      start_on: r.start_on as string,
      account_id: (r.account_id as number | null) ?? null,
      note: r.note as string,
      ...sum,
      paid_count: paid.length,
      remaining_count: base.length - paid.length,
      balance: paid.length ? (paid[paid.length - 1] as ScheduleRow).balance : principal,
      interest_paid: dsum(paid.map((x) => x.interest)),
      next: nxt,
      end_date: (base[base.length - 1] as ScheduleRow).date,
      done: paid.length >= base.length,
    };
    if (extraMonthly.gt(0) || lump.gt(0)) {
      const alt = schedule(principal, rate, months, method, r.start_on as string, extraMonthly, lump);
      const s = summarize(alt);
      out.prepay = {
        extra_monthly: extraMonthly,
        lump,
        months: s.months,
        last_date: s.last_date,
        months_saved: base.length - s.months,
        interest: s.total_interest,
        interest_saved: sum.total_interest.minus(s.total_interest),
      };
      if (full) out.schedule = alt;
    } else if (full) out.schedule = base;
    return out as typeof out & {
      balance: Decimal;
      next: ScheduleRow | null;
      done: boolean;
      interest_paid: Decimal;
    };
  }

  async addLoan(
    p: {
      name: string;
      principal: unknown;
      rate: unknown;
      months: unknown;
      method?: string;
      start_on?: string | null;
      account?: unknown;
      note?: string;
    },
    actor = 'web',
  ) {
    const name = (p.name ?? '').trim();
    if (!name || [...name].length > 60) throw new PlanError('대출 이름을 60자 안으로 넣어 주세요');
    const pr = moneyDec(p.principal);
    const r = rateOf(p.rate);
    if (!(r.gte(0) && r.lte(100))) throw new PlanError('연이율은 0~100% 사이로 넣어 주세요');
    const m = pyInt(p.months);
    const day = p.start_on ? parseDate(p.start_on) : todayIso();
    const method = p.method ?? 'annuity';
    schedule(pr.toDecimal(), r, m, method, day); // 값 검사
    const aid = has(p.account) ? await this.L.accountId(p.account as string | number) : null;
    const lid = await this.L.tx(async () => {
      const id = (
        await this.L.run(
          'INSERT INTO loans(name, principal, rate, months, method, start_on, account_id, note, created_at) VALUES (?,?,?,?,?,?,?,?,?)',
          name,
          pr.toString(),
          rateDec(p.rate).toString(),
          m,
          method,
          day,
          aid,
          (p.note ?? '').slice(0, 200),
          nowIso(),
        )
      ).lastId;
      await this.L.audit(actor, 'loan_add', { id, name, principal: pr.toString(), rate: rateDec(p.rate).toString(), months: m, method });
      return id;
    });
    return this.loan(lid);
  }

  async loan(lid: number, extraMonthly: unknown = 0, lump: unknown = 0, today: string = todayIso()) {
    return this.lview(await this.lrow(lid), today, money(extraMonthly), money(lump), true);
  }

  async loans(today: string = todayIso()) {
    const items = (await this.L.all('SELECT * FROM loans ORDER BY id')).map((r) => this.lview(r, today));
    const act = items.filter((i) => !i.done);
    return {
      items,
      balance: dsum(act.map((i) => i.balance)),
      monthly_payment: dsum(act.filter((i) => i.next).map((i) => (i.next as ScheduleRow).payment)),
      interest_remaining: dsum(act.map((i) => i.total_interest.minus(i.interest_paid))),
    };
  }

  /** 저장하지 않고 계산만 한다. */
  simulate(
    p: { principal: unknown; rate: unknown; months: unknown; method?: string; extra_monthly?: unknown; lump?: unknown },
    today: string = todayIso(),
  ) {
    const pr = money(p.principal);
    const r = rateOf(p.rate);
    const method = p.method ?? 'annuity';
    const months = pyInt(p.months);
    const base = schedule(pr, r, months, method, today);
    const sum = summarize(base);
    const out: Record<string, unknown> = { method_label: METHODS[method], ...sum, schedule: base };
    const em = money(p.extra_monthly ?? 0);
    const lp = money(p.lump ?? 0);
    if (em.gt(0) || lp.gt(0)) {
      const alt = schedule(pr, r, months, method, today, em, lp);
      const s = summarize(alt);
      out.prepay = {
        months: s.months,
        months_saved: base.length - s.months,
        interest: s.total_interest,
        interest_saved: sum.total_interest.minus(s.total_interest),
        schedule: alt,
      };
    }
    return out;
  }

  async updateLoan(lid: number, d: Input, actor = 'web') {
    const cur = await this.lrow(lid);
    const name = String('name' in d ? d.name : cur.name).trim();
    const rate = new Decimal(String('rate' in d ? d.rate : cur.rate).replaceAll('%', ''));
    if (!name || !(rate.gte(0) && rate.lte(100))) throw new PlanError('이름과 연이율을 확인해 주세요');
    let aid = (cur.account_id as number | null) ?? null;
    if ('account' in d) aid = has(d.account) ? await this.L.accountId(d.account as string | number) : null;
    const rateText = Dec.parse(String('rate' in d ? d.rate : cur.rate).replaceAll('%', '')).toString();
    await this.L.tx(async () => {
      await this.L.run(
        'UPDATE loans SET name = ?, rate = ?, account_id = ?, note = ? WHERE id = ?',
        name,
        rateText,
        aid,
        String('note' in d ? d.note : cur.note).slice(0, 200),
        pyInt(lid),
      );
      await this.L.audit(actor, 'loan_update', { id: pyInt(lid), name, rate: rateText });
    });
    return this.loan(lid);
  }

  async deleteLoan(lid: number, actor = 'web'): Promise<boolean> {
    const cur = await this.lrow(lid);
    await this.L.tx(async () => {
      await this.L.run('DELETE FROM loans WHERE id = ?', pyInt(lid));
      await this.L.audit(actor, 'loan_delete', { id: pyInt(lid), name: cur.name });
    });
    return true;
  }
}

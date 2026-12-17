/**
 * 구독. 정해 둔 날에 나가는 돈(OTT, AI, 통신, 멤버십 등)을 등록해 두고, 결제일이 지나면 거래로 적는다.
 * Python `subs.py`와 같은 규칙이다.
 *
 * - 결제일(day)이 그 달에 없으면(31일 등) 그 달 마지막 날로 본다.
 * - 결제 계좌를 정한 구독만 자동으로 적는다. 등록한 날 이전 결제일은 적지 않는다(과거를 채우지 않는다).
 * - 같은 계좌·날짜·금액·거래처의 거래가 이미 있으면(카드 CSV로 먼저 들어온 경우) 새로 적지 않는다.
 */
import { addDays, daysInMonth, diffDays, parts, weekday, ymd } from './dates.ts';
import type { Ledger, Row } from './ledger.ts';
import { Dec, Decimal, LedgerError, moneyDec, nowIso, parseDate, todayIso } from './money.ts';
import { dsum, mapSeq, orElse, pyInt, q0 } from './util.ts';

export const CYCLES: Record<string, string> = { days: '며칠마다', weekly: '매주', monthly: '매월', yearly: '매년' };
const WEEKDAYS = '월화수목금토일';
const MIN_DATE = '0001-01-01';

export class SubscriptionError extends LedgerError {}

const billDate = (y: number, m: number, day: number) => ymd(y, m, Math.min(day, daysInMonth(y, m)));

/** after < d <= until 인 결제일들. */
export function billingDates(
  cycle: string,
  day: number,
  month: number | null,
  after: string,
  until: string,
  interval = 1,
  anchor: string | null = null,
): string[] {
  const n = Math.max(1, pyInt(orElse(interval, 1)));
  const out: string[] = [];
  if (cycle === 'days' || cycle === 'weekly') {
    if (!anchor) throw new SubscriptionError('며칠마다·매주 결제는 첫 결제일이 필요합니다');
    const step = n * (cycle === 'weekly' ? 7 : 1);
    const k = Math.max(0, Math.floor(diffDays(after, anchor) / step));
    let d = addDays(anchor, k * step);
    while (d <= until) {
      if (d > after) out.push(d);
      d = addDays(d, step);
    }
    return out;
  }
  const A = anchor ? parts(anchor) : null;
  const af = parts(after);
  let base: number;
  if (cycle === 'monthly') base = A ? A.y * 12 + A.m - 1 : n > 1 ? af.y * 12 + ((month ?? af.m) - 1) : 0;
  else base = A ? A.y : af.y;
  let { y, m } = af;
  const u = parts(until);
  while (y < u.y || (y === u.y && m <= u.m)) {
    const idx = y * 12 + m - 1;
    const ok = cycle === 'monthly' ? (idx - base) % n === 0 : m === month && (y - base) % n === 0;
    if (ok) {
      const d = billDate(y, m, day);
      if (after < d && d <= until) out.push(d);
    }
    if (m === 12) {
      y += 1;
      m = 1;
    } else m += 1;
  }
  return out;
}

export function nextDate(
  cycle: string,
  day: number,
  month: number | null,
  today: string,
  interval = 1,
  anchor: string | null = null,
): string {
  const iv = Math.max(1, pyInt(orElse(interval, 1)));
  const years = cycle === 'yearly' ? 400 * iv : 400;
  const days = billingDates(cycle, day, month, addDays(today, -1), addDays(today, years + 31 * iv), interval, anchor);
  return days[0] as string;
}

export function describe(cycle: string, day: number, month: number | null, interval: number, anchor: string | null): string {
  const n = Math.max(1, pyInt(orElse(interval, 1)));
  if (cycle === 'days') return n > 1 ? `${n}일마다` : '매일';
  if (cycle === 'weekly') {
    const wd = anchor ? (WEEKDAYS[weekday(anchor)] as string) : '?';
    return n > 1 ? `${n}주마다 ${wd}요일` : `매주 ${wd}요일`;
  }
  if (cycle === 'monthly') {
    if (n === 1) return `매월 ${day}일`;
    const start = anchor ? parts(anchor).m : (month ?? 1);
    const months = [...new Set(Array.from({ length: 12 }, (_, k) => ((((start - 1 + k * n) % 12) + 12) % 12) + 1))].sort((a, b) => a - b);
    return 12 % n === 0 ? `${n}개월마다 ${day}일 (${months.join('·')}월)` : `${n}개월마다 ${day}일`;
  }
  return n > 1 ? `${n}년마다 ${month}월 ${day}일` : `매년 ${month}월 ${day}일`;
}

export function monthlyEquiv(amount: Decimal, cycle: string, interval: number): Decimal {
  const n = new Decimal(Math.max(1, pyInt(orElse(interval, 1))));
  const per: Record<string, Decimal> = {
    days: new Decimal('30.4375'),
    weekly: new Decimal(52).div(12),
    monthly: new Decimal(1),
    yearly: new Decimal(1).div(12),
  };
  return q0(amount.times(per[cycle] as Decimal).div(n));
}

interface Clean {
  name: string;
  amount: string;
  cycle: string;
  day: number;
  month: number | null;
  interval: number;
  anchor: string | null;
  category_id: number | null;
  account_id: number | null;
  memo: string;
}

type Input = Record<string, unknown>;

export class Subscriptions {
  readonly L: Ledger;

  constructor(ledger: Ledger) {
    this.L = ledger;
  }

  async init(): Promise<this> {
    const L = this.L;
    await L.schema(`CREATE TABLE IF NOT EXISTS subscriptions (
      id INTEGER PRIMARY KEY, name TEXT NOT NULL, amount TEXT NOT NULL, cycle TEXT NOT NULL DEFAULT 'monthly',
      day INTEGER NOT NULL, month INTEGER, category_id INTEGER, account_id INTEGER, start_on TEXT NOT NULL,
      active INTEGER NOT NULL DEFAULT 1, last_posted TEXT, memo TEXT NOT NULL DEFAULT '', created_at TEXT NOT NULL)`);
    const cols = new Set(await L.columns('subscriptions'));
    if (!cols.has('interval')) await L.schema('ALTER TABLE subscriptions ADD COLUMN "interval" INTEGER NOT NULL DEFAULT 1');
    if (!cols.has('anchor')) await L.schema('ALTER TABLE subscriptions ADD COLUMN anchor TEXT');
    return this;
  }

  private async clean(d: Input, cur: Row = {}): Promise<Clean> {
    const pick = (k: string, dflt: unknown) => (k in d ? d[k] : (cur[k] ?? dflt));
    const name = String(pick('name', '')).trim();
    if (!name || [...name].length > 60) throw new SubscriptionError('구독 이름을 60자 안으로 넣어 주세요');
    const raw = moneyDec(pick('amount', 0));
    const amt = raw.int < 0n ? raw.neg() : raw;
    if (amt.int <= 0n) throw new SubscriptionError('금액은 0보다 커야 합니다');
    const cycle = String(pick('cycle', 'monthly'));
    if (!(cycle in CYCLES)) throw new SubscriptionError('주기는 days(며칠마다), weekly(매주), monthly(매월), yearly(매년) 중 하나입니다');
    const interval = pyInt(orElse(pick('interval', 1), 1));
    const limit = { days: 365, weekly: 52, monthly: 24, yearly: 10 }[cycle] as number;
    if (!(interval >= 1 && interval <= limit)) throw new SubscriptionError(`간격은 1에서 ${limit} 사이입니다`);
    const a0 = pick('anchor', null);
    let anchor: string | null = a0 !== null && a0 !== undefined && a0 !== '' ? parseDate(String(a0)) : null;
    if ((cycle === 'days' || cycle === 'weekly') && !anchor)
      throw new SubscriptionError('며칠마다·매주 결제는 첫 결제일(anchor)을 넣어 주세요');
    let day = pyInt(orElse(pick('day', 0), 0));
    if (cycle === 'days' || cycle === 'weekly')
      day = parts(anchor as string).d; // 쓰지 않지만 NOT NULL이라 채운다
    else if (!(day >= 1 && day <= 31)) throw new SubscriptionError('결제일은 1일에서 31일 사이입니다');
    const m0 = pick('month', null);
    let month: number | null = m0 !== null && m0 !== undefined && m0 !== '' ? pyInt(m0) : null;
    if (cycle === 'yearly' && !(month && month >= 1 && month <= 12)) throw new SubscriptionError('매년 결제는 결제 달(1~12)을 넣어 주세요');
    if (cycle === 'monthly' && interval > 1 && !(anchor || (month && month >= 1 && month <= 12))) {
      throw new SubscriptionError('몇 개월마다 결제는 결제하는 달(month) 하나를 넣어 주세요');
    }
    if ((cycle === 'monthly' || cycle === 'yearly') && interval > 1 && !anchor) {
      anchor = ymd(parts(todayIso()).y, month as number, 1); // 주기의 기준(이 달·이 해부터)
    }
    if (cycle === 'monthly') month = null;
    const cat = 'category' in d ? d.category : cur.category_id;
    const cid = cat !== null && cat !== undefined && cat !== '' ? await this.L.categoryId(cat as string | number) : null;
    const acc = 'account' in d ? d.account : cur.account_id;
    const aid = acc !== null && acc !== undefined && acc !== '' ? await this.L.accountId(acc as string | number) : null;
    return {
      name,
      amount: amt.toString(),
      cycle,
      day,
      month,
      interval,
      anchor,
      category_id: cid,
      account_id: aid,
      memo: String(pick('memo', '')).slice(0, 200),
    };
  }

  async add(d: Input, actor = 'web') {
    const v = await this.clean(d);
    const start = d.start_on ? parseDate(String(d.start_on)) : todayIso();
    const sid = await this.L.tx(async () => {
      const id = (
        await this.L.run(
          'INSERT INTO subscriptions(name, amount, cycle, day, month, interval, anchor, category_id, account_id, start_on, memo, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?)',
          v.name,
          v.amount,
          v.cycle,
          v.day,
          v.month,
          v.interval,
          v.anchor,
          v.category_id,
          v.account_id,
          start,
          v.memo,
          nowIso(),
        )
      ).lastId;
      await this.L.audit(actor, 'subscription_add', { id, ...v });
      return id;
    });
    return this.get(sid);
  }

  private async row(sid: number): Promise<Row> {
    const r = await this.L.get('SELECT * FROM subscriptions WHERE id = ?', pyInt(sid));
    if (!r) throw new SubscriptionError(`구독을 찾을 수 없습니다: ${sid}`);
    return r;
  }

  async update(sid: number, d: Input, actor = 'web') {
    const cur = await this.row(sid);
    const v = await this.clean(d, cur);
    const active = 'active' in d ? (d.active ? 1 : 0) : Number(cur.active);
    await this.L.tx(async () => {
      // 다시 켜면 그동안의 결제일은 적지 않는다
      const last = active && !cur.active ? todayIso() : (cur.last_posted as string | null);
      await this.L.run(
        'UPDATE subscriptions SET name=?, amount=?, cycle=?, day=?, month=?, interval=?, anchor=?, category_id=?, account_id=?, memo=?, active=?, last_posted=? WHERE id=?',
        v.name,
        v.amount,
        v.cycle,
        v.day,
        v.month,
        v.interval,
        v.anchor,
        v.category_id,
        v.account_id,
        v.memo,
        active,
        last,
        pyInt(sid),
      );
      await this.L.audit(actor, 'subscription_update', { id: pyInt(sid), ...v, active });
    });
    return this.get(sid);
  }

  async delete(sid: number, actor = 'web'): Promise<boolean> {
    const cur = await this.row(sid);
    await this.L.tx(async () => {
      await this.L.run('DELETE FROM subscriptions WHERE id = ?', pyInt(sid));
      await this.L.audit(actor, 'subscription_delete', { id: pyInt(sid), name: cur.name });
    });
    return true;
  }

  private async view(r: Row, today: string) {
    const anc = (r.anchor as string | null) || null;
    const iv = Number(r.interval) || 1;
    const nd = nextDate(r.cycle as string, Number(r.day), r.month as number | null, today, iv, anc);
    const amt = new Decimal(String(r.amount));
    const cat = r.category_id ? await this.L.get('SELECT name FROM categories WHERE id = ?', r.category_id) : undefined;
    const acc = r.account_id ? await this.L.get('SELECT name FROM accounts WHERE id = ?', r.account_id) : undefined;
    const active = !!r.active;
    return {
      id: r.id as number,
      name: r.name as string,
      amount: amt,
      cycle: r.cycle as string,
      day: Number(r.day),
      month: r.month as number | null,
      interval: iv,
      anchor: (r.anchor as string | null) ?? null,
      schedule: describe(r.cycle as string, Number(r.day), r.month as number | null, iv, anc),
      monthly: monthlyEquiv(amt, r.cycle as string, iv),
      category: cat ? (cat.name as string) : null,
      category_id: (r.category_id as number | null) ?? null,
      account: acc ? (acc.name as string) : null,
      account_id: (r.account_id as number | null) ?? null,
      active,
      next_date: active ? nd : null,
      d_day: active ? diffDays(nd, today) : null,
      auto_post: !!(active && r.account_id),
      last_posted: (r.last_posted as string | null) ?? null,
      start_on: r.start_on as string,
      memo: r.memo as string,
    };
  }

  async get(sid: number, today: string = todayIso()) {
    return this.view(await this.row(sid), today);
  }

  async list(today: string = todayIso()) {
    const items = await mapSeq(await this.L.all('SELECT * FROM subscriptions'), (r) => this.view(r, today));
    items.sort((a, b) => {
      const k = (i: typeof a) => [i.active ? 0 : 1, i.d_day ?? 999] as const;
      const [a0, a1] = k(a);
      const [b0, b1] = k(b);
      return a0 - b0 || a1 - b1 || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0);
    });
    const act = items.filter((i) => i.active);
    const monthly = dsum(act.map((i) => i.monthly));
    return {
      items,
      active: act.length,
      monthly_total: monthly,
      yearly_total: monthly.times(12),
      due_7d: act.filter((i) => i.d_day !== null && i.d_day <= 7).map((i) => i.name),
      no_account: act.filter((i) => !i.account_id).map((i) => i.name),
    };
  }

  /** 결제일이 지난 구독을 거래로 적는다. */
  async postDue(today: string = todayIso(), actor = 'subscription') {
    const out: { subscription: string; date: string; amount: Decimal; transaction_id: number; existing: boolean }[] = [];
    for (const r of await this.L.all('SELECT * FROM subscriptions WHERE active = 1 AND account_id IS NOT NULL')) {
      const startBefore = addDays(r.start_on as string, -1);
      const lp = (r.last_posted as string | null) || MIN_DATE;
      const after = [lp, startBefore].sort()[1] as string; // 둘 중 늦은 날(문자열 비교)
      const anc = (r.anchor as string | null) || null;
      for (const d of billingDates(
        r.cycle as string,
        Number(r.day),
        r.month as number | null,
        after,
        today,
        Number(r.interval) || 1,
        anc,
      )) {
        const amt = Dec.parse(String(r.amount)).neg().toString();
        const dup = await this.L.get(
          'SELECT id FROM transactions WHERE account_id = ? AND date = ? AND amount = ? AND payee = ?',
          r.account_id,
          d,
          amt,
          r.name,
        );
        const tid = dup
          ? Number(dup.id)
          : await this.L.addTransaction(r.account_id as number, d, amt, {
              payee: r.name as string,
              memo: '구독 자동 기록',
              category: (r.category_id as number | null) ?? null,
              actor,
            });
        await this.L.run('UPDATE subscriptions SET last_posted = ? WHERE id = ?', d, r.id);
        out.push({ subscription: r.name as string, date: d, amount: new Decimal(amt), transaction_id: tid, existing: !!dup });
      }
    }
    return out;
  }

  /** 10분마다 결제일을 확인하는 반복 작업. 멈추는 함수를 돌려준다. */
  async start(everyMs = 600_000, onPosted?: (p: Awaited<ReturnType<Subscriptions['postDue']>>[number]) => void): Promise<() => void> {
    const tick = async () => {
      try {
        for (const p of await this.postDue()) onPosted?.(p);
      } catch (e) {
        console.error('subscription post failed', e);
      }
    };
    await tick();
    const t = setInterval(tick, everyMs);
    t.unref();
    return () => clearInterval(t);
  }
}

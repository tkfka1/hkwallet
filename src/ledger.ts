/**
 * 장부: 계좌, 거래, 평가액, 분류, 예산. SQLite 하나에 저장한다. Python `ledger.py`와 같은 동작이다.
 *
 * 금액 규칙: 거래 금액은 계좌 기준 부호(들어오면 +, 나가면 -). 카드·대출 잔액은 음수(갚을 돈).
 * 계좌 잔액 = 시작 잔액 + 거래 합계. 증권·코인·부동산처럼 시세로 값이 바뀌는 계좌는 가장 최근 평가액이 있으면 그 값.
 * 순자산 = 모든 열린 계좌 잔액의 합.
 */
import { createHash } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';
import {
  Dec,
  Decimal,
  LedgerError,
  money,
  moneyDec,
  monthOf,
  nextMonth,
  nowIso,
  nowIsoMs,
  parseDate,
  pyJsonList,
  todayIso,
} from './money.ts';
import { DEFAULT_CATEGORIES, SCHEMA } from './schema.ts';

export const ACCOUNT_KINDS: Record<string, string> = {
  bank: '은행',
  cash: '현금',
  card: '카드',
  brokerage: '증권',
  crypto: '코인',
  pension: '연금',
  property: '부동산',
  loan: '대출',
  other: '기타',
};
export const VALUED_KINDS = new Set(['brokerage', 'crypto', 'pension', 'property', 'other']);
export const CATEGORY_KINDS = ['expense', 'income', 'transfer'];

export type Row = Record<string, string | number | null>;
type Param = SQLInputValue | undefined;

export interface CsvMapping {
  date: string;
  payee?: string | null;
  amount?: string | null;
  outflow?: string | null;
  inflow?: string | null;
  memo?: string | null;
  dateFormat?: string | null;
  /** 카드 명세서처럼 사용액이 양수로 적혀 있으면 true. */
  negate?: boolean;
  skipRows?: number;
  encoding?: string | null;
}

export interface Account {
  id: number;
  name: string;
  kind: string;
  closed_on: string | null;
  opened_on: string | null;
  kind_label: string;
  balance: Decimal;
  last_activity: string | null;
  [k: string]: unknown;
}

const SECRET_KEYS = /secret|token|password|api_key|authorization|code_verifier|^code$|^url$|webhook_url/i;

/** 기록에 비밀값이 남지 않게 지운다. */
export function redact(x: unknown): unknown {
  if (Array.isArray(x)) return x.map(redact);
  if (x && typeof x === 'object' && !(x instanceof Decimal)) {
    return Object.fromEntries(Object.entries(x).map(([k, v]) => [k, SECRET_KEYS.test(k) ? '[숨김]' : redact(v)]));
  }
  if (typeof x === 'string' && x.length > 500) return `${x.slice(0, 500)}…`;
  return x;
}

/** JSON.stringify에 Decimal·bigint를 넣을 수 있게 한다(Python `default=str`). */
function jsonText(x: unknown): string {
  return JSON.stringify(x, (_k, v) => (typeof v === 'bigint' ? v.toString() : v));
}

function isUnique(e: unknown): boolean {
  return e instanceof Error && /UNIQUE|constraint/i.test(e.message);
}

/** Python `str.splitlines()`: 줄 끝 문자가 여럿이다. */
function splitLines(text: string): string[] {
  // biome-ignore lint/suspicious/noControlCharactersInRegex: Python splitlines()가 나누는 제어 문자를 그대로 따른다
  const lines = text.split(/\r\n|[\n\r\v\f\x1c\x1d\x1e\x85\u2028\u2029]/);
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** 따옴표를 지키는 CSV 한 줄 묶음 파서(Python csv.reader와 같이 따옴표 안의 줄바꿈은 이어 붙인다). */
function parseCsv(lines: string[]): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let field = '';
  let quoted = false;
  let started = false;
  const endField = () => {
    row.push(field);
    field = '';
    started = false;
  };
  for (const line of lines) {
    if (line === '' && !quoted) {
      rows.push([]);
      continue;
    }
    for (let i = 0; i < line.length; i++) {
      const c = line[i] as string;
      if (quoted) {
        if (c === '"') {
          if (line[i + 1] === '"') {
            field += '"';
            i++;
          } else quoted = false;
        } else field += c;
      } else if (c === '"' && field === '' && !started) {
        quoted = true;
        started = true;
      } else if (c === ',') endField();
      else {
        field += c;
        started = true;
      }
    }
    if (quoted) field += '\n';
    else {
      endField();
      rows.push(row);
      row = [];
    }
  }
  if (quoted) {
    field = field.slice(0, -1);
    endField();
    rows.push(row);
  }
  return rows;
}

/** 한국 은행 CSV는 CP949인 경우가 많다. 지정이 없으면 UTF-8(BOM 포함) → CP949 순으로 시도한다. */
export function decodeCsv(data: Uint8Array, encoding?: string | null): string {
  for (const enc of encoding ? [encoding] : ['utf-8', 'euc-kr']) {
    try {
      const text = new TextDecoder(enc, { fatal: true }).decode(data);
      return text.charCodeAt(0) === 0xfeff ? text.slice(1) : text;
    } catch {
      /* 다음 인코딩 */
    }
  }
  throw new LedgerError('CSV 인코딩을 알 수 없습니다. encoding을 지정해 주세요 (예: cp949)');
}

export class Ledger {
  readonly path: string;
  readonly db: DatabaseSync;

  constructor(path: string) {
    this.path = path;
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec('PRAGMA foreign_keys = ON');
    this.db.exec('PRAGMA journal_mode = WAL');
    this.db.exec('PRAGMA busy_timeout = 30000');
    this.db.exec(SCHEMA);
    if (!this.get('SELECT 1 AS x FROM categories LIMIT 1')) {
      const ins = this.db.prepare('INSERT INTO categories(name, kind) VALUES (?, ?)');
      for (const [name, kind] of DEFAULT_CATEGORIES) ins.run(name, kind);
    }
  }

  close(): void {
    this.db.close();
  }

  // ---- 쿼리 도우미 ----
  all(sql: string, ...params: Param[]): Row[] {
    return this.db.prepare(sql).all(...(params.map((p) => p ?? null) as SQLInputValue[])) as Row[];
  }

  get(sql: string, ...params: Param[]): Row | undefined {
    return this.db.prepare(sql).get(...(params.map((p) => p ?? null) as SQLInputValue[])) as Row | undefined;
  }

  run(sql: string, ...params: Param[]): { changes: number; lastId: number } {
    const r = this.db.prepare(sql).run(...(params.map((p) => p ?? null) as SQLInputValue[]));
    return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
  }

  tx<T>(fn: () => T): T {
    this.db.exec('BEGIN IMMEDIATE');
    try {
      const r = fn();
      this.db.exec('COMMIT');
      return r;
    } catch (e) {
      this.db.exec('ROLLBACK');
      throw e;
    }
  }

  // ---- 활동 기록 (모든 경로, 조회 포함, 지우거나 고칠 수 없다) ----
  logActivity(channel: string, actor: string, action: string, target = '', status = 'ok', detail: unknown = {}, ip?: string | null): void {
    let text = jsonText(redact(detail ?? {}));
    if (text.length > 8000) text = `${text.slice(0, 8000)}…`;
    this.run(
      'INSERT INTO activity(ts, channel, actor, action, target, status, detail, ip) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      nowIsoMs(),
      channel,
      actor.slice(0, 200),
      action.slice(0, 80),
      String(target).slice(0, 200),
      status.slice(0, 20),
      text,
      ip ? ip.slice(0, 64) : null,
    );
  }

  activity(opts: { limit?: number; offset?: number; channel?: string; status?: string; q?: string; start?: string; end?: string } = {}) {
    const where: string[] = [];
    const args: Param[] = [];
    if (opts.channel) {
      where.push('channel = ?');
      args.push(opts.channel);
    }
    if (opts.status) {
      where.push('status = ?');
      args.push(opts.status);
    }
    if (opts.q) {
      where.push('(actor LIKE ? OR action LIKE ? OR target LIKE ? OR detail LIKE ?)');
      args.push(...Array(4).fill(`%${opts.q}%`));
    }
    if (opts.start) {
      where.push('ts >= ?');
      args.push(parseDate(opts.start));
    }
    if (opts.end) {
      where.push("ts < date(?, '+1 day')");
      args.push(parseDate(opts.end));
    }
    const w = where.length ? ` WHERE ${where.join(' AND ')}` : '';
    const limit = Math.min(Math.max(opts.limit ?? 100, 1), 500);
    const rows = this.all(
      `SELECT * FROM activity${w} ORDER BY id DESC LIMIT ? OFFSET ?`,
      ...args,
      limit + 1,
      Math.max(opts.offset ?? 0, 0),
    );
    const items: Record<string, unknown>[] = rows.slice(0, limit).map((r) => {
      try {
        return { ...r, detail: JSON.parse(String(r.detail)) as unknown };
      } catch {
        return r;
      }
    });
    const counts = Object.fromEntries(
      this.all(`SELECT channel, COUNT(*) AS n FROM activity${w} GROUP BY channel`, ...args).map((r) => [r.channel, r.n]),
    );
    return { items, more: rows.length > limit, counts };
  }

  audit(actor: string, action: string, detail: unknown): void {
    this.run('INSERT INTO audit(ts, actor, action, detail) VALUES (?, ?, ?, ?)', nowIso(), actor, action, jsonText(detail));
  }

  auditLog(limit = 50): Row[] {
    return this.all('SELECT * FROM audit ORDER BY id DESC LIMIT ?', limit);
  }

  // ---- 계좌 ----
  addAccount(
    name: string,
    kind: string,
    opts: {
      institution?: string;
      openingBalance?: unknown;
      openedOn?: string | null;
      currency?: string;
      note?: string;
      actor?: string;
    } = {},
  ): number {
    if (!(kind in ACCOUNT_KINDS)) throw new LedgerError(`계좌 종류는 ${Object.keys(ACCOUNT_KINDS).join(', ')} 중 하나입니다`);
    const nm = name.trim();
    if (!nm) throw new LedgerError('계좌 이름이 비어 있습니다');
    const bal = moneyDec(opts.openingBalance ?? 0);
    return this.tx(() => {
      let id: number;
      try {
        id = this.run(
          'INSERT INTO accounts(name, kind, institution, currency, opening_balance, opened_on, note, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          nm,
          kind,
          opts.institution ?? '',
          (opts.currency ?? 'KRW').toUpperCase(),
          bal.toString(),
          opts.openedOn ? parseDate(opts.openedOn) : null,
          opts.note ?? '',
          nowIso(),
        ).lastId;
      } catch (e) {
        if (isUnique(e)) throw new LedgerError(`같은 이름의 계좌가 있습니다: ${nm}`);
        throw e;
      }
      this.audit(opts.actor ?? 'cli', 'add_account', { id, name: nm, kind });
      return id;
    });
  }

  accountId(ref: string | number): number {
    const row =
      typeof ref === 'number' || /^\d+$/.test(String(ref))
        ? this.get('SELECT id FROM accounts WHERE id = ?', Number(ref))
        : this.get('SELECT id FROM accounts WHERE name = ?', String(ref).trim());
    if (!row) throw new LedgerError(`계좌를 찾을 수 없습니다: ${ref}`);
    return Number(row.id);
  }

  closeAccount(ref: string | number, on?: string | null, actor = 'cli'): void {
    const id = this.accountId(ref);
    this.tx(() => {
      this.run('UPDATE accounts SET closed_on = ? WHERE id = ?', on ? parseDate(on) : todayIso(), id);
      this.audit(actor, 'close_account', { id });
    });
  }

  updateAccount(ref: string | number, p: { name?: string | null; institution?: string | null; note?: string | null }, actor = 'cli'): void {
    const id = this.accountId(ref);
    const cur = this.get('SELECT name, institution, note FROM accounts WHERE id = ?', id) as Row;
    const name = String(p.name ?? cur.name).trim();
    if (!name) throw new LedgerError('계좌 이름이 비어 있습니다');
    this.tx(() => {
      try {
        this.run(
          'UPDATE accounts SET name = ?, institution = ?, note = ? WHERE id = ?',
          name,
          p.institution ?? cur.institution,
          p.note ?? cur.note,
          id,
        );
      } catch (e) {
        if (isUnique(e)) throw new LedgerError(`같은 이름의 계좌가 있습니다: ${name}`);
        throw e;
      }
      this.audit(actor, 'update_account', { id, name });
    });
  }

  balance(accountId: number, asOf?: string | null): Decimal {
    const a = this.get('SELECT * FROM accounts WHERE id = ?', accountId) as Row;
    const day = asOf ?? '9999-12-31';
    if (VALUED_KINDS.has(String(a.kind))) {
      const v = this.get('SELECT value FROM valuations WHERE account_id = ? AND date <= ? ORDER BY date DESC LIMIT 1', accountId, day);
      if (v) return new Decimal(String(v.value));
    }
    let total = new Decimal(String(a.opening_balance));
    for (const t of this.all('SELECT amount FROM transactions WHERE account_id = ? AND date <= ?', accountId, day))
      total = total.plus(String(t.amount));
    return total;
  }

  accounts(includeClosed = false, asOf?: string | null): Account[] {
    const q = `SELECT * FROM accounts${includeClosed ? '' : ' WHERE closed_on IS NULL'} ORDER BY kind, name`;
    return this.all(q).map((a) => ({
      ...(a as unknown as Account),
      kind_label: ACCOUNT_KINDS[String(a.kind)] as string,
      balance: this.balance(Number(a.id), asOf),
      last_activity: (this.get('SELECT MAX(date) AS d FROM transactions WHERE account_id = ?', Number(a.id))?.d ?? null) as string | null,
    }));
  }

  setValuation(ref: string | number, value: unknown, opts: { on?: string | null; note?: string; actor?: string } = {}): void {
    const id = this.accountId(ref);
    const day = opts.on ? parseDate(opts.on) : todayIso();
    this.tx(() => {
      this.run(
        'INSERT INTO valuations(account_id, date, value, note) VALUES (?, ?, ?, ?) ON CONFLICT(account_id, date) DO UPDATE SET value = excluded.value, note = excluded.note',
        id,
        day,
        moneyDec(value).toString(),
        opts.note ?? '',
      );
      this.audit(opts.actor ?? 'cli', 'set_valuation', { account_id: id, date: day, value: String(value) });
    });
  }

  // ---- 분류 ----
  categoryId(ref: string | number | null | undefined): number | null {
    if (ref === null || ref === undefined || ref === '') return null;
    const row =
      typeof ref === 'number' || /^\d+$/.test(String(ref))
        ? this.get('SELECT id FROM categories WHERE id = ?', Number(ref))
        : this.get('SELECT id FROM categories WHERE name = ?', String(ref).trim());
    if (!row) throw new LedgerError(`분류를 찾을 수 없습니다: ${ref}`);
    return Number(row.id);
  }

  categories(): Row[] {
    return this.all('SELECT * FROM categories ORDER BY kind, name');
  }

  addCategory(name: string, kind: string, actor = 'cli'): number {
    if (!CATEGORY_KINDS.includes(kind)) throw new LedgerError(`분류 종류는 ${[...CATEGORY_KINDS].sort().join(', ')} 중 하나입니다`);
    return this.tx(() => {
      let id: number;
      try {
        id = this.run('INSERT INTO categories(name, kind) VALUES (?, ?)', name.trim(), kind).lastId;
      } catch (e) {
        if (isUnique(e)) throw new LedgerError(`같은 이름의 분류가 있습니다: ${name}`);
        throw e;
      }
      this.audit(actor, 'add_category', { name, kind });
      return id;
    });
  }

  addRule(pattern: string, category: string | number, priority = 100, actor = 'cli'): number {
    if (!pattern.trim()) throw new LedgerError('규칙 패턴이 비어 있습니다');
    const cid = this.categoryId(category);
    return this.tx(() => {
      const id = this.run('INSERT INTO rules(pattern, category_id, priority) VALUES (?, ?, ?)', pattern.trim(), cid, priority).lastId;
      this.audit(actor, 'add_rule', { pattern, category_id: cid });
      return id;
    });
  }

  rules(): Row[] {
    return this.all(
      'SELECT r.id, r.pattern, r.priority, c.name AS category FROM rules r JOIN categories c ON c.id = r.category_id ORDER BY r.priority, r.id',
    );
  }

  deleteRule(ruleId: number, actor = 'cli'): boolean {
    return this.tx(() => {
      const n = this.run('DELETE FROM rules WHERE id = ?', Number(ruleId)).changes;
      this.audit(actor, 'delete_rule', { id: Number(ruleId) });
      return n > 0;
    });
  }

  private matchRule(payee: string, memo = ''): number | null {
    const text = `${payee} ${memo}`.toLowerCase();
    for (const r of this.all('SELECT pattern, category_id FROM rules ORDER BY priority, id')) {
      if (text.includes(String(r.pattern).toLowerCase())) return Number(r.category_id);
    }
    return null;
  }

  /** 분류가 없는 거래에 규칙을 적용한다. 바꾼 개수를 돌려준다. */
  applyRules(actor = 'cli'): number {
    return this.tx(() => {
      let n = 0;
      for (const t of this.all('SELECT id, payee, memo FROM transactions WHERE category_id IS NULL AND transfer_id IS NULL')) {
        const cid = this.matchRule(String(t.payee), String(t.memo));
        if (cid !== null) {
          this.run('UPDATE transactions SET category_id = ? WHERE id = ?', cid, Number(t.id));
          n++;
        }
      }
      if (n) this.audit(actor, 'apply_rules', { updated: n });
      return n;
    });
  }

  // ---- 거래 ----
  addTransaction(
    account: string | number,
    on: string,
    amount: unknown,
    opts: { payee?: string; memo?: string; category?: string | number | null; actor?: string } = {},
  ): number {
    const actor = opts.actor ?? 'cli';
    const aid = this.accountId(account);
    const payee = opts.payee ?? '';
    const memo = opts.memo ?? '';
    const cid =
      opts.category !== null && opts.category !== undefined && opts.category !== ''
        ? this.categoryId(opts.category)
        : this.matchRule(payee, memo);
    return this.tx(() => {
      const id = this.run(
        'INSERT INTO transactions(account_id, date, amount, payee, memo, category_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        aid,
        parseDate(on),
        moneyDec(amount).toString(),
        payee.trim(),
        memo.trim(),
        cid,
        actor,
        nowIso(),
      ).lastId;
      this.audit(actor, 'add_transaction', { id, account_id: aid, amount: String(amount) });
      return id;
    });
  }

  /** 두 계좌 사이 이동. 순자산과 수입·지출에 잡히지 않는다. */
  addTransfer(
    from: string | number,
    to: string | number,
    on: string,
    amount: unknown,
    opts: { memo?: string; category?: string; actor?: string } = {},
  ): string {
    const actor = opts.actor ?? 'cli';
    const a = this.accountId(from);
    const b = this.accountId(to);
    if (a === b) throw new LedgerError('같은 계좌로는 이체할 수 없습니다');
    const amt = money(amount);
    if (amt.lte(0)) throw new LedgerError('이체 금액은 0보다 커야 합니다');
    const cid = this.categoryId(opts.category ?? '이체');
    const tid = createHash('sha1').update(`${a}:${b}:${on}:${amt.toFixed()}:${nowIso()}`).digest('hex').slice(0, 16);
    const day = parseDate(on);
    this.tx(() => {
      for (const [acc, sign] of [
        [a, -1],
        [b, 1],
      ] as const) {
        this.run(
          'INSERT INTO transactions(account_id, date, amount, payee, memo, category_id, transfer_id, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          acc,
          day,
          amt.times(sign).toFixed(),
          '이체',
          opts.memo ?? '',
          cid,
          tid,
          actor,
          nowIso(),
        );
      }
      this.audit(actor, 'add_transfer', { from: a, to: b, amount: amt.toFixed(), transfer_id: tid });
    });
    return tid;
  }

  setCategory(txId: number, category: string | number | null, actor = 'cli'): void {
    const cid = this.categoryId(category);
    this.tx(() => {
      if (this.run('UPDATE transactions SET category_id = ? WHERE id = ?', cid, txId).changes === 0)
        throw new LedgerError(`거래를 찾을 수 없습니다: ${txId}`);
      this.audit(actor, 'set_category', { id: txId, category_id: cid });
    });
  }

  /** 거래의 날짜, 금액, 거래처, 메모를 고친다. 이체는 짝이 어긋나므로 지우고 다시 기록한다. */
  updateTransaction(
    txId: number,
    p: { date?: string | null; amount?: unknown; payee?: string | null; memo?: string | null },
    actor = 'cli',
  ): void {
    const row = this.get('SELECT * FROM transactions WHERE id = ?', Number(txId));
    if (!row) throw new LedgerError(`거래를 찾을 수 없습니다: ${txId}`);
    if (row.transfer_id) throw new LedgerError('이체는 고칠 수 없습니다. 지우고 add_transfer로 다시 기록해 주세요');
    const after = {
      date: p.date ? parseDate(p.date) : row.date,
      amount: p.amount !== undefined && p.amount !== null && p.amount !== '' ? moneyDec(p.amount).toString() : row.amount,
      payee: p.payee !== undefined && p.payee !== null ? p.payee.trim() : row.payee,
      memo: p.memo !== undefined && p.memo !== null ? p.memo.trim() : row.memo,
    };
    this.tx(() => {
      this.run(
        'UPDATE transactions SET date = ?, amount = ?, payee = ?, memo = ? WHERE id = ?',
        after.date,
        after.amount,
        after.payee,
        after.memo,
        Number(txId),
      );
      this.audit(actor, 'update_transaction', {
        id: Number(txId),
        before: { date: row.date, amount: row.amount, payee: row.payee, memo: row.memo },
        after,
      });
    });
  }

  /** 거래를 지운다. 이체면 짝도 같이 지운다. 지운 행 수를 돌려준다. */
  deleteTransaction(txId: number, actor = 'cli'): number {
    return this.tx(() => {
      const row = this.get('SELECT * FROM transactions WHERE id = ?', txId);
      if (!row) throw new LedgerError(`거래를 찾을 수 없습니다: ${txId}`);
      const n = row.transfer_id
        ? this.run('DELETE FROM transactions WHERE transfer_id = ?', row.transfer_id).changes
        : this.run('DELETE FROM transactions WHERE id = ?', txId).changes;
      this.audit(actor, 'delete_transaction', row);
      return n;
    });
  }

  transactions(
    f: {
      account?: string | number | null;
      start?: string;
      end?: string;
      category?: string | number | null;
      search?: string;
      uncategorized?: boolean;
      limit?: number;
      offset?: number;
    } = {},
  ): (Record<string, unknown> & { amount: Decimal })[] {
    const where: string[] = [];
    const args: Param[] = [];
    if (f.account !== undefined && f.account !== null && f.account !== '') {
      where.push('t.account_id = ?');
      args.push(this.accountId(f.account));
    }
    if (f.start) {
      where.push('t.date >= ?');
      args.push(parseDate(f.start));
    }
    if (f.end) {
      where.push('t.date <= ?');
      args.push(parseDate(f.end));
    }
    if (f.category !== undefined && f.category !== null && f.category !== '') {
      where.push('t.category_id = ?');
      args.push(this.categoryId(f.category));
    }
    if (f.uncategorized) where.push('t.category_id IS NULL AND t.transfer_id IS NULL');
    if (f.search) {
      where.push('(t.payee LIKE ? OR t.memo LIKE ?)');
      args.push(`%${f.search}%`, `%${f.search}%`);
    }
    const q =
      'SELECT t.*, a.name AS account, c.name AS category, c.kind AS category_kind FROM transactions t JOIN accounts a ON a.id = t.account_id LEFT JOIN categories c ON c.id = t.category_id' +
      `${where.length ? ` WHERE ${where.join(' AND ')}` : ''} ORDER BY t.date DESC, t.id DESC LIMIT ? OFFSET ?`;
    return this.all(q, ...args, Math.min(Math.max(f.limit ?? 100, 1), 1000), Math.max(f.offset ?? 0, 0)).map((r) => {
      const { import_hash: _drop, ...rest } = r;
      return { ...rest, amount: new Decimal(String(r.amount)) };
    });
  }

  // ---- CSV 가져오기 ----
  /** 은행·카드 CSV를 넣는다. 같은 파일을 두 번 넣어도 중복되지 않는다(계좌, 날짜, 금액, 거래처, 그 파일 안의 몇 번째인지). */
  importCsv(account: string | number, data: Uint8Array | string, mapping: CsvMapping, actor = 'cli', dryRun = false) {
    if (!mapping.amount && !(mapping.outflow || mapping.inflow))
      throw new LedgerError('금액 열(amount) 또는 출금/입금 열(outflow/inflow)을 지정해 주세요');
    const aid = this.accountId(account);
    const text = typeof data === 'string' ? data : decodeCsv(data, mapping.encoding);
    const lines = splitLines(text).slice(mapping.skipRows ?? 0);
    const table = parseCsv(lines);
    const cols = (table[0] ?? []).map((c) => c.trim());
    for (const need of [mapping.date, mapping.amount, mapping.outflow, mapping.inflow, mapping.payee, mapping.memo]) {
      if (need && !cols.includes(need)) throw new LedgerError(`CSV에 '${need}' 열이 없습니다. 있는 열: ${cols.join(', ')}`);
    }
    const parsed: { day: string; amt: Dec; payee: string; memo: string; hash: string }[] = [];
    const errors: string[] = [];
    const seen = new Map<string, number>();
    table
      .slice(1)
      .filter((r) => r.length > 0)
      .forEach((cells, idx) => {
        const rowNo = (mapping.skipRows ?? 0) + 2 + idx;
        const row: Record<string, string | undefined> = {};
        cols.forEach((c, i) => {
          row[c] = cells[i];
        });
        if (!cells.some((v) => v.trim())) return;
        let day: string;
        let amt: Dec;
        try {
          day = parseDate(row[mapping.date] ?? 'None', mapping.dateFormat);
          if (mapping.amount) amt = moneyDec(row[mapping.amount] ?? 'None');
          else {
            const out = (row[mapping.outflow ?? ''] ?? '').trim();
            const inn = (row[mapping.inflow ?? ''] ?? '').trim();
            amt = (inn !== '' && inn !== '0' ? moneyDec(inn) : Dec.zero()).sub(out !== '' && out !== '0' ? moneyDec(out) : Dec.zero());
          }
          if (mapping.negate) amt = amt.neg();
        } catch (e) {
          if (e instanceof LedgerError) {
            errors.push(`${rowNo}행: ${e.message}`);
            return;
          }
          throw e;
        }
        const payee = (row[mapping.payee ?? ''] ?? '').trim();
        const memo = (row[mapping.memo ?? ''] ?? '').trim();
        const key = pyJsonList([aid, day, amt.toString(), payee]);
        const n = (seen.get(key) ?? 0) + 1;
        seen.set(key, n);
        // Python: sha256(json.dumps([*key, n], ensure_ascii=False)). 같은 글자여야 이미 가져온 거래를 알아본다.
        const hash = createHash('sha256')
          .update(pyJsonList([aid, day, amt.toString(), payee, n]))
          .digest('hex');
        parsed.push({ day, amt, payee, memo, hash });
      });
    const existing = new Set<string>();
    if (parsed.length) {
      for (let i = 0; i < parsed.length; i += 500) {
        const chunk = parsed.slice(i, i + 500);
        for (const r of this.all(
          `SELECT import_hash FROM transactions WHERE import_hash IN (${chunk.map(() => '?').join(',')})`,
          ...chunk.map((p) => p.hash),
        )) {
          existing.add(String(r.import_hash));
        }
      }
    }
    const fresh = parsed.filter((p) => !existing.has(p.hash));
    const result = {
      rows: parsed.length,
      new: fresh.length,
      duplicates: parsed.length - fresh.length,
      errors: errors.slice(0, 20),
      error_count: errors.length,
      categorized: 0,
    };
    if (dryRun || !fresh.length) return result;
    this.tx(() => {
      for (const p of fresh) {
        const cid = this.matchRule(p.payee, p.memo);
        if (cid !== null) result.categorized++;
        this.run(
          'INSERT INTO transactions(account_id, date, amount, payee, memo, category_id, import_hash, source, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          aid,
          p.day,
          p.amt.toString(),
          p.payee,
          p.memo,
          cid,
          p.hash,
          `csv:${actor}`,
          nowIso(),
        );
      }
      const { errors: _e, ...rest } = result;
      this.audit(actor, 'import_csv', { account_id: aid, ...rest });
    });
    return result;
  }

  // ---- 예산 ----
  setBudget(month: string, category: string | number, amount: unknown, actor = 'cli'): void {
    const cid = this.categoryId(category);
    this.tx(() => {
      this.run(
        'INSERT INTO budgets(month, category_id, amount) VALUES (?, ?, ?) ON CONFLICT(month, category_id) DO UPDATE SET amount = excluded.amount',
        monthOf(month),
        cid,
        moneyDec(amount).toString(),
      );
      this.audit(actor, 'set_budget', { month, category_id: cid, amount: String(amount) });
    });
  }

  // ---- 보고서 ----
  netWorth(asOf?: string | null) {
    const day = asOf ? parseDate(asOf) : null;
    const accts = this.accounts(true, day).filter(
      (a) => (!a.closed_on || (day && a.closed_on > day)) && !(day && a.opened_on && a.opened_on > day),
    );
    let assets = new Decimal(0);
    let debts = new Decimal(0);
    const byKind: Record<string, Decimal> = {};
    for (const a of accts) {
      if (a.balance.gt(0)) assets = assets.plus(a.balance);
      if (a.balance.lt(0)) debts = debts.plus(a.balance);
      byKind[a.kind] = (byKind[a.kind] ?? new Decimal(0)).plus(a.balance);
    }
    return {
      as_of: day ?? todayIso(),
      net_worth: assets.plus(debts),
      assets,
      liabilities: debts,
      by_kind: byKind,
      accounts: accts.map((a) => ({ id: a.id, name: a.name, kind: a.kind, balance: a.balance })),
    };
  }

  netWorthHistory(months = 12, today: string = todayIso()) {
    let y = Number(today.slice(0, 4));
    let m = Number(today.slice(5, 7));
    const points: string[] = [];
    for (let i = 0; i < months; i++) {
      points.push(`${y}-${String(m).padStart(2, '0')}`);
      if (m === 1) {
        y -= 1;
        m = 12;
      } else m -= 1;
    }
    return points.reverse().map((mo) => {
      const first = `${nextMonth(mo)}-01`;
      const last = new Date(Date.parse(`${first}T00:00:00Z`) - 86_400_000).toISOString().slice(0, 10);
      const day = last < today ? last : today;
      const nw = this.netWorth(day);
      return { month: mo, as_of: day, net_worth: nw.net_worth, assets: nw.assets, liabilities: nw.liabilities };
    });
  }

  /** 한 달 수입과 지출. 이체는 뺀다. 분류가 없는 거래는 '미분류'로 따로 센다. */
  cashflow(month?: string | null) {
    const mo = monthOf(month);
    const start = `${mo}-01`;
    const end = `${nextMonth(mo)}-01`;
    const rows = this.all(
      "SELECT t.amount, c.name, c.kind FROM transactions t LEFT JOIN categories c ON c.id = t.category_id WHERE t.date >= ? AND t.date < ? AND t.transfer_id IS NULL AND (c.kind IS NULL OR c.kind != 'transfer')",
      start,
      end,
    );
    let income = new Decimal(0);
    let expense = new Decimal(0);
    const byCat = new Map<string, Decimal>();
    for (const r of rows) {
      const amt = new Decimal(String(r.amount));
      const key = (r.name as string | null) || (amt.gt(0) ? '미분류 수입' : '미분류 지출');
      byCat.set(key, (byCat.get(key) ?? new Decimal(0)).plus(amt));
      if (amt.gt(0)) income = income.plus(amt);
      else expense = expense.plus(amt);
    }
    const budgets = new Map(
      this.all('SELECT c.name, b.amount FROM budgets b JOIN categories c ON c.id = b.category_id WHERE b.month = ?', mo).map((r) => [
        String(r.name),
        new Decimal(String(r.amount)),
      ]),
    );
    // Python은 집합 순서라 금액이 같으면 실행마다 순서가 달랐다. 금액 다음 이름으로 고정한다.
    const names = [...new Set([...byCat.keys(), ...budgets.keys()])].sort((a, b) => {
      const d = (byCat.get(a) ?? new Decimal(0)).cmp(byCat.get(b) ?? new Decimal(0));
      return d || (a < b ? -1 : a > b ? 1 : 0);
    });
    const categories = names.map((name) => {
      const spent = byCat.get(name) ?? new Decimal(0);
      const b = budgets.get(name) ?? null;
      return { category: name, amount: spent, budget: b, remaining: b === null ? null : spent.minus(b) };
    });
    return { month: mo, income, expense, net: income.plus(expense), categories, transactions: rows.length };
  }
}

/** CSV 미리보기: 첫 줄(열 이름)과 다음 n줄. Python `csv_preview`. */
export function csvPreview(data: Uint8Array, encoding: string | null | undefined, skipRows = 0, n = 5) {
  const rows = parseCsv(splitLines(decodeCsv(data, encoding)).slice(skipRows));
  return { columns: rows[0] ?? [], rows: rows.slice(1, n + 1) };
}

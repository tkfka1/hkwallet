/** 장부 스키마(SQLite). PostgreSQL은 pgSchema()가 같은 표를 만든다. */
import { ddlToPostgres } from './db.ts';

export const SCHEMA = `
CREATE TABLE IF NOT EXISTS accounts (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  institution TEXT NOT NULL DEFAULT '',
  currency TEXT NOT NULL DEFAULT 'KRW',
  opening_balance TEXT NOT NULL DEFAULT '0',
  opened_on TEXT,
  closed_on TEXT,
  note TEXT NOT NULL DEFAULT '',
  created_at TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS categories (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  kind TEXT NOT NULL,
  parent_id INTEGER REFERENCES categories(id)
);
CREATE TABLE IF NOT EXISTS transactions (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  date TEXT NOT NULL,
  amount TEXT NOT NULL,
  payee TEXT NOT NULL DEFAULT '',
  memo TEXT NOT NULL DEFAULT '',
  category_id INTEGER REFERENCES categories(id),
  transfer_id TEXT,
  import_hash TEXT UNIQUE,
  source TEXT NOT NULL DEFAULT 'manual',
  created_at TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS tx_account_date ON transactions(account_id, date);
CREATE INDEX IF NOT EXISTS tx_date ON transactions(date);
CREATE TABLE IF NOT EXISTS valuations (
  id INTEGER PRIMARY KEY,
  account_id INTEGER NOT NULL REFERENCES accounts(id),
  date TEXT NOT NULL,
  value TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  UNIQUE(account_id, date)
);
CREATE TABLE IF NOT EXISTS rules (
  id INTEGER PRIMARY KEY,
  pattern TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  priority INTEGER NOT NULL DEFAULT 100
);
CREATE TABLE IF NOT EXISTS budgets (
  month TEXT NOT NULL,
  category_id INTEGER NOT NULL REFERENCES categories(id),
  amount TEXT NOT NULL,
  PRIMARY KEY (month, category_id)
);
CREATE TABLE IF NOT EXISTS audit (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  detail TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS activity (
  id INTEGER PRIMARY KEY,
  ts TEXT NOT NULL,
  channel TEXT NOT NULL,
  actor TEXT NOT NULL,
  action TEXT NOT NULL,
  target TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL,
  detail TEXT NOT NULL DEFAULT '{}',
  ip TEXT
);
CREATE INDEX IF NOT EXISTS activity_ts ON activity(ts);
CREATE INDEX IF NOT EXISTS activity_channel ON activity(channel, ts);
CREATE TRIGGER IF NOT EXISTS activity_no_update BEFORE UPDATE ON activity
  BEGIN SELECT RAISE(ABORT, 'activity log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS activity_no_delete BEFORE DELETE ON activity
  BEGIN SELECT RAISE(ABORT, 'activity log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_update BEFORE UPDATE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
CREATE TRIGGER IF NOT EXISTS audit_no_delete BEFORE DELETE ON audit
  BEGIN SELECT RAISE(ABORT, 'audit log is append-only'); END;
`;

export const DEFAULT_CATEGORIES: [string, string][] = [
  ['식비', 'expense'],
  ['카페·간식', 'expense'],
  ['생활용품', 'expense'],
  ['교통', 'expense'],
  ['주거·관리비', 'expense'],
  ['통신', 'expense'],
  ['구독', 'expense'],
  ['의료', 'expense'],
  ['쇼핑', 'expense'],
  ['여가', 'expense'],
  ['교육', 'expense'],
  ['경조사·선물', 'expense'],
  ['보험', 'expense'],
  ['세금·공과금', 'expense'],
  ['이자·수수료', 'expense'],
  ['기타 지출', 'expense'],
  ['급여', 'income'],
  ['부수입', 'income'],
  ['이자·배당', 'income'],
  ['기타 수입', 'income'],
  ['이체', 'transfer'],
  ['카드 대금', 'transfer'],
  ['투자 이체', 'transfer'],
];

/** PostgreSQL 장부 스키마: 같은 표, 활동·감사 기록은 트리거로 고치거나 지울 수 없게 한다. */
export function pgSchema(): string {
  const tables = SCHEMA.slice(0, SCHEMA.indexOf('CREATE TRIGGER'));
  return `${ddlToPostgres(tables)}
CREATE OR REPLACE FUNCTION hkw_append_only() RETURNS trigger LANGUAGE plpgsql AS $$
BEGIN RAISE EXCEPTION '% log is append-only', TG_TABLE_NAME; END $$;
DO $$ BEGIN
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'activity_append_only' AND tgrelid = 'activity'::regclass) THEN
    CREATE TRIGGER activity_append_only BEFORE UPDATE OR DELETE ON activity FOR EACH ROW EXECUTE FUNCTION hkw_append_only();
  END IF;
  IF NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgname = 'audit_append_only' AND tgrelid = 'audit'::regclass) THEN
    CREATE TRIGGER audit_append_only BEFORE UPDATE OR DELETE ON audit FOR EACH ROW EXECUTE FUNCTION hkw_append_only();
  END IF;
END $$;`;
}

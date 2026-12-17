/**
 * 저장소 연결. 코드는 SQLite 문법(`?` 자리표시, `INSERT OR IGNORE`, `CAST(… AS REAL)`)으로 SQL을 쓰고,
 * PostgreSQL이면 여기서 바꿔 보낸다. 모든 호출은 비동기다.
 *
 * - SQLite: `node:sqlite` 파일 하나(혼자 쓰는 설치, 시험). 연결이 하나라서 트랜잭션 동안 다른 요청은 기다린다.
 * - PostgreSQL: `DATABASE_URL`(운영). 트랜잭션은 연결 하나를 잡고, 그 안의 호출은 AsyncLocalStorage로 같은 연결을 쓴다.
 */
import { AsyncLocalStorage } from 'node:async_hooks';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync, type SQLInputValue } from 'node:sqlite';

export type Row = Record<string, unknown>;
export type Param = string | number | bigint | null | undefined | Uint8Array;

export interface Db {
  readonly kind: 'sqlite' | 'postgres';
  all(sql: string, ...params: Param[]): Promise<Row[]>;
  get(sql: string, ...params: Param[]): Promise<Row | undefined>;
  /** INSERT면 lastId(새 행의 id, 없으면 0)를 돌려준다. */
  run(sql: string, ...params: Param[]): Promise<{ changes: number; lastId: number }>;
  /** 자리표시 없는 여러 문장(스키마). */
  exec(sql: string): Promise<void>;
  /** 안의 호출은 모두 같은 트랜잭션. 안에서 다시 부르면 바깥 트랜잭션에 합친다. */
  tx<T>(fn: () => Promise<T>): Promise<T>;
  /** 표의 열 이름(스키마 고치기용). */
  columns(table: string): Promise<string[]>;
  hasTable(table: string): Promise<boolean>;
  close(): Promise<void>;
}

const norm = (params: Param[]) => params.map((p) => (p === undefined ? null : p));

// ---- SQLite ----
export function sqliteDb(path: string): Db & { raw: DatabaseSync } {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const raw = new DatabaseSync(path);
  raw.exec('PRAGMA foreign_keys = ON');
  if (path !== ':memory:') raw.exec('PRAGMA journal_mode = WAL');
  raw.exec('PRAGMA busy_timeout = 30000');
  const inTx = new AsyncLocalStorage<boolean>();
  // 트랜잭션이 열려 있는 동안 그 밖의 호출은 끝날 때까지 기다린다(연결이 하나라서).
  let gate: Promise<void> = Promise.resolve();
  const wait = async () => {
    if (inTx.getStore()) return;
    let g: Promise<void>;
    do {
      g = gate;
      await g;
    } while (g !== gate);
  };
  const db: Db & { raw: DatabaseSync } = {
    kind: 'sqlite',
    raw,
    async all(sql, ...params) {
      await wait();
      return raw.prepare(sql).all(...(norm(params) as SQLInputValue[])) as Row[];
    },
    async get(sql, ...params) {
      await wait();
      return raw.prepare(sql).get(...(norm(params) as SQLInputValue[])) as Row | undefined;
    },
    async run(sql, ...params) {
      await wait();
      const r = raw.prepare(sql).run(...(norm(params) as SQLInputValue[]));
      return { changes: Number(r.changes), lastId: Number(r.lastInsertRowid) };
    },
    async exec(sql) {
      await wait();
      raw.exec(sql);
    },
    async tx(fn) {
      if (inTx.getStore()) return fn();
      await wait();
      let release = () => {};
      gate = new Promise<void>((r) => {
        release = r;
      });
      try {
        raw.exec('BEGIN IMMEDIATE');
        try {
          const out = await inTx.run(true, fn);
          raw.exec('COMMIT');
          return out;
        } catch (e) {
          raw.exec('ROLLBACK');
          throw e;
        }
      } finally {
        release();
      }
    },
    async columns(table) {
      return (raw.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[]).map((c) => c.name);
    },
    async hasTable(table) {
      return !!raw.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(table);
    },
    async close() {
      raw.close();
    },
  };
  return db;
}

// ---- PostgreSQL ----
interface PgClient {
  query(text: string, values?: unknown[]): Promise<{ rows: Row[]; rowCount: number | null }>;
}
export interface PgPool extends PgClient {
  connect(): Promise<PgClient & { release(err?: unknown): void }>;
  end(): Promise<void>;
}

/** SQLite 문법을 PostgreSQL 문법으로. 따옴표 안('…', "…")은 건드리지 않는다. */
export function toPostgres(sql: string): string {
  // 따옴표 밖 조각과 안 조각을 나눈다.
  const parts: { text: string; quoted: boolean }[] = [];
  let cur = '';
  let quote: string | null = null;
  for (const ch of sql) {
    if (quote) {
      cur += ch;
      if (ch === quote) {
        parts.push({ text: cur, quoted: true });
        cur = '';
        quote = null;
      }
    } else if (ch === "'" || ch === '"') {
      if (cur) parts.push({ text: cur, quoted: false });
      cur = ch;
      quote = ch;
    } else cur += ch;
  }
  if (cur) parts.push({ text: cur, quoted: !!quote });
  let n = 0;
  let ignore = false;
  const out = parts
    .map(({ text, quoted }) => {
      if (quoted) return text;
      return (
        text
          .replace(/\?/g, () => `$${++n}`)
          .replace(/\bINSERT\s+OR\s+IGNORE\s+INTO\b/gi, () => {
            ignore = true;
            return 'INSERT INTO';
          })
          .replace(/\bINSERT\s+OR\s+REPLACE\s+INTO\b/gi, 'INSERT INTO')
          .replace(/\bAS\s+REAL\b/gi, 'AS DOUBLE PRECISION')
          // 대문자가 섞인 별칭(created_at AS createdAt)은 따옴표로 감싼다. PostgreSQL은 따옴표 없는 이름을 소문자로 바꾼다.
          .replace(/\bAS\s+([a-z_][a-z0-9_]*[A-Z][A-Za-z0-9_]*)\b/g, 'AS "$1"')
          // SQLite의 LIKE는 영문 대소문자를 가리지 않는다.
          .replace(/\bNOT\s+LIKE\b/gi, 'NOT ILIKE')
          .replace(/(?<!NOT\s)\bLIKE\b/gi, 'ILIKE')
      );
    })
    .join('');
  return ignore ? `${out.replace(/;\s*$/, '')} ON CONFLICT DO NOTHING` : out;
}

/** SQLite 스키마(DDL)를 PostgreSQL로. 이 앱의 스키마에서 쓰는 것만 바꾼다. */
export function ddlToPostgres(sql: string): string {
  return (
    sql
      .replace(/\bid INTEGER PRIMARY KEY\b/g, 'id BIGINT GENERATED BY DEFAULT AS IDENTITY PRIMARY KEY')
      .replace(/\bINTEGER\b/g, 'BIGINT')
      .replace(/\bREAL\b/g, 'DOUBLE PRECISION')
      .replace(/\bBLOB\b/g, 'BYTEA')
      // SQLite처럼 글자 코드 순서로 정렬·비교한다(한글 이름 순서가 SQLite와 같게).
      .replace(/\bTEXT\b/g, 'TEXT COLLATE "C"')
  );
}

export function postgresDb(pool: PgPool): Db {
  const als = new AsyncLocalStorage<PgClient>();
  // 오류에는 어느 SQL이었는지 붙인다(값은 붙이지 않는다).
  const wrap = (c: PgClient): PgClient => ({
    query: (text, values) =>
      c.query(text, values).catch((e: unknown) => {
        if (e instanceof Error) e.message = `${e.message} [SQL: ${text.slice(0, 300)}]`;
        throw e;
      }),
  });
  const conn = () => wrap(als.getStore() ?? pool);
  const insertId = (sql: string) => /^\s*INSERT\b/i.test(sql) && !/\bRETURNING\b/i.test(sql);
  const db: Db = {
    kind: 'postgres',
    async all(sql, ...params) {
      return (await conn().query(toPostgres(sql), norm(params))).rows;
    },
    async get(sql, ...params) {
      return (await conn().query(toPostgres(sql), norm(params))).rows[0];
    },
    async run(sql, ...params) {
      let text = toPostgres(sql);
      // 새 행의 id: id 열이 있는 표에만 RETURNING id를 붙인다(없는 표에서 붙이면 오류).
      const table = insertId(sql) ? /INSERT\s+(?:OR\s+\w+\s+)?INTO\s+([a-z_]+)/i.exec(sql)?.[1] : undefined;
      if (table && (await hasId(table))) text += ' RETURNING id';
      const r = await conn().query(text, norm(params));
      return { changes: r.rowCount ?? 0, lastId: table && r.rows[0] ? Number(r.rows[0].id) : 0 };
    },
    async exec(sql) {
      await conn().query(sql);
    },
    async tx(fn) {
      if (als.getStore()) return fn();
      const c = await pool.connect();
      try {
        await c.query('BEGIN');
        try {
          const out = await als.run(c, fn);
          await c.query('COMMIT');
          return out;
        } catch (e) {
          await c.query('ROLLBACK');
          throw e;
        }
      } finally {
        c.release();
      }
    },
    async columns(table) {
      const r = await conn().query(
        'SELECT column_name AS name FROM information_schema.columns WHERE table_schema = current_schema() AND table_name = $1 ORDER BY ordinal_position',
        [table],
      );
      return r.rows.map((x) => String(x.name));
    },
    async hasTable(table) {
      const r = await conn().query('SELECT 1 FROM information_schema.tables WHERE table_schema = current_schema() AND table_name = $1', [
        table,
      ]);
      return r.rows.length > 0;
    },
    async close() {
      await pool.end();
    },
  };
  const ids = new Map<string, boolean>();
  async function hasId(table: string) {
    if (!ids.has(table)) ids.set(table, (await db.columns(table)).includes('id'));
    return ids.get(table) as boolean;
  }
  return db;
}

/** `DATABASE_URL`(postgres://…)이 있으면 PostgreSQL, 없으면 데이터 폴더의 SQLite. */
export async function openPostgres(
  url: string,
  opts: { ca?: string; max?: number; schema?: string } = {},
): Promise<{ db: Db; pool: PgPool }> {
  const pg = (await import('pg')).default;
  // 큰 정수(COUNT, id)는 숫자로, NUMERIC(정수 SUM)도 숫자로 받는다. 돈은 TEXT 열이라 영향이 없다.
  pg.types.setTypeParser(20, (v: string) => Number(v));
  pg.types.setTypeParser(1700, (v: string) => Number(v));
  const u = new URL(url);
  const ssl = u.searchParams.get('sslmode') === 'disable' ? false : opts.ca ? { ca: opts.ca, rejectUnauthorized: true } : undefined;
  u.searchParams.delete('sslmode');
  if (opts.schema && !/^[a-z_][a-z0-9_]*$/.test(opts.schema)) throw new Error('스키마 이름은 영문 소문자·숫자·_만');
  const pool = new pg.Pool({
    connectionString: u.toString(),
    max: opts.max ?? 5,
    ...(ssl !== undefined && { ssl }),
    ...(opts.schema && { options: `-c search_path=${opts.schema}` }),
  }) as unknown as PgPool;
  if (opts.schema) await pool.query(`CREATE SCHEMA IF NOT EXISTS ${opts.schema}`);
  return { db: postgresDb(pool), pool };
}

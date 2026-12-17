/**
 * SQLite 데이터 폴더(ledger.db, notify.db, oauth.db)를 PostgreSQL로 옮기고, 표마다 행 수와 내용 지문을 견준다.
 *
 *   DATABASE_URL=postgres://… node src/cli.ts migrate-to-postgres <SQLite 데이터 폴더> [--replace]
 *
 * - 원본 SQLite는 읽기만 한다.
 * - 대상에 이미 장부(계좌·거래·활동 기록)가 있으면 멈춘다. --replace면 옮길 표를 비우고 다시 옮긴다.
 * - 장부 표(공개 스키마)와 로그인·연결 키(hkw_*)는 같은 스키마에, 앱 연결·알림(hkaimcp 표)은 hkaimcp 스키마에 둔다.
 * - 장부 DB 안의 예전 notify_*·oauth_* 표(Python 시절 사본)는 옮기지 않는다. 지금 쓰는 것은 notify.db·oauth.db다.
 * - 끝에 모든 표의 행 수와 SHA-256 지문(행을 정규화해 정렬한 값)이 같아야 성공이다.
 */
import { createHash } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createApiKeys } from './keys.ts';
import { createOwner } from './owner.ts';
import { openRuntime } from './runtime.ts';

type Value = string | number | bigint | boolean | null | Uint8Array | Record<string, unknown>;
type Row = Record<string, Value>;

interface Plan {
  file: string;
  table: string;
  /** 대상 표(스키마 포함) */
  target: string;
}

const HK = 'hkaimcp';

/** 값을 견줄 수 있는 글자로: 불리언은 0/1, JSON 열(대상이 jsonb)은 키 순서를 맞춘 글자, 숫자는 10진 글자. */
function canon(json: boolean, v: Value): string {
  if (v === null || v === undefined) return '\u0000';
  if (typeof v === 'boolean') return v ? '1' : '0';
  if (typeof v === 'bigint') return v.toString();
  if (v instanceof Uint8Array) return `b:${Buffer.from(v).toString('base64')}`;
  if (json) {
    const o = typeof v === 'string' ? JSON.parse(v) : v;
    return stable(o);
  }
  return String(v);
}

function stable(o: unknown): string {
  if (Array.isArray(o)) return `[${o.map(stable).join(',')}]`;
  if (o && typeof o === 'object')
    return `{${Object.keys(o)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${stable((o as Record<string, unknown>)[k])}`)
      .join(',')}}`;
  return JSON.stringify(o);
}

function fingerprint(rows: Row[], cols: string[], jsonCols: Set<string>): string {
  const lines = rows.map((r) => cols.map((c) => canon(jsonCols.has(c), r[c] ?? null)).join('\u0001')).sort();
  return createHash('sha256').update(lines.join('\u0002')).digest('hex');
}

export async function migrateToPostgres(
  sourceDir: string,
  databaseUrl: string,
  o: { replace?: boolean; ca?: string; log?: (s: string) => void } = {},
) {
  const log = o.log ?? ((s: string) => console.log(s));
  const files = { ledger: join(sourceDir, 'ledger.db'), notify: join(sourceDir, 'notify.db'), oauth: join(sourceDir, 'oauth.db') };
  if (!existsSync(files.ledger)) throw new Error(`장부 파일이 없습니다: ${files.ledger}`);
  const src: Record<string, DatabaseSync> = {};
  for (const [k, f] of Object.entries(files)) if (existsSync(f)) src[k] = new DatabaseSync(f, { readOnly: true });

  // 대상: 앱과 같은 방법으로 열어 모든 표를 만든다(hkaimcp 표는 처음 쓸 때 만들어지므로 한 번씩 읽는다).
  const rt = await openRuntime(sourceDir, { databaseUrl, databaseCa: o.ca });
  const pg = rt.ledger.db;
  await rt.oauthStore.getClient('migrate-probe');
  await rt.registry.svc.notifier.store.getTarget('migrate-probe');
  await rt.registry.svc.notifier.store.getReader?.('owner', 'migrate-probe');
  await rt.registry.svc.notifier.store.getReadPosition?.('owner', 'migrate-probe');
  // 로그인·연결 키·연결 사용 시각 표(웹 앱이 켜질 때 만드는 것)
  await createOwner(rt.authDb, false);
  await createApiKeys(rt.authDb, 'hkw');
  await rt.authDb.exec('CREATE TABLE IF NOT EXISTS hkw_grant_use (grant_id TEXT PRIMARY KEY, last_used BIGINT NOT NULL)');

  const busy = await pg.get(
    'SELECT (SELECT COUNT(*) FROM accounts) + (SELECT COUNT(*) FROM transactions) + (SELECT COUNT(*) FROM activity) AS n',
  );
  if (Number(busy?.n) > 0 && !o.replace) {
    await rt.close();
    throw new Error('대상 PostgreSQL에 이미 장부가 있습니다. 다시 옮기려면 --replace를 붙여 주세요');
  }

  const tables = (db: DatabaseSync) =>
    (
      db.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name").all() as {
        name: string;
      }[]
    ).map((r) => r.name);
  const plans: Plan[] = [];
  // 다른 표가 가리키는(REFERENCES) 계좌·분류를 먼저 넣는다.
  const first = ['accounts', 'categories'];
  const ledgerTables = tables(src.ledger as DatabaseSync).filter((t) => !/^(notify|oauth)_/.test(t)); // notify_·oauth_는 예전 사본
  for (const t of [...first.filter((t) => ledgerTables.includes(t)), ...ledgerTables.filter((t) => !first.includes(t))])
    plans.push({ file: 'ledger', table: t, target: t });
  if (src.oauth)
    for (const t of tables(src.oauth)) plans.push({ file: 'oauth', table: t, target: t.startsWith('hkw_') ? t : `${HK}.${t}` });
  if (src.notify) for (const t of tables(src.notify)) plans.push({ file: 'notify', table: t, target: `${HK}.${t}` });

  const pgCols = async (target: string) => {
    const [schema, table] = target.includes('.') ? (target.split('.') as [string, string]) : [null, target];
    const r = await pg.all(
      `SELECT column_name AS c, data_type AS t FROM information_schema.columns WHERE table_name = ? AND table_schema = ${schema ? '?' : 'current_schema()'} ORDER BY ordinal_position`,
      ...(schema ? [table, schema] : [table]),
    );
    return new Map(r.map((x) => [String(x.c), String(x.t)]));
  };

  const report: { table: string; source: number; target: number; same: boolean }[] = [];
  await pg.tx(async () => {
    // 옮길 표를 한 번에 비운다(서로 가리키는 표도 함께). 활동·변경 기록의 행 트리거는 TRUNCATE에 불리지 않는다.
    await pg.exec(`TRUNCATE ${plans.map((p) => p.target).join(', ')}`);
    for (const p of plans) {
      const cols = await pgCols(p.target);
      if (!cols.size) throw new Error(`대상에 표가 없습니다: ${p.target}`);
      const s = src[p.file] as DatabaseSync;
      const srcCols = (s.prepare(`PRAGMA table_info("${p.table}")`).all() as { name: string }[]).map((c) => c.name);
      const missing = srcCols.filter((c) => !cols.has(c));
      if (missing.length) throw new Error(`${p.target}에 없는 열: ${missing.join(', ')}`);
      // hkaimcp 표의 seq(넣은 순서)는 원본 rowid 순서로 넣어 같은 순서가 되게 한다.
      const rows = s.prepare(`SELECT ${srcCols.map((c) => `"${c}"`).join(', ')} FROM "${p.table}" ORDER BY rowid`).all() as Row[];
      const quoted = srcCols.map((c) => `"${c}"`).join(', ');
      const per = Math.max(1, Math.floor(30000 / srcCols.length));
      for (let i = 0; i < rows.length; i += per) {
        const chunk = rows.slice(i, i + per);
        const vals: Value[] = [];
        const tuples = chunk.map((r) => {
          const ph = srcCols.map((c) => {
            let v = r[c] ?? null;
            const t = cols.get(c);
            if (t === 'boolean' && v !== null) v = Number(v) !== 0;
            vals.push(v);
            return t === 'jsonb' ? '?::jsonb' : '?';
          });
          return `(${ph.join(', ')})`;
        });
        await pg.run(`INSERT INTO ${p.target} (${quoted}) VALUES ${tuples.join(', ')}`, ...(vals as never[]));
      }
      // 번호 열(id identity, hkaimcp seq)이 다음 값을 이어서 주게 맞춘다.
      for (const seqCol of ['id', 'seq'])
        if (cols.has(seqCol) && ['bigint', 'integer'].includes(String(cols.get(seqCol)))) {
          const seq = await pg.get(`SELECT pg_get_serial_sequence(?, ?) AS s`, p.target, seqCol);
          if (seq?.s) {
            if (seqCol === 'seq' && !srcCols.includes('seq'))
              // 원본에 seq가 없으면 넣은 순서대로 이미 1..n이 붙었다.
              await pg.get(
                `SELECT setval(?, GREATEST((SELECT COALESCE(MAX(seq), 0) FROM ${p.target}), 1), (SELECT COUNT(*) > 0 FROM ${p.target})) AS v`,
                String(seq.s),
              );
            else
              await pg.get(
                `SELECT setval(?, GREATEST((SELECT COALESCE(MAX("${seqCol}"), 0) FROM ${p.target}), 1), (SELECT COUNT(*) > 0 FROM ${p.target})) AS v`,
                String(seq.s),
              );
          }
        }
      // 대조
      const back = (await pg.all(`SELECT ${quoted} FROM ${p.target}`)) as Row[];
      const jsonCols = new Set([...cols].filter(([, t]) => t === 'jsonb').map(([c]) => c));
      const same = back.length === rows.length && fingerprint(back, srcCols, jsonCols) === fingerprint(rows, srcCols, jsonCols);
      report.push({ table: p.target, source: rows.length, target: back.length, same });
      log(`${same ? '✔' : '✖'} ${p.target.padEnd(34)} ${String(rows.length).padStart(7)} → ${String(back.length).padStart(7)}`);
      if (!same) throw new Error(`${p.target}의 내용이 원본과 다릅니다. 옮긴 것을 모두 되돌립니다`);
    }
  });
  for (const d of Object.values(src)) d.close();
  await rt.close();
  log(`모든 표 ${report.length}개의 행 수와 지문이 원본과 같습니다 (${report.reduce((a, r) => a + r.source, 0)}행).`);
  return report;
}

/**
 * 서버를 켤 때: PostgreSQL에 장부가 없고 데이터 폴더에 SQLite 장부가 있으면 옮긴다. 옮긴 때는 settings의
 * `migrated_from_sqlite`에 남는다. 이미 옮겼거나 PostgreSQL에 장부가 있으면 아무것도 하지 않는다.
 */
export async function migrateIfFirstStart(dataDir: string, databaseUrl: string, ca?: string): Promise<boolean> {
  if (!existsSync(join(dataDir, 'ledger.db'))) return false;
  const { openPostgres } = await import('./db.ts');
  const { readFileSync } = await import('node:fs');
  const { db } = await openPostgres(databaseUrl, { max: 1, ...(ca && { ca: readFileSync(ca, 'utf8') }) });
  try {
    if (await db.hasTable('settings')) {
      if (await db.get("SELECT 1 AS x FROM settings WHERE key = 'migrated_from_sqlite'")) return false;
      if (await db.hasTable('accounts')) {
        const n = await db.get(
          'SELECT (SELECT COUNT(*) FROM accounts) + (SELECT COUNT(*) FROM transactions) + (SELECT COUNT(*) FROM activity) AS n',
        );
        if (Number(n?.n) > 0) return false; // 이미 PostgreSQL에서 쓰고 있다
      }
    }
  } finally {
    await db.close();
  }
  console.log(`migrating SQLite (${dataDir}) to PostgreSQL`);
  const report = await migrateToPostgres(dataDir, databaseUrl, { replace: true, ...(ca && { ca }) });
  const { db: after } = await openPostgres(databaseUrl, { max: 1, ...(ca && { ca: readFileSync(ca, 'utf8') }) });
  try {
    const value = JSON.stringify({
      at: new Date().toISOString(),
      from: dataDir,
      tables: report.length,
      rows: report.reduce((a, r) => a + r.source, 0),
    });
    await after.run(
      'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
      'migrated_from_sqlite',
      value,
    );
  } finally {
    await after.close();
  }
  return true;
}

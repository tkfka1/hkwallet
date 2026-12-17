/**
 * 소유자 로그인. 처음 열면 비밀번호를 정하는 화면(초기 설정)이 나오고, 그 뒤로는 그 비밀번호로 로그인한다.
 *
 * - 비밀번호는 scrypt(무작위 소금)로만 저장한다. 원문은 어디에도 남기지 않는다.
 * - 로그인하면 무작위 세션 토큰을 쿠키로 준다(HttpOnly, SameSite=Lax, https면 __Host-·Secure). 서버에는 해시만 둔다. 30일.
 * - 같은 주소에서 15분 동안 5번 틀리면 잠깐 막는다.
 * - 비밀번호를 바꾸면 다른 기기의 세션은 모두 끝난다.
 * 표는 OAuth 연결과 같은 파일(oauth.db)에 둔다.
 */
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto';
import type { Db } from './db.ts';
import { ddlToPostgres } from './db.ts';

const SESSION_SECONDS = 30 * 24 * 3600;
const MIN_PASSWORD = 8;
const SCRYPT = { N: 16384, r: 8, p: 1, keylen: 32 };

const sha = (s: string) => createHash('sha256').update(s).digest('hex');

export class OwnerError extends Error {}

export async function createOwner(db: Db, secureCookie: boolean) {
  const ddl = (sql: string) => (db.kind === 'postgres' ? ddlToPostgres(sql) : sql);
  await db.exec(
    ddl(`
    CREATE TABLE IF NOT EXISTS hkw_owner (id INTEGER PRIMARY KEY CHECK (id = 1), salt TEXT NOT NULL, hash TEXT NOT NULL, created_at TEXT NOT NULL, changed_at TEXT NOT NULL);
    CREATE TABLE IF NOT EXISTS hkw_sessions (hash TEXT PRIMARY KEY, created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL, ip TEXT);`),
  );
  const cookieName = secureCookie ? '__Host-hkw_session' : 'hkw_session';
  const failures = new Map<string, { count: number; until: number }>();
  const now = () => Math.floor(Date.now() / 1000);

  const derive = (password: string, salt: string) =>
    scryptSync(password, Buffer.from(salt, 'base64'), SCRYPT.keylen, { N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p }).toString('base64');
  const check = (password: string) => {
    if (typeof password !== 'string' || [...password].length < MIN_PASSWORD)
      throw new OwnerError(`비밀번호는 ${MIN_PASSWORD}자 이상으로 정해 주세요`);
    if ([...password].length > 200) throw new OwnerError('비밀번호가 너무 깁니다');
  };
  const cookie = (value: string, maxAge: number) =>
    `${cookieName}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${maxAge}${secureCookie ? '; Secure' : ''}`;
  const read = (header: string | undefined) =>
    header
      ?.split(/;\s*/)
      .find((part) => part.startsWith(`${cookieName}=`))
      ?.slice(cookieName.length + 1);
  const issue = async (ip: string | null) => {
    const token = randomBytes(32).toString('base64url');
    await db.run(
      'INSERT INTO hkw_sessions(hash, created_at, expires_at, ip) VALUES (?, ?, ?, ?)',
      sha(token),
      now(),
      now() + SESSION_SECONDS,
      ip,
    );
    await db.run('DELETE FROM hkw_sessions WHERE expires_at <= ?', now());
    return cookie(token, SESSION_SECONDS);
  };
  const row = async () => (await db.get('SELECT salt, hash FROM hkw_owner WHERE id = 1')) as { salt: string; hash: string } | undefined;
  const matches = async (password: string) => {
    const r = await row();
    if (!r) return false;
    const a = Buffer.from(derive(password, r.salt), 'base64');
    const b = Buffer.from(r.hash, 'base64');
    return a.length === b.length && timingSafeEqual(a, b);
  };
  const store = async (password: string) => {
    const salt = randomBytes(16).toString('base64');
    const stamp = new Date().toISOString();
    await db.run(
      'INSERT INTO hkw_owner(id, salt, hash, created_at, changed_at) VALUES (1, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET salt = excluded.salt, hash = excluded.hash, changed_at = excluded.changed_at',
      salt,
      derive(password, salt),
      stamp,
      stamp,
    );
  };

  return {
    cookieName,
    /** 비밀번호가 아직 없으면(처음 실행) true */
    needsSetup: async () => !(await row()),
    /** 처음 한 번 비밀번호를 정하고 바로 로그인한다. 이미 정했으면 거절한다. */
    async setup(password: string, confirm: string, ip: string | null): Promise<string> {
      if (await row()) throw new OwnerError('비밀번호는 이미 정해져 있습니다. 로그인해 주세요');
      check(password);
      if (password !== confirm) throw new OwnerError('두 비밀번호가 다릅니다');
      await store(password);
      return issue(ip);
    },
    /** 맞으면 Set-Cookie 값, 틀리거나 너무 많이 틀렸으면 undefined */
    async login(password: string, ip: string | null): Promise<string | undefined> {
      const key = ip ?? '?';
      const t = Date.now();
      const f = failures.get(key);
      if (f && f.until > t && f.count >= 5) return undefined;
      if (!(await matches(String(password ?? '')))) {
        failures.set(key, { count: (f && f.until > t ? f.count : 0) + 1, until: t + 15 * 60_000 });
        return undefined;
      }
      failures.delete(key);
      return issue(ip);
    },
    async isOwner(cookieHeader: string | undefined): Promise<boolean> {
      const token = read(cookieHeader);
      return Boolean(token && (await db.get('SELECT 1 AS x FROM hkw_sessions WHERE hash = ? AND expires_at > ?', sha(token), now())));
    },
    async logout(cookieHeader: string | undefined): Promise<string> {
      const token = read(cookieHeader);
      if (token) await db.run('DELETE FROM hkw_sessions WHERE hash = ?', sha(token));
      return cookie('', 0);
    },
    /** 지금 비밀번호를 확인하고 바꾼다. 모든 세션을 끝내고 새 세션 쿠키를 준다. */
    async change(current: string, next: string, confirm: string, ip: string | null): Promise<string> {
      if (!(await matches(String(current ?? '')))) throw new OwnerError('지금 비밀번호가 맞지 않습니다');
      check(next);
      if (next !== confirm) throw new OwnerError('새 비밀번호 두 칸이 다릅니다');
      await store(next);
      await db.exec('DELETE FROM hkw_sessions');
      return issue(ip);
    },
    sessions: async () => ((await db.get('SELECT COUNT(*) AS n FROM hkw_sessions WHERE expires_at > ?', now())) as { n: number }).n,
  };
}

export type Owner = Awaited<ReturnType<typeof createOwner>>;

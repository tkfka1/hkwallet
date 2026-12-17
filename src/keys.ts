/**
 * 연결 키: OAuth를 못 하는 앱(Codex CLI, Claude Code, Paseo)이 MCP에 쓰는 고정 Bearer 키. hkaimcp 템플릿과 같다.
 * 키는 만들 때 한 번만 보여 주고, 서버에는 해시만 둔다. 조회와 수정 권한을 모두 갖는다. 연결 화면에서 끊는다.
 */
import { randomUUID } from 'node:crypto';
import { bearerToken, generateToken, hashToken, isToken } from 'hkaimcp';
import type { Db } from './db.ts';
import { ddlToPostgres } from './db.ts';

export async function createApiKeys(db: Db, prefix: string) {
  const ddl = (sql: string) => (db.kind === 'postgres' ? ddlToPostgres(sql) : sql);
  await db.exec(
    ddl(
      'CREATE TABLE IF NOT EXISTS hkw_api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT)',
    ),
  );
  const lastTouch = new Map<string, number>();
  return {
    async create(name: string) {
      const clean = [...String(name ?? '').trim()].slice(0, 60).join('') || 'MCP 키';
      const key = generateToken(prefix, 'key');
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      await db.run('INSERT INTO hkw_api_keys (id, name, hash, created_at) VALUES (?, ?, ?, ?)', id, clean, hashToken(key), createdAt);
      return { id, name: clean, key, createdAt };
    },
    async authenticate(authorization: string | undefined): Promise<{ id: string; name: string } | undefined> {
      const token = bearerToken(authorization);
      if (!token || !isToken(token, prefix, 'key')) return undefined;
      const row = (await db.get('SELECT id, name FROM hkw_api_keys WHERE hash = ?', hashToken(token))) as
        | { id: string; name: string }
        | undefined;
      if (row && Date.now() - (lastTouch.get(row.id) ?? 0) > 60_000) {
        lastTouch.set(row.id, Date.now());
        await db.run('UPDATE hkw_api_keys SET last_used_at = ? WHERE id = ?', new Date().toISOString(), row.id);
      }
      return row;
    },
    list: () => db.all('SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM hkw_api_keys ORDER BY created_at DESC'),
    remove: async (id: string) => (await db.run('DELETE FROM hkw_api_keys WHERE id = ?', id)).changes > 0,
  };
}

export type ApiKeys = Awaited<ReturnType<typeof createApiKeys>>;

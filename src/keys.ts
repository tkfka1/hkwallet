/**
 * 연결 키: OAuth를 못 하는 앱(Codex CLI, Claude Code, Paseo)이 MCP에 쓰는 고정 Bearer 키. hkaimcp 템플릿과 같다.
 * 키는 만들 때 한 번만 보여 주고, 서버에는 해시만 둔다. 조회와 수정 권한을 모두 갖는다. 연결 화면에서 끊는다.
 */
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { bearerToken, generateToken, hashToken, isToken } from 'hkaimcp';

export function createApiKeys(db: DatabaseSync, prefix: string) {
  db.exec(
    'CREATE TABLE IF NOT EXISTS hkw_api_keys (id TEXT PRIMARY KEY, name TEXT NOT NULL, hash TEXT NOT NULL UNIQUE, created_at TEXT NOT NULL, last_used_at TEXT)',
  );
  const lastTouch = new Map<string, number>();
  return {
    create(name: string) {
      const clean = [...String(name ?? '').trim()].slice(0, 60).join('') || 'MCP 키';
      const key = generateToken(prefix, 'key');
      const id = randomUUID();
      const createdAt = new Date().toISOString();
      db.prepare('INSERT INTO hkw_api_keys (id, name, hash, created_at) VALUES (?, ?, ?, ?)').run(id, clean, hashToken(key), createdAt);
      return { id, name: clean, key, createdAt };
    },
    authenticate(authorization: string | undefined): { id: string; name: string } | undefined {
      const token = bearerToken(authorization);
      if (!token || !isToken(token, prefix, 'key')) return undefined;
      const row = db.prepare('SELECT id, name FROM hkw_api_keys WHERE hash = ?').get(hashToken(token)) as
        | { id: string; name: string }
        | undefined;
      if (row && Date.now() - (lastTouch.get(row.id) ?? 0) > 60_000) {
        lastTouch.set(row.id, Date.now());
        db.prepare('UPDATE hkw_api_keys SET last_used_at = ? WHERE id = ?').run(new Date().toISOString(), row.id);
      }
      return row;
    },
    list: () =>
      db.prepare('SELECT id, name, created_at AS createdAt, last_used_at AS lastUsedAt FROM hkw_api_keys ORDER BY created_at DESC').all(),
    remove: (id: string) => db.prepare('DELETE FROM hkw_api_keys WHERE id = ?').run(id).changes > 0,
  };
}

export type ApiKeys = ReturnType<typeof createApiKeys>;

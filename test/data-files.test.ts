import assert from 'node:assert/strict';
import { mkdtempSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { protectDataFiles } from '../src/runtime.ts';

const mode = (p: string) => statSync(p).mode & 0o777;

test('데이터 파일은 이 프로세스만 읽는다: 있던 DB 파일은 600으로, 새로 만드는 DB도 600', () => {
  const before = process.umask();
  try {
    const dir = mkdtempSync(join(tmpdir(), 'hkw-files-'));
    for (const name of ['oauth.db', 'notify.db', 'notify.db-wal', 'notify.db-shm']) writeFileSync(join(dir, name), '', { mode: 0o644 });
    writeFileSync(join(dir, 'readme.txt'), '', { mode: 0o644 });
    protectDataFiles(dir);
    for (const name of ['oauth.db', 'notify.db', 'notify.db-wal', 'notify.db-shm']) assert.equal(mode(join(dir, name)), 0o600, name);
    assert.equal(mode(join(dir, 'readme.txt')), 0o644, 'DB가 아닌 파일은 그대로');
    const db = new DatabaseSync(join(dir, 'new.db'));
    db.exec('PRAGMA journal_mode = WAL; CREATE TABLE t (x); INSERT INTO t VALUES (1)');
    for (const name of ['new.db', 'new.db-wal', 'new.db-shm']) assert.equal(mode(join(dir, name)), 0o600, name);
    db.close();
  } finally {
    process.umask(before);
  }
});

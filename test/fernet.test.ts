import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Fernet, InvalidToken } from '../src/fernet.ts';

const fromPython = JSON.parse(readFileSync(new URL('./golden/fernet-from-python.json', import.meta.url), 'utf8'));

test('Python이 만든 토큰을 푼다', () => {
  assert.equal(Fernet.fromSecret(fromPython.secret).decrypt(fromPython.token).toString(), fromPython.plain);
});

test('토큰을 만들고 다시 푼다. 키가 다르거나 고쳐진 토큰은 거절한다', () => {
  const f = Fernet.fromSecret('a');
  const t = f.encrypt('안녕 secret');
  assert.equal(f.decrypt(t).toString(), '안녕 secret');
  assert.throws(() => Fernet.fromSecret('b').decrypt(t), InvalidToken);
  const bad = Buffer.from(t, 'base64url');
  bad[30] = (bad[30] ?? 0) ^ 1;
  assert.throws(() => f.decrypt(bad.toString('base64url')), InvalidToken);
  assert.throws(() => f.decrypt('abc'), InvalidToken);
});

test('Python이 읽을 수 있게 패딩을 붙인다', () => {
  assert.match(Fernet.fromSecret('a').encrypt('x'), /=*$/);
  assert.equal(Fernet.fromSecret('a').encrypt('x').length % 4, 0);
});

test('같은 입력(IV, 시각)이면 같은 토큰이 나온다', () => {
  const f = Fernet.fromSecret('a');
  const o = { iv: Buffer.alloc(16, 1), nowSec: 1 };
  assert.equal(f.encrypt('x', o), f.encrypt('x', o));
});

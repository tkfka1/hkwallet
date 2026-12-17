import assert from 'node:assert/strict';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import type { PostOptions } from 'hkaimcp';
import { Ledger } from '../src/ledger.ts';
import { Notifier } from '../src/notify.ts';
import { notifyEvents } from './notify-events.ts';

/** hkaimcp로 옮기기 전 장부에 있던 알림 표(마지막 판). */
const OLD_SCHEMA = `
CREATE TABLE notify_targets (
  id TEXT PRIMARY KEY, provider TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL,
  label TEXT NOT NULL DEFAULT '', verified_at TEXT, created_at TEXT NOT NULL, created_by TEXT NOT NULL,
  last_status TEXT, last_at TEXT, event_name TEXT, grant_id TEXT, expires_at TEXT
);
CREATE TABLE notify_events (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, dedupe TEXT UNIQUE, title TEXT NOT NULL, text TEXT NOT NULL,
  data TEXT NOT NULL DEFAULT '{}', created_at TEXT NOT NULL, read_at TEXT
);
CREATE TABLE notify_deliveries (
  event_id TEXT NOT NULL REFERENCES notify_events(id), target_id TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0, due_at REAL NOT NULL, state TEXT NOT NULL DEFAULT 'queued',
  last_code TEXT, done_at TEXT, PRIMARY KEY (event_id, target_id)
);
CREATE TABLE notify_replacements (
  target_id TEXT PRIMARY KEY, id TEXT NOT NULL, url TEXT NOT NULL, secret TEXT NOT NULL, created_at TEXT NOT NULL
);`;

test('예전 장부의 알림 표를 notify.db로 한 번 옮긴다', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hkw-migrate-'));
  const old = await Ledger.open(join(dir, 'ledger.db'));
  await old.db.exec(OLD_SCHEMA);
  const at = '2026-12-01T00:00:00.000Z';
  const target = (
    id: string,
    provider: string,
    url: string,
    secret: string,
    verified: string | null,
    extra: string[] = [null, null, null] as never,
  ) =>
    old.run(
      'INSERT INTO notify_targets VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, NULL, ?, ?, ?)',
      id,
      provider,
      url,
      secret,
      '',
      verified,
      at,
      'web',
      ...extra,
    );
  await target('nt_grok', 'grok', 'https://grok.example.com/old', 'g'.repeat(64), at);
  await target('nt_bearer1', 'bearer', 'https://hooks.example.com/b', 'bearer-key-0123456789', at);
  await target('nt_sub1', 'mcp', 'https://dots.example.com/hook', 'whsec_x', at, [
    'tools.list_changed',
    'grant:g1',
    '2099-01-01T00:00:00Z',
  ]);
  await old.run("INSERT INTO notify_replacements VALUES ('nt_grok', 'rep_1', 'https://grok.example.com/new', ?, ?)", 'n'.repeat(64), at);
  const event = (id: string, kind: string, dedupe: string, readAt: string | null) =>
    old.run(
      'INSERT INTO notify_events VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
      id,
      kind,
      dedupe,
      `${kind} 제목`,
      `${kind} 본문`,
      '{"n":1}',
      at,
      readAt,
    );
  await event('ev_read', 'large_expense', 'tx:1', at);
  await event('ev_unread', 'security', 'security:2026-12-01T00', null);
  await old.run("INSERT INTO notify_deliveries(event_id, target_id, due_at, state) VALUES ('ev_unread', 'nt_bearer1', 0, 'queued')");
  await old.run("INSERT INTO notify_deliveries(event_id, target_id, due_at, state) VALUES ('ev_unread', 'nt_sub1', 0, 'queued')");
  await old.run(
    "INSERT INTO notify_deliveries(event_id, target_id, due_at, state, done_at) VALUES ('ev_read', 'nt_bearer1', 0, 'delivered', ?)",
    at,
  );

  const sent: { url: string; headers: Record<string, string>; body: string }[] = [];
  const post: PostOptions = {
    lookup: async () => [{ address: '93.184.216.34', family: 4 }],
    transport: async ({ url, body, headers }) => {
      sent.push({ url: url.href, body, headers });
      return { status: 200, body: '{}' };
    },
  };
  const n = await new Notifier(old, { post }).init();
  assert.ok(existsSync(join(dir, 'notify.db')), '장부 옆 notify.db');

  // 받는 곳: Grok은 새 id로, 나머지는 id 그대로. 앱 구독은 앱이 다시 구독하니 옮기지 않는다.
  const targets = await n.targets();
  assert.deepEqual(targets.map((t) => [t.id, t.provider, !!t.verified_at]).sort(), [
    ['grok:owner', 'grok', true],
    ['nt_bearer1', 'bearer', true],
  ]);
  assert.equal((await n.config()).targets.find((t) => t.provider === 'grok')?.replacementPending, true, 'Grok 키 교체 대기도 옮긴다');

  // 알림: 읽음 표시와 dedupe 키까지
  assert.deepEqual(
    notifyEvents(n).map((e) => [e.id, e.kind, e.dedupe]),
    [
      ['ev_read', 'large_expense', 'tx:1'],
      ['ev_unread', 'security', 'security:2026-12-01T00'],
    ],
  );
  assert.equal(await n.emit('large_expense', '다시', '같은 키', {}, 'tx:1'), null, '옮긴 dedupe 키로 같은 알림은 다시 안 만든다');
  assert.deepEqual(
    (await n.unread(10, false)).events.map((e) => e.id),
    ['ev_unread'],
  );

  // 보내던 중인 알림은 이어서 보낸다(없어진 구독 몫은 버린다).
  assert.equal(await n.deliver(), 1);
  assert.deepEqual(
    sent.map((s) => [s.url, s.headers.Authorization]),
    [['https://hooks.example.com/b', 'Bearer bearer-key-0123456789']],
  );
  assert.deepEqual(JSON.parse(sent[0]?.body ?? '{}'), {
    id: 'ev_unread',
    type: 'security',
    source: 'hkwallet',
    occurred_at: at,
  });

  // 예전 Grok id로 부르는 앱도 그대로 쓴다.
  sent.length = 0;
  assert.equal((await n.test('nt_grok')).ok, true);
  assert.equal(sent[0]?.url, 'https://grok.example.com/old');
  assert.match(sent[0]?.headers['X-Grokbot-Signature'] ?? '', /^t=\d+,v1=[0-9a-f]{64}$/);

  // 두 번째로 열 때는 다시 옮기지 않는다: 지운 받는 곳이 예전 표에서 되살아나면 안 된다.
  assert.equal(await n.removeTarget('nt_bearer1'), true);
  (n.db as NonNullable<typeof n.db>).close();
  const again = await new Notifier(old, { post }).init();
  assert.equal(notifyEvents(again).length, 2);
  assert.deepEqual(
    (await again.targets()).map((t) => t.id),
    ['grok:owner'],
  );
  sent.length = 0;
  assert.equal(await again.deliver(), 0, '옮겨서 이미 보낸 알림을 다시 보내지 않는다');
  (again.db as NonNullable<typeof again.db>).close();
  await old.close();
});

test('예전 알림 표는 옮긴 지 14일이 지나야 지운다(그 전에는 되돌릴 수 있게 둔다)', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'hkw-drop-'));
  const old = await Ledger.open(join(dir, 'ledger.db'));
  await old.db.exec(OLD_SCHEMA);
  await old.run("INSERT INTO notify_events VALUES ('ev_1', 'security', 'k1', '제목', '본문', '{}', '2026-12-01T00:00:00.000Z', NULL)");
  const start = new Date('2026-12-10T00:00:00Z');
  const tables = async () =>
    (await old.all("SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'notify_%' ORDER BY name")).map((r) => r.name);
  const opened = async (days: number) => {
    const n = await new Notifier(old, { now: () => new Date(start.getTime() + days * 86_400_000) }).init();
    return n;
  };
  const first = await opened(0);
  assert.equal(notifyEvents(first).length, 1, '옮겼다');
  (first.db as NonNullable<typeof first.db>).close();
  const day13 = await opened(13);
  assert.deepEqual(await tables(), ['notify_deliveries', 'notify_events', 'notify_replacements', 'notify_targets'], '13일째에는 남아 있다');
  await day13.purge();
  assert.equal((await tables()).length, 4);
  (day13.db as NonNullable<typeof day13.db>).close();
  const day15 = await opened(15);
  assert.deepEqual(await tables(), [], '15일째 켜면 지운다');
  assert.equal(notifyEvents(day15).length, 1, '옮긴 알림은 그대로');
  assert.equal(await day15.emit('security', '다시', '같은 키', {}, 'k1'), null, 'dedupe 키도 그대로');
  await day15.purge(); // 다시 불러도 괜찮다
  (day15.db as NonNullable<typeof day15.db>).close();
  await old.close();
});

test('연결별 읽은 자리(예전 장부 설정 read_pos:*)는 처음 읽을 때 notify.db로 옮긴다', async () => {
  const L = await Ledger.open(':memory:');
  const n = await new Notifier(L).init();
  const a = (await n.emit('security', '옛 알림', '이미 받음')) as string;
  const at = ((await n.store.getEvent(a)) as { createdAt: string }).createdAt;
  await L.run('INSERT INTO settings(key, value) VALUES (?, ?)', 'read_pos:grant:muse', JSON.stringify({ at, ids: [a] }));
  await n.emit('large_expense', '새 알림', '아직 안 받음', {}, 'carry:1');
  const r = await n.unread(20, false, { subscriber: 'grant:muse' });
  assert.deepEqual(
    r.events.map((e) => e.title),
    ['새 알림'],
  );
  assert.equal(await L.get("SELECT value FROM settings WHERE key = 'read_pos:grant:muse'"), undefined, '옮긴 뒤 지운다');
  await L.close();
});

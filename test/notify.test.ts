import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { generateWebhookSecret, verifyGrokWebhook, verifyStandardWebhook } from 'hkaimcp';
import { z } from 'zod';
import { connectAgent, startApp } from './helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: 응답 JSON을 느슨하게 읽는 테스트 도우미
type J = any;
const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? '';
const call = async (client: Awaited<ReturnType<typeof connectAgent>>['client'], name: string, args: Record<string, unknown> = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { error: r.isError === true, data: r.isError ? text(r) : (JSON.parse(text(r)) as J) };
};

interface Sent {
  url: string;
  body: string;
  headers: Record<string, string>;
}

describe('알림: 웹훅과 MCP events', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  const sent: Sent[] = [];
  let status = 200;
  before(async () => {
    app = await startApp({
      post: {
        // 실제 네트워크 대신 공개 주소로 풀리게 하고, 요청은 여기서 받는다.
        lookup: async () => [{ address: '93.184.216.34', family: 4 }],
        transport: async ({ url, body, headers }) => {
          sent.push({ url: url.href, body, headers });
          // MCP events 구독 확인(challenge)에는 받은 challenge를 그대로 돌려준다.
          const parsed = JSON.parse(body) as { type?: string; challenge?: string };
          if (parsed.type === 'verification') return { status: 200, body: JSON.stringify({ challenge: parsed.challenge }) };
          return { status, body: '{}' };
        },
      },
    });
  });
  after(() => app.close());

  const notifier = () => app.registry.svc.notifier;
  const n0 = notifier;
  /** 쌓인 알림을 만들고 보낸 뒤 비운다(앞선 시험이 남긴 연결 알림 등). */
  const flush = async () => {
    await notifier().scan();
    await notifier().deliver();
    sent.length = 0;
  };
  let grokSecret = '';

  it('승인 화면의 「알림 받기」를 고르면 앱이 설정 안내를 받는다', async () => {
    const { client } = await connectAgent(app, 'write', true);
    assert.match(client.getInstructions() ?? '', /Your owner asked to be notified/);
    assert.match(client.getInstructions() ?? '', /prepare_grok_webhook/);
    const conns = (await (await fetch(`${app.web}/api/v1/connections`, { headers: app.owner })).json()) as J[];
    assert.equal(conns[0].notify, 'webhook', 'Grok이 아닌 앱');
    const cfg = (await call(client, 'get_notification_webhook')).data;
    assert.equal(cfg.setup.notifications, 'pending');
    assert.equal(cfg.payload.source, 'hkwallet');
    // 설정이 끝날 때까지 다른 도구(예: 처음 봇 프로필 만들기)의 결과에도 할 일이 붙는다.
    const made = await client.callTool({ name: 'list_categories', arguments: {} });
    const texts = (made.content as { text: string }[]).map((x) => x.text);
    assert.ok(
      texts.some((x) => x.startsWith('Notification setup pending')),
      '할 일 안내가 붙는다',
    );
    assert.equal((made.structuredContent as J).notification_setup.notifications, 'pending');
    // 「알림 받기」를 고르지 않은 연결에는 붙지 않는다.
    const { client: plain } = await connectAgent(app, 'read');
    const r = await plain.callTool({ name: 'list_categories', arguments: {} });
    assert.equal((r.content as unknown[]).length, 1);
    await plain.close();
    await client.close();
  });

  it('Grok 루틴: 키를 만들고, 서명된 테스트를 보내고, 확인되면 켠다', async () => {
    const { client } = await connectAgent(app, 'write');
    const prep = (await call(client, 'prepare_grok_webhook', { url: 'https://grok.example.com/routine/1' })).data;
    assert.match(prep.senderSecret, /^[0-9a-f]{64}$/);
    assert.equal(prep.verified, false);
    grokSecret = prep.senderSecret;
    assert.equal(
      (await call(client, 'prepare_grok_webhook', { url: 'https://grok.example.com/routine/1' })).data.senderSecret,
      grokSecret,
      '같은 주소면 같은 키',
    );
    const bad = await call(client, 'prepare_grok_webhook', { url: 'http://grok.example.com/x' });
    assert.ok(bad.error && /https/.test(String(bad.data)));
    const tested = (await call(client, 'test_notification_webhook', { provider: 'grok' })).data;
    assert.equal(tested.ok, true);
    const req = sent.at(-1) as Sent;
    assert.equal(req.url, 'https://grok.example.com/routine/1');
    assert.ok(verifyGrokWebhook(req.headers['X-Grokbot-Signature'], req.body, grokSecret), '서명이 맞아야 한다');
    const payload = JSON.parse(req.body);
    assert.deepEqual(Object.keys(payload).sort(), ['id', 'occurred_at', 'source', 'type'], 'id와 종류만 싣는다');
    assert.equal(payload.type, 'test');
    assert.equal(req.headers['Idempotency-Key'], payload.id);
    const cfg = (await call(client, 'get_notification_webhook')).data;
    assert.ok(cfg.targets[0].testedAt && cfg.setup.notifications === 'ready');
    assert.ok(!JSON.stringify(cfg).includes(grokSecret), '키는 다시 보여 주지 않는다');
    await client.close();
  });

  it('큰 지출이 생기면 id와 종류만 보내고, 내용은 get_notification으로 읽는다', async () => {
    const { client } = await connectAgent(app, 'write');
    await call(client, 'add_account', { name: '카드', kind: 'card' });
    await flush();
    await call(client, 'add_transaction', { account: '카드', date: '2026-12-08', amount: -350000, payee: '가구점' });
    await notifier().scan();
    assert.equal(await notifier().deliver(), 1);
    const req = sent.at(-1) as Sent;
    const payload = JSON.parse(req.body);
    assert.equal(payload.type, 'large_expense');
    assert.ok(!req.body.includes('가구점') && !req.body.includes('350000'), '웹훅 본문에 내용이 없다');
    assert.ok(verifyGrokWebhook(req.headers['X-Grokbot-Signature'], req.body, grokSecret));
    const ev = (await call(client, 'get_notification', { id: payload.id })).data;
    assert.match(ev.title, /큰 지출 350,000원/);
    assert.match(ev.text, /가구점/);
    assert.equal(ev.kind_label, '큰 지출');
    assert.equal((await call(client, 'get_notification', { id: 'nope' })).error, true);
    const list = (await call(client, 'list_notifications')).data;
    assert.equal(list[0].deliveries[0].state, 'delivered');
    await client.close();
  });

  it('같은 거래는 두 번 알리지 않고, 끈 종류는 보내지 않는다', async () => {
    const { client } = await connectAgent(app, 'write');
    await flush();
    assert.equal(await notifier().scan(), 0);
    assert.equal(sent.length, 0);
    await call(client, 'set_notification_rules', { enabled: ['security'] });
    await call(client, 'add_transaction', { account: '카드', date: '2026-12-08', amount: -400000, payee: '가전' });
    assert.equal(await notifier().scan(), 1, '알림은 만들어 두지만'); // 연결 알림은 이미 비웠다
    assert.equal(await notifier().deliver(), 0, '끈 종류라 받는 곳에는 가지 않는다');
    assert.equal(sent.length, 0);
    assert.equal((await call(client, 'set_notification_rules', { large_expense_krw: 0 })).error, true);
    await call(client, 'set_notification_rules', { enabled: Object.keys((await notifier().rules()).kinds) });
    await client.close();
  });

  it('받는 곳을 멈추면 아무것도 가지 않고 테스트도 안 되며, 다시 켜면 보낸다. 이름도 바꾼다', async () => {
    const { client } = await connectAgent(app, 'write');
    await flush();
    const grok = await notifier().targetFor('grok');
    let r = await call(client, 'configure_notification_webhook', { target_id: grok, paused: true, label: '  내 루틴  ' });
    assert.equal(r.error, false, String(r.data));
    assert.equal(r.data.paused, true);
    assert.equal(r.data.label, '내 루틴');
    await call(client, 'add_transaction', { account: '카드', date: '2026-12-09', amount: -500000, payee: '노트북' });
    await notifier().scan();
    assert.equal(await notifier().deliver(), 0, '멈춘 곳에는 보내지 않는다');
    r = await call(client, 'test_notification_webhook', { target_id: grok });
    assert.equal(r.error, true);
    assert.match(String(r.data), /멈춘 받는 곳/);
    await call(client, 'configure_notification_webhook', { target_id: grok, paused: false });
    r = await call(client, 'test_notification_webhook', { target_id: grok });
    assert.equal(r.data.ok, true);
    assert.equal((await call(client, 'configure_notification_webhook', { target_id: 'nope', paused: true })).error, true);
    const cfg = (await call(client, 'get_notification_webhook')).data;
    assert.ok(JSON.stringify(cfg).includes('내 루틴'));
    await client.close();
  });

  it('실패하면 다시 시도하고, 영구 실패는 목록에 올라 다시 보낼 수 있다', async () => {
    const { client } = await connectAgent(app, 'write');
    await flush();
    await call(client, 'add_transaction', { account: '카드', date: '2026-12-08', amount: -450000, payee: '냉장고' });
    await notifier().scan();
    status = 500;
    sent.length = 0;
    assert.equal(await notifier().deliver(), 0);
    let ev = (await call(client, 'list_notifications', { limit: 1 })).data[0];
    assert.equal(ev.deliveries[0].state, 'queued', '서버 오류는 나중에 다시 보낸다');
    assert.equal(ev.deliveries[0].attempts, 1);
    status = 404;
    notifier().db?.prepare("UPDATE notify_deliveries SET due_at = 0 WHERE state = 'queued'").run();
    await notifier().deliver();
    ev = (await call(client, 'list_notifications', { limit: 1 })).data[0];
    assert.equal(ev.deliveries[0].state, 'failed', '404는 바로 실패');
    const failures = (await call(client, 'list_notification_webhook_failures')).data;
    assert.equal(failures[0].status, '404');
    status = 200;
    const retried = await call(client, 'retry_notification_webhook_delivery', {
      failureId: failures[0].failureId,
      target_id: failures[0].target_id,
    });
    assert.deepEqual(retried.data, { queued: true });
    assert.equal(await notifier().deliver(), 1);
    await client.close();
  });

  it('Bearer와 디스코드 웹훅: 주소 검사', async () => {
    const { client } = await connectAgent(app, 'write');
    assert.equal(
      (await call(client, 'set_notification_webhook', { provider: 'bearer', url: 'https://hooks.example.com/t', secret: 'short' })).error,
      true,
    );
    const ok = await call(client, 'set_notification_webhook', {
      provider: 'bearer',
      url: 'https://hooks.example.com/t',
      secret: 'bearer-key-0123456789',
    });
    assert.equal(ok.data.verified, false);
    assert.equal(
      (await call(client, 'set_notification_webhook', { provider: 'discord', url: 'https://evil.example.com/api/webhooks/1' })).error,
      true,
    );
    assert.equal(
      (await call(client, 'set_notification_webhook', { provider: 'bearer', url: 'https://127.0.0.1/x', secret: 'bearer-key-0123456789' }))
        .error,
      true,
      '숫자 주소는 거절',
    );
    const disc = await call(client, 'set_notification_webhook', { provider: 'discord', url: 'https://discord.com/api/webhooks/1/abc' });
    sent.length = 0;
    await call(client, 'test_notification_webhook', { target_id: disc.data.target_id });
    const d = JSON.parse((sent.at(-1) as Sent).body);
    assert.ok(d.content.includes('hkwallet') && d.allowed_mentions.parse.length === 0);
    await call(client, 'test_notification_webhook', { provider: 'bearer' });
    assert.equal((sent.at(-1) as Sent).headers.Authorization, 'Bearer bearer-key-0123456789');
    assert.equal((await call(client, 'remove_notification_webhook', { provider: 'bearer' })).data.removed, true);
    await client.close();
  });

  it('MCP events: 구독하면 서명된 알림을 받고, 앱 연결을 끊으면 구독도 사라진다', async () => {
    const { client } = await connectAgent(app, 'read');
    const list = await client.request({ method: 'events/list' }, z.any());
    assert.ok(list.events.some((e: J) => e.name === 'tools.list_changed') && list.events.length === 14);
    const secret = generateWebhookSecret();
    const params = { name: 'tools.list_changed', delivery: { mode: 'webhook', url: 'https://dots.example.com/hook', secret } };
    const sub = await client.request({ method: 'events/subscribe', params }, z.any());
    assert.match(sub.id, /^sub_/);
    assert.ok(Date.parse(sub.refreshBefore) > Date.now());
    await assert.rejects(client.request({ method: 'events/subscribe', params: { ...params, name: 'nope.event' } }, z.any()), /./);
    // 확정본(SEP-3415) 클라이언트: 결과에 resultType이 붙고, 해지할 때 mode 없이 주소만 보낸다.
    const _meta = { 'io.modelcontextprotocol/clientCapabilities': { extensions: { 'io.modelcontextprotocol/events': {} } } };
    const other = { ...params, delivery: { ...params.delivery, url: 'https://final.example.com/hook' } };
    const final = await client.request({ method: 'events/subscribe', params: { ...other, _meta } }, z.any());
    assert.equal(final.resultType, 'complete');
    const gone = { _meta, name: params.name, delivery: { url: 'https://final.example.com/hook' } };
    assert.deepEqual(await client.request({ method: 'events/unsubscribe', params: gone }, z.any()), { resultType: 'complete' });
    await notifier().toolsChanged(['x'], 'v1');
    await notifier().toolsChanged(['x', 'y'], 'v2');
    sent.length = 0;
    await notifier().deliver();
    const got = sent.find((s) => s.url === 'https://dots.example.com/hook') as Sent;
    assert.ok(got, '구독자에게 간다');
    const body = JSON.parse(got.body);
    assert.equal(body.name, 'tools.list_changed');
    assert.equal(body.data.type, 'tools_changed');
    assert.ok(verifyStandardWebhook({ headers: got.headers, body: got.body, secret }), 'Standard Webhooks 서명');
    const conns = (await (await fetch(`${app.web}/api/v1/connections`, { headers: app.owner })).json()) as J[];
    const mine = conns.find((c) => c.events.length);
    assert.equal(mine.events[0].event_name, 'tools.list_changed');
    const res = (await (
      await fetch(`${app.web}/api/v1/connections/revoke`, {
        method: 'POST',
        headers: { ...app.owner, 'Content-Type': 'application/json' },
        body: JSON.stringify({ id: mine.id }),
      })
    ).json()) as J;
    assert.equal(res.event_subscriptions_removed, 1);
    assert.equal(((await notifier().targets()) as unknown as { provider: string }[]).filter((t) => t.provider === 'mcp').length, 0);
    await client.close().catch(() => undefined);
  });

  it('Grok 설정이 끝나면 도구 결과의 할 일 안내가 사라진다', async () => {
    const { client } = await connectAgent(app, 'write', true);
    const r = await client.callTool({ name: 'list_categories', arguments: {} });
    assert.equal((r.content as unknown[]).length, 1, 'Grok 루틴을 앞에서 확인했으니 붙지 않는다');
    await client.close();
  });

  it('Paseo Hub 웹훅과 웹훅 없는 앱의 안 읽은 알림', async () => {
    const { client } = await connectAgent(app, 'write');
    const paseo = await call(client, 'set_notification_webhook', {
      provider: 'paseo',
      url: 'https://hub.example.com/hook',
      secret: 'paseo-key-0123456789',
    });
    assert.equal(paseo.error, false);
    sent.length = 0;
    assert.equal((await call(client, 'test_notification_webhook', { target_id: paseo.data.target_id })).data.ok, true);
    assert.equal((sent.at(-1) as Sent).headers.Authorization, 'Bearer paseo-key-0123456789');
    const first = (await call(client, 'list_unread_activity', { limit: 100 })).data;
    assert.ok(first.events.length > 0 && first.events[0].kind_label);
    assert.equal((await call(client, 'list_unread_activity', {})).data.events.length, 0, '읽은 알림은 다시 나오지 않는다');
    await notifier().emit('security', '시험', '본문');
    const peek = (await call(client, 'list_unread_activity', { markRead: false })).data;
    assert.equal(peek.events.length, 1);
    assert.equal(peek.events[0].title, '시험');
    // markRead=false여도(Meta Muse가 이렇게 부른다) 같은 연결은 같은 알림을 다시 받지 않는다. 웹 화면에서는 안 읽은 채로 남는다.
    assert.equal((await call(client, 'list_unread_activity', { markRead: false })).data.events.length, 0);
    assert.ok((await notifier().unread(100, false)).events.some((e: J) => e.title === '시험'));
    await client.close();
  });

  it('안 읽은 알림은 연결마다 따로: 한 앱이 읽어도 다른 앱은 받고, 종류·프로필로 거르고, 자기 연결 알림은 빼고 준다', async () => {
    const a = await connectAgent(app, 'read');
    const b = await connectAgent(app, 'read');
    await call(a.client, 'list_unread_activity', { limit: 100 });
    await call(b.client, 'list_unread_activity', { limit: 100 });
    const n = notifier();
    await n.emit('trade', '코인 추세20 KRW-BTC 체결', '매수', { symbol: 'KRW-BTC', profile: '코인 추세20' }, 'pt1');
    await n.emit('trade', '주식 RSI 005930 체결', '매수', { symbol: '005930' }, 'pt2'); // 예전 알림처럼 data에 프로필이 없다
    await n.emit('large_expense', '큰 지출 500,000원', '가구', {}, 'pt3');
    const ra = (await call(a.client, 'list_unread_activity', { markRead: false })).data;
    assert.deepEqual(
      ra.events.map((e: J) => e.kind),
      ['trade', 'trade', 'large_expense'],
    );
    assert.equal((await call(a.client, 'list_unread_activity', {})).data.events.length, 0, 'a는 다시 받지 않는다');
    const onlyTrade = (await call(b.client, 'list_unread_activity', { profile: '주식 RSI' })).data;
    assert.deepEqual(
      onlyTrade.events.map((e: J) => e.title),
      ['주식 RSI 005930 체결'],
      'b는 a가 읽은 것과 상관없이 받는다',
    );
    assert.equal((await call(b.client, 'list_unread_activity', {})).data.events.length, 0, '거른 것도 지나간 것으로 친다');
    await n.emit('trade', '코인 추세20 KRW-ETH 체결', '매도', { symbol: 'KRW-ETH', profile: '코인 추세20' }, 'pt4');
    await n.emit('security', '인증 실패 5건', '...', {}, 'pt5');
    const kinds = (await call(b.client, 'list_unread_activity', { kinds: ['security'] })).data;
    assert.deepEqual(
      kinds.events.map((e: J) => e.kind),
      ['security'],
    );
    // 자기 자신이 연결된 알림은 그 앱에게 주지 않는다
    const me = String(
      ((await app.ledger.get("SELECT actor FROM activity WHERE action = 'tool:list_unread_activity' ORDER BY id DESC LIMIT 1")) as J).actor,
    ).slice(4);
    await n.emit('agent_connected', `외부 에이전트 연결: ${me}`, '...', { client: me }, 'pt6');
    await n.emit('agent_connected', '외부 에이전트 연결: Other', '...', { client: 'Other' }, 'pt7');
    const own = (await call(a.client, 'list_unread_activity', { kinds: ['agent_connected'] })).data;
    assert.deepEqual(
      own.events.map((e: J) => e.data.client),
      ['Other'],
    );
    await a.client.close();
    await b.client.close();
  });

  it('hkaimcp 이름(types, events)도 kinds처럼 받는다: 종류 id나 이벤트 이름, 모르는 값은 쓸 수 있는 값을 알려 준다', async () => {
    const c = await connectAgent(app, 'write');
    await call(c.client, 'list_unread_activity', { limit: 100 });
    const n = notifier();
    await n.emit('large_expense', '큰 지출 900,000원', '노트북', {}, 'ty1');
    await n.emit('security', '인증 실패 3건', '...', {}, 'ty2');
    await n.emit('trade', '코인 KRW-BTC 체결', '매수', { symbol: 'KRW-BTC' }, 'ty3');
    const peek = async (args: J) =>
      (await call(c.client, 'list_unread_activity', { ...args, markRead: false })).data.events.map((e: J) => e.kind);
    assert.deepEqual(
      await peek({ types: ['expense.large', 'security'] }),
      ['large_expense', 'security'],
      '이벤트 이름과 종류 id를 섞어도 된다',
    );
    // 걸러진 것도 지나간 것으로 치므로, 새 알림으로 다시 확인한다
    await n.emit('trade', '코인 KRW-ETH 체결', '매도', { symbol: 'KRW-ETH' }, 'ty4');
    await n.emit('security', '인증 실패 1건', '...', {}, 'ty5');
    assert.deepEqual(await peek({ types: ['trade.filled'] }), ['trade']);
    const bad = await call(c.client, 'list_unread_activity', { types: ['expense'] });
    assert.equal(bad.error, true);
    assert.match(bad.data, /모르는 알림 종류: expense.*large_expense.*expense\.large/);
    const set = await call(c.client, 'set_unread_activity_events', { events: ['expense.large', 'security'] });
    assert.deepEqual(set.data.kinds, ['large_expense', 'security']);
    assert.deepEqual((await call(c.client, 'set_unread_activity_events', { events: [] })).data.kinds, null, '빈 목록은 전부');
    await call(c.client, 'set_unread_activity_events', { events: ['security'] });
    assert.deepEqual((await call(c.client, 'set_unread_activity_events', { profiles: null })).data.kinds, ['security'], '빼면 그대로');
    await c.client.close();
  });

  it('받을 알림: 앱마다 저장한 종류·프로필만 받고, 다른 앱은 그대로, 웹 화면에서도 정하고, 연결을 끊으면 지운다', async () => {
    const muse = await connectAgent(app, 'write');
    const grok = await connectAgent(app, 'read');
    for (const c of [muse, grok]) await call(c.client, 'list_unread_activity', { limit: 100 });
    const set = await call(muse.client, 'set_unread_activity_events', { kinds: ['trade', 'security'], profiles: ['코인 추세20'] });
    assert.deepEqual(set.data, { kinds: ['trade', 'security'], profiles: ['코인 추세20'] });
    const n = notifier();
    await n.emit('trade', '코인 추세20 KRW-BTC 체결', '매수', { symbol: 'KRW-BTC', profile: '코인 추세20' }, 'rv1');
    await n.emit('trade', '주식 RSI 005930 체결', '매수', { symbol: '005930', profile: '주식 RSI' }, 'rv2');
    await n.emit('large_expense', '큰 지출', '가구', {}, 'rv3');
    await n.emit('security', '인증 실패', '...', {}, 'rv4');
    const titles = async (c: typeof muse) => (await call(c.client, 'list_unread_activity', {})).data.events.map((e: J) => e.title);
    assert.deepEqual(await titles(muse), ['코인 추세20 KRW-BTC 체결', '인증 실패']);
    assert.deepEqual(await titles(grok), ['코인 추세20 KRW-BTC 체결', '주식 RSI 005930 체결', '큰 지출', '인증 실패']);
    // 웹 화면: 연결 목록에 보이고, 바꿀 수 있다
    const jsonH = { ...app.owner, 'Content-Type': 'application/json' };
    const conns = await (await fetch(`${app.web}/api/v1/connections`, { headers: app.owner })).json();
    const mine = conns.find((c: J) => c.receives?.profiles?.[0] === '코인 추세20');
    assert.ok(mine, '연결 목록에 받을 알림이 보인다');
    const r = await fetch(`${app.web}/api/v1/connections/receives`, {
      method: 'POST',
      headers: jsonH,
      body: JSON.stringify({ grant: mine.id, kinds: null }),
    });
    assert.deepEqual(await r.json(), { kinds: null, profiles: ['코인 추세20'] });
    const bad = await fetch(`${app.web}/api/v1/connections/receives`, {
      method: 'POST',
      headers: jsonH,
      body: JSON.stringify({ grant: mine.id, kinds: ['nope'] }),
    });
    assert.equal(bad.status, 400);
    // 웹·CLI에서 부르면(연결 없음) 쓸 수 없다
    await assert.rejects(app.registry.call('set_unread_activity_events', { kinds: null }, 'cli:test'), /MCP로 연결한 앱에서만/);
    // 연결을 끊으면 저장한 것도 지운다
    await fetch(`${app.web}/api/v1/connections/revoke`, { method: 'POST', headers: jsonH, body: JSON.stringify({ id: mine.id }) });
    assert.deepEqual(await n.receives(`grant:${mine.id}`), { kinds: null, profiles: null });
    await muse.client.close().catch(() => {});
    await grok.client.close();
  });

  it('웹훅 받는 곳마다 받을 종류를 고르면 그 종류만 보낸다', async () => {
    const { client } = await connectAgent(app, 'write');
    await flush();
    const grok = await n0().targetFor('grok');
    const r = await call(client, 'configure_notification_webhook', { target_id: grok, kinds: ['security'] });
    assert.deepEqual(r.data.kinds, ['security']);
    const big = await n0().emit('large_expense', '큰 지출 A', '...', {}, 'tk1');
    const sec = await n0().emit('security', '보안 A', '...', {}, 'tk2');
    await n0().deliver();
    const to = async (id: string | null) => ((await n0().history(200)).find((e) => e.id === id)?.deliveries ?? []).map((d) => d.target_id);
    assert.ok(!(await to(big)).includes(grok), '고르지 않은 종류는 그 받는 곳에 보내지 않는다');
    assert.ok((await to(sec)).includes(grok));
    await call(client, 'configure_notification_webhook', { target_id: grok, kinds: null });
    await client.close();
  });

  it('연결 키: 만들고, MCP에 쓰고, 끊는다', async () => {
    const jsonH = { ...app.owner, 'Content-Type': 'application/json' };
    const k = (await (
      await fetch(`${app.web}/api/v1/keys`, { method: 'POST', headers: jsonH, body: JSON.stringify({ name: 'Claude Code' }) })
    ).json()) as J;
    assert.match(k.key, /^hkw_key_/);
    const list = (await (await fetch(`${app.web}/api/v1/keys`, { headers: app.owner })).json()) as J[];
    assert.equal(list[0].name, 'Claude Code');
    assert.ok(!JSON.stringify(list).includes(k.key), '키 값은 다시 보여 주지 않는다');
    const mcp = (auth: string) =>
      fetch(`${app.mcp}/mcp`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${auth}`, 'Content-Type': 'application/json', Accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      });
    const ok = await mcp(k.key);
    assert.equal(ok.status, 200, '공개 MCP 주소에서도 연결 키를 받는다');
    assert.ok(((await ok.json()) as J).result.tools.length > 20);
    assert.ok((await app.ledger.activity({ limit: 50 })).items.some((x) => x.actor === 'mcp:key Claude Code'));
    assert.equal((await mcp('hkw_key_wrong')).status, 401);
    const del = (await (
      await fetch(`${app.web}/api/v1/keys/delete`, { method: 'POST', headers: jsonH, body: JSON.stringify({ id: k.id }) })
    ).json()) as J;
    assert.equal(del.removed, true);
    assert.equal((await mcp(k.key)).status, 401, '끊은 키는 쓸 수 없다');
    assert.equal(
      (await fetch(`${app.web}/api/v1/keys`, { method: 'POST', headers: { ...jsonH, Origin: 'https://evil.example' }, body: '{}' })).status,
      403,
    );
  });
});

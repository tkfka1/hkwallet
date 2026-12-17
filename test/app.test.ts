import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import { loadConfig } from '../src/config.ts';
import { accessToken, connectAgent, OWNER, OWNER_PASSWORD, startApp } from './helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: 응답 JSON을 느슨하게 읽는 테스트 도우미
type J = any;
const text = (result: unknown) => (result as { content: { text: string }[] }).content[0]?.text ?? '';

describe('웹 호스트: Access 로그인, API, 화면', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  before(async () => {
    app = await startApp();
  });
  after(() => app.close());

  const json = { 'Content-Type': 'application/json' };

  it('Access 토큰이 없거나 틀리면 화면과 API 모두 401이고 기록이 남는다', async () => {
    assert.equal((await fetch(`${app.web}/`)).status, 401);
    const r = await fetch(`${app.web}/api/v1/accounts`, { headers: { 'Cf-Access-Jwt-Assertion': accessToken({ aud: ['other'] }) } });
    assert.equal(r.status, 401);
    assert.match(((await r.json()) as { error: string }).error, /다시 로그인/);
    const denied = (await app.ledger.activity({ status: 'denied' })).items.filter((x) => x.action === 'access:rejected');
    assert.ok(denied.length >= 2);
    assert.equal((await fetch(`${app.web}/healthz`)).status, 200); // 상태 확인은 로그인 없이
  });

  it('화면은 CSP와 함께 오고, app.js 주소에 내용 해시가 붙는다', async () => {
    const r = await fetch(`${app.web}/`, { headers: app.owner });
    assert.equal(r.status, 200);
    assert.match(r.headers.get('content-security-policy') ?? '', /frame-ancestors 'none'/);
    assert.match(await r.text(), /\/static\/app\.js\?v=[0-9a-f]{10}"/);
    assert.equal(
      (await fetch(`${app.web}/static/app.js`, { headers: app.owner })).headers.get('content-type'),
      'text/javascript; charset=utf-8',
    );
    assert.equal((await fetch(`${app.web}/static/nope.js`, { headers: app.owner })).status, 404);
  });

  it('쓰기는 같은 주소에서 보낸 JSON만 받는다', async () => {
    const body = JSON.stringify({ name: '국민 입출금', kind: 'bank', opening_balance: '1,000,000' });
    assert.equal(
      (
        await fetch(`${app.web}/api/v1/tools/add_account`, {
          method: 'POST',
          headers: { 'Cf-Access-Jwt-Assertion': accessToken(), Cookie: app.owner.Cookie, ...json },
          body,
        })
      ).status,
      403,
      'Origin 없음',
    );
    assert.equal(
      (
        await fetch(`${app.web}/api/v1/tools/add_account`, {
          method: 'POST',
          headers: { ...app.owner, 'Content-Type': 'text/plain' },
          body,
        })
      ).status,
      415,
    );
    assert.equal(
      (
        await fetch(`${app.web}/api/v1/tools/add_account`, {
          method: 'POST',
          headers: { ...app.owner, Origin: 'https://evil.example', ...json },
          body,
        })
      ).status,
      403,
    );
    const ok = await fetch(`${app.web}/api/v1/tools/add_account`, { method: 'POST', headers: { ...app.owner, ...json }, body });
    assert.equal(ok.status, 200);
    assert.deepEqual(await ok.json(), { id: 1 });
    const dup = await fetch(`${app.web}/api/v1/tools/add_account`, { method: 'POST', headers: { ...app.owner, ...json }, body });
    assert.equal(dup.status, 400);
    assert.match(((await dup.json()) as { error: string }).error, /같은 이름의 계좌/);
  });

  it('조회 API와 화면이 쓰는 모양', async () => {
    await fetch(`${app.web}/api/v1/tools/add_transaction`, {
      method: 'POST',
      headers: { ...app.owner, ...json },
      body: JSON.stringify({ account: '국민 입출금', date: '2026-12-01', amount: -12000, payee: '카페', category: null }),
    });
    const get = async (path: string) => (await fetch(`${app.web}/api/v1/${path}`, { headers: app.owner })).json() as Promise<J>;
    const accounts = await get('accounts');
    assert.equal(accounts[0].name, '국민 입출금');
    assert.equal(accounts[0].balance, '988000');
    assert.equal(accounts[0].kind_label, '은행');
    const tx = await get('transactions?limit=5');
    assert.equal(tx.items.length, 1);
    assert.equal(tx.more, false);
    assert.equal(tx.items[0].amount, '-12000');
    const summary = await get('summary');
    assert.equal(summary.net_worth.net_worth, '988000');
    assert.equal(summary.uncategorized, 1);
    assert.equal((await get('cashflow?month=2026-12')).expense, '-12000');
    assert.equal((await fetch(`${app.web}/api/v1/nope`, { headers: app.owner })).status, 404);
    assert.equal(
      (await fetch(`${app.web}/api/v1/tools/list_accounts`, { method: 'POST', headers: { ...app.owner, ...json }, body: '{}' })).status,
      404,
      '조회 도구는 쓰기 주소로 못 부른다',
    );
  });

  it('모든 요청이 활동 기록에 남는다(조회 포함, 비밀값 제외)', async () => {
    const log = (await app.ledger.activity({ limit: 200 })).items;
    const actions = log.map((x) => x.action);
    assert.ok(actions.includes('tool:add_account') && actions.includes('api:GET accounts') && actions.includes('api:GET summary'));
    const add = log.find((x) => x.action === 'tool:add_account' && x.status === 'ok');
    assert.equal(add?.actor, `web:${OWNER}`);
    assert.equal(add?.channel, 'web');
  });
});

describe('소유자 로그인: 처음에 비밀번호를 정하고, 그 뒤로는 로그인', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  before(async () => {
    app = await startApp();
  });
  after(() => app.close());
  const form = (fields: Record<string, string>, headers: Record<string, string> = app.accessOnly) =>
    ({
      method: 'POST',
      redirect: 'manual',
      headers: { ...headers, 'Content-Type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams(fields),
    }) as RequestInit;

  it('로그인 없이는 화면도 API도 못 연다', async () => {
    const page = await fetch(`${app.web}/#/home`, { headers: app.accessOnly, redirect: 'manual' });
    assert.equal(page.status, 303);
    assert.match(page.headers.get('location') ?? '', /^\/login\?next=/);
    const r = await fetch(`${app.web}/api/v1/summary`, { headers: app.accessOnly });
    assert.equal(r.status, 401);
    assert.equal(((await r.json()) as J).login, true);
    assert.equal((await fetch(`${app.web}/static/app.js`, { headers: app.accessOnly })).status, 200, '화면 파일은 로그인 화면에도 쓴다');
    assert.equal((await fetch(`${app.web}/api/v1/summary`, { headers: app.owner })).status, 200);
  });

  it('비밀번호는 한 번만 정한다', async () => {
    const again = await fetch(`${app.web}/setup`, form({ password: 'another-password', confirm: 'another-password' }));
    assert.equal(again.status, 303);
    assert.equal(again.headers.get('location'), '/login');
    assert.equal((await fetch(`${app.web}/setup`, { headers: app.accessOnly, redirect: 'manual' })).headers.get('location'), '/login');
  });

  it('맞는 비밀번호로 로그인하고, 틀리면 거절하고, 5번 틀리면 잠깐 막는다', async () => {
    const ok = await fetch(`${app.web}/login`, form({ password: OWNER_PASSWORD, next: '/#/invest' }));
    assert.equal(ok.status, 303);
    assert.equal(ok.headers.get('location'), '/#/invest');
    const cookie = (ok.headers.get('set-cookie') ?? '').split(';')[0] as string;
    assert.match(ok.headers.get('set-cookie') ?? '', /HttpOnly; SameSite=Lax/);
    assert.equal((await fetch(`${app.web}/api/v1/summary`, { headers: { ...app.accessOnly, Cookie: cookie } })).status, 200);
    const evil = await fetch(`${app.web}/login`, form({ password: OWNER_PASSWORD, next: '//evil.example/' }));
    assert.equal(evil.headers.get('location'), '/', '바깥 주소로는 보내지 않는다');
    const other = { ...app.accessOnly, 'X-Forwarded-For': '203.0.113.9' };
    for (let i = 0; i < 5; i++) assert.equal((await fetch(`${app.web}/login`, form({ password: 'wrong-password' }, other))).status, 400);
    assert.equal((await fetch(`${app.web}/login`, form({ password: OWNER_PASSWORD }, other))).status, 400, '맞아도 잠깐 막힌다');
    assert.equal(
      (await fetch(`${app.web}/login`, form({ password: OWNER_PASSWORD }, { ...app.accessOnly, Origin: 'https://evil.example' }))).status,
      400,
    );
    // 로그아웃하면 그 세션은 끝난다
    const out = await fetch(`${app.web}/logout`, { method: 'POST', redirect: 'manual', headers: { ...app.accessOnly, Cookie: cookie } });
    assert.equal(out.status, 303);
    assert.equal((await fetch(`${app.web}/api/v1/summary`, { headers: { ...app.accessOnly, Cookie: cookie } })).status, 401);
    const acts = (await app.ledger.activity({ limit: 100 })).items.map((x) => `${x.action}:${x.status}`);
    assert.ok(
      acts.includes('owner:setup:ok') &&
        acts.includes('owner:login:ok') &&
        acts.includes('owner:login:denied') &&
        acts.includes('owner:logout:ok'),
    );
    assert.ok(!JSON.stringify(await app.ledger.activity({ limit: 200 })).includes(OWNER_PASSWORD), '비밀번호는 기록에 남지 않는다');
  });

  it('비밀번호를 바꾸면 다른 세션은 모두 끝난다', async () => {
    const login = async (pw: string) =>
      ((await fetch(`${app.web}/login`, form({ password: pw }))).headers.get('set-cookie') ?? '').split(';')[0] as string;
    const a = await login(OWNER_PASSWORD);
    const b = await login(OWNER_PASSWORD);
    const change = (cookie: string, body: object) =>
      fetch(`${app.web}/api/v1/owner/password`, {
        method: 'POST',
        headers: { ...app.accessOnly, Cookie: cookie, 'Content-Type': 'application/json' },
        body: JSON.stringify(body),
      });
    assert.equal((await change(a, { current: 'nope', password: 'new-password-1', confirm: 'new-password-1' })).status, 400);
    assert.equal((await change(a, { current: OWNER_PASSWORD, password: 'short', confirm: 'short' })).status, 400);
    const r = await change(a, { current: OWNER_PASSWORD, password: 'new-password-1', confirm: 'new-password-1' });
    assert.equal(r.status, 200);
    const fresh = (r.headers.get('set-cookie') ?? '').split(';')[0] as string;
    assert.equal(
      (await fetch(`${app.web}/api/v1/summary`, { headers: { ...app.accessOnly, Cookie: b } })).status,
      401,
      '다른 기기는 로그아웃',
    );
    assert.equal((await fetch(`${app.web}/api/v1/summary`, { headers: { ...app.accessOnly, Cookie: fresh } })).status, 200);
    assert.equal((await fetch(`${app.web}/login`, form({ password: OWNER_PASSWORD }))).status, 400, '옛 비밀번호는 안 된다');
    assert.ok(await login('new-password-1'));
  });
});

describe('MCP 호스트: 공개, OAuth, 도구', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  before(async () => {
    app = await startApp({ mcpToken: 'static-token-123456' });
  });
  after(() => app.close());

  it('MCP 호스트에는 OAuth와 /mcp 말고 아무것도 없다', async () => {
    for (const path of ['/', '/api/v1/accounts', '/oauth/consent?request=x', '/static/app.js', '/healthz-not']) {
      assert.equal((await fetch(`${app.mcp}${path}`)).status, 404, path);
    }
    assert.equal((await fetch(`${app.mcp}/.well-known/oauth-protected-resource/mcp`)).status, 200);
    assert.equal((await fetch(`${app.mcp}/.well-known/oauth-authorization-server`)).status, 200);
  });

  it('토큰 없이 /mcp를 부르면 안내와 함께 401이고, 기록에 남는다', async () => {
    const r = await fetch(`${app.mcp}/mcp`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    assert.equal(r.status, 401);
    assert.match(r.headers.get('www-authenticate') ?? '', /resource_metadata=/);
    assert.ok((await app.ledger.activity({ status: 'denied' })).items.some((x) => x.action === 'mcp:unauthorized'));
  });

  it('고정 토큰은 공개 MCP 호스트에서 받지 않는다', async () => {
    const headers = {
      Authorization: 'Bearer static-token-123456',
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
    };
    const msg = JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' });
    assert.equal((await fetch(`${app.mcp}/mcp`, { method: 'POST', headers, body: msg })).status, 401);
    const internal = await fetch(`${app.web}/mcp`, { method: 'POST', headers: { ...headers, ...app.owner }, body: msg });
    assert.equal(internal.status, 200);
    assert.equal(((await internal.json()) as { result: { tools: unknown[] } }).result.tools.length > 20, true);
    assert.equal(
      (await fetch(`${app.web}/mcp`, { method: 'POST', headers, body: msg })).status,
      401,
      '웹 호스트는 Access 로그인도 있어야 한다',
    );
  });

  const connect = (scopes: 'read' | 'write', notify = false) => connectAgent(app, scopes, notify);

  it('조회만 허용하면 쓰기 도구는 보이지도 않는다', async () => {
    const { client } = await connect('read');
    const names = (await client.listTools()).tools.map((t) => t.name);
    assert.ok(names.includes('get_net_worth') && names.includes('list_transactions'));
    assert.ok(!names.includes('add_transaction') && !names.includes('delete_transaction') && !names.includes('close_account'));
    const denied = await client.callTool({ name: 'add_account', arguments: { name: 'x', kind: 'bank' } });
    assert.equal(denied.isError, true);
    assert.ok((await app.ledger.activity({ status: 'denied' })).items.some((x) => x.action === 'tool:add_account'));
    await client.close();
  });

  it('조회와 수정을 허용하면 장부를 고칠 수 있고, 연결이 목록에 나온다', async () => {
    const { client } = await connect('write');
    const tools = (await client.listTools()).tools;
    assert.ok(tools.find((t) => t.name === 'delete_transaction')?.annotations?.destructiveHint);
    assert.ok(tools.find((t) => t.name === 'get_net_worth')?.annotations?.readOnlyHint);
    const added = await client.callTool({
      name: 'add_account',
      arguments: { name: '토스증권', kind: 'brokerage', opening_balance: '5,000' },
    });
    assert.equal(added.isError, false);
    assert.deepEqual(JSON.parse(text(added)), { id: 1 });
    const tx = await client.callTool({
      name: 'add_transaction',
      arguments: { account: '토스증권', date: '2026-12-02', amount: '-1,500', payee: '수수료' },
    });
    assert.equal(tx.isError, false);
    const worth = JSON.parse(text(await client.callTool({ name: 'get_net_worth', arguments: {} })));
    assert.equal(worth.accounts[0].balance, '3500'); // 증권 계좌도 평가액이 없으면 시작 잔액 5,000 + 거래 -1,500
    const bad = await client.callTool({ name: 'add_transaction', arguments: { account: '없는 계좌', date: '2026-12-02', amount: 1 } });
    assert.deepEqual([bad.isError, text(bad)], [true, '계좌를 찾을 수 없습니다: 없는 계좌']);
    const unknown = await client.callTool({
      name: 'add_transaction',
      arguments: { account: '토스증권', date: '2026-12-02', amount: 1, extra: 1 },
    });
    assert.equal(unknown.isError, true);

    const log = (await app.ledger.activity({ channel: 'mcp', limit: 100 })).items;
    const mine = log.filter((x) => String(x.actor).startsWith('mcp:Test Agent'));
    assert.ok(mine.some((x) => x.action === 'tool:add_transaction' && x.status === 'ok'));
    assert.ok(mine.some((x) => x.action === 'mcp:initialize') && mine.some((x) => x.action === 'mcp:tools/list'));
    assert.equal(JSON.stringify(log).includes('static-token'), false);

    const conns = (await (await fetch(`${app.web}/api/v1/connections`, { headers: app.owner })).json()) as J[];
    const grant = conns.find((c) => c.scope.includes('write'));
    assert.ok(grant?.active && /Test Agent/.test(grant.label) && typeof grant.last_used === 'number');

    const revoked = await fetch(`${app.web}/api/v1/connections/revoke`, {
      method: 'POST',
      headers: { ...app.owner, 'Content-Type': 'application/json' },
      body: JSON.stringify({ id: grant.id }),
    });
    assert.equal(((await revoked.json()) as { removed: boolean }).removed, true);
    await assert.rejects(client.listTools(), /./);
    await client.close().catch(() => undefined);
  });
});

describe('OAuth 요청 횟수 제한 (hkaimcp 0.4)', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  before(async () => {
    app = await startApp();
  });
  after(() => app.close());

  it('같은 주소에서 클라이언트 등록은 시간당 20번까지 받는다', async () => {
    const register = (ip: string) =>
      fetch(`${app.mcp}/register`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'CF-Connecting-IP': ip },
        body: JSON.stringify({ redirect_uris: ['https://agent.example.com/cb'] }),
      });
    for (let i = 0; i < 20; i++) assert.equal((await register('203.0.113.9')).status, 201);
    const blocked = await register('203.0.113.9');
    assert.equal(blocked.status, 429);
    assert.equal(((await blocked.json()) as { error: string }).error, 'too_many_requests');
    assert.ok(Number(blocked.headers.get('retry-after')) > 0);
    assert.equal((await register('203.0.113.10')).status, 201, '다른 주소는 막히지 않는다');
  });
});

describe('접속 주소: 프록시 헤더는 trustProxy일 때만 믿는다', () => {
  it('trustProxy가 꺼져 있으면 꾸민 X-Forwarded-For 대신 소켓 주소를 기록한다', async () => {
    const app = await startApp({ trustProxy: false });
    try {
      await fetch(`${app.web}/api/v1/summary`, { headers: { ...app.owner, 'X-Forwarded-For': '6.6.6.6', 'CF-Connecting-IP': '6.6.6.6' } });
      const row = (await app.ledger.get("SELECT ip FROM activity WHERE action = 'api:GET summary' ORDER BY id DESC LIMIT 1")) as {
        ip: string;
      };
      assert.notEqual(row.ip, '6.6.6.6');
      assert.match(row.ip, /127\.0\.0\.1/);
    } finally {
      await app.close();
    }
  });
  it('trustProxy가 켜져 있으면(Cloudflare 뒤) CF-Connecting-IP를 기록한다', async () => {
    const app = await startApp({ trustProxy: true });
    try {
      await fetch(`${app.web}/api/v1/summary`, { headers: { ...app.owner, 'CF-Connecting-IP': '203.0.113.9' } });
      const row = (await app.ledger.get("SELECT ip FROM activity WHERE action = 'api:GET summary' ORDER BY id DESC LIMIT 1")) as {
        ip: string;
      };
      assert.equal(row.ip, '203.0.113.9');
    } finally {
      await app.close();
    }
  });
});

describe('설정: trustProxy 기본값', () => {
  it('Access를 쓰면 켜지고, HKWALLET_TRUST_PROXY로 바꿀 수 있다', () => {
    assert.equal(loadConfig({}).trustProxy, false);
    assert.equal(loadConfig({ HKWALLET_ACCESS_ISSUER: 'https://t.cloudflareaccess.com' }).trustProxy, true);
    assert.equal(loadConfig({ HKWALLET_ACCESS_ISSUER: 'https://t.cloudflareaccess.com', HKWALLET_TRUST_PROXY: 'false' }).trustProxy, false);
  });
});

describe('MCP 주소 안내', () => {
  it('화면이 보여 줄 MCP 주소는 설정한 MCP 호스트에서 온다', async () => {
    const app = await startApp();
    try {
      const r = await (await fetch(`${app.web}/api/v1/about`, { headers: app.owner })).json();
      assert.equal(r.mcp_url, `${app.mcp}/mcp`);
    } finally {
      await app.close();
    }
  });
});

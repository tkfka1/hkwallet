import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { after, before, describe, it } from 'node:test';
import { fileURLToPath } from 'node:url';
import { Agent } from '../src/agent.ts';
import { AiCli } from '../src/ai-cli.ts';
import { startApp } from './helpers.ts';

const FAKE = fileURLToPath(new URL('fixtures/fake-claude.mjs', import.meta.url));

describe('구독 AI CLI로 도는 오른쪽 채팅', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  let dir: string;
  const post = (path: string, body: unknown) =>
    fetch(`${app.web}/api/v1/${path}`, {
      method: 'POST',
      headers: { ...app.owner, 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
  before(async () => {
    app = await startApp();
    dir = mkdtempSync(join(tmpdir(), 'hkw-ai-'));
    const cli = new AiCli(dir, { bins: { claude: FAKE, codex: join(dir, 'none'), grok: join(dir, 'none') }, timeoutMs: 20_000 });
    const agent = new Agent(app.registry, { env: {}, cli });
    agent.mcpUrl = `${app.web}/mcp`;
    app.registry.svc.agent = agent;
    process.env.HKWALLET_ENCRYPTION_KEY_TEST = 'must-not-leak';
  });
  after(async () => {
    await app.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('로그인 전에는 503, 기기 로그인 주소를 받고 코드를 넣으면 로그인되고 바로 고른다', async () => {
    let r = await post('chat', { text: '순자산 얼마야' });
    assert.equal(r.status, 503);
    const st = await (await fetch(`${app.web}/api/v1/ai`, { headers: app.owner })).json();
    assert.deepEqual(
      st.providers.map((p: { id: string; installed: boolean }) => [p.id, p.installed]),
      [
        ['claude', true],
        ['codex', false],
        ['grok', false],
      ],
    );
    r = await post('ai/login', { cli: 'claude' });
    const l = await r.json();
    assert.equal(l.url, 'https://claude.ai/oauth/authorize?code=true&state=abc');
    assert.equal(l.needs_code, true);
    r = await post('ai/code', { cli: 'claude', code: 'good-code' });
    assert.equal(r.status, 200, await r.clone().text());
    const info = await (await fetch(`${app.web}/api/v1/agent`, { headers: app.owner })).json();
    assert.equal(info.configured, true);
    assert.equal(info.cli, 'claude');
    // 코드는 기록에 남지 않는다
    const logged = await app.ledger.all("SELECT detail FROM activity WHERE action = 'api:POST ai/code'");
    assert.ok(logged.length && !JSON.stringify(logged).includes('good-code'));
  });

  it('조회 도구는 CLI가 MCP로 불러 실행하고, 대화가 이어진다', async () => {
    await app.ledger.addAccount('월급통장', 'bank', { openingBalance: 1500000, actor: 'test' });
    let r = await post('chat', { text: '안녕' });
    const t0 = await r.json();
    r = await post('chat', { session: t0.session, text: '순자산 얼마야' });
    const t = await r.json();
    assert.equal(r.status, 200, JSON.stringify(t));
    assert.equal(t.done, true);
    assert.deepEqual(
      t.events.map((e: { type: string; name?: string }) => [e.type, e.name ?? '']),
      [
        ['tool', 'get_net_worth'],
        ['text', ''],
      ],
    );
    assert.match(t.events[1].text, /순자산은 1500000원입니다\. 이전 대화 있음/);
  });

  it('장부를 고치는 도구는 실행하지 않고 승인 카드로 바꾸고, 허용하면 실행한 뒤 다음 턴으로 알린다', async () => {
    let r = await post('chat', { text: '계좌 하나 만들어줘' });
    const t = await r.json();
    assert.equal(t.done, false);
    const card = t.events.find((e: { type: string }) => e.type === 'approval');
    assert.equal(card.name, 'add_account');
    assert.equal((await app.ledger.accounts()).filter((a: { name: string }) => a.name === '새 통장').length, 0);
    r = await post('chat/decide', { session: t.session, id: card.id, approve: true });
    const d = await r.json();
    assert.equal(r.status, 200, JSON.stringify(d));
    assert.equal(d.events[0].status, 'success');
    assert.equal(d.events.at(-1).text, '계좌를 추가했습니다.');
    assert.equal((await app.ledger.accounts()).filter((a: { name: string }) => a.name === '새 통장').length, 1);
  });

  it('턴이 끝난 토큰과 모르는 토큰은 MCP에 들어오지 못한다', async () => {
    const r = await fetch(`${app.web}/mcp`, {
      method: 'POST',
      headers: { Authorization: `Bearer hkwt_${'a'.repeat(32)}`, 'Content-Type': 'application/json', Origin: app.web },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    assert.notEqual(r.status, 200);
  });

  it('로그아웃하면 로그인 정보를 지우고 채팅은 다시 503', async () => {
    let r = await post('ai/logout', { cli: 'claude' });
    assert.equal(r.status, 200);
    r = await post('chat', { text: '순자산 얼마야' });
    assert.equal(r.status, 503);
  });
});

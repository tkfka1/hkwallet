import assert from 'node:assert/strict';
import { after, before, describe, it } from 'node:test';
import type { Transport } from 'hkaimcp';
import { MUSE_REQUEST } from '../src/apps.ts';
import { Agent, connectAgent, startApp } from './helpers.ts';

// biome-ignore lint/suspicious/noExplicitAny: 응답 JSON을 느슨하게 읽는 테스트 도우미
type J = any;

const DOC = 'https://connectors.muse.ai/oauth/hkwallet-client.json';
const callback = 'http://127.0.0.1:47999/callback';
/** muse.ai에 올라 있다고 치는 client ID metadata document. */
const documents: Transport = async ({ url }) =>
  url.href === DOC
    ? {
        status: 200,
        body: JSON.stringify({
          client_id: DOC,
          client_name: 'Muse',
          redirect_uris: [callback],
          grant_types: ['authorization_code', 'refresh_token'],
          token_endpoint_auth_method: 'none',
        }),
        headers: { 'cache-control': 'max-age=600' } as Record<string, string>,
      }
    : { status: 404, body: '', headers: {} as Record<string, string> };

const text = (r: unknown) => (r as { content: { text: string }[] }).content.map((c) => c.text).join('\n');

describe('Meta Muse', () => {
  let app: Awaited<ReturnType<typeof startApp>>;
  before(async () => {
    app = await startApp({ clientDocuments: { lookup: async () => [{ address: '93.184.216.34', family: 4 }], transport: documents } });
  });
  after(() => app.close());

  const activity = async (action: string) => {
    const r = (await (await fetch(`${app.web}/api/v1/activity?limit=200`, { headers: app.owner })).json()) as J;
    return ((r.items ?? r) as J[]).filter((a) => a.action === action);
  };

  it('signs in with a client ID metadata document on muse.ai, and the consent page says who published it', async () => {
    const meta = (await (await fetch(`${app.mcp}/.well-known/oauth-authorization-server`)).json()) as J;
    assert.equal(meta.client_id_metadata_document_supported, true);
    const { client, consentHtml } = await connectAgent(app, 'read', true, new Agent('Muse', DOC));
    assert.match(consentHtml, /Meta Muse 연결/);
    assert.match(consentHtml, /앱 정보를 올린 곳: <strong>connectors\.muse\.ai<\/strong>/);
    assert.ok(consentHtml.includes(MUSE_REQUEST), '주인이 Muse에게 할 말이 승인 화면에 있다');
    // 처음 접속: 웹훅이 아니라 정기 확인 안내
    assert.match(client.getInstructions() ?? '', /Meta Muse does not receive webhooks/);
    assert.match(client.getInstructions() ?? '', /list_unread_activity/);
    const pending = await client.callTool({ name: 'list_categories', arguments: {} });
    assert.match(text(pending), /Notification setup pending.*recurring scheduled task/s);
    const muse = async () =>
      ((await (await fetch(`${app.web}/api/v1/connections`, { headers: app.owner })).json()) as J[]).find((c) => c.notify === 'muse');
    assert.equal((await muse()).last_poll, null, '연결 화면: 아직 확인 안 함');
    // 한 번 읽으면 설정이 끝난다.
    await client.callTool({ name: 'list_unread_activity', arguments: { limit: 5 } });
    assert.match((await muse()).last_poll, /^\d{4}-\d\d-\d\dT/, '연결 화면: 마지막 확인 시각');
    const done = await client.callTool({ name: 'list_categories', arguments: {} });
    assert.doesNotMatch(text(done), /Notification setup pending/);
    assert.deepEqual(
      { ...(await app.registry.svc.notifier.setup()), lastCheckedAt: 'x' },
      { notifications: 'ready', mode: 'polling', lastCheckedAt: 'x' },
    );
    // 활동 기록에서 어떻게 붙었는지 보인다.
    const [consent] = await activity('oauth:consent');
    assert.equal(consent.detail?.client ?? consent.details?.client, 'metadata document (connectors.muse.ai)');
    assert.equal(consent.detail?.notify ?? consent.details?.notify, 'muse');
    const authorize = (await activity('oauth:authorize'))[0];
    assert.match(JSON.stringify(authorize), /metadata document \(connectors\.muse\.ai\)/);
    await client.close();
  });

  it('an app that registers as "Muse" gets the polling guidance too, but the page does not claim it is Meta Muse', async () => {
    const { client, consentHtml } = await connectAgent(app, 'read', true, new Agent('Muse'));
    assert.doesNotMatch(consentHtml, /Meta Muse 연결/, '이름은 확인할 수 없어 제목에 쓰지 않는다');
    assert.match(consentHtml, /확인되지 않은 정보|Muse 연결/);
    assert.ok(consentHtml.includes(MUSE_REQUEST));
    const register = (await activity('oauth:register'))[0];
    assert.match(JSON.stringify(register), /"redirect_hosts":\["127\.0\.0\.1:47999"\]/);
    assert.match(JSON.stringify(register), /"auth_method":"none"/);
    const init = (await activity('mcp:initialize'))[0];
    assert.match(JSON.stringify(init), /"protocol":"20\d\d-\d\d-\d\d"/);
    await client.close();
  });

  it('a document that is not on muse.ai and does not describe itself is refused', async () => {
    const q = new URLSearchParams({
      response_type: 'code',
      client_id: 'https://connectors.muse.ai/oauth/missing.json',
      redirect_uri: callback,
      code_challenge: 'E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM',
      code_challenge_method: 'S256',
    });
    const r = await fetch(`${app.mcp}/authorize?${q}`, { redirect: 'manual' });
    assert.equal(r.status, 400);
    assert.match(await r.text(), /HTTP 404/);
  });
});

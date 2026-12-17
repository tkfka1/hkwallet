import assert from 'node:assert/strict';
import { generateKeyPairSync, sign } from 'node:crypto';
import type { AddressInfo } from 'node:net';
import { serve } from '@hono/node-server';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import type { OAuthClientInformationMixed, OAuthTokens } from '@modelcontextprotocol/sdk/shared/auth.js';
import { type PostOptions, sqliteStore } from 'hkaimcp';
import { AccessVerifier } from '../src/access.ts';
import { type AppDeps, createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { sqliteDb } from '../src/db.ts';
import { Ledger } from '../src/ledger.ts';
import { Notifier } from '../src/notify.ts';
import { Registry } from '../src/registry.ts';
import { ledgerTools } from '../src/tools/ledger.ts';
import { notifyTools } from '../src/tools/notify.ts';

export const ISS = 'https://team.cloudflareaccess.com';
export const AUD = 'aud-hkwallet';
export const OWNER = 'owner@example.com';
export const OWNER_PASSWORD = 'test-owner-password';
const keys = generateKeyPairSync('rsa', { modulusLength: 2048 });
const jwk = { ...keys.publicKey.export({ format: 'jwk' }), kid: 'k1' };

/** Cloudflare Access가 붙여 줄 JWT를 흉내 낸다. */
export function accessToken(over: Record<string, unknown> = {}): string {
  const now = Math.floor(Date.now() / 1000);
  const h = Buffer.from(JSON.stringify({ alg: 'RS256', kid: 'k1', typ: 'JWT' })).toString('base64url');
  const p = Buffer.from(JSON.stringify({ iss: ISS, aud: [AUD], sub: 'u1', email: OWNER, iat: now, exp: now + 600, ...over })).toString(
    'base64url',
  );
  return `${h}.${p}.${sign('RSA-SHA256', Buffer.from(`${h}.${p}`), keys.privateKey).toString('base64url')}`;
}

/**
 * 진짜 앱을 임의 포트에 띄운다. 웹 호스트는 127.0.0.1, MCP 호스트는 localhost로 달라서 운영처럼 호스트가 갈린다.
 * 장부와 OAuth 저장소는 메모리다.
 */
export async function startApp(
  opts: {
    mcpToken?: string;
    accessRequired?: boolean;
    post?: PostOptions;
    trustProxy?: boolean;
    clientDocuments?: AppDeps['clientDocuments'];
  } = {},
) {
  const ledger = await Ledger.open(':memory:');
  const oauthDb = sqliteDb(':memory:');
  // PostgreSQL로 시험할 때는 로그인·연결 키 표도 장부 DB에 둔다(운영과 같다). OAuth 저장소는 hkaimcp가 따로 시험한다.
  const authDb = ledger.db.kind === 'postgres' ? ledger.db : oauthDb;
  const notifier = await new Notifier(ledger, { ...(opts.post && { post: opts.post }) }).init();
  const registry = (await Registry.create(ledger, { notifier })).add(...ledgerTools, ...notifyTools);
  const access = new AccessVerifier({
    issuer: ISS,
    audience: AUD,
    owners: [OWNER],
    required: opts.accessRequired ?? true,
    fetchKeys: async () => [jwk as never],
  });
  let built: Awaited<ReturnType<typeof createApp>> | undefined;
  const server = serve({
    fetch: (r, env) => (built as Awaited<ReturnType<typeof createApp>>).app.fetch(r, env),
    port: 0,
    hostname: '127.0.0.1',
  });
  await new Promise<void>((resolve) => server.once('listening', resolve));
  const port = (server.address() as AddressInfo).port;
  const web = `http://127.0.0.1:${port}`;
  const mcp = `http://localhost:${port}`;
  const config: Config = {
    webOrigin: web,
    mcpOrigin: mcp,
    dataDir: ':memory:',
    port,
    ownerEmails: [OWNER],
    accessRequired: true,
    tokenPrefix: 'hkw',
    trustProxy: opts.trustProxy ?? true,
    ...(opts.mcpToken && { mcpToken: opts.mcpToken }),
  };
  built = await createApp({
    config,
    ledger,
    registry,
    authDb,
    oauthStore: sqliteStore(oauthDb.raw),
    access,
    ...(opts.clientDocuments && { clientDocuments: opts.clientDocuments }),
  });
  notifier.grants = () => (built as Awaited<ReturnType<typeof createApp>>).oauth.grants('owner');
  // 처음 실행: 소유자 비밀번호를 정하고 그 세션 쿠키로 요청한다.
  const access0 = { 'Cf-Access-Jwt-Assertion': accessToken(), Origin: web };
  const setup = await fetch(`${web}/setup`, {
    method: 'POST',
    redirect: 'manual',
    headers: { ...access0, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ password: OWNER_PASSWORD, confirm: OWNER_PASSWORD, next: '/' }),
  });
  const cookie = (setup.headers.get('set-cookie') ?? '').split(';')[0] as string;
  return {
    ...built,
    ledger,
    registry,
    web,
    mcp,
    /** 소유자가 Access를 거쳐 보내는 요청 */
    owner: { 'Cf-Access-Jwt-Assertion': accessToken(), Origin: web, Cookie: cookie },
    /** Access만 거치고 비밀번호 로그인은 안 한 요청 */
    accessOnly: access0,
    close: () =>
      new Promise<void>((resolve) =>
        server.close(async () => {
          await ledger.close();
          await oauthDb.close();
          resolve();
        }),
      ),
  };
}

const callback = 'http://127.0.0.1:47999/callback';

/** 공식 SDK로 OAuth 연결하는 앱(Claude, ChatGPT, Grok Bot, Cursor가 하는 것). */
export class Agent implements OAuthClientProvider {
  redirectUrl = callback;
  /** Set to sign in with a client ID metadata document instead of registering. */
  clientMetadataUrl?: string;
  constructor(name = 'Test Agent', clientMetadataUrl?: string) {
    this.clientMetadata.client_name = name;
    if (clientMetadataUrl) this.clientMetadataUrl = clientMetadataUrl;
  }
  clientMetadata = {
    client_name: 'Test Agent',
    redirect_uris: [callback],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  authorizationUrl?: URL;
  #client?: OAuthClientInformationMixed;
  #tokens?: OAuthTokens;
  #verifier = '';
  clientInformation = () => this.#client;
  saveClientInformation(info: OAuthClientInformationMixed) {
    this.#client = info;
  }
  tokens = () => this.#tokens;
  saveTokens(tokens: OAuthTokens) {
    this.#tokens = tokens;
  }
  redirectToAuthorization(url: URL) {
    this.authorizationUrl = url;
  }
  saveCodeVerifier(verifier: string) {
    this.#verifier = verifier;
  }
  codeVerifier = () => this.#verifier;
}

export async function connectAgent(
  app: Awaited<ReturnType<typeof startApp>>,
  scopes: 'read' | 'write',
  notify = false,
  agent: Agent = new Agent(),
) {
  const mcpUrl = new URL(`${app.mcp}/mcp`);
  let transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: agent });
  await assert.rejects(new Client({ name: 'agent', version: '1' }).connect(transport), /Unauthorized/);
  const authorize = await fetch(agent.authorizationUrl as URL, { redirect: 'manual' });
  assert.equal(authorize.status, 303);
  const consentUrl = new URL(authorize.headers.get('location') ?? '');
  assert.equal(consentUrl.origin, app.web, '승인 화면은 웹 호스트에 있다');
  assert.equal((await fetch(consentUrl)).status, 401, '승인 화면은 Access 로그인이 필요하다');
  const page = await fetch(consentUrl, { headers: app.owner });
  assert.equal(page.status, 200);
  const html = await page.text();
  assert.ok(html.includes(agent.clientMetadata.client_name), '앱 이름이 승인 화면에 보인다');
  assert.doesNotMatch(page.headers.get('content-security-policy') ?? '', /form-action/, '승인하면 앱 주소로 돌아가야 한다');
  const form = new URLSearchParams({
    request: consentUrl.searchParams.get('request') ?? '',
    decision: 'approve',
    access: scopes,
    ...(notify && { notify: 'on' }),
  });
  const approved = await fetch(`${app.web}/oauth/consent`, {
    method: 'POST',
    redirect: 'manual',
    headers: { ...app.owner, 'Content-Type': 'application/x-www-form-urlencoded' },
    body: form,
  });
  assert.equal(approved.status, 303);
  const back = new URL(approved.headers.get('location') ?? '');
  assert.equal(back.origin + back.pathname, callback);
  await transport.finishAuth(back.searchParams.get('code') ?? '');
  transport = new StreamableHTTPClientTransport(mcpUrl, { authProvider: agent });
  const client = new Client({ name: 'agent', version: '1' });
  await client.connect(transport);
  return { client, agent, consentHtml: html };
}

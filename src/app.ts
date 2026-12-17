/**
 * hkwallet 웹 앱 (Hono). 두 호스트를 한 프로세스가 맡는다.
 *
 * - 웹 호스트(HKWALLET_WEB_ORIGIN): Cloudflare Access 로그인(앱이 JWT를 직접 검증) 뒤에 화면, API, OAuth 승인 화면.
 * - MCP 호스트(HKWALLET_MCP_ORIGIN): Access 없이 공개. `/mcp`와 OAuth 경로만 열려 있고 나머지는 404.
 *   MCP는 OAuth 토큰(또는 내부 호스트 한정 고정 토큰)이 있어야 하고, 승인은 웹 호스트에서 소유자가 한다.
 */

import { createHash } from 'node:crypto';
import { readdirSync, readFileSync } from 'node:fs';
import { getConnInfo } from '@hono/node-server/conninfo';
import { WebStandardStreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js';
import { type ClientMetadataDocumentOptions, createOAuthServer, type OAuthStore } from 'hkaimcp';
import { type Context, Hono } from 'hono';
import type { AccessVerifier } from './access.ts';
import { ApiError, createApi } from './api.ts';
import { appName, notifyMode } from './apps.ts';
import type { Config } from './config.ts';
import type { Db } from './db.ts';
import { createApiKeys } from './keys.ts';
import type { Ledger } from './ledger.ts';
import { createMcpServer, INSTRUCTIONS, SCOPES } from './mcp.ts';
import { createOwner, OwnerError } from './owner.ts';
import { APP_CSP, CONSENT_CSP, consentPage, MESSAGE_CSP, messagePage, ownerPage } from './pages.ts';
import type { Registry } from './registry.ts';
import { mapSeq } from './util.ts';

const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string };
const STATIC_DIR = new URL('../public/', import.meta.url);
const TYPES: Record<string, string> = {
  html: 'text/html; charset=utf-8',
  js: 'text/javascript; charset=utf-8',
  css: 'text/css; charset=utf-8',
  svg: 'image/svg+xml',
  png: 'image/png',
  webmanifest: 'application/manifest+json',
};
const MAX_BODY = 8 << 20;

/** 화면 파일을 메모리에 올린다. app.js·app.css 주소에 내용 해시를 붙여 브라우저가 바로 새 파일을 받게 한다. */
function loadStatic(dir: URL): Map<string, { body: Uint8Array; type: string }> {
  const files = new Map<string, { body: Uint8Array; type: string }>();
  try {
    for (const name of readdirSync(dir)) {
      const type = TYPES[name.split('.').pop() ?? ''];
      if (type) files.set(name, { body: readFileSync(new URL(name, dir)), type });
    }
  } catch {
    return files;
  }
  const index = files.get('index.html');
  if (index) {
    let html = Buffer.from(index.body).toString('utf8');
    for (const n of ['app.js', 'app.css']) {
      const f = files.get(n);
      if (f) html = html.replace(`"/static/${n}"`, `"/static/${n}?v=${createHash('sha256').update(f.body).digest('hex').slice(0, 10)}"`);
    }
    files.set('index.html', { body: Buffer.from(html), type: index.type });
  }
  return files;
}

export interface AppDeps {
  config: Config;
  ledger: Ledger;
  registry: Registry;
  /** 로그인 비밀번호·세션·연결 키·연결 사용 시각(hkw_* 표). SQLite면 oauth.db, PostgreSQL이면 장부와 같은 DB */
  authDb: Db;
  /** OAuth 연결 저장소(hkaimcp). SQLite면 oauth.db, PostgreSQL이면 hkaimcp 스키마 */
  oauthStore: OAuthStore;
  access?: AccessVerifier | null;
  /** 시험용: client ID metadata document를 가져오는 방법(DNS, 전송). 운영은 공개 주소에서 직접 가져온다. */
  clientDocuments?: ClientMetadataDocumentOptions;
}

/**
 * 요청한 쪽 주소(활동 기록, OAuth·로그인 횟수 제한). 프록시 헤더는 trustProxy일 때만 믿는다.
 * 그렇지 않으면 아무나 x-forwarded-for를 바꿔 횟수 제한을 피할 수 있다(hkaimcp 0.2.1 템플릿과 같다).
 */
function clientIp(c: Context, trustProxy: boolean): string | null {
  if (trustProxy) {
    const forwarded =
      c.req.header('cf-connecting-ip') ?? c.req.header('x-forwarded-for')?.split(',')[0]?.trim() ?? c.req.header('x-real-ip');
    if (forwarded) return forwarded;
  }
  try {
    return getConnInfo(c).remote.address ?? null;
  } catch {
    return null; // @hono/node-server 밖(단위 시험의 app.fetch)
  }
}

export async function createApp(deps: AppDeps) {
  const { config, ledger, registry, access } = deps;
  const webUrl = new URL(config.webOrigin);
  const mcpUrl = new URL(config.mcpOrigin);
  const splitHosts = webUrl.host !== mcpUrl.host;
  const staticFiles = loadStatic(STATIC_DIR);
  const authDb = deps.authDb;
  const owner = await createOwner(authDb, webUrl.protocol === 'https:');
  const keys = await createApiKeys(authDb, config.tokenPrefix);

  await authDb.exec(
    `CREATE TABLE IF NOT EXISTS hkw_grant_use (grant_id TEXT PRIMARY KEY, last_used ${authDb.kind === 'postgres' ? 'BIGINT' : 'INTEGER'} NOT NULL)`,
  );
  const touch = {
    run: (id: string, at: number) =>
      authDb.run(
        'INSERT INTO hkw_grant_use(grant_id, last_used) VALUES (?, ?) ON CONFLICT(grant_id) DO UPDATE SET last_used = excluded.last_used',
        id,
        at,
      ),
  };
  const used = { get: (id: string) => authDb.get('SELECT last_used FROM hkw_grant_use WHERE grant_id = ?', id) };
  const lastTouch = new Map<string, number>();

  const oauth = createOAuthServer({
    issuer: config.mcpOrigin,
    resource: `${config.mcpOrigin}/mcp`,
    consentUrl: `${config.webOrigin}/oauth/consent`,
    scopes: SCOPES,
    store: deps.oauthStore,
    tokenPrefix: config.tokenPrefix,
    resourceName: 'hkwallet',
    // client_id가 HTTPS 주소인 앱(OAuth Client ID Metadata Documents, MCP 2025-11-25)은 등록 없이 그 문서로 확인한다.
    clientIdMetadataDocuments: deps.clientDocuments ?? true,
  });
  const api = createApi({
    mcpUrl: `${config.mcpOrigin}/mcp`,
    ledger,
    registry,
    oauth,
    lastUsed: async (id) => ((await used.get(id)) as { last_used: number } | undefined)?.last_used ?? null,
  });

  const app = new Hono();
  const host = (c: Context) => (c.req.header('host') ?? '').split(':')[0]?.toLowerCase() ?? '';
  const isMcpHost = (c: Context) => splitHosts && host(c) === mcpUrl.hostname;
  const ipOf = (c: Context) => clientIp(c, config.trustProxy);
  const text = (body: string, status: 200 | 401 | 403 | 404 | 413 | 415 = 200) =>
    new Response(body, { status, headers: { 'Content-Type': 'text/plain; charset=utf-8' } });
  const html = (body: string, status: 200 | 403 | 404 = 200, csp = MESSAGE_CSP) =>
    new Response(body, {
      status,
      headers: { 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': csp, 'Cache-Control': 'no-store' },
    });

  app.use('*', async (c, next) => {
    await next();
    c.header('X-Content-Type-Options', 'nosniff');
    c.header('Referrer-Policy', 'same-origin');
  });

  app.get('/healthz', (c) => c.json({ ok: true }));

  // ---- MCP 호스트: OAuth와 /mcp만 ----
  async function mcp(req: Request, c: Context): Promise<Response> {
    const ip = ipOf(c);
    const authorization = req.headers.get('authorization') ?? undefined;
    // 오른쪽 채팅을 돌리는 구독 CLI: 같은 파드 안에서 그 턴에만 통하는 토큰으로 들어온다(공개 MCP 호스트에서는 받지 않는다).
    const turn = isMcpHost(c) ? undefined : registry.svc.agent?.turnFor(authorization);
    // 고정 토큰은 공개 MCP 호스트가 아닌 내부 주소에서만 받는다.
    const isStatic = Boolean(config.mcpToken) && !isMcpHost(c) && authorization === `Bearer ${config.mcpToken}`;
    // 연결 키: OAuth를 못 하는 앱(Codex CLI, Claude Code, Paseo)이 쓰는 고정 Bearer 키. 연결 화면에서 만들고 끊는다.
    const key = isStatic || turn ? undefined : await keys.authenticate(authorization);
    const grant = isStatic || key || turn ? undefined : await oauth.authenticate(authorization);
    if (!isStatic && !key && !grant && !turn) {
      await ledger.logActivity(
        'mcp',
        'mcp:?',
        'mcp:unauthorized',
        c.req.header('host') ?? '',
        'denied',
        {
          reason: authorization ? '잘못되거나 만료된 토큰' : '토큰 없음',
          user_agent: (req.headers.get('user-agent') ?? '').slice(0, 120),
        },
        ip,
      );
      return oauth.unauthorized(Boolean(authorization));
    }
    if (req.method !== 'POST') return new Response(null, { status: 405, headers: { Allow: 'POST' } });
    let caller: { actor: string; scopes: string[]; subscriber: string; notify?: string | null; turn?: typeof turn };
    if (turn) caller = { actor: 'web-agent', scopes: ['read', 'write'], subscriber: 'agent', turn };
    else if (key) caller = { actor: `mcp:key ${key.name}`, scopes: ['read', 'write'], subscriber: `key:${key.id}` };
    else if (grant) {
      const g = (await oauth.grants('owner')).find((x) => x.id === grant.grantId);
      caller = {
        actor: `mcp:${appName(g?.clientName, g?.redirectLabel)}`,
        scopes: grant.scopes,
        subscriber: `grant:${grant.grantId}`,
        notify: (g?.extra?.notify as string | undefined) ?? null,
      };
      const now = Math.floor(Date.now() / 1000);
      if (now - (lastTouch.get(grant.grantId) ?? 0) > 60) {
        lastTouch.set(grant.grantId, now);
        await touch.run(grant.grantId, now);
      }
    } else caller = { actor: 'mcp', scopes: ['read', 'write'], subscriber: 'key:static' };

    const raw = await req.text();
    if (raw.length > 1024 * 1024) return text('too large', 413);
    let method = '';
    let params: {
      name?: string;
      clientInfo?: { name?: string; version?: string };
      protocolVersion?: unknown;
      capabilities?: Record<string, unknown>;
    } = {};
    try {
      const msg = JSON.parse(raw) as { method?: string; params?: typeof params };
      method = String(msg.method ?? '');
      params = msg.params ?? {};
    } catch {
      /* SDK가 파싱 오류로 답한다 */
    }
    if (method === 'initialize')
      await ledger.logActivity(
        'mcp',
        caller.actor,
        'mcp:initialize',
        `${params.clientInfo?.name ?? ''} ${params.clientInfo?.version ?? ''}`.trim(),
        'ok',
        {
          scopes: caller.scopes,
          // 새 앱(예: Meta Muse)이 어떻게 붙는지 활동 기록에서 볼 수 있게.
          protocol: String(params.protocolVersion ?? '').slice(0, 20),
          capabilities: Object.keys(params.capabilities ?? {}).slice(0, 10),
          user_agent: (req.headers.get('user-agent') ?? '').slice(0, 120),
        },
        ip,
      );
    else if (method === 'tools/list') await ledger.logActivity('mcp', caller.actor, 'mcp:tools/list', '', 'ok', {}, ip);
    else if (method === 'tools/call' && params.name) {
      // 웹훅이 없는 앱(Meta Muse)은 정기 작업으로 안 읽은 알림을 읽는다. 읽은 적이 있으면 알림 설정이 끝난 것으로 본다.
      if (params.name === 'list_unread_activity' && caller.subscriber.startsWith('grant:'))
        await registry.svc.notifier.notePoll(caller.subscriber);
      const t = registry.tools.get(params.name);
      if (!t || !(t.kind === 'read' ? caller.scopes.includes('read') : caller.scopes.includes('write'))) {
        await ledger.logActivity(
          'mcp',
          caller.actor,
          `tool:${params.name}`,
          t?.kind ?? 'unknown',
          'denied',
          { reason: t ? '권한 밖의 도구' : '없는 도구' },
          ip,
        );
      }
    }
    // 주인이 연결 승인 때 「알림 받기」를 골랐는데 아직 설정이 안 됐으면 그것부터 하라고 알린다(kongroo-dot과 같다).
    let instructions = INSTRUCTIONS;
    if (method === 'initialize' && !turn) {
      const st = await registry.svc.notifier.setup();
      if (st && 'steps' in st)
        instructions = `Your owner asked to be notified of hkwallet alerts. Finish this first: ${st.steps.join(' ')} ${INSTRUCTIONS}`;
    }
    const server = createMcpServer(registry, { ...caller, ip }, pkg.version, instructions);
    const transport = new WebStandardStreamableHTTPServerTransport({ enableJsonResponse: true });
    try {
      await server.connect(transport);
      return await transport.handleRequest(new Request(req.url, { method: req.method, headers: req.headers, body: raw }));
    } finally {
      await server.close();
    }
  }

  // OAuth 메타데이터·등록·승인 시작·토큰·폐기는 MCP 호스트(같은 호스트로 쓰면 그 호스트)에서만 받는다.
  app.use('*', async (c, next) => {
    if (splitHosts && !isMcpHost(c)) return next();
    // 접속 주소를 넘기면 hkaimcp가 등록·승인·토큰·폐기 요청 횟수를 주소별로 제한한다(MCP SDK 기본값과 같다).
    const address = ipOf(c);
    const seen = await describeOAuthRequest(c.req.raw);
    const res = await oauth.handle(c.req.raw, address ? { clientAddress: address } : {});
    if (res) {
      const path = new URL(c.req.url).pathname;
      if (path === '/token' || path === '/register' || path === '/revoke' || path === '/authorize') {
        await ledger.logActivity(
          'oauth',
          'oauth:client',
          `oauth:${path.slice(1)}`,
          seen.app,
          res.status < 400 || res.status === 302 || res.status === 303 ? 'ok' : 'error',
          { http: res.status, ...seen.details },
          ipOf(c),
        );
      }
      return res;
    }
    return next();
  });

  // MCP 호스트(또는 호스트가 하나뿐인 개발 환경)의 /mcp는 Access 없이, OAuth 토큰으로 받는다.
  app.use('/mcp', async (c, next) =>
    isMcpHost(c) || !splitHosts || registry.svc.agent?.turnFor(c.req.header('authorization')) ? await mcp(c.req.raw, c) : next(),
  );

  app.use('*', async (c, next) => {
    if (isMcpHost(c)) return text('not found', 404); // MCP 호스트에는 화면과 API가 없다
    return next();
  });

  // ---- 웹 호스트: Cloudflare Access 로그인 ----
  const who = new WeakMap<Request, string>();
  app.use('*', async (c, next) => {
    if (!access) {
      who.set(c.req.raw, 'web');
      return next();
    }
    try {
      const id = await access.verify(c.req.header('cf-access-jwt-assertion'));
      who.set(c.req.raw, id ? `web:${id.email}` : 'web');
      return next();
    } catch (e) {
      const reason = e instanceof Error ? e.message : String(e);
      await ledger.logActivity('web', 'web:?', 'access:rejected', new URL(c.req.url).pathname.slice(0, 120), 'denied', { reason }, ipOf(c));
      return new Response(
        new URL(c.req.url).pathname.startsWith('/api/')
          ? JSON.stringify({ error: reason })
          : html(messagePage('hkwallet', '로그인 필요', reason), 403).body,
        {
          status: 401,
          headers: {
            'Content-Type': new URL(c.req.url).pathname.startsWith('/api/')
              ? 'application/json; charset=utf-8'
              : 'text/html; charset=utf-8',
            'Content-Security-Policy': MESSAGE_CSP,
          },
        },
      );
    }
  });
  const actorOf = (c: Context) => who.get(c.req.raw) ?? 'web';
  const sameOrigin = (c: Context) => c.req.header('origin') === config.webOrigin;

  // 웹 호스트의 /mcp는 Access 로그인을 거친 내부 사용(고정 토큰)용이다. 토큰으로 확인하므로 비밀번호 로그인과 상관없다.
  app.all('/mcp', (c) => mcp(c.req.raw, c));

  // ---- 소유자 로그인: 처음이면 비밀번호 정하기, 그 뒤로는 로그인 ----
  const safeNext = (v: unknown) => {
    const n = String(v ?? '/');
    return n.startsWith('/') && !n.startsWith('//') && !n.startsWith('/\\') ? n : '/';
  };
  const ownerHtml = (body: string, status: 200 | 400 | 429 = 200, cookieHeader?: string) =>
    new Response(body, {
      status,
      headers: {
        'Content-Type': 'text/html; charset=utf-8',
        'Content-Security-Policy': MESSAGE_CSP,
        'Cache-Control': 'no-store',
        ...(cookieHeader && { 'Set-Cookie': cookieHeader }),
      },
    });
  const go = (to: string, cookieHeader?: string) =>
    new Response(null, { status: 303, headers: { Location: to, ...(cookieHeader && { 'Set-Cookie': cookieHeader }) } });
  app.get('/setup', async (c) =>
    (await owner.needsSetup()) ? ownerHtml(ownerPage('setup', safeNext(c.req.query('next')))) : go('/login'),
  );
  app.post('/setup', async (c) => {
    if (!sameOrigin(c)) return ownerHtml(ownerPage('setup', '/', '이 화면을 새로 열어 다시 시도해 주세요'), 400);
    const form = await c.req.parseBody();
    try {
      const cookie = await owner.setup(String(form.password ?? ''), String(form.confirm ?? ''), ipOf(c));
      await ledger.logActivity('web', actorOf(c), 'owner:setup', '', 'ok', {}, ipOf(c));
      return go(safeNext(form.next), cookie);
    } catch (e) {
      if (!(e instanceof OwnerError)) throw e;
      await ledger.logActivity('web', actorOf(c), 'owner:setup', '', 'error', { error: e.message }, ipOf(c));
      return (await owner.needsSetup()) ? ownerHtml(ownerPage('setup', safeNext(form.next), e.message), 400) : go('/login');
    }
  });
  app.get('/login', async (c) =>
    (await owner.needsSetup()) ? go('/setup') : ownerHtml(ownerPage('login', safeNext(c.req.query('next')))),
  );
  app.post('/login', async (c) => {
    if (!sameOrigin(c)) return ownerHtml(ownerPage('login', '/', '이 화면을 새로 열어 다시 시도해 주세요'), 400);
    const form = await c.req.parseBody();
    const cookie = await owner.login(String(form.password ?? ''), ipOf(c));
    await ledger.logActivity('web', actorOf(c), 'owner:login', '', cookie ? 'ok' : 'denied', {}, ipOf(c));
    if (!cookie)
      return ownerHtml(ownerPage('login', safeNext(form.next), '비밀번호가 맞지 않거나 시도가 너무 많습니다. 잠시 뒤 다시 해 주세요'), 400);
    return go(safeNext(form.next), cookie);
  });
  app.post('/logout', async (c) => {
    if (!sameOrigin(c)) return text('forbidden', 403);
    await ledger.logActivity('web', actorOf(c), 'owner:logout', '', 'ok', {}, ipOf(c));
    return go('/login', await owner.logout(c.req.header('cookie')));
  });
  // 화면 파일(아이콘, css, js)은 로그인 화면에도 필요해서 열어 둔다. 장부 내용은 없다.
  app.use('*', async (c, next) => {
    const path = new URL(c.req.url).pathname;
    if (path.startsWith('/static/') || path === '/favicon.ico') return next();
    if (await owner.isOwner(c.req.header('cookie'))) return next();
    if (path.startsWith('/api/')) {
      return new Response(
        JSON.stringify({
          error: (await owner.needsSetup()) ? '처음 쓰는 비밀번호를 먼저 정해 주세요' : '로그인이 필요합니다',
          login: true,
        }),
        {
          status: 401,
          headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' },
        },
      );
    }
    const next0 = path + new URL(c.req.url).search;
    return go(`${(await owner.needsSetup()) ? '/setup' : '/login'}?next=${encodeURIComponent(next0)}`);
  });
  // 연결 키(Codex CLI, Claude Code, Paseo처럼 OAuth를 못 하는 앱용). 만든 키는 이 응답에서 한 번만 보인다.
  app.get('/api/v1/keys', async (c) => {
    await ledger.logActivity('web', actorOf(c), 'api:GET keys', '', 'ok', {}, ipOf(c));
    const list = await keys.list();
    const receives = await mapSeq(list, (k) => registry.svc.notifier.receives(`key:${k.id}`));
    return c.json(list.map((k, i) => ({ ...k, receives: receives[i] })));
  });
  app.post('/api/v1/keys', async (c) => {
    if (!sameOrigin(c)) return c.json({ error: '이 화면에서 보낸 요청이 아닙니다' }, 403);
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    const k = await keys.create(String(b.name ?? ''));
    await ledger.logActivity('web', actorOf(c), 'keys:create', k.name, 'ok', { id: k.id }, ipOf(c));
    return c.json(k);
  });
  app.post('/api/v1/keys/delete', async (c) => {
    if (!sameOrigin(c)) return c.json({ error: '이 화면에서 보낸 요청이 아닙니다' }, 403);
    const id = String(((await c.req.json().catch(() => ({}))) as Record<string, unknown>).id ?? '');
    const removed = await keys.remove(id);
    const subs = await registry.svc.notifier.dropGrant(`key:${id}`); // 그 키로 한 이벤트 구독도 지운다
    await ledger.logActivity(
      'web',
      actorOf(c),
      'keys:delete',
      id,
      removed ? 'ok' : 'error',
      { event_subscriptions_removed: subs },
      ipOf(c),
    );
    return c.json({ removed, event_subscriptions_removed: subs });
  });
  app.post('/api/v1/owner/password', async (c) => {
    if (!sameOrigin(c)) return c.json({ error: '이 화면에서 보낸 요청이 아닙니다' }, 403);
    const b = (await c.req.json().catch(() => ({}))) as Record<string, unknown>;
    try {
      const cookie = await owner.change(String(b.current ?? ''), String(b.password ?? ''), String(b.confirm ?? ''), ipOf(c));
      await ledger.logActivity('web', actorOf(c), 'owner:password', '', 'ok', {}, ipOf(c));
      return new Response(JSON.stringify({ ok: true }), {
        headers: { 'Content-Type': 'application/json; charset=utf-8', 'Set-Cookie': cookie },
      });
    } catch (e) {
      if (!(e instanceof OwnerError)) throw e;
      await ledger.logActivity('web', actorOf(c), 'owner:password', '', 'error', { error: e.message }, ipOf(c));
      return c.json({ error: e.message }, 400);
    }
  });

  // 승인 화면: 소유자가 앱의 연결을 허용한다.
  app.get('/oauth/consent', async (c) => {
    const request = await oauth.pending(c.req.query('request') ?? '');
    if (!request) return html(messagePage('hkwallet', '만료된 요청입니다', '연결하려던 앱에서 다시 시도해 주세요.'), 404);
    return html(consentPage('hkwallet', request), 200, CONSENT_CSP);
  });
  app.post('/oauth/consent', async (c) => {
    if (!sameOrigin(c)) return html(messagePage('hkwallet', '승인할 수 없습니다', '이 화면을 새로 열어 다시 시도해 주세요.'), 403);
    const form = await c.req.parseBody({ all: true });
    const id = String(form.request ?? '');
    const request = await oauth.pending(id);
    if (!request) return html(messagePage('hkwallet', '만료된 요청입니다', '연결하려던 앱에서 다시 시도해 주세요.'), 404);
    const picked = String(form.access ?? 'read');
    const scopes = picked === 'write' && request.scopes.some((s) => s.name === 'write') ? ['read', 'write'] : ['read'];
    const approve = form.decision === 'approve';
    // 승인 화면의 「알림 받기」. 앱이 웹훅 설정 안내를 받고 직접 설정한다. Grok Bot은 cursor.com 으로 돌아오는 연결로 알아본다.
    // Meta Muse는 웹훅이 없어 정기 작업으로 list_unread_activity를 부르게 안내한다(muse.ai·meta 도메인, 또는 이름이 Muse인 앱).
    const notify = approve && form.notify === 'on' ? notifyMode(request) : null;
    const target = approve
      ? await oauth.approve(id, { subject: 'owner', scopes, ...(notify && { extra: { notify } }) })
      : await oauth.deny(id);
    await ledger.logActivity(
      'oauth',
      actorOf(c),
      'oauth:consent',
      appName(request.clientName, request.redirectLabel),
      approve ? 'ok' : 'denied',
      {
        decision: approve ? '허용' : '거절',
        scope: approve ? scopes : [],
        redirect: request.redirectLabel,
        client: request.clientIdHost ? `metadata document (${request.clientIdHost})` : 'registered',
        ...(request.platform && { platform: request.platform }),
        ...(notify && { notify }),
      },
      ipOf(c),
    );
    if (!target) return html(messagePage('hkwallet', '만료된 요청입니다', '연결하려던 앱에서 다시 시도해 주세요.'), 404);
    return c.redirect(target, 303);
  });

  // ---- JSON API ----
  app.all('/api/v1/*', async (c) => {
    const method = c.req.method;
    const path = new URL(c.req.url).pathname.slice('/api/v1/'.length);
    const q = Object.fromEntries(new URL(c.req.url).searchParams.entries());
    const actor = actorOf(c);
    const ip = ipOf(c);
    const reply = (status: number, json: string) =>
      new Response(json, { status, headers: { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' } });
    let body: unknown;
    if (method === 'POST') {
      if (!(c.req.header('content-type') ?? '').startsWith('application/json'))
        return reply(415, JSON.stringify({ error: 'JSON으로 보내 주세요' }));
      if (!sameOrigin(c)) return reply(403, JSON.stringify({ error: '이 화면에서 보낸 요청이 아닙니다' }));
      const raw = await c.req.text();
      if (raw.length > MAX_BODY) return reply(413, JSON.stringify({ error: '요청이 너무 큽니다' }));
      try {
        body = JSON.parse(raw || '{}');
      } catch {
        return reply(400, JSON.stringify({ error: 'JSON을 읽지 못했습니다' }));
      }
    }
    const res = await api.handle(method, path, q, body, actor, ip);
    // 도구 호출은 레지스트리가 따로 남긴다. 그 밖의 요청은 여기서 남긴다.
    if (!(method === 'POST' && path.startsWith('tools/') && res.status === 200)) {
      const detail: Record<string, unknown> = { http: res.status };
      if (Object.keys(q).length) detail.query = q;
      if (method === 'POST' && body && typeof body === 'object')
        detail.body = Object.fromEntries(
          Object.entries(body)
            .filter(([k]) => k !== 'data')
            // 연결 키 입력값은 어떤 칸이든 기록에 남기지 않는다(Python은 이름이 비밀처럼 보이는 칸만 지웠다).
            .map(([k, v]) => [k, (path === 'credentials/save' && k === 'fields') || (path === 'ai/code' && k === 'code') ? '[숨김]' : v]),
        );
      if (res.status >= 400) detail.error = (JSON.parse(res.json) as { error?: string }).error;
      await ledger.logActivity(
        'web',
        actor,
        `api:${method} ${path}`.slice(0, 80),
        '',
        res.status < 400 ? 'ok' : res.status === 401 || res.status === 403 ? 'denied' : 'error',
        detail,
        ip,
      );
    }
    return reply(res.status, res.json);
  });

  // ---- 화면 ----
  const serve = (name: string, csp = false) => {
    const f = staticFiles.get(name);
    if (!f) return text('not found', 404);
    return new Response(f.body as BodyInit, {
      headers: {
        'Content-Type': f.type,
        'Cache-Control': 'no-cache',
        ...(csp && { 'Content-Security-Policy': APP_CSP, 'X-Frame-Options': 'DENY' }),
      },
    });
  };
  app.get('/', () => serve('index.html', true));
  app.get('/index.html', () => serve('index.html', true));
  app.get('/favicon.ico', () => serve('favicon-32.png'));
  app.get('/static/:name', (c) => serve(c.req.param('name')));
  app.notFound(() => text('not found', 404));
  app.onError((e) => {
    if (e instanceof ApiError) return text(e.message, 404);
    console.error('request failed', e);
    return text('server error', 404);
  });

  return { app, oauth, keys };
}

const hostOf = (value: unknown) => {
  try {
    return new URL(String(value)).host;
  } catch {
    return '?';
  }
};

/**
 * OAuth 요청에서 활동 기록에 남길 것: 앱 이름, 돌아갈 곳의 호스트, 인증 방식, 등록 방식, User-Agent.
 * 새 앱이 어떻게 붙는지 알 수 있게 하되, 코드·토큰·secret은 남기지 않는다.
 */
async function describeOAuthRequest(request: Request): Promise<{ app: string; details: Record<string, unknown> }> {
  const url = new URL(request.url);
  const userAgent = (request.headers.get('user-agent') ?? '').slice(0, 120);
  try {
    if (url.pathname === '/register' && request.method === 'POST') {
      const body = JSON.parse((await request.clone().text()).slice(0, 12_000)) as Record<string, unknown>;
      const uris = Array.isArray(body.redirect_uris) ? body.redirect_uris.slice(0, 5) : [];
      return {
        app: String(body.client_name ?? '').slice(0, 60),
        details: {
          redirect_hosts: uris.map(hostOf),
          auth_method: String(body.token_endpoint_auth_method ?? '').slice(0, 30),
          ...(typeof body.software_id === 'string' && { software_id: body.software_id.slice(0, 60) }),
          user_agent: userAgent,
        },
      };
    }
    if (url.pathname === '/authorize') {
      const params = request.method === 'POST' ? new URLSearchParams(await request.clone().text()) : url.searchParams;
      const clientId = params.get('client_id') ?? '';
      return {
        app: '',
        details: {
          client: clientId.startsWith('https://') ? `metadata document (${hostOf(clientId)})` : 'registered',
          redirect_host: hostOf(params.get('redirect_uri')),
          scope: (params.get('scope') ?? '').slice(0, 60),
          user_agent: userAgent,
        },
      };
    }
    if (url.pathname === '/token' && request.method === 'POST') {
      const params = new URLSearchParams(await request.clone().text());
      return { app: '', details: { grant_type: (params.get('grant_type') ?? '').slice(0, 30), user_agent: userAgent } };
    }
  } catch {
    // 읽을 수 없는 본문은 hkaimcp가 오류로 답한다.
  }
  return { app: '', details: { user_agent: userAgent } };
}

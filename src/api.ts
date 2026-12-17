/**
 * 웹 화면이 쓰는 JSON API (`/api/v1/…`). Python `api.py`와 같은 주소·같은 모양이다.
 * 도구 호출이 아닌 요청(조회, 가져오기, 연결 관리)의 활동 기록은 여기서 남기지 않고 호출한 쪽(app.ts)이 남긴다.
 */

import type { OAuthServer } from 'hkaimcp';
import { AgentNotConfigured, AgentUpstreamError } from './agent.ts';
import { CLI_IDS, CliError, type CliId } from './ai-cli.ts';
import { appName } from './apps.ts';
import { allocation, monthlyReport, recurring, spendingTrend } from './insights.ts';
import { csvPreview, type Ledger } from './ledger.ts';
import { LedgerError, toJsonable } from './money.ts';
import { listPresets, savePreset } from './presets.ts';
import { type Registry, ToolError } from './registry.ts';
import { check } from './riskcheck.ts';
import { suggest } from './suggest.ts';
import { toMapping } from './tools/ledger.ts';
import { backtest, compare } from './trading/lab.ts';
import { MarketDataError } from './trading/marketdata.ts';
import { tradingStatus } from './trading/status.ts';
import { mapSeq } from './util.ts';

export class ApiError extends Error {
  readonly status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

const MAX_CSV = 5 << 20;
type Q = Record<string, string | undefined>;
const int = (v: string | undefined, d: number) => (v ? Number.parseInt(v, 10) || d : d);

function csvBytes(body: Record<string, unknown>): Uint8Array {
  const raw = body.data;
  if (typeof raw !== 'string' || !raw) throw new ApiError(400, 'CSV 파일을 골라 주세요');
  if (!/^[A-Za-z0-9+/]*={0,2}$/.test(raw)) throw new ApiError(400, '파일을 읽지 못했습니다');
  const data = new Uint8Array(Buffer.from(raw, 'base64'));
  if (data.length > MAX_CSV) throw new ApiError(413, '파일이 5MB보다 큽니다');
  return data;
}

export interface ApiDeps {
  ledger: Ledger;
  registry: Registry;
  oauth: OAuthServer;
  /** AI 앱이 넣을 MCP 주소(`<HKWALLET_MCP_ORIGIN>/mcp`) */
  mcpUrl: string;
  /** 연결(grant)별 마지막 사용 시각(초). */
  lastUsed: (grantId: string) => Promise<number | null>;
}

export function createApi(deps: ApiDeps) {
  const { ledger: L, registry, oauth } = deps;

  async function get(path: string, q: Q): Promise<unknown> {
    switch (path) {
      case 'summary':
        return {
          net_worth: await L.netWorth(),
          cashflow: await L.cashflow(q.month),
          history: await L.netWorthHistory(int(q.months, 12)),
          recent: await L.transactions({ limit: 8 }),
          uncategorized: (await L.transactions({ uncategorized: true, limit: 1000 })).length,
        };
      case 'accounts':
        return L.accounts(q.closed === '1');
      case 'transactions': {
        const limit = Math.min(int(q.limit, 100), 500);
        const rows = await L.transactions({
          account: q.account,
          start: q.start,
          end: q.end,
          category: q.category,
          search: q.q,
          uncategorized: q.uncategorized === '1',
          limit: limit + 1,
          offset: int(q.offset, 0),
        });
        return { items: rows.slice(0, limit), more: rows.length > limit };
      }
      case 'cashflow':
        return L.cashflow(q.month);
      case 'categories':
        return L.categories();
      case 'audit':
        return L.auditLog(int(q.limit, 50));
      case 'activity':
        return L.activity({
          limit: int(q.limit, 100),
          offset: int(q.offset, 0),
          channel: q.channel,
          status: q.status,
          q: q.q,
          start: q.start,
          end: q.end,
        });
      case 'csv-presets':
        return listPresets(L);
      case 'portfolio':
        return registry.svc.invest.portfolio(q.mode || 'real', true, q.account);
      case 'invest/trades':
        return registry.svc.invest.trades(q.mode || 'real', int(q.limit, 100), q.symbol, q.account);
      case 'invest/history':
        return registry.svc.invest.history(q.mode || 'real', int(q.days, 180), q.account);
      case 'quote':
        return registry.svc.invest.prices.quote(q.symbol || '');
      case 'risk':
        return check((await registry.svc.invest.portfolio('real', true, q.account)) as never);
      case 'fees':
        return registry.svc.fees.overview();
      case 'credentials':
        return registry.svc.credentials.status();
      case 'alerts':
        return {
          targets: await registry.svc.notifier.targets(),
          rules: await registry.svc.notifier.rules(),
          history: await registry.svc.notifier.history(int(q.limit, 20)),
        };
      case 'about':
        return { mcp_url: deps.mcpUrl };
      case 'agent':
        return registry.svc.agent ? await registry.svc.agent.info() : { configured: false };
      case 'ai': {
        const cli = registry.svc.agent?.cli;
        if (!cli) throw new ApiError(404, '구독 AI를 쓸 수 없는 서버입니다');
        return { ...(await cli.status()), api_key: (await registry.svc.agent?.apiConfigured()) ?? false };
      }
      case 'trading':
        return tradingStatus(registry.svc.stateRoot, await registry.svc.profiles.names());
      case 'paper/profiles/backtest':
        return registry.svc.profiles.compareBacktests(int(q.days, 730));
      case 'paper/profiles/history':
        return registry.svc.profiles.history(int(q.days, 90));
      case 'paper/profiles':
        return registry.svc.profiles.list();
      case 'backtest': {
        const params = Object.fromEntries(
          Object.entries(q)
            .filter(([k]) => k.startsWith('p_'))
            .map(([k, v]) => [k.slice(2), v]),
        );
        return backtest(
          registry.svc.md,
          q.symbol || '',
          q.strategy || 'trend',
          Object.keys(params).length ? params : null,
          int(q.days, 730),
          q.stop_loss ? Number(q.stop_loss) : null,
          q.take_profit ? Number(q.take_profit) : null,
        );
      }
      case 'backtest/compare':
        return compare(registry.svc.md, q.symbol || '', int(q.days, 730));
      case 'rebalance':
        return {
          targets: await registry.svc.rebalance.targets(),
          plan: await registry.svc.rebalance.plan(q.account || null, q.threshold ? Number(q.threshold) : null),
        };
      case 'signals':
        return { config: await registry.svc.signals.config(), items: await registry.svc.signals.states() };
      case 'goals':
        return registry.svc.plans.goals();
      case 'loans':
        return registry.svc.plans.loans();
      case 'loans/schedule':
        return registry.svc.plans.loan(int(q.id, 0), q.extra_monthly || 0, q.lump || 0);
      case 'loans/simulate':
        return registry.svc.plans.simulate({
          principal: q.principal || 0,
          rate: q.rate || 0,
          months: int(q.months, 0),
          method: q.method || 'annuity',
          extra_monthly: q.extra_monthly || 0,
          lump: q.lump || 0,
        });
      case 'suggest':
        return suggest(L, registry.svc.agent, int(q.limit, 40));
      case 'report':
        return monthlyReport(L, q.month || null);
      case 'subscriptions':
        return registry.svc.subs.list();
      case 'recurring':
        return recurring(L, int(q.months, 6));
      case 'trend':
        return spendingTrend(L, int(q.months, 6));
      case 'allocation':
        return allocation(L);
      case 'connections': {
        const now = Math.floor(Date.now() / 1000);
        const grants = await oauth.grants('owner');
        const receives = await mapSeq(grants, (g) => registry.svc.notifier.receives(`grant:${g.id}`));
        return await mapSeq(grants, async (g, i) => ({
          id: g.id,
          client_id: g.clientId,
          scope: g.scopes.join(' '),
          label: appName(g.clientName, g.redirectLabel),
          created_at: g.createdAt,
          last_used: await deps.lastUsed(g.id),
          refresh_until: g.refreshExpiresAt,
          notify: (g.extra?.notify as string | undefined) ?? null,
          // Meta Muse처럼 정기 확인으로 알림을 읽는 앱: 마지막으로 list_unread_activity를 부른 때(없으면 null).
          last_poll: await registry.svc.notifier.lastPoll(`grant:${g.id}`),
          active: g.refreshExpiresAt > now,
          events: await registry.svc.notifier.subscriptionsOf(`grant:${g.id}`),
          // 정기 확인(list_unread_activity)으로 받을 알림: 종류와 자동매매 프로필(null이면 전부)
          receives: receives[i],
        }));
      }
      default:
        throw new ApiError(404, '없는 주소입니다');
    }
  }

  async function post(path: string, body: Record<string, unknown>, actor: string, ip: string | null): Promise<unknown> {
    if (path.startsWith('tools/')) {
      const name = path.slice('tools/'.length);
      const tool = registry.tools.get(name);
      if (!tool || tool.kind === 'read') throw new ApiError(404, '없는 작업입니다');
      return registry.call(name, body, actor, ip);
    }
    switch (path) {
      case 'chat': {
        const agent = registry.svc.agent;
        if (!agent) throw new AgentNotConfigured();
        return agent.chat(body.session as string | null | undefined, String(body.text ?? ''), ip);
      }
      case 'chat/decide': {
        const agent = registry.svc.agent;
        if (!agent) throw new AgentNotConfigured();
        return agent.decide(String(body.session ?? ''), String(body.id ?? ''), body.approve === true, ip);
      }
      case 'ai/login':
      case 'ai/code':
      case 'ai/logout':
      case 'ai/select': {
        const cli = registry.svc.agent?.cli;
        if (!cli) throw new ApiError(404, '구독 AI를 쓸 수 없는 서버입니다');
        const id = String(body.cli ?? '');
        if (!(CLI_IDS as string[]).includes(id)) throw new ApiError(400, 'claude, codex, grok 중 하나를 골라 주세요');
        const c = id as CliId;
        if (path === 'ai/login') return cli.login(c);
        if (path === 'ai/code') return cli.submitCode(c, String(body.code ?? ''));
        if (path === 'ai/logout') return cli.logout(c);
        if (!cli.loggedIn(c)) throw new ApiError(400, '먼저 로그인해 주세요');
        cli.select(c);
        return { selected: c };
      }
      case 'connections/receives': {
        // 연결 화면의 「받을 알림」: 앱 연결(grant)이나 연결 키(key)마다 정한다.
        const grant = typeof body.grant === 'string' ? body.grant : null;
        const key = typeof body.key === 'string' ? body.key : null;
        if (!grant === !key) throw new ApiError(400, 'grant나 key 중 하나를 주세요');
        if (grant && !(await oauth.grants('owner')).some((g) => g.id === grant)) throw new ApiError(404, '없는 연결입니다');
        const list = (v: unknown) => (v === null ? null : Array.isArray(v) ? v.map(String) : undefined);
        return registry.svc.notifier.setReceives(grant ? `grant:${grant}` : `key:${key}`, {
          kinds: list(body.kinds),
          profiles: list(body.profiles),
        });
      }
      case 'chat/reset':
        if (registry.svc.agent && body.session) registry.svc.agent.reset(String(body.session));
        return { ok: true };
      case 'credentials/test-llm': {
        const agent = registry.svc.agent;
        if (!agent || !(await agent.configured())) throw new AgentNotConfigured();
        return { ok: true, reply: await agent.ping() };
      }
      case 'fees/set':
        return registry.svc.fees.setRate(
          await L.accountId(body.account as string | number),
          String(body.market ?? ''),
          body.rate,
          'manual',
          '직접 고침',
          actor,
        );
      case 'fees/reset':
        return {
          reset: await registry.svc.fees.reset(await L.accountId(body.account as string | number), String(body.market ?? ''), actor),
        };
      case 'fees/paper':
        return registry.svc.fees.setPaperPreset(String(body.market ?? ''), String(body.institution ?? ''), actor);
      case 'credentials/save':
        return registry.svc.credentials.save(
          String(body.provider ?? ''),
          (body.fields ?? {}) as Record<string, unknown>,
          body.account as string | number | null | undefined,
          (body.options ?? {}) as Record<string, unknown>,
          actor,
        );
      case 'credentials/sync':
        return registry.svc.invest.sync(String(body.provider ?? ''), body.account as string | number | null | undefined, actor);
      case 'credentials/delete':
        return { removed: await registry.svc.credentials.delete(String(body.provider ?? ''), actor) };
      case 'import/preview':
        return csvPreview(csvBytes(body), (body.encoding as string) || null, Number(body.skip_rows) || 0, 8);
      case 'import': {
        const data = csvBytes(body);
        const m = (body.mapping ?? {}) as Record<string, unknown>;
        const mapping = toMapping(m, Number(body.skip_rows) || 0, (body.encoding as string) || null);
        const result = await L.importCsv(body.account as string | number, data, mapping, actor, Boolean(body.dry_run));
        if (body.save_as && !body.dry_run)
          await savePreset(
            L,
            String(body.save_as),
            m,
            Number(body.skip_rows) || 0,
            (body.encoding as string) || null,
            body.account as string | number,
          );
        return result;
      }
      case 'connections/revoke': {
        const id = String(body.id ?? '');
        const removed = await oauth.revokeGrant('owner', id);
        return { removed, event_subscriptions_removed: await registry.svc.notifier.dropGrant(`grant:${id}`) }; // 그 앱의 이벤트 구독도 지운다
      }
      default:
        throw new ApiError(404, '없는 주소입니다');
    }
  }

  return {
    /** 요청 하나를 처리해 상태 코드와 JSON 글을 돌려준다. */
    async handle(
      method: string,
      path: string,
      q: Q,
      body: unknown,
      actor: string,
      ip: string | null,
    ): Promise<{ status: number; json: string }> {
      const out = (status: number, data: unknown) => ({ status, json: JSON.stringify(toJsonable(data)) });
      const err = (status: number, message: string) => out(status, { error: message });
      try {
        if (method === 'GET') return out(200, await get(path, q));
        if (method !== 'POST') throw new ApiError(405, '지원하지 않는 방식입니다');
        if (!body || typeof body !== 'object' || Array.isArray(body)) throw new ApiError(400, 'JSON 객체로 보내 주세요');
        return out(200, await post(path, body as Record<string, unknown>, actor, ip));
      } catch (e) {
        if (e instanceof ApiError) return err(e.status, e.message);
        if (e instanceof LedgerError || e instanceof ToolError) return err(400, e.message);
        if (e instanceof MarketDataError) return err(400, e.message);
        if (e instanceof AgentNotConfigured)
          return err(503, 'AI가 아직 연결되지 않았습니다. 관리 → 연결의 「구독 AI」에서 Claude, ChatGPT, Grok 중 하나로 로그인해 주세요');
        if (e instanceof AgentUpstreamError) return err(502, e.message);
        if (e instanceof CliError) return err(400, e.message);
        console.error(`api ${method} ${path} failed`, e);
        return err(500, '서버 오류가 났습니다. 잠시 뒤 다시 시도해 주세요');
      }
    },
  };
}

/**
 * 도구 레지스트리. 웹 화면, 웹 API, 자산 도우미, MCP, CLI가 같은 도구를 쓴다 (Python `tools.py`와 같은 역할).
 *
 * 모든 호출은 성공·실패, 조회·수정과 상관없이 활동 기록에 남는다. 기록에서 비밀값은 지운다.
 */
import { z } from 'zod';
import type { Agent } from './agent.ts';
import { Credentials } from './credentials.ts';
import { Fees } from './fees.ts';
import { Invest } from './invest.ts';
import type { Ledger } from './ledger.ts';
import { LedgerError, toJsonable } from './money.ts';
import { Notifier } from './notify.ts';
import { Plans } from './plans.ts';
import { PaperProfiles } from './profiles.ts';
import { Rebalance } from './rebalance.ts';
import { Signals } from './signals.ts';
import { Subscriptions } from './subs.ts';
import { MarketData } from './trading/marketdata.ts';

export type Kind = 'read' | 'write' | 'destructive';

/** 도구가 함께 쓰는 서비스. */
export interface Services {
  fees: Fees;
  credentials: Credentials;
  invest: Invest;
  notifier: Notifier;
  /** 일봉 시세(백테스트, 주식 봇) */
  md: MarketData;
  /** 1분만 캐시하는 시세(코인 봇이 새 봉을 곧 보되, 같은 종목을 여러 봇이 묻는 것은 한 번으로) */
  mdLive: MarketData;
  /** 자동매매 상태 폴더(`<종목>/state.json`). 없으면 null */
  stateRoot: string | null;
  rebalance: Rebalance;
  profiles: PaperProfiles;
  signals: Signals;
  subs: Subscriptions;
  plans: Plans;
  /** 분류 제안에 쓰는 AI(없으면 null). */
  agent: Agent | null;
}

export interface Ctx extends Services {
  ledger: Ledger;
  actor: string;
  ip?: string | null;
  /** MCP로 부른 연결(`grant:<id>`, `key:<id>`). 웹·CLI에서 부르면 없다 */
  subscriber?: string | null;
}

export class ToolError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ToolError';
  }
}

export interface ToolDef<S extends z.ZodRawShape = z.ZodRawShape> {
  name: string;
  title: string;
  description: string;
  kind: Kind;
  shape: S;
  handler: (ctx: Ctx, args: z.infer<z.ZodObject<S>>) => unknown;
}

/** 레지스트리에 담는 모양. 인자 타입은 지운다(각 도구가 자기 인자 타입을 안다). */
export interface AnyTool {
  name: string;
  title: string;
  description: string;
  kind: Kind;
  shape: z.ZodRawShape;
  handler: (ctx: Ctx, args: never) => unknown;
}

/** 타입을 살려서 도구를 정의한다. */
export function defineTool<S extends z.ZodRawShape>(def: ToolDef<S>): ToolDef<S> {
  return def;
}

/** read는 read 권한, write·destructive는 write 권한. */
export function allowed(kind: Kind, scopes: readonly string[]): boolean {
  return kind === 'read' ? scopes.includes('read') : scopes.includes('write');
}

/** 기록용 결과 요약. 목록은 개수만, 작은 객체는 그대로 남긴다. */
function brief(result: unknown): unknown {
  if (Array.isArray(result)) return { count: result.length };
  if (result && typeof result === 'object') {
    const r = result as Record<string, unknown>;
    if (Array.isArray(r.items)) return { count: r.items.length };
    const small = Object.fromEntries(Object.entries(r).filter(([, v]) => !(v && typeof v === 'object')));
    return Object.keys(small).length ? small : { keys: Object.keys(r).sort().slice(0, 10) };
  }
  return result;
}

function describeIssues(error: z.ZodError, args: Record<string, unknown>): string {
  const unknown = error.issues.flatMap((i) => (i.code === 'unrecognized_keys' ? i.keys : []));
  if (unknown.length) return `모르는 인자: ${[...unknown].sort().join(', ')}`;
  const missing = error.issues.filter(
    (i) => i.path.length === 1 && (args[String(i.path[0])] === undefined || args[String(i.path[0])] === ''),
  );
  if (missing.length) return `필요한 인자가 없습니다: ${[...new Set(missing.map((i) => String(i.path[0])))].join(', ')}`;
  const first = error.issues[0];
  return `인자 ${first?.path.join('.') || ''}가 올바르지 않습니다: ${first?.message ?? ''}`.replace('인자 가', '인자가');
}

export class Registry {
  readonly tools = new Map<string, AnyTool>();
  readonly ledger: Ledger;
  readonly svc: Services;

  constructor(ledger: Ledger, svc?: Partial<Services> & { stateRoot?: string | null }) {
    this.ledger = ledger;
    const fees = svc?.fees ?? new Fees(ledger);
    const credentials = svc?.credentials ?? new Credentials(ledger);
    const subs = svc?.subs ?? new Subscriptions(ledger);
    const stateRoot = svc?.stateRoot ?? null;
    const md = svc?.md ?? new MarketData();
    const mdLive = svc?.mdLive ?? new MarketData(undefined, undefined, 60);
    const notifier = svc?.notifier ?? new Notifier(ledger, { stateRoot });
    notifier.subs ??= subs;
    const invest = svc?.invest ?? new Invest(ledger, { fees, credentials });
    this.svc = {
      fees,
      credentials,
      invest,
      rebalance: svc?.rebalance ?? new Rebalance(ledger, invest),
      profiles: svc?.profiles ?? Object.assign(new PaperProfiles(ledger, invest, stateRoot, md, mdLive), { notifier }),
      signals: svc?.signals ?? new Signals(ledger, invest, md, notifier),
      notifier,
      md,
      mdLive,
      stateRoot,
      subs,
      plans: svc?.plans ?? new Plans(ledger),
      agent: svc?.agent ?? null,
    };
  }

  /** 서비스 표를 만든다(한 번). 생성자는 DB를 건드리지 않는다. */
  async init(): Promise<this> {
    const v = this.svc;
    await v.fees.init();
    await v.credentials.init();
    await v.subs.init();
    await v.invest.init();
    await v.plans.init();
    await v.notifier.init();
    await v.profiles.init();
    return this;
  }

  /** 만들고 표까지 준비한 Registry */
  static async create(ledger: Ledger, svc?: Partial<Services> & { stateRoot?: string | null }): Promise<Registry> {
    return new Registry(ledger, svc).init();
  }

  add(...defs: AnyTool[]): this {
    for (const d of defs) {
      if (this.tools.has(d.name)) throw new Error(`도구 이름이 겹칩니다: ${d.name}`);
      this.tools.set(d.name, d);
    }
    return this;
  }

  /** 도구를 실행한다. null 인자는 빠진 것으로 본다(화면이 비운 칸을 null로 보낸다). */
  async call(name: string, rawArgs: unknown, actor: string, ip?: string | null, subscriber?: string | null): Promise<unknown> {
    const channel = actor.split(':', 1)[0] as string;
    const t0 = performance.now();
    const ms = () => Math.round(performance.now() - t0);
    const tool = this.tools.get(name);
    const kind = tool?.kind ?? 'unknown';
    const log = (status: string, detail: Record<string, unknown>) =>
      this.ledger.logActivity(channel, actor, `tool:${name}`, kind, status, { args: rawArgs, ...detail, ms: ms() }, ip);
    try {
      if (!tool) throw new ToolError(`없는 도구입니다: ${name}`);
      const given = rawArgs ?? {};
      if (typeof given !== 'object' || Array.isArray(given)) throw new ToolError('arguments는 객체여야 합니다');
      // null은 빠진 것으로 본다(화면이 비운 칸을 null로 보낸다). 다만 null을 받는 인자(계좌 비우기 등)는 그대로 둔다.
      const args = Object.fromEntries(
        Object.entries(given).filter(
          ([k, v]) => v !== null || (tool.shape[k] !== undefined && z.safeParse(tool.shape[k] as z.ZodType, null).success),
        ),
      );
      const parsed = z.object(tool.shape).strict().safeParse(args);
      if (!parsed.success) throw new ToolError(describeIssues(parsed.error, args));
      let result: unknown;
      try {
        result = toJsonable(
          await (tool.handler as (c: Ctx, a: unknown) => unknown)(
            { ledger: this.ledger, ...this.svc, actor, ip: ip ?? null, subscriber: subscriber ?? null },
            parsed.data,
          ),
        );
      } catch (e) {
        if (e instanceof LedgerError) throw new ToolError(e.message);
        throw e;
      }
      await log('ok', { result: brief(result) });
      return result;
    } catch (e) {
      if (e instanceof ToolError) await log('error', { error: e.message });
      else await log('error', { error: `서버 오류 ${e instanceof Error ? e.name : typeof e}` });
      throw e;
    }
  }
}

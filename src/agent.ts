/**
 * 오른쪽 채팅 에이전트. Python `agent.py`와 같은 흐름이다.
 *
 * OpenAI 호환 Chat Completions API(xAI Grok, OpenAI, OpenRouter 등)에 도구 목록을 넘겨 대화한다.
 * - 조회 도구(read)는 바로 실행한다.
 * - 장부를 고치는 도구(write, destructive)는 멈추고 화면에 승인 카드를 띄운다. 사람이 허용해야 실행한다.
 *
 * 설정은 설정 화면에 넣은 값(연결 키 보관함) → 환경변수 순서다. 대화는 서버 메모리에만 두고 2시간 동안 쓰지 않으면 지운다.
 *
 * API 키가 없으면 구독 AI CLI(Claude Code, Codex, Grok Build, `ai-cli.ts`)로 돈다. 이때는 CLI가 hkwallet MCP를 부른다.
 * 그 MCP 연결은 턴마다 새로 만든 토큰으로만 통하고, 장부를 고치는 도구는 실행하지 않고 승인 카드로 바꾼다(API 방식과 같다).
 */
import { randomBytes } from 'node:crypto';
import { z } from 'zod';
import { type AiCli, CLI_INFO, CliError } from './ai-cli.ts';
import type { Credentials } from './credentials.ts';
import { fetchHttp, type Http, HttpError } from './http.ts';
import { LedgerError, todayIso } from './money.ts';
import type { Registry } from './registry.ts';
import { ToolError } from './registry.ts';
import { parseAiJson } from './suggest.ts';

const MAX_STEPS = 8;
const SESSION_TTL = 7200;
const MAX_SESSIONS = 50;

const SYSTEM = `너는 hkwallet의 자산관리 도우미다. 사용자 한 사람의 돈 전체(은행, 카드, 증권, 코인, 연금, 부동산, 대출) 장부를 다룬다.
- 오늘은 {today}이다. 금액은 원 단위이고 천 단위 쉼표를 붙여 말한다(예: 1,250,000원).
- 숫자는 반드시 도구로 조회해서 답한다. 모르는 값을 지어내지 않는다. 조회하지 못한 것은 못 했다고 말한다.
- 장부 부호: 계좌 기준으로 들어오면 +, 나가면 -. 카드·대출 잔액이 음수면 갚을 돈이다.
- 내 계좌 사이 이동(카드값 납부, 증권 계좌 입금)은 add_transfer로 기록한다.
- 장부를 바꾸는 도구는 사용자가 화면에서 허용해야 실행된다. 바꾸기 전에 무엇을 바꿀지 한 문장으로 말한다.
- 세 영역을 다룬다. 재산(순자산, 계좌, 자산 구성), 소비(거래, 예산, 고정비·구독, 소비 추이), 투자(get_portfolio).
- 투자는 두 모드가 있다. real(내 투자)은 실제 계좌의 보유 기록이고 주문을 내지 않는다(record_investment_trade로 적기만 한다).
  paper(모의투자)는 가상 현금으로 paper_order를 쓴다. 사용자가 어느 모드를 말하는지 분명하지 않으면 물어본다.
- 실제 주문, 송금, 특정 종목 매수·매도 권유는 하지 않는다. 숫자로 현황과 위험(쏠림, 손실)을 설명하는 것은 된다.
- 답은 짧게, 한국어 합니다체로. 결론을 먼저 말하고 근거 숫자를 붙인다. 마크다운 표와 목록을 써도 된다.`;

/** AI 키가 아직 없다(화면에는 503으로 나간다). */
export class AgentNotConfigured extends Error {}
/** AI 서버가 오류로 답했다(502). */
export class AgentUpstreamError extends Error {}
/** 사용자가 보낸 값이 잘못됐다(400). */
export class AgentInputError extends LedgerError {}

interface ToolCall {
  id: string;
  type?: string;
  function: { name: string; arguments?: string };
}
interface Message {
  role: string;
  content?: string | null;
  tool_calls?: ToolCall[];
  tool_call_id?: string;
}
interface Pending {
  id: string;
  name: string;
  title: string;
  args: Record<string, unknown>;
  kind: string;
  rest: ToolCall[];
}
export type AgentEvent =
  | { type: 'text'; text: string }
  | { type: 'tool'; name: string; title: string; args: Record<string, unknown>; status: string; summary: string }
  | { type: 'approval'; id: string; name: string; title: string; kind: string; args: Record<string, unknown> };
export interface Turn {
  session: string;
  events: AgentEvent[];
  done: boolean;
}

/** 구독 CLI 한 턴. MCP 요청이 토큰으로 이 턴을 찾아 도구 결과와 승인 요청을 여기에 쌓는다. */
export interface CliTurn {
  session: string;
  events: AgentEvent[];
  pending: Pending | null;
  ip: string | null;
}

class Session {
  messages: Message[] = [];
  pending: Pending | null = null;
  touched = Date.now() / 1000;
  /** 같은 대화의 요청을 차례로 처리한다. */
  private tail: Promise<unknown> = Promise.resolve();
  readonly id: string;
  constructor(id: string) {
    this.id = id;
  }
  run<T>(fn: () => Promise<T>): Promise<T> {
    const next = this.tail.then(fn, fn);
    this.tail = next.catch(() => undefined);
    return next;
  }
}

const summary = (result: unknown): string => {
  if (result && typeof result === 'object' && !Array.isArray(result) && 'error' in result)
    return String((result as { error: unknown }).error).slice(0, 200);
  if (Array.isArray(result)) return `${result.length}건`;
  if (result && typeof result === 'object') {
    for (const k of ['net_worth', 'id', 'transfer_id', 'deleted', 'applied'])
      if (k in result) return `${k}: ${(result as Record<string, unknown>)[k]}`;
    return '완료';
  }
  return String(result).slice(0, 200);
};

export interface AgentOptions {
  base_url?: string;
  api_key?: string;
  model?: string;
  http?: Http;
  credentials?: Credentials;
  env?: Record<string, string | undefined>;
  now?: () => number;
  /** 구독 AI CLI. API 키가 없을 때 쓴다 */
  cli?: AiCli;
}

const CLI_HISTORY = 20;

export class Agent {
  readonly sessions = new Map<string, Session>();
  private readonly http: Http;
  private readonly fixed: { base_url?: string; api_key?: string; model?: string };
  private readonly credentials?: Credentials;
  private readonly env: Record<string, string | undefined>;
  private readonly now: () => number;
  readonly registry: Registry;
  readonly cli?: AiCli;
  /** CLI가 부를 hkwallet MCP 주소. 서버가 뜰 때 main.ts가 정한다 */
  mcpUrl = '';
  private readonly turns = new Map<string, CliTurn>();

  constructor(registry: Registry, o: AgentOptions = {}) {
    this.registry = registry;
    this.cli = o.cli;
    this.fixed = { base_url: o.base_url, api_key: o.api_key, model: o.model };
    this.http = o.http ?? fetchHttp(120_000);
    this.credentials = o.credentials;
    this.env = o.env ?? process.env;
    this.now = o.now ?? (() => Date.now() / 1000);
  }

  private async conf() {
    let v: Record<string, string> = {};
    if (this.credentials) {
      try {
        v = await this.credentials.get('llm');
      } catch {
        v = {}; // 풀지 못하면 환경변수로
      }
    }
    const pick = (k: 'base_url' | 'api_key' | 'model', env: string) => this.fixed[k] || v[k] || this.env[env] || '';
    return {
      base_url: (pick('base_url', 'HKWALLET_LLM_BASE_URL') || 'https://api.x.ai/v1').replace(/\/+$/, ''),
      api_key: pick('api_key', 'HKWALLET_LLM_API_KEY'),
      model: pick('model', 'HKWALLET_LLM_MODEL'),
    };
  }

  async baseUrl(): Promise<string> {
    return (await this.conf()).base_url;
  }
  async model(): Promise<string> {
    return (await this.conf()).model;
  }
  /** API 키 방식이 준비됐는지 */
  async apiConfigured(): Promise<boolean> {
    const c = await this.conf();
    return !!(c.base_url && c.api_key && c.model);
  }
  /** API 키가 없을 때 쓸 구독 CLI */
  private async cliId() {
    return (await this.apiConfigured()) ? null : (this.cli?.active() ?? null);
  }
  async configured(): Promise<boolean> {
    return (await this.apiConfigured()) || !!(await this.cliId());
  }

  async info() {
    const id = await this.cliId();
    if (id) return { configured: true, model: CLI_INFO[id].plan, provider: CLI_INFO[id].label, mode: 'cli', cli: id };
    const base = await this.baseUrl();
    return {
      configured: await this.configured(),
      model: (await this.model()) || null,
      provider: base ? new URL(base).hostname : null,
      ...((await this.apiConfigured()) && { mode: 'api' }),
    };
  }

  /** MCP 요청의 토큰이 지금 도는 CLI 턴의 것이면 그 턴을 돌려준다. */
  turnFor(authorization: string | undefined): CliTurn | undefined {
    const m = /^Bearer (hkwt_[A-Za-z0-9_-]{30,})$/.exec(authorization ?? '');
    return m ? this.turns.get(m[1] as string) : undefined;
  }

  // ---- 세션 ----
  private session(sid: string | null | undefined): Session {
    const now = this.now();
    for (const [k, s] of this.sessions) if (now - s.touched > SESSION_TTL) this.sessions.delete(k);
    let s = this.sessions.get(sid ?? '');
    if (!s) {
      if (this.sessions.size >= MAX_SESSIONS) {
        const oldest = [...this.sessions.values()].reduce((a, b) => (b.touched < a.touched ? b : a));
        this.sessions.delete(oldest.id);
      }
      s = new Session(randomBytes(16).toString('base64url'));
      this.sessions.set(s.id, s);
    }
    s.touched = now;
    return s;
  }

  reset(sid: string): void {
    this.sessions.delete(sid);
  }

  private async log(
    action: string,
    target = '',
    status = 'ok',
    detail: Record<string, unknown> = {},
    ip: string | null = null,
  ): Promise<void> {
    await this.registry.ledger.logActivity('web-agent', 'web-agent', action, target, status, detail, ip);
  }

  // ---- 대화 ----
  async chat(sid: string | null | undefined, textIn: string, ip: string | null = null): Promise<Turn> {
    if (!(await this.configured())) throw new AgentNotConfigured();
    const text = (textIn ?? '').trim();
    if (!text) throw new AgentInputError('메시지가 비어 있습니다');
    if ([...text].length > 4000) throw new AgentInputError('메시지가 너무 깁니다. 4,000자 안으로 줄여 주세요');
    const s = this.session(sid);
    const cli = await this.cliId();
    return s.run(async () => {
      if (s.pending) throw new AgentInputError('승인을 기다리는 작업이 있습니다. 먼저 허용하거나 거절해 주세요');
      const prompt = cli ? this.cliPrompt(s, text) : '';
      s.messages.push({ role: 'user', content: text });
      await this.log('agent:message', s.id, 'ok', { text, model: cli ?? (await this.model()) }, ip);
      let out: Turn;
      try {
        out = cli ? await this.cliTurn(s, prompt, [], ip) : await this.runLoop(s, [], ip);
      } catch (e) {
        await this.log('agent:error', s.id, 'error', { error: String(e instanceof Error ? e.message : e).slice(0, 300) }, ip);
        throw e;
      }
      await this.logReply(s, out, ip);
      return out;
    });
  }

  private async logReply(s: Session, out: Turn, ip: string | null): Promise<void> {
    const texts = out.events.filter((e): e is Extract<AgentEvent, { type: 'text' }> => e.type === 'text').map((e) => e.text);
    if (texts.length) await this.log('agent:reply', s.id, 'ok', { text: texts.join('\n') }, ip);
    for (const w of out.events)
      if (w.type === 'approval') await this.log('agent:approval-requested', w.name, 'ok', { args: w.args, session: s.id }, ip);
  }

  async decide(sid: string, callId: string, approve: boolean, ip: string | null = null): Promise<Turn> {
    const s = this.session(sid);
    return s.run(async () => {
      const p = s.pending;
      if (!p || p.id !== callId) {
        await this.log('agent:decide', callId, 'error', { error: '승인할 작업이 없음' }, ip);
        throw new AgentInputError('승인할 작업이 없습니다');
      }
      s.pending = null;
      await this.log(approve ? 'agent:approve' : 'agent:deny', p.name, approve ? 'ok' : 'denied', { args: p.args, session: s.id }, ip);
      const events: AgentEvent[] = [];
      let content: string;
      if (approve) {
        const [result, ok] = await this.exec(p.name, p.args, ip);
        events.push({
          type: 'tool',
          name: p.name,
          title: p.title,
          args: p.args,
          status: ok ? 'success' : 'error',
          summary: summary(result),
        });
        content = JSON.stringify(result);
      } else {
        events.push({ type: 'tool', name: p.name, title: p.title, args: p.args, status: 'denied', summary: '사용자가 거절했습니다' });
        content = JSON.stringify({ error: '사용자가 이 작업을 거절했습니다. 다른 방법을 묻거나 멈춘다.' });
      }
      if (p.kind === 'cli') {
        // CLI는 대화를 기억하지 않으므로, 무엇이 일어났는지 적어 다음 턴을 띄운다.
        const what = approve
          ? `사용자가 「${p.title}」(${p.name} ${JSON.stringify(p.args)})을 허용해서 실행했다. 결과: ${content.slice(0, 6000)}`
          : `사용자가 「${p.title}」(${p.name} ${JSON.stringify(p.args)})을 거절해서 실행하지 않았다.`;
        const prompt = this.cliPrompt(s, `[방금 일어난 일] ${what}\n결과를 사용자에게 짧게 알리고, 남은 일이 있으면 이어서 한다.`);
        const out = await this.cliTurn(s, prompt, events, ip);
        await this.logReply(s, out, ip);
        return out;
      }
      s.messages.push({ role: 'tool', tool_call_id: callId, content });
      // 같은 응답에 도구 호출이 더 있었으면 이어서 처리한다.
      const early = await this.handleCalls(s, events, p.rest, ip);
      const out = early ?? (await this.runLoop(s, events, ip));
      await this.logReply(s, out, ip);
      return out;
    });
  }

  // ---- 구독 CLI ----
  private cliSystem(): string {
    return `${SYSTEM.replace('{today}', todayIso())}
- 도구는 hkwallet MCP 서버의 것만 쓴다(이름 앞에 hkwallet이 붙어 있을 수 있다). 셸, 파일, 웹은 쓰지 않는다.
- 장부를 바꾸는 도구를 부르면 바로 실행되지 않고 사용자 화면에 「허용」 버튼이 뜬다. 그 답을 받으면 같은 도구를 다시 부르지 말고, 무엇을 바꾸려는지 한 문장으로 말한 뒤 턴을 끝낸다.
- 지금까지의 대화는 [이전 대화]에 있다. 답은 [지금 메시지]에만 한다.
- 답에는 결과만 쓴다. '확인하겠습니다', '조회해 보겠습니다' 같은 진행 문장은 쓰지 않는다.`;
  }

  /** CLI는 턴마다 새로 뜨므로 최근 대화를 글로 붙여 넘긴다. */
  private cliPrompt(s: Session, text: string): string {
    const past = s.messages
      .filter((m) => (m.role === 'user' || m.role === 'assistant') && m.content)
      .slice(-CLI_HISTORY)
      .map((m) => `${m.role === 'user' ? '사용자' : '도우미'}: ${String(m.content).slice(0, 4000)}`);
    return `${past.length ? `[이전 대화]\n${past.join('\n\n')}\n\n` : ''}[지금 메시지]\n${text}`;
  }

  private async cliTurn(s: Session, prompt: string, events: AgentEvent[], ip: string | null): Promise<Turn> {
    const id = await this.cliId();
    if (!id || !this.cli) throw new AgentNotConfigured();
    const token = `hkwt_${randomBytes(24).toString('base64url')}`;
    const turn: CliTurn = { session: s.id, events, pending: null, ip };
    this.turns.set(token, turn);
    let text: string;
    try {
      text = await this.cli.run(id, { system: this.cliSystem(), prompt, mcpUrl: this.mcpUrl || undefined, token });
    } catch (e) {
      if (e instanceof CliError) throw new AgentUpstreamError(e.message);
      throw new AgentUpstreamError(`${CLI_INFO[id].label}을(를) 실행하지 못했습니다`);
    } finally {
      this.turns.delete(token);
    }
    s.messages.push({ role: 'assistant', content: text });
    events.push({ type: 'text', text });
    if (turn.pending) {
      s.pending = turn.pending;
      return { session: s.id, events, done: false };
    }
    return { session: s.id, events, done: true };
  }

  /** MCP 쪽(mcp.ts)이 CLI 턴의 도구 호출을 넘긴다. 조회는 실행하고, 고치는 도구는 승인 카드로 바꾼다. */
  async cliTool(turn: CliTurn, name: string, args: Record<string, unknown>): Promise<{ result: unknown; ok: boolean; held: boolean }> {
    const tool = this.registry.tools.get(name);
    if (!tool) return { result: { error: '없는 도구입니다' }, ok: false, held: false };
    if (tool.kind !== 'read') {
      if (turn.pending)
        return {
          result: { error: '승인을 기다리는 작업이 이미 있습니다. 한 번에 하나만 요청한다. 지금 턴을 끝낸다.' },
          ok: false,
          held: true,
        };
      const id = `cli_${randomBytes(9).toString('base64url')}`;
      turn.pending = { id, name, title: tool.title, args, kind: 'cli', rest: [] };
      turn.events.push({ type: 'approval', id, name, title: tool.title, kind: tool.kind, args });
      return {
        result: {
          status: 'waiting_for_approval',
          message:
            '사용자 화면에 허용 버튼을 띄웠다. 아직 실행되지 않았다. 이 도구를 다시 부르지 말고, 무엇을 바꾸려는지 한 문장으로 말한 뒤 턴을 끝낸다.',
        },
        ok: true,
        held: true,
      };
    }
    const [result, ok] = await this.exec(name, args, turn.ip);
    turn.events.push({ type: 'tool', name, title: tool.title, args, status: ok ? 'success' : 'error', summary: summary(result) });
    return { result, ok, held: false };
  }

  private async exec(name: string, args: Record<string, unknown>, ip: string | null): Promise<[unknown, boolean]> {
    try {
      return [await this.registry.call(name, args, 'web-agent', ip), true];
    } catch (e) {
      if (e instanceof ToolError) return [{ error: e.message }, false];
      console.error(`tool ${name} failed`, e);
      return [{ error: '도구 실행 중 서버 오류' }, false];
    }
  }

  private async runLoop(s: Session, events: AgentEvent[], ip: string | null): Promise<Turn> {
    for (let i = 0; i < MAX_STEPS; i++) {
      const msg = await this.complete(s.messages);
      const calls = msg.tool_calls ?? [];
      s.messages.push({ role: 'assistant', content: msg.content || '', ...(calls.length && { tool_calls: calls }) });
      if (!calls.length) {
        events.push({ type: 'text', text: msg.content || '' });
        return { session: s.id, events, done: true };
      }
      if (msg.content) events.push({ type: 'text', text: msg.content });
      const out = await this.handleCalls(s, events, calls, ip);
      if (out) return out;
    }
    events.push({ type: 'text', text: '도구를 너무 많이 불러서 멈췄습니다. 질문을 나눠서 다시 물어봐 주세요.' });
    return { session: s.id, events, done: true };
  }

  /** 도구 호출을 처리한다. 승인이 필요하면 응답을 돌려주고, 아니면 null(다음 모델 호출로). */
  private async handleCalls(s: Session, events: AgentEvent[], calls: ToolCall[], ip: string | null): Promise<Turn | null> {
    for (const [i, call] of calls.entries()) {
      const name = call.function.name;
      let args: unknown;
      try {
        args = JSON.parse(call.function.arguments || '{}');
      } catch {
        args = null;
      }
      const tool = this.registry.tools.get(name);
      if (!tool || !args || typeof args !== 'object' || Array.isArray(args)) {
        s.messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify({ error: '없는 도구이거나 인자가 JSON이 아닙니다' }),
        });
        continue;
      }
      if (tool.kind !== 'read') {
        s.pending = {
          id: call.id,
          name,
          title: tool.title,
          args: args as Record<string, unknown>,
          kind: tool.kind,
          rest: calls.slice(i + 1),
        };
        events.push({ type: 'approval', id: call.id, name, title: tool.title, kind: tool.kind, args: args as Record<string, unknown> });
        return { session: s.id, events, done: false };
      }
      const [result, ok] = await this.exec(name, args as Record<string, unknown>, ip);
      events.push({
        type: 'tool',
        name,
        title: tool.title,
        args: args as Record<string, unknown>,
        status: ok ? 'success' : 'error',
        summary: summary(result),
      });
      s.messages.push({ role: 'tool', tool_call_id: call.id, content: JSON.stringify(result).slice(0, 20000) });
    }
    return null;
  }

  private async post(body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const c = await this.conf();
    let r: Awaited<ReturnType<Http['post']>>;
    try {
      r = await this.http.post(`${c.base_url}/chat/completions`, { json: body, headers: { Authorization: `Bearer ${c.api_key}` } });
    } catch (e) {
      if (e instanceof HttpError) throw new AgentUpstreamError(`AI 서버에 연결하지 못했습니다(${e.name})`);
      throw e;
    }
    if (r.status >= 400) {
      console.warn(`llm ${r.status}: ${r.text.slice(0, 300)}`);
      throw new AgentUpstreamError(`AI 서버가 ${r.status} 오류로 답했습니다`);
    }
    return r.json() as Record<string, unknown>;
  }

  private async complete(messages: Message[]): Promise<Message> {
    const tools = [...this.registry.tools.values()].map((t) => {
      const { $schema: _s, ...parameters } = z.toJSONSchema(z.strictObject(t.shape)) as Record<string, unknown>;
      return { type: 'function', function: { name: t.name, description: `${t.title}. ${t.description}`, parameters } };
    });
    const body = {
      model: await this.model(),
      tools,
      tool_choice: 'auto',
      messages: [{ role: 'system', content: SYSTEM.replace('{today}', todayIso()) }, ...messages.slice(-60)],
    };
    const data = await this.post(body);
    return ((data.choices as { message: Message }[])[0] as { message: Message }).message;
  }

  /** 연결 확인. 도구 없이 짧게 한 번 묻는다. */
  async ping(): Promise<string> {
    const id = await this.cliId();
    if (id && this.cli) {
      const t = await this.cli
        .run(id, { system: '연결 확인이다. 짧게 답한다.', prompt: "'연결됐습니다'라고만 답해 주세요." })
        .catch((e) => {
          throw new AgentUpstreamError(e instanceof CliError ? e.message : String(e));
        });
      return t.trim().slice(0, 200);
    }
    const r = await this.http
      .post(`${await this.baseUrl()}/chat/completions`, {
        json: {
          model: await this.model(),
          max_tokens: 20,
          messages: [{ role: 'user', content: "연결 확인입니다. '연결됐습니다'라고만 답해 주세요." }],
        },
        headers: { Authorization: `Bearer ${(await this.conf()).api_key}` },
      })
      .catch((e) => {
        if (e instanceof HttpError) throw new AgentUpstreamError(`AI 서버에 연결하지 못했습니다(${e.name})`);
        throw e;
      });
    if (r.status >= 400) throw new AgentUpstreamError(`AI 서버가 ${r.status} 오류로 답했습니다: ${r.text.slice(0, 120)}`);
    const data = r.json() as { choices: { message: { content?: string } }[] };
    return (data.choices[0]?.message.content ?? '').trim().slice(0, 200);
  }

  /** 거래처 이름을 분류로 매긴다. 이름만 보낸다(금액·날짜·계좌는 보내지 않는다). 맞는 분류가 없으면 빼도록 한다. */
  async classify(payees: string[], categories: { name: string; kind: string }[]): Promise<Record<string, string>> {
    const names = categories.map((c) => `${c.name}(${c.kind === 'income' ? '수입' : '지출'})`).join(', ');
    const sys = `가계부 거래처 분류기다. 거래처 이름마다 아래 분류 중 가장 맞는 것을 고른다. 확실하지 않으면 그 거래처는 빼라. JSON 객체 하나만 답한다: {"거래처": "분류"}. 설명은 쓰지 않는다.\n분류: ${names}`;
    const id = await this.cliId();
    if (id && this.cli) {
      const t = await this.cli.run(id, { system: sys, prompt: JSON.stringify(payees) }).catch((e) => {
        throw new AgentUpstreamError(e instanceof CliError ? e.message : String(e));
      });
      return parseAiJson(t);
    }
    const data = await this.post({
      model: await this.model(),
      temperature: 0,
      messages: [
        {
          role: 'system',
          content: sys,
        },
        { role: 'user', content: JSON.stringify(payees) },
      ],
    });
    return parseAiJson(
      ((data.choices as { message: { content?: string } }[])[0] as { message: { content?: string } }).message.content ?? '',
    );
  }
}

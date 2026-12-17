import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { Agent, AgentNotConfigured, AgentUpstreamError } from '../src/agent.ts';
import type { Http, Resp } from '../src/http.ts';
import { Ledger } from '../src/ledger.ts';
import { toJsonable } from '../src/money.ts';
import { Registry } from '../src/registry.ts';
import { ledgerTools } from '../src/tools/ledger.ts';
import { planTools } from '../src/tools/plan.ts';
import { looseEqual } from './golden.ts';

const dir = new URL('./golden/', import.meta.url);
const script = JSON.parse(readFileSync(new URL('agent-script.json', dir), 'utf8'));
const golden = JSON.parse(readFileSync(new URL('agent-golden.json', dir), 'utf8'));

// biome-ignore lint/suspicious/noExplicitAny: 스크립트와 AI 응답은 모양이 제각각이다
type J = any;

/** AI 서버 대신 스크립트의 답을 순서대로 돌려준다. */
class FakeLLM implements Http {
  answers: J[];
  requests: { url: string; auth: string | undefined; body: J }[] = [];
  constructor(answers: J[]) {
    this.answers = structuredClone(answers);
  }
  async get(): Promise<Resp> {
    throw new Error('GET은 쓰지 않는다');
  }
  async post(url: string, o: { json?: unknown; headers?: Record<string, string> } = {}): Promise<Resp> {
    this.requests.push({ url, auth: o.headers?.Authorization, body: structuredClone(o.json) });
    const a = this.answers.shift();
    if (a.status) return { status: a.status, text: a.text ?? '', json: () => JSON.parse(a.text) };
    const payload = { choices: [{ message: a.message }] };
    return { status: 200, text: JSON.stringify(payload), json: () => structuredClone(payload) };
  }
}

function stripTimes(x: J): J {
  if (Array.isArray(x)) return x.map(stripTimes);
  if (x && typeof x === 'object')
    return Object.fromEntries(
      Object.entries(x)
        .filter(([k]) => k !== 'created_at')
        .map(([k, v]) => [k, stripTimes(v)]),
    );
  return x;
}

function normRequest(r: { url: string; auth: string | undefined; body: J }) {
  const b = r.body;
  const messages = b.messages.map((m: J) => {
    if (m.role === 'system')
      return {
        ...m,
        content: m.content.includes('도우미') ? m.content.replace(/오늘은 \d{4}-\d{2}-\d{2}이다/, '오늘은 <날짜>이다') : m.content,
      };
    if (m.role === 'user' && m.content.startsWith('[')) return { ...m, content: JSON.parse(m.content) };
    if (m.role === 'tool') return { ...m, content: stripTimes(JSON.parse(m.content)) };
    return m;
  });
  const out: J = { url: r.url, auth: r.auth, model: b.model, messages };
  if (b.tools) {
    out.tool_choice = b.tool_choice;
    out.has_tools = b.tools.length > 20;
  }
  for (const k of ['temperature', 'max_tokens']) if (k in b) out[k] = b[k];
  return out;
}

test('자산 도우미 대화·승인 흐름이 Python과 같다', async () => {
  const L = await Ledger.open(':memory:');
  const registry = (await Registry.create(L)).add(...ledgerTools, ...planTools);
  const fake = new FakeLLM(script.llm);
  const agent = new Agent(registry, { base_url: 'https://llm.test/v1', api_key: 'k', model: 'm', http: fake });
  const results: unknown[] = [];
  const sid = (v: J) => (v && typeof v === 'object' ? (results[v.$session] as { session: string }).session : v);
  for (const op of script.ops) {
    const a = op.args;
    let r: unknown;
    try {
      if (op.op === 'add_account') r = await L.addAccount(a.name, a.kind, { openingBalance: a.openingBalance, actor: 'golden' });
      else if (op.op === 'chat') r = await agent.chat('session' in a ? sid(a.session) : null, a.text);
      else if (op.op === 'decide') r = await agent.decide(sid(a.session), a.id, a.approve);
      else if (op.op === 'reset') {
        agent.reset(sid(a.session));
        r = null;
      } else if (op.op === 'classify') r = await agent.classify(a.payees, a.categories);
      else if (op.op === 'ping') r = await agent.ping();
      else throw new Error(op.op);
    } catch (e) {
      if (
        e instanceof Error &&
        !(e instanceof AgentNotConfigured && false) &&
        (e.name === 'LedgerError' || e instanceof AgentUpstreamError)
      )
        r = { error: e.message };
      else throw e;
    }
    results.push(toJsonable(r));
  }
  let flat = JSON.stringify(results);
  for (const s of new Set(
    results.flatMap((r) => (r && typeof r === 'object' && 'session' in r ? [(r as { session: string }).session] : [])),
  ))
    flat = flat.replaceAll(s, '<세션>');
  looseEqual(JSON.parse(flat), golden.results, 'results');
  looseEqual(fake.requests.map(normRequest), golden.requests, 'requests');
  const acts = (
    await L.all("SELECT channel, actor, action, target, status, detail FROM activity WHERE channel = 'web-agent' ORDER BY id")
  ).map((r) => {
    const { ms: _ms, session: _s, ...det } = JSON.parse(String(r.detail || '{}'));
    const target = ['agent:message', 'agent:reply', 'agent:error'].includes(String(r.action)) ? '<세션>' : r.target;
    return { action: r.action, target, status: r.status, detail: det };
  });
  looseEqual(acts, golden.activity, 'activity');
  assert.equal((await agent.info()).configured, true);
  await L.close();
});

test('AI 키가 없으면 대화를 시작하지 못한다', async () => {
  const L = await Ledger.open(':memory:');
  const agent = new Agent(await Registry.create(L), { env: {}, http: new FakeLLM([]) });
  assert.equal(await agent.configured(), false);
  assert.deepEqual(await agent.info(), { configured: false, model: null, provider: 'api.x.ai' });
  await assert.rejects(agent.chat(null, '안녕'), AgentNotConfigured);
  await L.close();
});

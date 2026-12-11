/**
 * 구독 AI CLI(Claude Code, Codex, Grok Build)로 오른쪽 채팅을 돌린다. API 키 없이 각 CLI에 구독 계정으로 로그인해 쓴다.
 *
 * - 로그인: 화면에서 「로그인」을 누르면 CLI의 기기 코드 로그인을 띄우고, 나온 주소와 코드를 화면에 보여 준다.
 *   Claude는 브라우저에서 받은 코드를 다시 붙여 넣어야 해서 그 칸을 둔다.
 * - 실행: 한 턴마다 CLI를 한 번 띄운다. CLI의 기본 도구(셸, 파일, 웹)는 끄고 hkwallet MCP만 붙인다.
 *   MCP 토큰은 그 턴에서만 통하는 무작위 값이다. 환경변수는 HOME·PATH·LANG만 넘긴다(서버 비밀이 CLI로 가지 않게).
 * - 로그인 정보는 `<데이터 폴더>/ai/<cli>/`(CLI의 HOME)에 CLI가 직접 저장한다. hkwallet은 그 파일을 읽지 않는다.
 */
import { type ChildProcess, spawn } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

export type CliId = 'claude' | 'codex' | 'grok';
export const CLI_IDS: CliId[] = ['claude', 'codex', 'grok'];
export const CLI_INFO: Record<CliId, { label: string; plan: string; site: string }> = {
  claude: { label: 'Claude', plan: 'Claude Pro·Max 구독 (Claude Code)', site: 'claude.ai' },
  codex: { label: 'ChatGPT', plan: 'ChatGPT Plus·Pro 구독 (Codex)', site: 'chatgpt.com' },
  grok: { label: 'Grok', plan: 'SuperGrok·X Premium+ 구독 (Grok Build)', site: 'grok.com' },
};

/** Grok Build의 기본 도구. 장부 밖(셸, 파일, 이미지, 예약)을 건드리지 않게 모두 뺀다. */
const GROK_BUILTINS =
  'run_terminal_command,read_file,search_replace,list_dir,grep,kill_command_or_subagent,todo_write,get_command_or_subagent_output,' +
  'scheduler_create,scheduler_delete,scheduler_list,monitor,workflow,enter_plan_mode,exit_plan_mode,ask_user_question,send_feedback,' +
  'image_gen,image_edit,image_to_video,reference_to_video,write,x_user_search,x_semantic_search,x_keyword_search,x_thread_fetch';

export class CliError extends Error {}

interface Login {
  proc: ChildProcess;
  url: string | null;
  code: string | null;
  needsCode: boolean;
  output: string;
  started: number;
  state: 'waiting' | 'ok' | 'error';
  error?: string;
}

export interface RunInput {
  system: string;
  prompt: string;
  /** hkwallet MCP 주소(같은 파드 안의 http://127.0.0.1:<포트>/mcp). 없으면 도구 없이 답만 받는다 */
  mcpUrl?: string;
  /** 이 턴에서만 통하는 MCP Bearer 토큰 */
  token?: string;
}

export interface AiCliOptions {
  /** CLI 실행 파일 경로(테스트용). 기본은 PATH의 claude, codex, grok */
  bins?: Partial<Record<CliId, string>>;
  timeoutMs?: number;
}

const ESC = String.fromCharCode(27);
const BEL = String.fromCharCode(7);
const ANSI = new RegExp(`${ESC}\\[[0-9;?]*[A-Za-z]|${ESC}\\][^${BEL}]*${BEL}`, 'g');
const clean = (s: string) => s.replace(ANSI, '').split(String.fromCharCode(0)).join('');

export class AiCli {
  private readonly root: string;
  private readonly bins: Partial<Record<CliId, string>>;
  private readonly timeoutMs: number;
  private readonly logins = new Map<CliId, Login>();
  private versions = new Map<CliId, string | null>();
  /** CLI 실행은 한 번에 하나씩(한 사람이 쓰는 서비스이고, Grok 설정 파일을 턴마다 쓰기 때문이다). */
  private tail: Promise<unknown> = Promise.resolve();

  constructor(dataDir: string, o: AiCliOptions = {}) {
    this.root = join(dataDir, 'ai');
    this.bins = o.bins ?? {};
    this.timeoutMs = o.timeoutMs ?? 180_000;
  }

  private bin(id: CliId): string {
    return this.bins[id] ?? id;
  }

  home(id: CliId): string {
    const h = join(this.root, id);
    mkdirSync(h, { recursive: true, mode: 0o700 });
    return h;
  }

  private work(): string {
    const w = join(this.root, 'work');
    mkdirSync(w, { recursive: true, mode: 0o700 });
    return w;
  }

  private env(id: CliId, extra: Record<string, string> = {}): Record<string, string> {
    return {
      HOME: this.home(id),
      PATH: process.env.PATH ?? '/usr/local/bin:/usr/bin:/bin',
      LANG: 'C.UTF-8',
      TZ: process.env.TZ ?? 'Asia/Seoul',
      NO_COLOR: '1',
      TERM: 'dumb',
      DISABLE_AUTOUPDATER: '1',
      CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: '1',
      ...extra,
    };
  }

  // ---- 고른 CLI ----
  selected(): CliId | null {
    try {
      const v = readFileSync(join(this.root, 'selected'), 'utf8').trim();
      return (CLI_IDS as string[]).includes(v) ? (v as CliId) : null;
    } catch {
      return null;
    }
  }

  select(id: CliId | null): void {
    mkdirSync(this.root, { recursive: true, mode: 0o700 });
    if (id) writeFileSync(join(this.root, 'selected'), id, { mode: 0o600 });
    else rmSync(join(this.root, 'selected'), { force: true });
  }

  /** 로그인 정보 파일이 있는지만 본다(빠르고 네트워크를 쓰지 않는다). 만료는 실행할 때 CLI가 알려 준다. */
  loggedIn(id: CliId): boolean {
    const h = join(this.root, id);
    const file = { claude: '.claude/.credentials.json', codex: '.codex/auth.json', grok: '.grok/auth.json' }[id];
    try {
      return statSync(join(h, file)).size > 2;
    } catch {
      return false;
    }
  }

  /** 지금 쓸 수 있는(고르고 로그인한) CLI */
  active(): CliId | null {
    const id = this.selected();
    return id && this.loggedIn(id) ? id : null;
  }

  private exec(id: CliId, args: string[], opts: { input?: string; env?: Record<string, string>; timeoutMs?: number } = {}) {
    return new Promise<{ code: number | null; out: string; err: string }>((resolve, reject) => {
      let p: ChildProcess;
      try {
        p = spawn(this.bin(id), args, { cwd: this.work(), env: this.env(id, opts.env), stdio: ['pipe', 'pipe', 'pipe'] });
      } catch (e) {
        reject(e);
        return;
      }
      let out = '';
      let err = '';
      p.stdout?.on('data', (d) => {
        if (out.length < 4 << 20) out += d;
      });
      p.stderr?.on('data', (d) => {
        if (err.length < 1 << 20) err += d;
      });
      const timer = setTimeout(() => p.kill('SIGKILL'), opts.timeoutMs ?? this.timeoutMs);
      p.on('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      p.on('close', (code, signal) => {
        clearTimeout(timer);
        resolve({ code: signal ? null : code, out, err });
      });
      p.stdin?.end(opts.input ?? '');
    });
  }

  async version(id: CliId): Promise<string | null> {
    if (this.versions.has(id)) return this.versions.get(id) ?? null;
    let v: string | null = null;
    try {
      const r = await this.exec(id, ['--version'], { timeoutMs: 15_000 });
      v = r.code === 0 ? clean(r.out).trim().split('\n')[0]?.slice(0, 80) || null : null;
    } catch {
      v = null;
    }
    this.versions.set(id, v);
    return v;
  }

  async status() {
    const selected = this.selected();
    const list = [];
    for (const id of CLI_IDS) {
      const l = this.logins.get(id);
      list.push({
        id,
        ...CLI_INFO[id],
        installed: (await this.version(id)) !== null,
        version: await this.version(id),
        logged_in: this.loggedIn(id),
        selected: selected === id,
        login:
          l && (l.state === 'waiting' || Date.now() - l.started < 60_000)
            ? { state: l.state, url: l.url, code: l.code, needs_code: l.needsCode, error: l.error ?? null }
            : null,
      });
    }
    return { selected, active: this.active(), providers: list };
  }

  // ---- 로그인 ----
  /** 기기 코드 로그인을 시작하고, 주소(와 코드)가 나오면 돌려준다. CLI는 사용자가 승인할 때까지 뒤에서 기다린다. */
  async login(id: CliId) {
    if ((await this.version(id)) === null) throw new CliError(`${CLI_INFO[id].label} CLI가 서버에 없습니다`);
    this.logins.get(id)?.proc.kill('SIGKILL');
    const args = { claude: ['auth', 'login', '--claudeai'], codex: ['login', '--device-auth'], grok: ['login', '--device-auth'] }[id];
    const proc = spawn(this.bin(id), args, { cwd: this.work(), env: this.env(id, { BROWSER: 'true' }), stdio: ['pipe', 'pipe', 'pipe'] });
    const l: Login = { proc, url: null, code: null, needsCode: id === 'claude', output: '', started: Date.now(), state: 'waiting' };
    this.logins.set(id, l);
    const timer = setTimeout(() => proc.kill('SIGKILL'), 15 * 60_000);
    const parse = (d: Buffer) => {
      l.output = (l.output + clean(String(d))).slice(-8000);
      const url = l.output.match(/https:\/\/\S+/g)?.find((u) => /oauth|device|authorize/.test(u));
      if (url && !l.url) l.url = url.replace(/[)\].,]+$/, '');
      if (id !== 'claude' && !l.code) l.code = l.output.match(/\b[A-Z0-9]{4}-[A-Z0-9]{4,6}\b/)?.[0] ?? null;
    };
    proc.stdout?.on('data', parse);
    proc.stderr?.on('data', parse);
    proc.on('error', (e) => {
      l.state = 'error';
      l.error = e.message;
    });
    proc.on('close', (code) => {
      clearTimeout(timer);
      if (l.state !== 'waiting') return;
      const ok = code === 0 && this.loggedIn(id);
      l.state = ok ? 'ok' : 'error';
      if (!ok) l.error = l.output.split('\n').filter(Boolean).slice(-2).join(' ').slice(0, 200) || '로그인하지 못했습니다';
      // 처음 로그인한 CLI는 바로 쓰게 고른다.
      if (ok && !this.active()) this.select(id);
    });
    for (let i = 0; i < 100 && !l.url && l.state === 'waiting'; i++) await new Promise((r) => setTimeout(r, 150));
    if (!l.url) {
      proc.kill('SIGKILL');
      throw new CliError(`로그인 주소를 받지 못했습니다: ${l.error ?? l.output.slice(-200)}`);
    }
    return { url: l.url, code: l.code, needs_code: l.needsCode };
  }

  /** Claude: 브라우저에서 받은 코드를 로그인 중인 CLI에 넘긴다. */
  async submitCode(id: CliId, code: string) {
    const l = this.logins.get(id);
    if (l?.state !== 'waiting' || !l) throw new CliError('진행 중인 로그인이 없습니다. 「로그인」을 다시 눌러 주세요');
    const c = code.trim();
    if (!c || c.length > 2000 || /\s/.test(c)) throw new CliError('코드를 그대로 붙여 넣어 주세요');
    l.proc.stdin?.write(`${c}\n`);
    for (let i = 0; i < 100 && l.state === 'waiting'; i++) await new Promise((r) => setTimeout(r, 150));
    if ((l.state as Login['state']) === 'error') throw new CliError(l.error ?? '로그인하지 못했습니다');
    return { logged_in: this.loggedIn(id) };
  }

  async logout(id: CliId) {
    this.logins.get(id)?.proc.kill('SIGKILL');
    this.logins.delete(id);
    const args = { claude: ['auth', 'logout'], codex: ['logout'], grok: ['logout'] }[id];
    await this.exec(id, args, { timeoutMs: 20_000 }).catch(() => undefined);
    // CLI가 지우지 못했어도 로그인 정보가 남지 않게 지운다.
    const h = join(this.root, id);
    for (const f of ['.claude/.credentials.json', '.codex/auth.json', '.grok/auth.json'])
      if (existsSync(join(h, f))) rmSync(join(h, f), { force: true });
    if (this.selected() === id) this.select(null);
    return { logged_in: false };
  }

  // ---- 실행 ----
  run(id: CliId, input: RunInput): Promise<string> {
    const next = this.tail.then(
      () => this.runOnce(id, input),
      () => this.runOnce(id, input),
    );
    this.tail = next.catch(() => undefined);
    return next;
  }

  private async runOnce(id: CliId, { system, prompt, mcpUrl, token }: RunInput): Promise<string> {
    let r: Awaited<ReturnType<AiCli['exec']>>;
    if (id === 'claude') {
      const mcp = mcpUrl
        ? [
            '--mcp-config',
            JSON.stringify({ mcpServers: { hkwallet: { type: 'http', url: mcpUrl, headers: { Authorization: `Bearer ${token}` } } } }),
          ]
        : [];
      r = await this.exec(
        id,
        [
          '-p',
          '--output-format',
          'json',
          '--strict-mcp-config',
          ...mcp,
          '--tools',
          '',
          '--allowedTools',
          'mcp__hkwallet',
          '--system-prompt',
          system,
          '--no-session-persistence',
          '--setting-sources',
          '',
        ],
        { input: prompt },
      );
      const j = parseJson(r.out);
      if (j && typeof j.result === 'string' && !j.is_error) return j.result;
      throw new CliError(failure('Claude', j?.result ?? r.err ?? r.out));
    }
    if (id === 'codex') {
      const outFile = join(this.work(), `codex-${process.pid}-${Date.now()}.txt`);
      try {
        r = await this.exec(
          id,
          [
            'exec',
            '--json',
            '--skip-git-repo-check',
            '--ephemeral',
            '--ignore-user-config',
            '-s',
            'read-only',
            '-c',
            'approval_policy="never"',
            ...(mcpUrl
              ? [
                  '-c',
                  `mcp_servers.hkwallet.url=${JSON.stringify(mcpUrl)}`,
                  '-c',
                  'mcp_servers.hkwallet.bearer_token_env_var="HKW_TURN_TOKEN"',
                  '-c',
                  'mcp_servers.hkwallet.default_tools_approval_mode="approve"',
                ]
              : []),
            '-c',
            'web_search="disabled"',
            '-c',
            `developer_instructions=${JSON.stringify(system)}`,
            '--disable',
            'shell_tool',
            '--disable',
            'unified_exec',
            '--disable',
            'view_image',
            '--disable',
            'apps',
            '--disable',
            'plugins',
            '-o',
            outFile,
            '-',
          ],
          { input: prompt, env: { HKW_TURN_TOKEN: token ?? '' } },
        );
        const text = existsSync(outFile) ? readFileSync(outFile, 'utf8').trim() : '';
        if (r.code === 0 && text) return text;
        const errs = r.out
          .split('\n')
          .map(parseJson)
          .filter((e) => e && (e.type === 'error' || e.type === 'turn.failed'))
          .map((e) => String(e?.message ?? (e?.error as { message?: string } | undefined)?.message ?? ''));
        throw new CliError(failure('ChatGPT', errs.at(-1) || r.err));
      } finally {
        rmSync(outFile, { force: true });
      }
    }
    // grok: MCP는 설정 파일로만 붙일 수 있다(사용자 범위 설정. 작업 폴더 설정은 신뢰하지 않아 무시된다).
    const cfgDir = join(this.home(id), '.grok');
    mkdirSync(cfgDir, { recursive: true, mode: 0o700 });
    const cfg = join(cfgDir, 'config.toml');
    writeFileSync(
      cfg,
      mcpUrl
        ? `[mcp_servers.hkwallet]\nurl = ${JSON.stringify(mcpUrl)}\nheaders = { Authorization = ${JSON.stringify(`Bearer ${token}`)} }\n`
        : '',
      { mode: 0o600 },
    );
    const promptFile = join(this.work(), `grok-${process.pid}-${Date.now()}.txt`);
    writeFileSync(promptFile, prompt, { mode: 0o600 });
    try {
      r = await this.exec(id, [
        '--prompt-file',
        promptFile,
        '--output-format',
        'json',
        '--system-prompt-override',
        system,
        '--always-approve',
        '--no-memory',
        '--no-subagents',
        '--no-plan',
        '--disable-web-search',
        '--disallowed-tools',
        GROK_BUILTINS,
      ]);
    } finally {
      rmSync(promptFile, { force: true });
      writeFileSync(cfg, '', { mode: 0o600 }); // 턴이 끝나면 토큰을 지운다
    }
    const j = parseJson(r.out.slice(r.out.indexOf('{')));
    if (j && typeof j.result === 'string' && !j.is_error) return j.result;
    throw new CliError(failure('Grok', j?.result ?? r.err ?? r.out));
  }
}

function parseJson(s: string): Record<string, unknown> | null {
  try {
    const v = JSON.parse(clean(s).trim());
    return v && typeof v === 'object' ? (v as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function failure(label: string, detail: unknown): string {
  const d = clean(String(detail ?? ''))
    .trim()
    .split('\n')
    .filter(Boolean)
    .slice(-2)
    .join(' ')
    .slice(0, 200);
  if (/401|unauthori[sz]ed|log ?in|expired|credential/i.test(d))
    return `${label} 로그인이 풀렸습니다. 관리 → 연결의 「구독 AI」에서 다시 로그인해 주세요 (${d})`;
  if (/rate|limit|quota|usage/i.test(d)) return `${label} 구독 사용량이 다 찼습니다. 잠시 뒤 다시 해 주세요 (${d})`;
  return `${label}이(가) 답하지 못했습니다${d ? `: ${d}` : ''}`;
}

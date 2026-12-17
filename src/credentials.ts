/**
 * 연결 키 보관함. 웹 설정 화면에서 넣은 키를 암호화해 장부 DB에 둔다. Python `credentials.py`와 같은 표, 같은 암호화(Fernet)다.
 *
 * - 키는 HKWALLET_ENCRYPTION_KEY(쿠버네티스 Secret)에서 만든다. 없으면 HKWALLET_CONSENT_SECRET. 둘 다 없으면 저장을 거부한다.
 * - 비밀값은 화면·API·기록 어디에도 돌려주지 않는다. 끝 4자리만 보여 준다.
 * - 화면에 넣은 값이 없으면 환경변수(HKWALLET_<회사>_*)를 쓴다.
 * - 에이전트 도구(MCP, 자산 도우미)로는 키를 넣거나 볼 수 없다. 웹(Access 로그인)에서만 바꾼다.
 */

import { Fernet, InvalidToken } from './fernet.ts';
import type { Ledger, Row } from './ledger.ts';
import { LedgerError, nowIso } from './money.ts';
import { egressIp } from './sync.ts';
import { mapSeq } from './util.ts';

export interface ProviderSpec {
  label: string;
  fields: Record<string, string>;
  secret: string[];
  env: Record<string, string>;
  options?: Record<string, string>;
  account_kind?: string;
  help: string;
}

export const PROVIDERS: Record<string, ProviderSpec> = {
  toss: {
    label: '토스증권',
    fields: {
      client_id: 'Client ID',
      client_secret: 'Client Secret',
    },
    secret: ['client_secret'],
    env: {
      client_id: 'HKWALLET_TOSS_CLIENT_ID',
      client_secret: 'HKWALLET_TOSS_CLIENT_SECRET',
    },
    account_kind: 'brokerage',
    help: '토스증권 Open API 키. 보유 종목과 평균 단가를 읽습니다. 허용 IP에 {IP}를 넣어 주세요.',
  },
  upbit: {
    label: '업비트',
    fields: {
      access_key: 'Access Key',
      secret_key: 'Secret Key',
    },
    secret: ['secret_key'],
    env: {
      access_key: 'HKWALLET_UPBIT_ACCESS_KEY',
      secret_key: 'HKWALLET_UPBIT_SECRET_KEY',
    },
    account_kind: 'crypto',
    help: "업비트 Open API에서 '자산조회'만 켜고 허용 IP에 {IP}를 넣어 주세요.",
  },
  kis: {
    label: '한국투자증권',
    fields: {
      app_key: 'App Key',
      app_secret: 'App Secret',
      account: '계좌번호 (12345678-01)',
    },
    secret: ['app_secret'],
    env: {
      app_key: 'HKWALLET_KIS_APP_KEY',
      app_secret: 'HKWALLET_KIS_APP_SECRET',
      account: 'HKWALLET_KIS_ACCOUNT',
    },
    options: {
      demo: '모의투자 서버',
    },
    account_kind: 'brokerage',
    help: 'KIS Developers 앱 키. 잔고만 읽습니다. IP 제한을 켰다면 {IP}를 넣어 주세요.',
  },
  bithumb: {
    label: '빗썸',
    fields: {
      access_key: 'Access Key',
      secret_key: 'Secret Key',
    },
    secret: ['secret_key'],
    env: {
      access_key: 'HKWALLET_BITHUMB_ACCESS_KEY',
      secret_key: 'HKWALLET_BITHUMB_SECRET_KEY',
    },
    account_kind: 'crypto',
    help: "빗썸 API 2.0 키. '자산조회'(수수료까지 맞추려면 '주문조회'도)만 켜고 허용 IP에 {IP}를 넣어 주세요.",
  },
  coinone: {
    label: '코인원',
    fields: {
      access_key: 'Access Token',
      secret_key: 'Secret Key',
    },
    secret: ['secret_key'],
    env: {
      access_key: 'HKWALLET_COINONE_ACCESS_TOKEN',
      secret_key: 'HKWALLET_COINONE_SECRET_KEY',
    },
    account_kind: 'crypto',
    help: "코인원 Open API 2.1 키. '잔고 조회'와 '고객 정보'만 켜 주세요.",
  },
  digitalx: {
    label: '디지털엑스(옛 코빗)',
    fields: {
      api_key: 'API Key',
      secret_key: 'Secret Key',
    },
    secret: ['secret_key'],
    env: {
      api_key: 'HKWALLET_DIGITALX_API_KEY',
      secret_key: 'HKWALLET_DIGITALX_SECRET_KEY',
    },
    account_kind: 'crypto',
    help: "디지털엑스 개발자센터에서 HMAC-SHA256 방식으로 만든 키. 'readBalances'(수수료까지 맞추려면 'readOrders'도)만 켜 주세요.",
  },
  kiwoom: {
    label: '키움증권',
    fields: {
      app_key: 'App Key',
      secret_key: 'Secret Key',
    },
    secret: ['secret_key'],
    env: {
      app_key: 'HKWALLET_KIWOOM_APP_KEY',
      secret_key: 'HKWALLET_KIWOOM_SECRET_KEY',
    },
    options: {
      demo: '모의투자 서버',
    },
    account_kind: 'brokerage',
    help: '키움 REST API(openapi.kiwoom.com) 앱 키. 국내 주식 잔고와 예수금만 읽습니다. 허용 IP에 {IP}를 넣어 주세요.',
  },
  llm: {
    label: '자산 도우미 AI',
    fields: {
      base_url: 'API 주소',
      api_key: 'API 키',
      model: '모델',
    },
    secret: ['api_key'],
    env: {
      base_url: 'HKWALLET_LLM_BASE_URL',
      api_key: 'HKWALLET_LLM_API_KEY',
      model: 'HKWALLET_LLM_MODEL',
    },
    help: 'OpenAI 호환 API. 예: xAI https://api.x.ai/v1, OpenAI https://api.openai.com/v1, OpenRouter https://openrouter.ai/api/v1',
  },
};

export class CredentialError extends LedgerError {}

type Env = Record<string, string | undefined>;

const hint = (v: string) => (v.length >= 8 ? `••••${v.slice(-4)}` : '••••');

export class Credentials {
  readonly L: Ledger;
  private readonly env: Env;

  constructor(ledger: Ledger, env: Env = process.env) {
    this.L = ledger;
    this.env = env;
  }

  async init(): Promise<this> {
    await this.L.schema(
      "CREATE TABLE IF NOT EXISTS credentials (provider TEXT PRIMARY KEY, data TEXT NOT NULL, account_id INTEGER, options TEXT NOT NULL DEFAULT '{}', updated_at TEXT NOT NULL, last_sync TEXT, last_status TEXT)",
    );
    return this;
  }

  private fernet(): Fernet | null {
    const raw = this.env.HKWALLET_ENCRYPTION_KEY || this.env.HKWALLET_CONSENT_SECRET;
    return raw ? Fernet.fromSecret(raw) : null;
  }

  private async row(provider: string): Promise<Row | undefined> {
    return this.L.get('SELECT * FROM credentials WHERE provider = ?', provider);
  }

  private spec(provider: string): ProviderSpec {
    const s = PROVIDERS[provider];
    if (!s) throw new CredentialError('모르는 연결입니다');
    return s;
  }

  /** 복호화한 값. 화면에 넣은 값이 없으면 환경변수. */
  async get(provider: string): Promise<Record<string, string>> {
    const spec = this.spec(provider);
    const r = await this.row(provider);
    if (r) {
      const f = this.fernet();
      if (!f) throw new CredentialError('암호화 키가 없어 저장한 연결 키를 읽을 수 없습니다');
      try {
        return JSON.parse(f.decrypt(String(r.data)).toString('utf8'));
      } catch (e) {
        if (e instanceof InvalidToken) throw new CredentialError('저장한 연결 키를 풀지 못했습니다. 설정에서 다시 넣어 주세요');
        throw e;
      }
    }
    return Object.fromEntries(Object.entries(spec.env).flatMap(([k, e]) => (this.env[e] ? [[k, this.env[e] as string]] : [])));
  }

  async options(provider: string): Promise<Record<string, boolean>> {
    const r = await this.row(provider);
    return r ? JSON.parse(String(r.options)) : {};
  }

  async accountId(provider: string): Promise<number | null> {
    const r = await this.row(provider);
    return r ? ((r.account_id as number | null) ?? null) : null;
  }

  async ready(provider: string): Promise<boolean> {
    let v: Record<string, string>;
    try {
      v = await this.get(provider);
    } catch (e) {
      if (e instanceof CredentialError) return false;
      throw e;
    }
    return Object.keys(this.spec(provider).fields)
      .filter((k) => !(provider === 'llm' && k === 'base_url'))
      .every((k) => v[k]);
  }

  async status() {
    return await mapSeq(Object.entries(PROVIDERS), async ([p, spec]) => {
      const r = await this.row(p);
      let v: Record<string, string> = {};
      let err: string | null = null;
      try {
        v = await this.get(p);
      } catch (e) {
        if (!(e instanceof CredentialError)) throw e;
        err = e.message;
      }
      const opts = r ? JSON.parse(String(r.options)) : {};
      return {
        provider: p,
        label: spec.label,
        help: spec.help.replaceAll('{IP}', egressIp()),
        configured: await this.ready(p),
        source: r ? 'settings' : Object.keys(v).length ? 'env' : null,
        fields: Object.entries(spec.fields).map(([k, label]) => ({
          name: k,
          label,
          secret: spec.secret.includes(k),
          hint: v[k] ? (spec.secret.includes(k) ? hint(v[k]) : v[k]) : null,
        })),
        options: Object.entries(spec.options ?? {}).map(([k, label]) => ({ name: k, label, value: !!opts[k] })),
        account_kind: spec.account_kind ?? null,
        account_id: r ? ((r.account_id as number | null) ?? null) : null,
        updated_at: r ? r.updated_at : null,
        last_sync: r ? r.last_sync : null,
        last_status: r ? r.last_status : null,
        error: err,
      };
    });
  }

  async save(
    provider: string,
    fields: Record<string, unknown>,
    account?: string | number | null,
    options?: Record<string, unknown>,
    actor = 'web',
  ) {
    const spec = this.spec(provider);
    const f = this.fernet();
    if (!f) throw new CredentialError('서버에 암호화 키(HKWALLET_ENCRYPTION_KEY)가 없어 저장할 수 없습니다');
    let cur: Record<string, string> = {};
    try {
      cur = await this.get(provider);
    } catch (e) {
      if (!(e instanceof CredentialError)) throw e;
    }
    const next: Record<string, string> = { ...cur };
    for (const k of Object.keys(spec.fields)) {
      const raw = fields?.[k];
      if (raw === null || raw === undefined) continue;
      const v = String(raw).trim();
      if ([...v].length > 500) throw new CredentialError(`${spec.fields[k]} 값이 너무 깁니다`);
      if (v) next[k] = v;
      else if (!spec.secret.includes(k)) delete next[k];
    }
    if (provider === 'llm' && next.base_url && !next.base_url.startsWith('https://'))
      throw new CredentialError('API 주소는 https:// 로 시작해야 합니다');
    if (provider === 'kis' && next.account && !next.account.includes('-'))
      throw new CredentialError('계좌번호는 12345678-01처럼 넣어 주세요');
    let aid: number | null = null;
    if (account !== null && account !== undefined && account !== '') {
      aid = await this.L.accountId(account);
      // 회사 이름이 비어 있으면 채워서 수수료 기본값을 고를 수 있게 한다
      await this.L.run("UPDATE accounts SET institution = ? WHERE id = ? AND institution = ''", spec.label, aid);
    }
    const opts = Object.fromEntries(Object.keys(spec.options ?? {}).map((k) => [k, !!options?.[k]]));
    await this.L.run(
      'INSERT INTO credentials(provider, data, account_id, options, updated_at) VALUES (?, ?, ?, ?, ?) ON CONFLICT(provider) DO UPDATE SET data=excluded.data, account_id=excluded.account_id, options=excluded.options, updated_at=excluded.updated_at',
      provider,
      f.encrypt(JSON.stringify(next)),
      aid,
      JSON.stringify(opts),
      nowIso(),
    );
    await this.L.audit(actor, 'credentials_save', { provider, fields: Object.keys(next).sort(), account_id: aid });
    return { provider, configured: await this.ready(provider) };
  }

  async delete(provider: string, actor = 'web'): Promise<boolean> {
    const n = (await this.L.run('DELETE FROM credentials WHERE provider = ?', provider)).changes;
    await this.L.audit(actor, 'credentials_delete', { provider });
    return n > 0;
  }

  async mark(provider: string, status: string): Promise<void> {
    await this.L.run('UPDATE credentials SET last_sync = ?, last_status = ? WHERE provider = ?', nowIso(), status.slice(0, 200), provider);
  }
}

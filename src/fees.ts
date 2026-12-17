/**
 * 증권사·거래소 수수료와 세금. Python `fees.py`와 같은 표, 같은 규칙이다.
 *
 * - INSTITUTIONS: 회사별 기본 매매 수수료(온라인·앱 주문 기준). 이벤트·등급·주문 매체에 따라 실제 요율이 다르므로 계좌마다 고쳐 쓸 수 있다.
 * - 연결 키가 있는 곳은 API가 돌려주는 내 계좌의 실제 요율로 저절로 바꾼다.
 * - TAXES: 매도할 때 붙는 세금·규제 수수료. 회사와 상관없이 같다.
 * 아래 카탈로그는 Python 쪽 값을 그대로 옮긴 것이다(요율을 바꾸면 두 곳을 함께 고치고 골든을 다시 만든다).
 */

import type { Ledger, Row } from './ledger.ts';
import { Decimal, LedgerError, nowIso } from './money.ts';
import { mapSeq } from './util.ts';

export interface Institution {
  label: string;
  kind: string;
  api: boolean;
  fees: Record<string, string>;
  verified: boolean;
  note: string;
  source: string;
}
export interface Tax {
  rate: string;
  label: string;
  note: string;
  source: string;
}

export const AS_OF = '2026-12-08';
export const MARKETS: Record<string, string> = {
  kr: '국내 주식',
  us: '미국 주식',
  crypto: '코인',
  fx: '환전 스프레드(미국 주식)',
};
export const INSTITUTIONS: Record<string, Institution> = {
  upbit: {
    label: '업비트',
    kind: 'crypto',
    api: true,
    fees: {
      crypto: '0.0005',
    },
    verified: true,
    note: '원화 마켓 0.05%(예약 주문 등 일부는 0.139%), BTC·USDT 마켓 0.25%. 부가세 포함',
    source: 'https://upbit.com/service_center/fees',
  },
  bithumb: {
    label: '빗썸',
    kind: 'crypto',
    api: true,
    fees: {
      crypto: '0.0025',
    },
    verified: true,
    note: '기본 0.25%. 수수료 쿠폰을 등록하면 0.04%. 쿠폰을 등록했다면 0.04%로 고쳐 주세요',
    source: 'https://www.bithumb.com/react/info/fee/inout',
  },
  coinone: {
    label: '코인원',
    kind: 'crypto',
    api: true,
    fees: {
      crypto: '0.0025',
    },
    verified: true,
    note: '기본 0.25%(메이커·테이커 같음). 바우처를 발급하면 앱·웹 주문 0%, Open API 주문 0.02%',
    source: 'https://coinone.co.kr/support/fee-guide',
  },
  digitalx: {
    label: '디지털엑스(옛 코빗)',
    kind: 'crypto',
    api: true,
    fees: {
      crypto: '0',
    },
    verified: true,
    note: '2026-08-24부터 1년 동안 원화 마켓 전 종목 수수료 0%. 2027-08-24 이후 요율은 다시 확인해야 합니다',
    source: 'https://en.sedaily.com/market/2026/08/23/digitalx-waives-all-trading-fees-for-one-year-in-korean-won',
  },
  gopax: {
    label: '고팍스',
    kind: 'crypto',
    api: false,
    fees: {
      crypto: '0.002',
    },
    verified: false,
    note: '2026-11-06부터 입출금·거래가 멈춰 있습니다. 잔고는 직접 적어 주세요',
    source: 'https://en.sedaily.com/finance/2026/11/19/gopax-trading-halt-hits-day-12-stranding-24-exclusive-coins',
  },
  toss: {
    label: '토스증권',
    kind: 'brokerage',
    api: true,
    fees: {
      kr: '0.00015',
      us: '0.001',
    },
    verified: true,
    note: '내 계좌 API 기준 국내 0.015%, 미국 0.1%(이벤트, 2026-12-08 종료 예정). 연결하면 매일 실제 요율로 맞춥니다',
    source: '토스증권 Open API /api/v1/commissions',
  },
  kis: {
    label: '한국투자증권',
    kind: 'brokerage',
    api: true,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: false,
    note: '온라인 기본 요율은 매체·금액마다 다릅니다. 계좌의 실제 요율로 고쳐 주세요',
    source: 'https://securities.koreainvestment.com',
  },
  kiwoom: {
    label: '키움증권',
    kind: 'brokerage',
    api: true,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: true,
    note: '국내 0.0145~0.015%(유관기관 수수료 포함), 미국은 대부분 0.25% 수준',
    source: 'https://biz.chosun.com/jp/jp-finance/2026/05/04/OKOTUML3S5FOBKZRHHNZUPYWFM/',
  },
  mirae: {
    label: '미래에셋증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00014',
      us: '0.0025',
    },
    verified: false,
    note: '국내 0.013~0.49%로 매체·금액마다 다릅니다. 계좌의 실제 요율로 고쳐 주세요',
    source: 'https://biz.chosun.com/jp/jp-finance/2026/05/04/OKOTUML3S5FOBKZRHHNZUPYWFM/',
  },
  samsung: {
    label: '삼성증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00076',
      us: '0.0025',
    },
    verified: false,
    note: '국내 0.076~0.497%로 매체·금액마다 다릅니다. 이벤트 요율이면 고쳐 주세요',
    source: 'https://biz.chosun.com/jp/jp-finance/2026/05/04/OKOTUML3S5FOBKZRHHNZUPYWFM/',
  },
  nh: {
    label: 'NH투자증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.0001',
      us: '0.0025',
    },
    verified: false,
    note: '국내 0.01~0.50%로 매체·금액마다 다릅니다. 계좌의 실제 요율로 고쳐 주세요',
    source: 'https://biz.chosun.com/jp/jp-finance/2026/05/04/OKOTUML3S5FOBKZRHHNZUPYWFM/',
  },
  kb: {
    label: 'KB증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: false,
    note: '신규·휴면 고객 평생 우대 요율이 따로 있습니다. 계좌의 실제 요율로 고쳐 주세요',
    source: '',
  },
  shinhan: {
    label: '신한투자증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: false,
    note: '월 거래 500억 원 이하 0% 이벤트가 있었습니다. 계좌의 실제 요율로 고쳐 주세요',
    source: '',
  },
  daishin: {
    label: '대신증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: true,
    note: '국내 0.014~0.015%',
    source: 'https://biz.chosun.com/jp/jp-finance/2026/05/04/OKOTUML3S5FOBKZRHHNZUPYWFM/',
  },
  meritz: {
    label: '메리츠증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0',
      us: '0',
    },
    verified: false,
    note: '월 거래 200억 원 이하 0% 이벤트. 이벤트 기간이 끝났으면 고쳐 주세요',
    source: '',
  },
  kakaopay: {
    label: '카카오페이증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.001',
    },
    verified: false,
    note: '계좌의 실제 요율로 고쳐 주세요',
    source: '',
  },
  ls: {
    label: 'LS증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: false,
    note: '계좌의 실제 요율로 고쳐 주세요',
    source: '',
  },
  hana: {
    label: '하나증권',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.0025',
    },
    verified: false,
    note: '계좌의 실제 요율로 고쳐 주세요',
    source: '',
  },
  other: {
    label: '기타',
    kind: 'brokerage',
    api: false,
    fees: {
      kr: '0.00015',
      us: '0.0025',
      crypto: '0.0025',
      fx: '0',
    },
    verified: false,
    note: '계좌의 실제 요율로 고쳐 주세요',
    source: '',
  },
};
export const TAXES: Record<string, Tax> = {
  kr: {
    rate: '0.0020',
    label: '증권거래세·농특세',
    note: '2026년부터 코스피 0.05% + 농어촌특별세 0.15%, 코스닥 0.20%. 어느 쪽이든 매도 금액의 0.20%',
    source: 'https://en.sedaily.com/economy/2026/05/29/koreas-tax-revenue-jumps-219-trillion-won-through-april-on',
  },
  us: {
    rate: '0.0000206',
    label: 'SEC fee',
    note: '2026-04-02 체결분부터 매도 금액의 약 0.00206%',
    source: 'https://www.daiwa.jp/doc/260325.html',
  },
};
export const PAPER_PRESET: Record<string, string> = { crypto: 'upbit', kr: 'toss', us: 'toss' };

/** 계좌의 institution(사람이 적은 회사 이름)을 카탈로그 키로. */
export function byLabel(name: string | null | undefined): string | null {
  if (!name) return null;
  const n = name.replaceAll(' ', '').toLowerCase();
  for (const [k, v] of Object.entries(INSTITUTIONS)) {
    if (
      n === k ||
      n === v.label.replaceAll(' ', '').toLowerCase() ||
      (v.label.split('(')[0] as string).replaceAll(' ', '').toLowerCase() === n
    )
      return k;
  }
  const aliases: [string, string][] = [
    ['코빗', 'digitalx'],
    ['korbit', 'digitalx'],
    ['한투', 'kis'],
    ['한국투자', 'kis'],
    ['키움', 'kiwoom'],
    ['미래에셋', 'mirae'],
    ['nh', 'nh'],
    ['nh투자', 'nh'],
    ['kb', 'kb'],
    ['신한', 'shinhan'],
    ['토스', 'toss'],
    ['카카오페이', 'kakaopay'],
    ['이베스트', 'ls'],
    ['하나', 'hana'],
  ];
  for (const [a, k] of aliases) if (n.startsWith(a)) return k;
  return null;
}

export class FeeError extends LedgerError {}

export class Fees {
  readonly L: Ledger;

  constructor(ledger: Ledger) {
    this.L = ledger;
  }

  async init(): Promise<this> {
    await this.L.schema('CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
    await this.L.schema(
      "CREATE TABLE IF NOT EXISTS account_fees (account_id INTEGER NOT NULL, market TEXT NOT NULL, rate TEXT NOT NULL, source TEXT NOT NULL, note TEXT NOT NULL DEFAULT '', updated_at TEXT NOT NULL, PRIMARY KEY (account_id, market))",
    );
    return this;
  }

  async institutionOf(accountId: number | null | undefined): Promise<string | null> {
    if (!accountId) return null;
    const r = await this.L.get('SELECT institution, name FROM accounts WHERE id = ?', accountId);
    return r ? (byLabel(r.institution as string) ?? byLabel(r.name as string)) : null;
  }

  /** [요율, 출처]. 계좌에 정한 값 → 회사 기본값 → 기타 기본값. */
  async rate(accountId: number | null | undefined, market: string, mode = 'real'): Promise<[Decimal, string]> {
    const other = INSTITUTIONS.other as Institution;
    if (mode === 'paper') {
      const base = market === 'fx' ? 'us' : market; // 환전 스프레드는 미국 주식 기준 회사를 따른다
      const key = await this.L.get('SELECT value FROM settings WHERE key = ?', `paper_fee:${base}`);
      const inst = key ? (key.value as string) : (PAPER_PRESET[base] as string);
      const v = (INSTITUTIONS[inst] ?? other).fees[market];
      return [new Decimal(v ?? (other.fees[market] as string)), `preset:${inst}`];
    }
    if (accountId) {
      const r = await this.L.get('SELECT rate, source FROM account_fees WHERE account_id = ? AND market = ?', accountId, market);
      if (r) return [new Decimal(r.rate as string), r.source as string];
    }
    let inst = await this.institutionOf(accountId);
    let v = (INSTITUTIONS[inst ?? 'other'] ?? other).fees[market];
    if (v === undefined) {
      v = other.fees[market] as string;
      inst = 'other';
    }
    return [new Decimal(v), `preset:${inst ?? 'other'}`];
  }

  static taxRate(market: string): Decimal {
    const t = TAXES[market];
    return t ? new Decimal(t.rate) : new Decimal(0);
  }

  taxRate(market: string): Decimal {
    return Fees.taxRate(market);
  }

  async setRate(accountId: number, market: string, rate: unknown, source = 'manual', note = '', actor = 'web') {
    if (!(market in MARKETS)) throw new FeeError('시장은 kr, us, crypto 중 하나입니다');
    const text = String(rate).trim();
    let r: Decimal;
    try {
      const pct = text.endsWith('%');
      if (!/^[+-]?(\d+\.?\d*|\.\d+)([eE][+-]?\d+)?%?$/.test(text)) throw new Error('not a number');
      r = new Decimal(pct ? text.slice(0, -1) : text).div(pct ? 100 : 1);
    } catch {
      throw new FeeError('수수료율은 숫자로 넣어 주세요 (예: 0.015%)');
    }
    if (r.lt(0) || r.gt('0.01')) throw new FeeError('수수료율은 0%에서 1% 사이여야 합니다');
    const old = await this.L.get('SELECT rate, source FROM account_fees WHERE account_id = ? AND market = ?', accountId, market);
    if (source !== 'manual' && old && old.source === 'manual') {
      // 사람이 고친 값은 API 값으로 덮지 않는다
      return { account_id: accountId, market, rate: new Decimal(old.rate as string), source: 'manual', kept: true };
    }
    if (old && new Decimal(old.rate as string).eq(r) && old.source === source) return { account_id: accountId, market, rate: r, source };
    await this.L.run(
      'INSERT INTO account_fees(account_id, market, rate, source, note, updated_at) VALUES (?,?,?,?,?,?) ON CONFLICT(account_id, market) DO UPDATE SET rate=excluded.rate, source=excluded.source, note=excluded.note, updated_at=excluded.updated_at',
      accountId,
      market,
      r.toFixed(),
      source,
      note.slice(0, 200),
      nowIso(),
    );
    await this.L.audit(actor, 'fee_set', { account_id: accountId, market, rate: r.toFixed(), source });
    return { account_id: accountId, market, rate: r, source };
  }

  async reset(accountId: number, market: string, actor = 'web'): Promise<boolean> {
    const n = (await this.L.run('DELETE FROM account_fees WHERE account_id = ? AND market = ?', accountId, market)).changes;
    await this.L.audit(actor, 'fee_reset', { account_id: accountId, market });
    return n > 0;
  }

  async setPaperPreset(market: string, institution: string, actor = 'web') {
    const inst = INSTITUTIONS[institution];
    if (!(market in MARKETS) || !inst || !(market in inst.fees)) throw new FeeError('그 회사는 이 시장을 다루지 않습니다');
    await this.L.run(
      'INSERT INTO settings(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value=excluded.value',
      `paper_fee:${market}`,
      institution,
    );
    await this.L.audit(actor, 'paper_fee_preset', { market, institution });
    return { market, institution };
  }

  async overview() {
    const accts = await this.L.all(
      "SELECT id, name, kind, institution FROM accounts WHERE closed_on IS NULL AND kind IN ('brokerage','crypto','pension') ORDER BY id",
    );
    const rows = await mapSeq(accts, async (a: Row) => {
      const inst = await this.institutionOf(a.id as number);
      const markets = a.kind === 'crypto' ? ['crypto'] : ['kr', 'us', 'fx'];
      const fees = await Promise.all(
        markets.map(async (m) => {
          const [r, src] = await this.rate(a.id as number, m);
          const o = await this.L.get('SELECT note, updated_at FROM account_fees WHERE account_id = ? AND market = ?', a.id, m);
          return {
            market: m,
            label: MARKETS[m] as string,
            rate: r,
            source: src,
            note: o ? (o.note as string) : '',
            updated_at: o ? (o.updated_at as string) : null,
            tax: this.taxRate(m),
          };
        }),
      );
      return {
        account_id: a.id as number,
        name: a.name as string,
        kind: a.kind as string,
        institution: inst,
        institution_label: inst ? (INSTITUTIONS[inst] as Institution).label : (a.institution as string) || null,
        verified: !!(inst && (INSTITUTIONS[inst] as Institution).verified),
        fees,
      };
    });
    const paper: Record<string, { institution: string; rate: Decimal; tax: Decimal }> = {};
    for (const m of ['kr', 'us', 'crypto']) {
      const [r, src] = await this.rate(null, m, 'paper');
      paper[m] = { institution: src.split(':', 2)[1] as string, rate: r, tax: this.taxRate(m) };
    }
    return {
      as_of: AS_OF,
      accounts: rows,
      paper,
      institutions: Object.entries(INSTITUTIONS).map(([key, v]) => ({
        key,
        label: v.label,
        kind: v.kind,
        api: v.api,
        verified: v.verified,
        note: v.note,
        source: v.source,
        fees: Object.fromEntries(Object.entries(v.fees).map(([m, r]) => [m, new Decimal(r)])),
      })),
      taxes: Object.entries(TAXES).map(([market, t]) => ({
        market,
        rate: new Decimal(t.rate),
        label: t.label,
        note: t.note,
        source: t.source,
      })),
    };
  }
}

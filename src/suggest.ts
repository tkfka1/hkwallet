/**
 * 분류 제안. 분류가 없는 거래를 거래처별로 묶어 분류 후보를 낸다. 제안만 하고, 규칙 저장은 사용자가 확인한 뒤에 한다.
 *
 * 후보를 찾는 순서(앞에서 찾으면 뒤는 보지 않는다)
 * 1. 내역: 같은 거래처가 이미 분류된 거래가 있고 그 분류가 60% 이상이면 그 분류.
 * 2. 키워드: 흔한 가게·서비스 이름(스타벅스, 쿠팡, 넷플릭스, 지하철 등)으로 정한 분류.
 * 3. AI: 자산 도우미 AI가 연결돼 있으면 남은 거래처를 AI에게 묻는다. **거래처 이름만 보낸다**(금액, 날짜, 계좌는 보내지 않는다).
 */
import { payeeKey } from './insights.ts';
import type { Ledger, Row } from './ledger.ts';
import { Decimal } from './money.ts';
import { bump, mostCommon } from './util.ts';

export const KEYWORDS: [string, string[]][] = [
  [
    '카페·간식',
    [
      '스타벅스',
      '투썸',
      '이디야',
      '메가커피',
      '컴포즈',
      '빽다방',
      '할리스',
      '폴바셋',
      '카페',
      '커피',
      '베이커리',
      '파리바게뜨',
      '뚜레쥬르',
      '던킨',
      '배스킨',
      '설빙',
    ],
  ],
  [
    '식비',
    [
      '맥도날드',
      '버거킹',
      '롯데리아',
      '맘스터치',
      'kfc',
      '서브웨이',
      '배달의민족',
      '배민',
      '요기요',
      '쿠팡이츠',
      '식당',
      '치킨',
      '피자',
      '김밥',
      '분식',
      '국밥',
      '고기',
      '마라',
      '초밥',
      '이마트',
      '홈플러스',
      '롯데마트',
      '하나로마트',
      '마켓컬리',
      '컬리',
    ],
  ],
  ['생활용품', ['다이소', '올리브영', '이케아', '무인양품', '오늘의집', 'gs25', 'cu', '세븐일레븐', '이마트24', '미니스톱', '편의점']],
  [
    '교통',
    [
      '지하철',
      '버스',
      '택시',
      '카카오t',
      '타다',
      '코레일',
      'ktx',
      'srt',
      '고속버스',
      '하이패스',
      '주유',
      'gs칼텍스',
      'sk에너지',
      's-oil',
      '현대오일',
      '주차',
      '티머니',
      't-money',
      '모바일이즈',
    ],
  ],
  ['통신', ['skt', 'sk텔레콤', 'kt', 'lg유플러스', 'lgu+', '알뜰폰', '스카이라이프', '인터넷']],
  [
    '구독',
    [
      '넷플릭스',
      'netflix',
      '유튜브',
      'youtube',
      '디즈니',
      '티빙',
      '웨이브',
      '왓챠',
      '스포티파이',
      'spotify',
      '멜론',
      '지니뮤직',
      '애플',
      'apple',
      'google',
      '구글',
      'chatgpt',
      'openai',
      'claude',
      'anthropic',
      '배민클럽',
      '쿠팡와우',
      '네이버플러스',
      'notion',
      'github',
      'adobe',
      '도메인',
      '호스팅',
    ],
  ],
  ['의료', ['병원', '의원', '약국', '치과', '한의원', '안과', '피부과', '내과', '정형외과']],
  [
    '쇼핑',
    [
      '쿠팡',
      '11번가',
      'g마켓',
      '옥션',
      '무신사',
      '29cm',
      '지그재그',
      '에이블리',
      '네이버페이',
      'ssg',
      '롯데온',
      '알리익스프레스',
      '아마존',
      '당근',
    ],
  ],
  [
    '여가',
    [
      'cgv',
      '메가박스',
      '롯데시네마',
      '영화',
      '인터파크',
      '예스24',
      '교보문고',
      '노래방',
      'pc방',
      '골프',
      '볼링',
      '여행',
      '호텔',
      '에어비앤비',
      '야놀자',
      '여기어때',
      '항공',
    ],
  ],
  ['교육', ['학원', '인프런', '클래스101', '패스트캠퍼스', '유데미', 'coursera', '토익', '교육']],
  ['보험', ['보험', '삼성화재', '현대해상', 'db손해', 'kb손해', '메리츠화재', '한화생명', '교보생명']],
  ['세금·공과금', ['국세', '지방세', '세금', '한국전력', '한전', '도시가스', '수도', '관리비', '건강보험', '국민연금']],
  ['이자·수수료', ['수수료', '이자', '연회비']],
  ['급여', ['급여', '월급', '상여', 'salary']],
  ['이자·배당', ['배당', '예금이자', '이자입금']],
];
const MIN_SHARE = new Decimal('0.6');
const INCOME_CATS = new Set(['급여', '이자·배당']);

interface Group {
  key: string;
  payee: string;
  pattern: string;
  count: number;
  total: Decimal;
  income: boolean;
  last: string;
  ids: number[];
}

async function groups(L: Ledger, limit: number): Promise<Group[]> {
  const rows = await L.all(
    "SELECT id, date, amount, payee FROM transactions WHERE category_id IS NULL AND transfer_id IS NULL AND TRIM(payee) != '' ORDER BY date DESC LIMIT 5000",
  );
  const g = new Map<string, { payees: Map<string, number>; count: number; total: Decimal; ids: number[]; last: string }>();
  for (const r of rows) {
    let k = payeeKey(String(r.payee));
    if (!k) continue;
    const w = k.split(' ')[0] as string;
    k = [...w].length >= 2 ? w : k; // 첫 단어로 묶는다(스타벅스 강남점·역삼점 → 스타벅스). 규칙도 이 말로 만든다.
    let x = g.get(k);
    if (!x) {
      x = { payees: new Map(), count: 0, total: new Decimal(0), ids: [], last: '' };
      g.set(k, x);
    }
    bump(x.payees, String(r.payee).trim());
    x.count += 1;
    x.total = x.total.plus(String(r.amount));
    x.ids.push(Number(r.id));
    if (String(r.date) > x.last) x.last = String(r.date);
  }
  const out: Group[] = [];
  for (const [k, x] of g) {
    const first = k.split(' ')[0] as string;
    out.push({
      key: k,
      payee: mostCommon(x.payees)[0],
      pattern: first && [...first].length >= 2 ? first : k,
      count: x.count,
      total: x.total,
      income: x.total.gt(0),
      last: x.last,
      ids: x.ids.slice(0, 50),
    });
  }
  out.sort((a, b) => b.count - a.count || b.total.abs().cmp(a.total.abs()));
  return out.slice(0, limit);
}

/** 거래처 키(그리고 첫 단어) → (분류 이름, 비중). 첫 단어는 두 번 이상 분류된 곳만 쓴다. */
async function history(L: Ledger): Promise<Map<string, [string, Decimal]>> {
  const seen = new Map<string, Map<string, number>>();
  const first = new Map<string, Map<string, number>>();
  const add = (m: Map<string, Map<string, number>>, k: string, name: string) => {
    if (!m.has(k)) m.set(k, new Map());
    bump(m.get(k) as Map<string, number>, name);
  };
  for (const r of await L.all(
    "SELECT t.payee, c.name FROM transactions t JOIN categories c ON c.id = t.category_id WHERE TRIM(t.payee) != '' AND c.kind != 'transfer' ORDER BY t.id DESC LIMIT 8000",
  )) {
    const k = payeeKey(String(r.payee));
    if (k) {
      add(seen, k, String(r.name));
      const w = k.split(' ')[0] as string;
      if ([...w].length >= 2) add(first, w, String(r.name));
    }
  }
  const out = new Map<string, [string, Decimal]>();
  for (const [table, minN] of [
    [first, 2],
    [seen, 1],
  ] as const) {
    // 정확한 키가 첫 단어를 덮어쓴다
    for (const [k, c] of table) {
      const [name, n] = mostCommon(c);
      const all = [...c.values()].reduce((a, b) => a + b, 0);
      const share = new Decimal(n).div(all);
      if (share.gte(MIN_SHARE) && all >= minN) out.set(k, [name, share]);
    }
  }
  return out;
}

function keyword(text: string, names: Set<string>, income: boolean): [string, string] | null {
  const t = text.toLowerCase();
  for (const [cat, words] of KEYWORDS) {
    if (names.has(cat) && INCOME_CATS.has(cat) === income) {
      for (const w of words) if (t.includes(w)) return [cat, w];
    }
  }
  return null;
}

export interface Classifier {
  configured(): Promise<boolean>;
  classify(payees: string[], categories: { name: string; kind: string }[]): Promise<Record<string, string>>;
}

export async function suggest(L: Ledger, agent: Classifier | null = null, limit = 40) {
  const cats = new Map<string, Row>((await L.categories()).filter((c) => c.kind !== 'transfer').map((c) => [String(c.name), c]));
  const names = new Set(cats.keys());
  const hist = await history(L);
  const gs = await groups(L, limit);
  type Item = Group & { category: string; category_id: number; source: string; confidence: number };
  const items: Item[] = [];
  let rest: Group[] = [];
  const kindOf = (g: Group) => (g.income ? 'income' : 'expense');
  for (const g of gs) {
    const h = hist.get(g.key) ?? hist.get(g.pattern);
    if (h && names.has(h[0]) && cats.get(h[0])?.kind === kindOf(g)) {
      items.push({ ...g, category: h[0], category_id: Number(cats.get(h[0])?.id), source: '내역', confidence: h[1].toNumber() });
      continue;
    }
    const k = keyword(g.payee, names, g.income);
    if (k) items.push({ ...g, category: k[0], category_id: Number(cats.get(k[0])?.id), source: '키워드', confidence: 0.7, pattern: k[1] });
    else rest.push(g);
  }
  let aiUsed = false;
  if (rest.length && agent && (await agent.configured())) {
    let ans: Record<string, string> = {};
    try {
      ans = await agent.classify(
        rest.slice(0, 40).map((g) => g.payee),
        [...cats].map(([name, c]) => ({ name, kind: String(c.kind) })),
      );
      aiUsed = true;
    } catch {
      ans = {}; // AI가 안 되면 있는 후보만 낸다
    }
    const left: Group[] = [];
    for (const g of rest) {
      const n = ans[g.payee];
      if (n && names.has(n) && cats.get(n)?.kind === kindOf(g))
        items.push({ ...g, category: n, category_id: Number(cats.get(n)?.id), source: 'AI', confidence: 0.5 });
      else left.push(g);
    }
    rest = left;
  }
  items.sort((a, b) => b.count - a.count || b.total.abs().cmp(a.total.abs()));
  const totalUncat = Number(
    ((await L.get('SELECT COUNT(*) AS n FROM transactions WHERE category_id IS NULL AND transfer_id IS NULL')) as Row).n,
  );
  return {
    items,
    unmatched: rest.map((g) => ({ payee: g.payee, count: g.count, total: g.total })),
    uncategorized_total: totalUncat,
    ai_used: aiUsed,
    ai_available: !!(await agent?.configured()),
  };
}

export function parseAiJson(text: string): Record<string, string> {
  const m = /\{[\s\S]*\}/.exec(text || '');
  if (!m) return {};
  try {
    const d = JSON.parse(m[0]);
    if (!d || typeof d !== 'object' || Array.isArray(d)) return {};
    return Object.fromEntries(
      Object.entries(d)
        .filter(([, v]) => typeof v === 'string')
        .map(([k, v]) => [k, String(v)]),
    );
  } catch {
    return {};
  }
}

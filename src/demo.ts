/**
 * 가상 데모 데이터. 실제 사람·계좌·거래와 관계없는 지어낸 값이다(거래처는 흔한 상호, 금액은 고르게 섞은 값).
 * 처음 설치한 뒤 화면을 둘러보거나 시험할 때 쓴다: `node src/cli.ts demo`
 *
 * - 장부에 계좌가 하나라도 있으면 아무것도 하지 않는다(실제 장부에 섞이지 않게).
 * - 모든 변경은 도구로 하므로 활동 기록에 `cli:demo`로 남는다.
 * - 시세를 받지 않는다(네트워크 없이 돈다). 모의투자 프로필은 만들기만 하고, 봇은 서버가 돌 때 시세를 받는다.
 */
import type { Registry } from './registry.ts';

const ACTOR = 'cli:demo';

/** 기준 달(YYYY-MM)부터 n달 전의 달 */
function monthsBefore(base: Date, n: number): string {
  const d = new Date(Date.UTC(base.getUTCFullYear(), base.getUTCMonth() - n, 1));
  return d.toISOString().slice(0, 7);
}

/** 매번 같은 결과가 나오는 간단한 난수(데모가 실행할 때마다 달라지지 않게) */
function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s * 1664525 + 1013904223) >>> 0;
    return s / 2 ** 32;
  };
}

export async function seedDemo(registry: Registry, now = new Date()): Promise<{ accounts: number; transactions: number }> {
  const L = registry.ledger;
  if ((await L.accounts()).length)
    throw new Error('장부에 이미 계좌가 있어 데모 데이터를 넣지 않았습니다. 빈 데이터 폴더(HKWALLET_DATA_DIR)에서 실행해 주세요');
  const call = (name: string, args: Record<string, unknown>) => registry.call(name, args, ACTOR);
  const start = `${monthsBefore(now, 3)}-01`;
  const today = now.toISOString().slice(0, 10);
  /** 미래 날짜 거래는 만들지 않는다 */
  const past = (date: string) => date <= today;

  await call('add_account', { name: '가상 월급통장', kind: 'bank', institution: '예시은행', opening_balance: 2400000, opened_on: start });
  await call('add_account', { name: '가상 비상금', kind: 'bank', institution: '예시은행', opening_balance: 5000000, opened_on: start });
  await call('add_account', { name: '가상 카드', kind: 'card', institution: '예시카드', opened_on: start });
  await call('add_account', { name: '가상 증권', kind: 'brokerage', institution: '예시증권', opening_balance: 0, opened_on: start });

  const r = rng(20261211);
  const spend: [string, string, number, number][] = [
    ['동네식당', '식비', 8000, 16000],
    ['편의점', '식비', 3000, 12000],
    ['카페', '카페·간식', 4000, 7500],
    ['마트', '생활용품', 20000, 90000],
    ['지하철·버스', '교통', 1500, 3000],
    ['서점', '교육', 12000, 30000],
    ['온라인쇼핑', '쇼핑', 15000, 80000],
  ];
  let tx = 0;
  let unpaid = 0; // 지난달 카드 사용액. 이번 달 27일에 월급통장에서 갚는다
  for (let m = 3; m >= 0; m--) {
    const month = monthsBefore(now, m);
    const last = m === 0 ? now.getUTCDate() : 28;
    for (const [day, amount, payee, category] of [
      ['25', 3200000, '예시회사 급여', '급여'],
      ['05', -550000, '월세', '주거·관리비'],
    ] as const) {
      if (!past(`${month}-${day}`)) continue;
      await call('add_transaction', { account: '가상 월급통장', date: `${month}-${day}`, amount, payee, category });
      tx += 1;
    }
    if (unpaid && past(`${month}-27`)) {
      await call('add_transfer', {
        from_account: '가상 월급통장',
        to_account: '가상 카드',
        date: `${month}-27`,
        amount: unpaid,
        category: '카드 대금',
      });
      tx += 2;
      unpaid = 0;
    }
    for (let i = 0; i < 18; i++) {
      const [payee, category, lo, hi] = spend[Math.floor(r() * spend.length)] as [string, string, number, number];
      const day = String(1 + Math.floor(r() * last)).padStart(2, '0');
      if (!past(`${month}-${day}`)) continue;
      const amount = -Math.round((lo + r() * (hi - lo)) / 100) * 100;
      await call('add_transaction', { account: '가상 카드', date: `${month}-${day}`, amount, payee, category });
      tx += 1;
      unpaid -= amount;
    }
  }
  const thisMonth = monthsBefore(now, 0);
  await call('set_budget', { month: thisMonth, category: '식비', amount: -400000 });
  await call('set_budget', { month: thisMonth, category: '카페·간식', amount: -80000 });
  await call('add_category_rule', { pattern: '카페', category: '카페·간식' });
  await call('add_subscription', {
    name: '예시 음악 구독',
    amount: 10900,
    cycle: 'monthly',
    day: 15,
    category: '구독',
    account: '가상 카드',
  });
  await call('add_subscription', {
    name: '예시 휴대폰 요금',
    amount: 55000,
    cycle: 'monthly',
    day: 20,
    category: '통신',
    account: '가상 카드',
  });
  await call('add_goal', { name: '여행 자금', target: 3000000, source: 'manual', saved: 800000 });
  await call('add_loan', { name: '예시 학자금 대출', principal: 12000000, rate: 2.9, months: 120, method: 'annuity', start_on: start });
  await call('set_account_cash', { account: '가상 증권', cash: 1000000 });
  await call('record_investment_trade', {
    account: '가상 증권',
    side: 'buy',
    symbol: '005930',
    qty: 10,
    price: 70000,
    date: start,
    memo: '데모',
  });
  // 시세를 받지 않고 평가액을 직접 적는다(서버가 돌면 10분마다 실제 시세로 다시 맞춘다).
  await call('set_valuation', { account: '가상 증권', value: 1720000, date: today, note: '데모 평가액' });
  await call('create_paper_profile', {
    name: '데모 코인 추세',
    market: 'crypto',
    cash: 10000000,
    strategy: 'trend',
    params: { period: 20, band: 0 },
    symbols: ['KRW-BTC', 'KRW-ETH'],
  });
  return { accounts: (await L.accounts()).length, transactions: tx };
}

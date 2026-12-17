/** 구독, 목표·대출, 소비 분석, 분류 제안 도구. 이름·설명·종류는 Python `tools.py`와 같다. */
import { z } from 'zod';
import { allocation, monthlyReport, recurring, spendingTrend } from '../insights.ts';
import { type AnyTool, defineTool } from '../registry.ts';
import { ACCOUNT, CATEGORY, DATE, INT, limit, NUM, S } from '../schemas.ts';
import { suggest } from '../suggest.ts';

const cycle = z
  .enum(['days', 'weekly', 'monthly', 'yearly'])
  .describe('days=interval일마다, weekly=interval주마다, monthly=interval개월마다, yearly=interval년마다');
const subShape = {
  name: S,
  amount: NUM,
  cycle: cycle.optional(),
  interval: INT.min(1).max(365).describe('간격. 기본 1 (예: 분기=monthly+3)').optional(),
  anchor: S.describe('첫 결제일 YYYY-MM-DD. days·weekly는 꼭 필요(요일이 정해진다)').optional(),
  day: INT.min(1).max(31).describe('monthly·yearly 결제일').optional(),
  month: INT.min(1).max(12).describe('yearly 결제 달, monthly+interval>1이면 결제하는 달 하나').optional(),
  category: CATEGORY.describe('분류 이름 또는 id (예: 구독, 통신)').optional(),
  account: ACCOUNT.nullable().describe('결제 계좌(카드). 정하면 결제일에 거래로 저절로 적는다').optional(),
  memo: S.optional(),
};
const method = z.enum(['annuity', 'equal', 'bullet']).describe('원리금균등, 원금균등, 만기일시');
const rate = z.union([z.string(), z.number()]).describe('연이율 %, 예 4.5');
const months = INT.min(1).max(600);
const goalShape = {
  name: S,
  target: NUM,
  deadline: S.describe('YYYY-MM-DD(오늘 이후). 없으면 기한 없음').optional(),
  source: z
    .enum(['manual', 'account', 'networth'])
    .describe('manual=직접 모은 금액을 더해 간다, account=계좌 잔액이 진행 금액, networth=순자산이 진행 금액')
    .optional(),
  account: ACCOUNT.optional(),
  saved: NUM.optional(),
  note: S.optional(),
};
const loanShape = {
  name: S,
  principal: NUM,
  rate,
  months,
  method: method.optional(),
  start_on: DATE.optional(),
  account: ACCOUNT.optional(),
  note: S.optional(),
};
const id = INT;

const withoutId = <T extends { id: unknown }>(a: T): Record<string, unknown> => {
  const { id: _id, ...rest } = a;
  return rest;
};

export const planTools: AnyTool[] = [
  // ---- 구독 ----
  defineTool({
    name: 'list_subscriptions',
    title: '구독 목록',
    description: '등록한 구독(이름, 금액, 매월/매년 결제일, 다음 결제일과 D-day, 결제 계좌)과 월·연 합계.',
    kind: 'read',
    shape: {},
    handler: ({ subs }) => subs.list(),
  }),
  defineTool({
    name: 'add_subscription',
    title: '구독 등록',
    description:
      '정기 결제를 등록한다. amount는 한 번 결제 금액(양수). 결제 계좌를 정하면 결제일이 지난 뒤 거래로 저절로 적는다 (등록 전 결제일은 적지 않는다).',
    kind: 'write',
    shape: { ...subShape, start_on: DATE.optional() },
    handler: ({ subs, actor }, a) => subs.add(a, actor),
  }),
  defineTool({
    name: 'update_subscription',
    title: '구독 고치기',
    description: '구독의 금액, 결제일, 계좌, 분류를 고치거나 active=false로 멈춘다.',
    kind: 'write',
    shape: {
      ...Object.fromEntries(Object.entries(subShape).map(([k, v]) => [k, k === 'name' || k === 'amount' ? v.optional() : v])),
      id,
      active: z.boolean().optional(),
    },
    handler: ({ subs, actor }, a) => subs.update((a as { id: number }).id, withoutId(a as { id: number }), actor),
  }),
  defineTool({
    name: 'delete_subscription',
    title: '구독 지우기',
    description: '구독 등록을 지운다. 이미 적힌 거래는 남는다.',
    kind: 'write',
    shape: { id },
    handler: async ({ subs, actor }, a) => ({ removed: await subs.delete(a.id, actor) }),
  }),

  // ---- 목표 ----
  defineTool({
    name: 'list_goals',
    title: '목표·저축',
    description: '목표별 진행률, 남은 금액, 기한까지 매달 필요한 금액, 지금 속도로 닿을 날짜와 기한 안에 닿는지.',
    kind: 'read',
    shape: {},
    handler: ({ plans }) => plans.goals(),
  }),
  defineTool({
    name: 'add_goal',
    title: '목표 만들기',
    description: '저축·자산 목표를 만든다. 기한을 주면 매달 필요한 금액을 계산한다.',
    kind: 'write',
    shape: goalShape,
    handler: ({ plans, actor }, a) => plans.addGoal(a, actor),
  }),
  defineTool({
    name: 'update_goal',
    title: '목표 고치기',
    description: '목표의 이름, 금액, 기한, 메모를 고친다.',
    kind: 'write',
    shape: { id, name: S.optional(), target: NUM.optional(), deadline: S.optional(), note: S.optional() },
    handler: ({ plans, actor }, a) => plans.updateGoal(a.id, withoutId(a), actor),
  }),
  defineTool({
    name: 'add_to_goal',
    title: '목표에 모으기',
    description: '직접 모으기 목표에 금액을 더한다(빼려면 음수).',
    kind: 'write',
    shape: { id, amount: NUM },
    handler: ({ plans, actor }, a) => plans.contribute(a.id, a.amount, actor),
  }),
  defineTool({
    name: 'delete_goal',
    title: '목표 지우기',
    description: '목표를 지운다.',
    kind: 'destructive',
    shape: { id },
    handler: async ({ plans, actor }, a) => ({ removed: await plans.deleteGoal(a.id, actor) }),
  }),

  // ---- 대출 ----
  defineTool({
    name: 'list_loans',
    title: '대출 목록',
    description: '등록한 대출의 남은 원금, 이번 달 납부액, 다음 납부일, 남은 이자, 끝나는 날.',
    kind: 'read',
    shape: {},
    handler: ({ plans }) => plans.loans(),
  }),
  defineTool({
    name: 'get_loan_schedule',
    title: '대출 상환표',
    description:
      '대출 한 건의 회차별 상환표(납부액, 원금, 이자, 잔액). extra_monthly(매달 추가 상환)나 lump(한꺼번에 상환)를 주면 줄어드는 기간과 이자를 함께 보여 준다.',
    kind: 'read',
    shape: { id, extra_monthly: NUM.optional(), lump: NUM.optional() },
    handler: ({ plans }, a) => plans.loan(a.id, a.extra_monthly ?? 0, a.lump ?? 0),
  }),
  defineTool({
    name: 'simulate_loan',
    title: '대출 계산기',
    description: '저장하지 않고 원금·이자율·기간·방식으로 월 납부액과 총 이자를 계산한다. 추가 상환도 비교할 수 있다.',
    kind: 'read',
    shape: { principal: NUM, rate, months, method: method.optional(), extra_monthly: NUM.optional(), lump: NUM.optional() },
    handler: ({ plans }, a) => plans.simulate(a),
  }),
  defineTool({
    name: 'add_loan',
    title: '대출 등록',
    description:
      '대출을 등록해 상환표와 남은 원금을 본다. 시작일 한 달 뒤부터 매달 같은 날 납부한다고 계산한다. 실제 납부는 거래로 따로 기록한다.',
    kind: 'write',
    shape: loanShape,
    handler: ({ plans, actor }, a) => plans.addLoan(a, actor),
  }),
  defineTool({
    name: 'update_loan',
    title: '대출 고치기',
    description: '대출의 이름, 이율(변동금리), 연결 계좌, 메모를 고친다. 원금·기간·방식은 지우고 다시 등록한다.',
    kind: 'write',
    shape: { id, name: S.optional(), rate: rate.optional(), account: ACCOUNT.optional(), note: S.optional() },
    handler: ({ plans, actor }, a) => plans.updateLoan(a.id, withoutId(a), actor),
  }),
  defineTool({
    name: 'delete_loan',
    title: '대출 지우기',
    description: '대출 등록을 지운다. 장부의 거래와 계좌는 그대로다.',
    kind: 'destructive',
    shape: { id },
    handler: async ({ plans, actor }, a) => ({ removed: await plans.deleteLoan(a.id, actor) }),
  }),

  // ---- 소비 분석 ----
  defineTool({
    name: 'get_recurring_expenses',
    title: '고정비·구독',
    description: '최근 몇 달 동안 매달 비슷한 금액이 나간 거래처(월세, 통신, 구독 등)와 월·연 합계, 다음 예상 날짜.',
    kind: 'read',
    shape: { months: INT.min(3).max(24).optional() },
    handler: ({ ledger }, a) => recurring(ledger, a.months ?? 6),
  }),
  defineTool({
    name: 'get_monthly_report',
    title: '월간 리포트',
    description:
      '한 달 요약(기본 지난달): 수입·지출·남은 돈·저축률, 지난달과 비교, 분류별 지출과 예산 초과, 가장 큰 지출, 미분류 건수, 새로 생긴 고정비, 순자산 변화, 투자 실현 손익과 배당.',
    kind: 'read',
    shape: { month: S.describe('YYYY-MM. 비우면 지난달').optional() },
    handler: ({ ledger }, a) => monthlyReport(ledger, a.month),
  }),
  defineTool({
    name: 'get_spending_trend',
    title: '소비 추이',
    description: '최근 몇 달의 월별 수입·지출과 분류별 지출, 이번 달이 평소보다 얼마나 많은지.',
    kind: 'read',
    shape: { months: INT.min(2).max(24).optional() },
    handler: ({ ledger }, a) => spendingTrend(ledger, a.months ?? 6),
  }),
  defineTool({
    name: 'get_asset_allocation',
    title: '자산 구성',
    description: '은행·증권·코인·부동산 등 종류별 금액과 비중, 부채 비율.',
    kind: 'read',
    shape: {},
    handler: ({ ledger }) => allocation(ledger),
  }),
  defineTool({
    name: 'suggest_categories',
    title: '분류 제안',
    description:
      '분류가 없는 거래를 거래처별로 묶어 분류 후보를 낸다(내역, 키워드, AI 순). 제안만 하고 저장하지 않는다. 맞으면 add_category_rule(pattern, category)로 규칙을 만들면 기존 미분류 거래에도 적용된다. AI를 쓸 때도 거래처 이름만 보낸다.',
    kind: 'read',
    shape: { limit: limit(100).optional() },
    handler: ({ ledger, agent }, a) => suggest(ledger, agent, a.limit ?? 40),
  }),
];

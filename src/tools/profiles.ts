/** 모의투자 프로필 도구. 모두 가상 체결이고 실제 주문은 나가지 않는다. */
import { z } from 'zod';
import { type AnyTool, defineTool } from '../registry.ts';
import { INT, NUM, S } from '../schemas.ts';
import { REGISTRY } from '../trading/strategies.ts';

const STRATEGY = z.enum(Object.keys(REGISTRY).sort() as [string, ...string[]]);
const REF = z.union([z.string(), z.number().int()]).describe('프로필 이름이나 번호');
const MARKET = z
  .enum(['crypto', 'stock'])
  .describe('이 프로필이 다룰 시장: crypto(코인, 업비트 KRW 마켓) 또는 stock(주식, 국내 005930·미국 AAPL). 만든 뒤에는 바꿀 수 없다');
const fields = {
  cash: NUM.describe('직접 사고파는 모의 계좌의 시작 가상 현금(원). 기본 1,000만 원').optional(),
  strategy: STRATEGY.describe('봇이 쓸 전략. 종목을 넣으려면 필요하다').optional(),
  params: z.record(z.string(), z.unknown()).describe('전략 인자. 예: trend는 {period:100, band:0}').optional(),
  symbols: z
    .array(S)
    .describe('봇이 돌 종목. 코인 프로필은 KRW-BTC처럼, 주식 프로필은 국내 005930·미국 AAPL처럼. 통째로 바뀐다')
    .optional(),
  stop_loss_pct: z.number().nullable().describe('손절 %. 비우면 없음').optional(),
  take_profit_pct: z.number().nullable().describe('익절 %. 비우면 없음').optional(),
  notify_trades: z.boolean().describe('이 프로필 봇의 체결을 알림으로 보낼지. 기본 true. 바꿔도 봇은 다시 시작하지 않는다').optional(),
};

export const profileTools: AnyTool[] = [
  defineTool({
    name: 'list_paper_profiles',
    title: '모의투자 프로필 목록',
    description:
      '모의투자 프로필(기본 포함)과 성적: 직접 하는 모의 계좌의 평가액·수익률, 봇 수·보유·거래 수·평가금액·수익률. 프로필끼리 견줄 때 쓴다.',
    kind: 'read',
    shape: {},
    handler: ({ profiles }) => profiles.list(),
  }),
  defineTool({
    name: 'get_profile_history',
    title: '프로필 성적 추이',
    description:
      '자동매매 프로필마다 날짜별 원화·달러 수익률(%), 보유 수, 끝난 거래 수. 하루 한 줄씩 쌓인다. 기간별로 어느 방식이 나았는지 볼 때 쓴다.',
    kind: 'read',
    shape: { days: INT.min(1).max(730).optional() },
    handler: ({ profiles }, a) => profiles.history(a.days ?? 90),
  }),
  defineTool({
    name: 'compare_paper_profiles',
    title: '프로필 과거 비교',
    description:
      '프로필마다 정해 둔 전략·종목·손절·익절을 과거 일봉에 돌려 수익률, 같은 기간 단순 보유, 최대 낙폭, 거래 수를 견준다. 새로 만든 프로필도 바로 비교할 수 있다. 과거 성적이라 앞으로를 보장하지 않는다. days는 되돌려 볼 일수(60~3000).',
    kind: 'read',
    shape: { days: INT.min(60).max(3000).optional() },
    handler: ({ profiles }, a) => profiles.compareBacktests(a.days ?? 730),
  }),
  defineTool({
    name: 'create_paper_profile',
    title: '모의투자 프로필 만들기',
    description:
      '이름을 붙인 모의투자 프로필을 만든다. 시장(market)은 코인이나 주식 중 하나로 정한다. 자동매매는 모두 프로필 안에서 돈다. 프로필마다 가상 현금으로 직접 사고파는 모의 계좌(paper_order의 profile)와, 정한 전략으로 종목을 자동으로 사고파는 봇이 따로 돈다. 예: 공격형(추세 20일, 손절 없음)과 안정형(추세 100일, 손절 5%)을 나란히 돌려 비교. 가상 체결이고 실제 주문은 나가지 않는다. 프로필은 20개, 봇은 프로필마다 20개까지.',
    kind: 'write',
    shape: { name: S, market: MARKET, ...fields },
    handler: ({ profiles, actor }, a) => profiles.create(a, actor),
  }),
  defineTool({
    name: 'update_paper_profile',
    title: '모의투자 프로필 고치기',
    description:
      '프로필의 이름, 봇 종목·전략·손절·익절을 고친다. 전략이나 손절·익절을 바꾸면 그 프로필의 봇은 처음부터 다시 시작하고, 빠진 종목의 봇은 지운다. 시작 금액은 reset_paper_account(profile)로 다시 시작할 때 적용된다.',
    kind: 'write',
    shape: { profile: REF, new_name: S.optional(), ...fields },
    handler: ({ profiles, actor }, a) => {
      const { profile, ...rest } = a;
      return profiles.update(profile, rest, actor);
    },
  }),
  defineTool({
    name: 'delete_paper_profile',
    title: '모의투자 프로필 지우기',
    description: '프로필과 그 모의 계좌(보유·거래·기록), 봇을 모두 지운다. 기본 프로필은 지울 수 없다.',
    kind: 'destructive',
    shape: { profile: REF },
    handler: async ({ profiles, actor }, a) => ({ removed: await profiles.delete(a.profile, actor) }),
  }),
  defineTool({
    name: 'add_profile_bot',
    title: '프로필에 봇 더하기',
    description:
      '프로필에 자동매매 봇 종목 하나를 더한다. 전략·손절·익절은 프로필 것을 쓴다. 코인 프로필에는 코인만, 주식 프로필에는 주식만 넣을 수 있다. 가상 체결이고 실제 주문은 나가지 않는다.',
    kind: 'write',
    shape: { profile: REF, symbol: S },
    handler: ({ profiles, actor }, a) => profiles.addBot(a.profile, a.symbol, actor),
  }),
  defineTool({
    name: 'remove_profile_bot',
    title: '프로필에서 봇 빼기',
    description: '프로필에서 봇 종목 하나를 빼고 그 봇의 가상 체결 기록을 지운다.',
    kind: 'destructive',
    shape: { profile: REF, symbol: S },
    handler: ({ profiles, actor }, a) => profiles.removeBot(a.profile, a.symbol, actor),
  }),
];

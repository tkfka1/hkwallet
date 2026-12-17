/** 자동매매·백테스트 도구. 이름·설명·종류는 Python `tools.py`와 같다. 실제 주문은 나가지 않는다(가상 체결만). */
import { z } from 'zod';
import { type AnyTool, defineTool } from '../registry.ts';
import { INT, S } from '../schemas.ts';
import { backtest, compare } from '../trading/lab.ts';
import { tradingStatus } from '../trading/status.ts';
import { REGISTRY } from '../trading/strategies.ts';

const SYMBOL = S.describe('코인 KRW-BTC, 국내 주식 005930, 해외 주식 AAPL');
const STRATEGY = z.enum(Object.keys(REGISTRY).sort() as [string, ...string[]]);
const DAYS = INT.min(60).max(3000);

export const tradingTools: AnyTool[] = [
  defineTool({
    name: 'get_trading_status',
    title: '자동매매 현황',
    description: '자동매매 봇의 종목별 상태, 평가금액, 보유, 거래 수(프로필별). 모두 가상 체결인 모의매매다.',
    kind: 'read',
    shape: {},
    handler: async ({ stateRoot, profiles }) => tradingStatus(stateRoot, await profiles.names()),
  }),
  defineTool({
    name: 'backtest_strategy',
    title: '전략 백테스트',
    description:
      '종목(코인 KRW-BTC, 국내 005930, 해외 AAPL)의 일봉으로 전략을 과거에 돌려 본다. strategy: trend(이동평균 위에서 보유, params period·band), sma_cross(fast·slow), rsi_reversion(period·low·high). 수익률을 단순 보유와 함께 보여 주고, 최대 낙폭·승률·수수료·세금을 반영한다. 과거 성적이라 앞으로를 보장하지 않는다. days는 되돌려 볼 일수(60~3000).',
    kind: 'read',
    shape: {
      symbol: SYMBOL,
      strategy: STRATEGY.optional(),
      params: z.record(z.string(), z.unknown()).optional(),
      days: DAYS.optional(),
      stop_loss_pct: z.number().optional(),
      take_profit_pct: z.number().optional(),
    },
    handler: ({ md }, a) =>
      backtest(
        md,
        a.symbol,
        a.strategy ?? 'trend',
        a.params ?? null,
        a.days ?? 730,
        a.stop_loss_pct ?? null,
        a.take_profit_pct ?? null,
        false,
      ),
  }),
  defineTool({
    name: 'compare_strategies',
    title: '전략 비교',
    description: '같은 종목에 여러 전략과 설정을 한꺼번에 백테스트해 수익률순으로 비교한다. 단순 보유가 기준선이다.',
    kind: 'read',
    shape: { symbol: SYMBOL, days: DAYS.optional() },
    handler: ({ md }, a) => compare(md, a.symbol, a.days ?? 730),
  }),
];

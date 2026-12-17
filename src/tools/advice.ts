/** 리밸런싱 제안과 매매 신호 도구. 모두 참고용이고 주문은 나가지 않는다. */
import { z } from 'zod';
import { type AnyTool, defineTool } from '../registry.ts';
import { ACCOUNT, S } from '../schemas.ts';
import { REGISTRY } from '../trading/strategies.ts';

const STRATEGY = z.enum(Object.keys(REGISTRY).sort() as [string, ...string[]]);

export const adviceTools: AnyTool[] = [
  defineTool({
    name: 'get_rebalance_plan',
    title: '리밸런싱 제안',
    description:
      '내 투자 보유 종목의 지금 비중을 정해 둔 목표 비중과 견줘, 맞추려면 어떤 종목을 얼마나(수량, 금액, 예상 수수료·세금) 사고팔면 되는지 보여 준다. 목표에서 허용폭 안이면 그대로 둔다. 제안일 뿐 주문이 아니다. 목표는 set_rebalance_targets로 정한다.',
    kind: 'read',
    shape: { account: ACCOUNT.optional(), threshold_pct: z.number().positive().max(50).optional() },
    handler: ({ rebalance }, a) => rebalance.plan(a.account ?? null, a.threshold_pct ?? null),
  }),
  defineTool({
    name: 'set_rebalance_targets',
    title: '목표 비중 정하기',
    description:
      '종목별 목표 비중(%)을 정한다. 예: {"005930": 30, "AAPL": 20, "KRW-BTC": 10}. 합은 100을 넘을 수 없고, 목표를 안 정한 보유 종목은 건드리지 않는다. 기존 목표는 통째로 바뀐다. threshold_pct는 목표에서 이만큼(%p) 벗어나면 알리는 허용폭이다(기본 3).',
    kind: 'write',
    shape: { weights: z.record(z.string(), z.number()), threshold_pct: z.number().positive().max(50).optional() },
    handler: ({ rebalance, actor }, a) => rebalance.setTargets(a.weights, a.threshold_pct ?? null, actor),
  }),
  defineTool({
    name: 'get_signals',
    title: '매매 신호 현황',
    description:
      '내 보유 종목과 지켜보는 종목에 전략(기본: 종가가 100일 이동평균 위면 진입 상태)을 돌려, 지금 진입 상태인지 청산 상태인지와 마지막 신호 날짜를 보여 준다. 가장 최근 마감 봉에서 난 새 신호는 알림(signal)으로도 간다. 참고용이고 주문은 나가지 않는다.',
    kind: 'read',
    shape: {},
    handler: async ({ signals }) => ({ config: await signals.config(), items: await signals.states() }),
  }),
  defineTool({
    name: 'set_signal_watch',
    title: '신호 설정',
    description:
      '신호에 쓸 전략(trend, sma_cross, rsi_reversion)과 인자, 보유 종목 말고 더 지켜볼 종목 목록을 정한다. watch는 통째로 바뀐다.',
    kind: 'write',
    shape: { strategy: STRATEGY.optional(), params: z.record(z.string(), z.unknown()).optional(), watch: z.array(S).optional() },
    handler: ({ signals, actor }, a) =>
      signals.setConfig({ strategy: a.strategy ?? null, params: a.params ?? null, watch: a.watch ?? null }, actor),
  }),
];

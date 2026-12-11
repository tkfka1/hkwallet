/** 투자 도구. 이름·설명·종류는 Python `tools.py`와 같다. 실제 주문은 내지 않는다(모의 주문과 기록만). */
import { z } from 'zod';
import { MODES } from '../invest.ts';
import { type AnyTool, defineTool } from '../registry.ts';
import { check } from '../riskcheck.ts';
import { ACCOUNT, DATE, limit, NUM, S } from '../schemas.ts';

const MODE = z.enum(Object.keys(MODES) as [string, ...string[]]).describe('real(내 투자) 또는 paper(모의투자)');
const SYMBOL = S.describe('코인 KRW-BTC, 국내 주식 005930, 해외 주식 AAPL');
const PROFILE = z.union([z.string(), z.number().int()]).describe('모의투자 프로필 이름이나 번호. 비우면 기본');
const PROVIDER = z.enum(['toss', 'kis', 'kiwoom', 'upbit', 'bithumb', 'coinone', 'digitalx']);

export const investTools: AnyTool[] = [
  defineTool({
    name: 'get_portfolio',
    title: '투자 현황',
    description:
      '보유 종목과 지금 시세, 평가금액, 평가 손익, 비중, 오늘 등락, 실현 손익. mode=real은 내 실제 계좌, paper는 모의투자(현금 포함, account에 프로필 이름이나 번호). real에서 account(예: 토스증권)를 주면 그 계좌만 보고, by_account에 계좌별 평가액·손익·예수금이 나온다. paper에서는 account에 모의투자 프로필 이름이나 번호를 준다(비우면 기본).',
    kind: 'read',
    shape: { mode: MODE, account: ACCOUNT.optional() },
    handler: ({ invest }, a) => invest.portfolio(a.mode, true, a.account),
  }),
  defineTool({
    name: 'list_investment_trades',
    title: '투자 거래 내역',
    description: '매수·매도·배당 기록. 최근 순.',
    kind: 'read',
    shape: { mode: MODE, symbol: SYMBOL.optional(), account: ACCOUNT.optional(), limit: limit(500).optional() },
    handler: ({ invest }, a) => invest.trades(a.mode, a.limit ?? 50, a.symbol, a.account),
  }),
  defineTool({
    name: 'check_portfolio_risk',
    title: '투자 위험 점검',
    description:
      '내 투자 보유 종목의 위험을 규칙으로 짚는다: 한 종목 쏠림, 상위 3종목, 레버리지·인버스 ETF 비중, -50% 넘는 손실, 달러 비중, 너무 작은 종목. 근거 숫자가 함께 나온다. 판단 도구일 뿐 매매 권유가 아니다. account를 주면 그 계좌만 본다.',
    kind: 'read',
    shape: { account: ACCOUNT.optional() },
    handler: async ({ invest }, a) => check((await invest.portfolio('real', true, a.account)) as never),
  }),
  defineTool({
    name: 'get_quote',
    title: '시세 보기',
    description: '종목의 지금 가격(원화로 환산)과 오늘 등락률.',
    kind: 'read',
    shape: { symbol: SYMBOL },
    handler: ({ invest }, a) => invest.prices.quote(a.symbol),
  }),
  defineTool({
    name: 'get_investment_history',
    title: '투자 평가액 추이',
    description: '날짜별 평가액(모의투자는 현금 포함).',
    kind: 'read',
    shape: { mode: MODE, days: limit(730).optional(), profile: PROFILE.optional() },
    handler: ({ invest }, a) => invest.history(a.mode, a.days ?? 180, a.profile),
  }),
  defineTool({
    name: 'paper_order',
    title: '모의 주문',
    description:
      '모의투자에서 지금 시세로 바로 사고판다. 가상 현금으로만 체결되고 실제 돈은 움직이지 않는다. 수수료와 세금을 뺀다. profile에 모의투자 프로필 이름이나 번호를 주면 그 프로필의 가상 계좌로 거래한다(비우면 기본).',
    kind: 'write',
    shape: { side: z.enum(['buy', 'sell']), symbol: SYMBOL, qty: NUM, memo: S.optional(), profile: PROFILE.optional() },
    handler: ({ invest, actor }, a) =>
      invest.trade({ mode: 'paper', side: a.side, symbol: a.symbol, qty: a.qty, memo: a.memo ?? '', actor, account: a.profile }),
  }),
  defineTool({
    name: 'record_investment_trade',
    title: '내 투자 거래 기록',
    description:
      '실제 계좌에서 한 매수·매도·배당을 장부에 적는다(주문을 내지 않는다). 배당은 qty를 0으로, price에 받은 금액을 넣는다. fee를 생략하면 그 계좌(증권사·거래소)의 수수료율로, tax를 생략하면 매도 때 시장별 세금(국내 0.20%, 미국 SEC fee 0.00206%)으로 계산한다. 체결 내역에 찍힌 금액이 있으면 그대로 넣는다.',
    kind: 'write',
    shape: {
      account: ACCOUNT,
      side: z.enum(['buy', 'sell', 'dividend']),
      symbol: SYMBOL,
      qty: NUM,
      price: NUM,
      date: DATE.optional(),
      fee: NUM.optional(),
      tax: NUM.optional(),
      memo: S.optional(),
    },
    handler: ({ invest, actor }, a) =>
      invest.trade({
        mode: 'real',
        side: a.side,
        symbol: a.symbol,
        qty: a.qty,
        price: a.price,
        account: a.account,
        on: a.date,
        fee: a.fee,
        memo: a.memo ?? '',
        actor,
        tax: a.tax,
      }),
  }),
  defineTool({
    name: 'set_holding',
    title: '보유 종목 맞추기',
    description: '증권사 화면에 보이는 수량과 평균 단가를 그대로 적는다(처음 등록하거나 어긋났을 때). qty=0이면 보유에서 뺀다.',
    kind: 'write',
    shape: { account: ACCOUNT, symbol: SYMBOL, qty: NUM, avg_cost: NUM },
    handler: ({ invest, actor }, a) => invest.setHolding(a.account, a.symbol, a.qty, a.avg_cost, actor),
  }),
  defineTool({
    name: 'set_account_cash',
    title: '증권 계좌 예수금',
    description: '증권·코인 계좌 안의 현금. 계좌 평가액을 자동 반영할 때 보유 종목 평가액에 더한다.',
    kind: 'write',
    shape: { account: ACCOUNT, cash: NUM },
    handler: ({ invest, actor }, a) => invest.setAccountCash(a.account, a.cash, actor),
  }),
  defineTool({
    name: 'sync_investment_account',
    title: '증권·코인 잔고 가져오기',
    description:
      '관리 → 연결에 넣은 증권사(토스·한투·키움)·거래소(업비트·빗썸·코인원·디지털엑스) 조회 키로 보유 종목, 평균 단가, 예수금을 읽어 정한 계좌를 맞춘다. 주문 권한은 쓰지 않는다. 10분마다 저절로 하므로 보통은 부를 필요가 없다.',
    kind: 'write',
    shape: { provider: PROVIDER, account: ACCOUNT.optional() },
    handler: ({ invest, actor }, a) => invest.sync(a.provider, a.account, actor),
  }),
  defineTool({
    name: 'refresh_investments',
    title: '투자 평가액 반영',
    description: '모든 보유 종목 시세를 다시 받고, 내 투자 계좌의 평가액을 장부(순자산)에 반영한다. 10분마다 저절로 한다.',
    kind: 'write',
    shape: {},
    handler: ({ invest }) => invest.snapshot(),
  }),
  defineTool({
    name: 'delete_investment_trade',
    title: '투자 거래 지우기',
    description: '잘못 넣은 내 투자 거래를 지우고 보유 수량을 다시 계산한다.',
    kind: 'destructive',
    shape: { trade_id: S },
    handler: ({ invest, actor }, a) => invest.deleteTrade(a.trade_id, actor),
  }),
  defineTool({
    name: 'reset_paper_account',
    title: '모의투자 다시 시작',
    description:
      '모의투자 보유 종목을 모두 비우고 가상 현금을 cash(기본 1,000만 원)로 다시 시작한다. 거래 내역은 남는다. profile을 주면 그 프로필만 다시 시작한다.',
    kind: 'destructive',
    shape: { cash: NUM.optional(), profile: PROFILE.optional() },
    handler: ({ invest, actor }, a) => invest.resetPaper(a.cash ?? 10_000_000, actor, a.profile),
  }),
];

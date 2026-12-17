/** 수수료·세금, 연결 상태 도구. 이름·설명·종류는 Python `tools.py`와 같다. 연결 키는 도구로 넣거나 볼 수 없다(웹에서만). */
import { z } from 'zod';
import { type AnyTool, defineTool } from '../registry.ts';
import { ACCOUNT, S } from '../schemas.ts';

const market4 = z.enum(['kr', 'us', 'crypto', 'fx']);

export const feeTools: AnyTool[] = [
  defineTool({
    name: 'get_fees',
    title: '수수료·세금',
    description:
      '계좌별 매매 수수료율(출처: api=내 계좌 API, manual=직접 고침, preset:회사=회사 기본값), 모의투자 기준, 증권사·거래소별 기본 요율과 확인 출처, 매도 세금.',
    kind: 'read',
    shape: {},
    handler: ({ fees }) => fees.overview(),
  }),
  defineTool({
    name: 'reset_account_fee',
    title: '계좌 수수료율 되돌리기',
    description: '직접 고친 수수료율을 지워 회사 기본값(또는 API 값)으로 되돌린다.',
    kind: 'write',
    shape: { account: ACCOUNT, market: market4 },
    handler: async ({ fees, ledger, actor }, a) => ({ reset: await fees.reset(await ledger.accountId(a.account), a.market, actor) }),
  }),
  defineTool({
    name: 'set_paper_fee_basis',
    title: '모의투자 수수료 기준',
    description: '모의투자가 어느 회사의 수수료로 계산할지 시장별로 정한다(institution은 get_fees의 institutions key).',
    kind: 'write',
    shape: { market: z.enum(['kr', 'us', 'crypto']), institution: S },
    handler: ({ fees, actor }, a) => fees.setPaperPreset(a.market, a.institution, actor),
  }),
  defineTool({
    name: 'set_account_fee',
    title: '계좌 수수료율 고치기',
    description:
      '이벤트·등급·쿠폰으로 실제 요율이 다를 때 계좌의 시장별 수수료율을 정한다. rate는 0.015% 또는 0.00015처럼. market fx는 미국 주식 환전 스프레드. 고친 값은 API 동기화로 덮이지 않는다.',
    kind: 'write',
    shape: { account: ACCOUNT, market: market4, rate: S.max(20) },
    handler: async ({ fees, ledger, actor }, a) =>
      fees.setRate(await ledger.accountId(a.account), a.market, a.rate, 'manual', '직접 고침', actor),
  }),
  defineTool({
    name: 'get_connections',
    title: '연결 상태',
    description: '증권사·거래소·AI 연결이 설정됐는지, 마지막 동기화 결과. 키 값은 보여 주지 않는다.',
    kind: 'read',
    shape: {},
    handler: async ({ credentials }) => (await credentials.status()).map(({ fields: _f, ...c }) => c),
  }),
];

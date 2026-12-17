/** 장부 도구. 이름·설명·종류·결과 모양은 Python `tools.py`와 같다. */
import { z } from 'zod';
import { ACCOUNT_KINDS, CATEGORY_KINDS, type CsvMapping } from '../ledger.ts';
import { LedgerError } from '../money.ts';
import { deletePreset, listPresets, savePreset } from '../presets.ts';
import { type AnyTool, defineTool, ToolError } from '../registry.ts';
import { ACCOUNT, AMOUNT, CATEGORY, DATE, INT, limit, MONTH, NUM, S } from '../schemas.ts';

const kinds = Object.keys(ACCOUNT_KINDS) as [string, ...string[]];
const catKinds = [...CATEGORY_KINDS].sort() as [string, ...string[]];
const ok = { ok: true };

export const ledgerTools: AnyTool[] = [
  // ---- 조회 ----
  defineTool({
    name: 'get_net_worth',
    title: '순자산 보기',
    description: '순자산, 자산 합계, 부채 합계와 계좌별 잔액을 돌려준다. as_of를 주면 그날 기준이다.',
    kind: 'read',
    shape: { as_of: DATE.optional() },
    handler: ({ ledger }, a) => ledger.netWorth(a.as_of),
  }),
  defineTool({
    name: 'get_net_worth_history',
    title: '순자산 추이',
    description: '최근 몇 달 동안 월말 기준 순자산을 돌려준다.',
    kind: 'read',
    shape: { months: limit(60).optional() },
    handler: ({ ledger }, a) => ledger.netWorthHistory(a.months ?? 12),
  }),
  defineTool({
    name: 'list_accounts',
    title: '계좌 목록',
    description: `계좌와 현재 잔액. 종류: ${Object.entries(ACCOUNT_KINDS)
      .map(([k, v]) => `${k}(${v})`)
      .join(', ')}. 카드·대출 잔액이 음수면 갚을 돈이다.`,
    kind: 'read',
    shape: { include_closed: z.boolean().optional() },
    handler: ({ ledger }, a) => ledger.accounts(a.include_closed ?? false),
  }),
  defineTool({
    name: 'list_transactions',
    title: '거래 내역',
    description: '거래 내역을 최근 순으로 돌려준다. 계좌, 기간, 분류, 검색어, 미분류만 보기로 거를 수 있다.',
    kind: 'read',
    shape: {
      account: ACCOUNT.optional(),
      start: DATE.optional(),
      end: DATE.optional(),
      category: CATEGORY.optional(),
      search: S.optional(),
      uncategorized: z.boolean().optional(),
      limit: limit(500).optional(),
      offset: INT.optional(),
    },
    handler: ({ ledger }, a) =>
      ledger.transactions({
        account: a.account,
        start: a.start,
        end: a.end,
        category: a.category,
        search: a.search,
        uncategorized: a.uncategorized ?? false,
        limit: a.limit ?? 50,
        offset: a.offset ?? 0,
      }),
  }),
  defineTool({
    name: 'get_cashflow',
    title: '월 수입·지출',
    description: '한 달의 수입, 지출, 분류별 합계와 예산 대비 남은 금액. 계좌 사이 이체는 뺀다.',
    kind: 'read',
    shape: { month: MONTH.optional() },
    handler: ({ ledger }, a) => ledger.cashflow(a.month),
  }),
  defineTool({
    name: 'list_categories',
    title: '분류 목록',
    description: '지출·수입·이체 분류 목록.',
    kind: 'read',
    shape: {},
    handler: ({ ledger }) => ledger.categories(),
  }),
  defineTool({
    name: 'get_audit_log',
    title: '변경 기록',
    description: '장부를 누가 언제 바꿨는지 최근 순으로 돌려준다.',
    kind: 'read',
    shape: { limit: limit(200).optional() },
    handler: ({ ledger }, a) => ledger.auditLog(a.limit ?? 30),
  }),
  defineTool({
    name: 'get_activity_log',
    title: '활동 기록',
    description:
      '웹, 자산 도우미, MCP(Grok Bot 등), CLI에서 들어온 모든 요청 기록. 조회도 포함한다. 최근 순. channel로 거를 수 있다(web, web-agent, mcp, oauth, cli).',
    kind: 'read',
    shape: {
      channel: S.optional(),
      status: z.enum(['ok', 'error', 'denied']).optional(),
      search: S.optional(),
      limit: limit(200).optional(),
    },
    handler: ({ ledger }, a) => ledger.activity({ limit: a.limit ?? 50, channel: a.channel, status: a.status, q: a.search }),
  }),
  defineTool({
    name: 'list_category_rules',
    title: '자동 분류 규칙 목록',
    description: '거래처나 메모에 pattern이 들어 있으면 category로 분류하는 규칙들.',
    kind: 'read',
    shape: {},
    handler: ({ ledger }) => ledger.rules(),
  }),

  // ---- 장부 수정 ----
  defineTool({
    name: 'add_account',
    title: '계좌 추가',
    description: `계좌를 만든다. kind: ${kinds.join(', ')}. 카드·대출의 시작 잔액은 음수로 넣는다.`,
    kind: 'write',
    shape: {
      name: S.min(1),
      kind: z.enum(kinds),
      institution: S.optional(),
      opening_balance: AMOUNT.optional(),
      opened_on: DATE.optional(),
      note: S.optional(),
    },
    handler: async ({ ledger, actor }, a) => ({
      id: await ledger.addAccount(a.name, a.kind, {
        institution: a.institution ?? '',
        openingBalance: a.opening_balance ?? 0,
        openedOn: a.opened_on,
        note: a.note ?? '',
        actor,
      }),
    }),
  }),
  defineTool({
    name: 'add_transaction',
    title: '거래 추가',
    description: '거래 한 건을 넣는다. 들어오면 +, 나가면 -. 분류를 생략하면 규칙으로 자동 분류한다.',
    kind: 'write',
    shape: { account: ACCOUNT, date: DATE.min(1), amount: AMOUNT, payee: S.optional(), memo: S.optional(), category: CATEGORY.optional() },
    handler: async ({ ledger, actor }, a) => ({
      id: await ledger.addTransaction(a.account, a.date, a.amount, {
        payee: a.payee ?? '',
        memo: a.memo ?? '',
        category: a.category,
        actor,
      }),
    }),
  }),
  defineTool({
    name: 'add_transfer',
    title: '계좌 이체 기록',
    description: '내 계좌 사이 이동(예: 카드값 납부, 증권 계좌로 입금). 순자산과 수입·지출에 잡히지 않는다.',
    kind: 'write',
    shape: {
      from_account: ACCOUNT,
      to_account: ACCOUNT,
      date: DATE.min(1),
      amount: NUM.describe('양수'),
      memo: S.optional(),
      category: S.describe('이체, 카드 대금, 투자 이체 중 하나').optional(),
    },
    handler: async ({ ledger, actor }, a) => ({
      transfer_id: await ledger.addTransfer(a.from_account, a.to_account, a.date, a.amount, {
        memo: a.memo ?? '',
        category: a.category ?? '이체',
        actor,
      }),
    }),
  }),
  defineTool({
    name: 'set_transaction_category',
    title: '거래 분류 바꾸기',
    description: '거래의 분류를 바꾼다. category를 비우면 미분류로 돌린다.',
    kind: 'write',
    shape: { transaction_id: INT, category: CATEGORY.optional() },
    handler: async ({ ledger, actor }, a) => {
      await ledger.setCategory(a.transaction_id, a.category ?? null, actor);
      return ok;
    },
  }),
  defineTool({
    name: 'set_valuation',
    title: '평가액 기록',
    description: '증권·코인·연금·부동산 계좌의 그날 평가액을 기록한다. 이후 잔액은 최근 평가액을 쓴다.',
    kind: 'write',
    shape: { account: ACCOUNT, value: AMOUNT, date: DATE.optional(), note: S.optional() },
    handler: async ({ ledger, actor }, a) => {
      await ledger.setValuation(a.account, a.value, { on: a.date, note: a.note ?? '', actor });
      return ok;
    },
  }),
  defineTool({
    name: 'set_budget',
    title: '예산 정하기',
    description: '한 달 분류별 예산. 지출 예산은 음수로 넣는다(예: -300000). get_cashflow의 remaining이 음수면 예산 초과다.',
    kind: 'write',
    shape: { month: MONTH.optional(), category: CATEGORY, amount: AMOUNT },
    handler: async ({ ledger, actor }, a) => {
      await ledger.setBudget(a.month ?? '', a.category, a.amount, actor);
      return ok;
    },
  }),
  defineTool({
    name: 'add_category_rule',
    title: '자동 분류 규칙',
    description: '거래처나 메모에 pattern이 들어 있으면 category로 분류하는 규칙을 만든다. 기존 미분류 거래에도 적용한다.',
    kind: 'write',
    shape: { pattern: S.min(1), category: CATEGORY, priority: INT.optional() },
    handler: async ({ ledger, actor }, a) => ({
      rule_id: await ledger.addRule(a.pattern, a.category, a.priority ?? 100, actor),
      applied: await ledger.applyRules(actor),
    }),
  }),
  defineTool({
    name: 'update_transaction',
    title: '거래 고치기',
    description: '거래의 날짜, 금액, 거래처, 메모를 고친다(이체는 지우고 다시 기록). 금액은 계좌 기준으로 들어오면 +, 나가면 -.',
    kind: 'write',
    shape: { id: INT, date: DATE.optional(), amount: AMOUNT.optional(), payee: S.optional(), memo: S.optional() },
    handler: async ({ ledger, actor }, a) => {
      await ledger.updateTransaction(a.id, { date: a.date, amount: a.amount, payee: a.payee, memo: a.memo }, actor);
      return ok;
    },
  }),
  defineTool({
    name: 'update_account',
    title: '계좌 고치기',
    description: '계좌 이름, 금융사, 메모를 고친다. 잔액은 거래나 set_valuation으로 바꾼다.',
    kind: 'write',
    shape: { account: ACCOUNT, name: S.optional(), institution: S.optional(), note: S.optional() },
    handler: async ({ ledger, actor }, a) => {
      await ledger.updateAccount(a.account, { name: a.name, institution: a.institution, note: a.note }, actor);
      return ok;
    },
  }),
  defineTool({
    name: 'add_category',
    title: '분류 추가',
    description: `새 분류를 만든다. kind: ${catKinds.join(', ')}.`,
    kind: 'write',
    shape: { name: S.min(1), kind: z.enum(catKinds) },
    handler: async ({ ledger, actor }, a) => ({ id: await ledger.addCategory(a.name, a.kind, actor) }),
  }),

  // ---- 지우기 ----
  defineTool({
    name: 'delete_category_rule',
    title: '자동 분류 규칙 지우기',
    description: '규칙을 지운다. 이미 분류된 거래는 그대로 남는다.',
    kind: 'destructive',
    shape: { id: INT },
    handler: async ({ ledger, actor }, a) => ({ removed: await ledger.deleteRule(a.id, actor) }),
  }),
  defineTool({
    name: 'close_account',
    title: '계좌 닫기',
    description: '더 쓰지 않는 계좌를 닫는다(목록과 순자산에서 빠진다). 거래 기록은 남는다.',
    kind: 'destructive',
    shape: { account: ACCOUNT, date: DATE.optional() },
    handler: async ({ ledger, actor }, a) => {
      await ledger.closeAccount(a.account, a.date, actor);
      return ok;
    },
  }),
  defineTool({
    name: 'delete_transaction',
    title: '거래 지우기',
    description: '거래를 지운다. 이체면 짝 거래도 함께 지운다.',
    kind: 'destructive',
    shape: { transaction_id: INT },
    handler: async ({ ledger, actor }, a) => ({ deleted: await ledger.deleteTransaction(a.transaction_id, actor) }),
  }),
  // ---- CSV ----
  defineTool({
    name: 'list_csv_presets',
    title: 'CSV 양식 목록',
    description: '저장한 은행·카드 CSV 열 맞춤 양식.',
    kind: 'read',
    shape: {},
    handler: ({ ledger }) => listPresets(ledger),
  }),
  defineTool({
    name: 'save_csv_preset',
    title: 'CSV 양식 저장',
    description: '은행·카드 CSV의 열 맞춤을 이름으로 저장한다. 다음부터 파일만 올리면 된다.',
    kind: 'write',
    shape: {
      name: S.min(1),
      mapping: z.record(z.string(), z.unknown()),
      skip_rows: INT.optional(),
      encoding: S.optional(),
      account: ACCOUNT.optional(),
    },
    handler: ({ ledger }, a) => savePreset(ledger, a.name, a.mapping, a.skip_rows ?? 0, a.encoding, a.account),
  }),
  defineTool({
    name: 'import_transactions_csv',
    title: 'CSV 가져오기',
    description:
      '은행·카드 CSV 내용(텍스트)을 계좌에 넣는다. 같은 파일을 두 번 넣어도 중복되지 않는다. preset에 저장한 양식 이름을 주거나 mapping(date, payee, amount 또는 outflow·inflow, memo, date_format, negate)을 직접 준다. dry_run=true면 넣지 않고 몇 건이 들어올지만 보여 준다. 처음에는 dry_run으로 확인한 뒤 넣는다. csv는 2MB까지.',
    kind: 'write',
    shape: {
      account: ACCOUNT,
      csv: S.max(2_000_000),
      preset: S.optional(),
      mapping: z.record(z.string(), z.unknown()).optional(),
      skip_rows: INT.optional(),
      encoding: S.optional(),
      dry_run: z.boolean().optional(),
    },
    handler: async ({ ledger, actor }, a) => {
      const preset = a.preset ? (await listPresets(ledger)).find((p) => p.name === a.preset) : undefined;
      if (a.preset && !preset) throw new ToolError(`저장한 양식이 없습니다: ${a.preset}. list_csv_presets로 확인해 주세요`);
      const m = (preset?.mapping ?? a.mapping ?? {}) as Record<string, unknown>;
      if (!m.date) throw new ToolError('날짜 열을 알 수 없습니다. preset이나 mapping.date를 주세요');
      return ledger.importCsv(
        a.account,
        a.csv,
        toMapping(m, a.skip_rows || preset?.skip_rows || 0, a.encoding || preset?.encoding),
        actor,
        a.dry_run ?? false,
      );
    },
  }),
  defineTool({
    name: 'delete_csv_preset',
    title: 'CSV 양식 지우기',
    description: '저장한 CSV 양식을 지운다.',
    kind: 'destructive',
    shape: { name: S.min(1) },
    handler: async ({ ledger }, a) => ({ removed: await deletePreset(ledger, a.name) }),
  }),
];

const str = (v: unknown) => (typeof v === 'string' && v ? v : null);

/** 화면·도구가 보내는 열 맞춤(snake_case)을 장부의 모양으로. */
export function toMapping(m: Record<string, unknown>, skipRows = 0, encoding?: string | null): CsvMapping {
  const date = str(m.date);
  if (!date) throw new LedgerError('날짜 열을 골라 주세요');
  return {
    date,
    payee: str(m.payee),
    amount: str(m.amount),
    outflow: str(m.outflow),
    inflow: str(m.inflow),
    memo: str(m.memo),
    dateFormat: str(m.date_format),
    negate: Boolean(m.negate),
    skipRows: Number(skipRows) || 0,
    encoding: encoding || null,
  };
}

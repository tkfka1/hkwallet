/**
 * 내 투자 위험 점검. 보유 종목의 쏠림, 레버리지·인버스 ETF, 큰 손실, 환율 노출을 규칙으로 짚어 준다.
 * 판단 도구일 뿐 매매 권유가 아니다. 임계값은 아래 상수에 있고, 결과마다 근거 숫자를 함께 보여 준다. Python `riskcheck.py`와 같다.
 */
import { Decimal } from './money.ts';
import { commas, dsum, q1 } from './util.ts';

const ONE_WARN = new Decimal(25);
const ONE_DANGER = new Decimal(40);
const TOP3_WARN = new Decimal(70);
const LEV_WARN = new Decimal(10);
const LEV_DANGER = new Decimal(25);
const LOSS_WARN = new Decimal(-50);
const TINY = new Decimal('0.5');
const USD_INFO = new Decimal(50);

// 이름에 이런 말이 들어 있으면 레버리지·인버스로 본다. Python의 \b는 한글도 글자로 보므로 같은 뜻으로 맞춘다.
const B = '(?<![\\p{L}\\p{N}_])';
const E = '(?![\\p{L}\\p{N}_])';
const LEV_NAME = new RegExp(
  `(${B}[23]X${E}|${B}[23]\\s?배|-[123]X${E}|${B}(ULTRA(PRO|SHORT)?|BULL|BEAR|LEVERAGED|INVERSE)${E}|레버리지|인버스|곱버스)`,
  'iu',
);
// 이름이 티커만 올 때를 위한 대표 레버리지·인버스 ETF (전부는 아니다. 이름 규칙이 먼저다)
const LEV_TICKERS = new Set(
  'SOXL SOXS TQQQ SQQQ UPRO SPXU SPXL TECL TECS FNGU FNGD LABU LABD KORU YINN YANG NVDL NVDD TSLL TSLQ MUU MUD SNXX CONL BITX UVXY SVXY TMF TMV FAS FAZ NAIL'.split(
    ' ',
  ),
);

export function isLeveraged(symbol: string, name: string): boolean {
  return LEV_NAME.test(name || '') || LEV_TICKERS.has(symbol.toUpperCase());
}

const pct = (x: Decimal) => `${x.toFixed(1, Decimal.ROUND_HALF_EVEN)}%`;

export interface PortfolioItem {
  symbol: string;
  name: string;
  value: string | number | Decimal;
  cost: string | number | Decimal;
  market: string;
  pnl_pct?: string | number | Decimal | null;
  stale?: boolean;
}
export interface PortfolioLike {
  items: PortfolioItem[];
  value: string | number | Decimal;
}

export interface Finding {
  level: 'danger' | 'warning' | 'info';
  code: string;
  title: string;
  text: string;
  symbols: string[];
  value: Decimal | null;
}

export function check(p: PortfolioLike) {
  const items = p.items.filter((i) => new Decimal(i.value).gt(0));
  const total = new Decimal(p.value);
  const out: Finding[] = [];
  if (!items.length || total.lte(0)) return { findings: [] as Finding[], summary: { total, count: 0 }, ok: true };
  const val = (i: PortfolioItem) => new Decimal(i.value);
  const w = new Map(items.map((i) => [i.symbol, val(i).div(total).times(100)]));
  const wt = (i: PortfolioItem) => w.get(i.symbol) as Decimal;
  const byw = [...items].sort((a, b) => val(b).cmp(val(a)));

  const add = (
    level: Finding['level'],
    code: string,
    title: string,
    text: string,
    symbols: string[] = [],
    value: Decimal | null = null,
  ) => {
    out.push({ level, code, title, text, symbols, value: value === null ? null : q1(value) });
  };

  const top = byw[0] as PortfolioItem;
  const tw = wt(top);
  if (tw.gte(ONE_WARN)) {
    add(
      tw.gte(ONE_DANGER) ? 'danger' : 'warning',
      'concentration',
      `${top.name} 한 종목이 ${pct(tw)}`,
      `한 종목이 ${pct(tw)}를 차지합니다. ${ONE_WARN.toFixed(0)}%를 넘으면 그 종목 하나의 급락이 전체 손익을 좌우합니다.`,
      [top.symbol],
      tw,
    );
  }
  const top3 = dsum(byw.slice(0, 3).map(wt));
  if (items.length >= 4 && top3.gte(TOP3_WARN)) {
    add(
      'warning',
      'top3',
      `상위 3종목이 ${pct(top3)}`,
      `${byw
        .slice(0, 3)
        .map((i) => i.name)
        .join(', ')}에 몰려 있습니다.`,
      byw.slice(0, 3).map((i) => i.symbol),
      top3,
    );
  }

  const lev = items.filter((i) => isLeveraged(i.symbol, i.name));
  const lw = dsum(lev.map(wt));
  if (lev.length && lw.gte(LEV_WARN)) {
    add(
      lw.gte(LEV_DANGER) ? 'danger' : 'warning',
      'leveraged',
      `레버리지·인버스 ETF가 ${pct(lw)}`,
      `${lev.map((i) => i.symbol).join(', ')}. 이 상품은 하루 수익률을 배수로 따라가서, 시장이 오르내림을 반복하면 지수가 제자리여도 가치가 깎입니다. 오래 들고 있는 용도로는 위험이 큽니다.`,
      lev.map((i) => i.symbol),
      lw,
    );
  } else if (lev.length) {
    add(
      'info',
      'leveraged',
      `레버리지·인버스 ETF ${lev.length}종목 (${pct(lw)})`,
      lev.map((i) => i.symbol).join(', '),
      lev.map((i) => i.symbol),
      lw,
    );
  }

  const deep = items.filter((i) => i.pnl_pct !== null && i.pnl_pct !== undefined && new Decimal(i.pnl_pct).lte(LOSS_WARN));
  if (deep.length) {
    const lost = dsum(deep.map((i) => new Decimal(i.cost).minus(val(i))));
    const worst = deep.reduce((a, b) => (new Decimal(b.pnl_pct as string).lt(new Decimal(a.pnl_pct as string)) ? b : a));
    const need = new Decimal(1)
      .div(new Decimal(worst.pnl_pct as string).div(100).plus(1))
      .minus(1)
      .times(100);
    add(
      'warning',
      'deep_loss',
      `-50% 넘게 잃은 종목 ${deep.length}개`,
      `합계 ${commas(lost)}원을 잃은 상태입니다. 가장 큰 ${worst.name}(${String(worst.pnl_pct)}%)은 원금을 되찾으려면 ${commas(need)}% 올라야 합니다.`,
      deep.map((i) => i.symbol),
      lost,
    );
  }

  const usd = dsum(items.filter((i) => i.market === 'us').map(val))
    .div(total)
    .times(100);
  if (usd.gte(USD_INFO)) add('info', 'fx', `달러 자산이 ${pct(usd)}`, '환율이 내리면 주가가 그대로여도 원화 평가액이 줄어듭니다.', [], usd);

  const tiny = items.filter((i) => wt(i).lt(TINY));
  if (tiny.length >= 3) {
    add(
      'info',
      'tiny',
      `비중 ${TINY.toString()}% 미만 종목 ${tiny.length}개`,
      `${tiny.map((i) => i.symbol).join(', ')}. 평가액이 작아 손익에 영향이 거의 없고 관리만 늘립니다.`,
      tiny.map((i) => i.symbol),
      dsum(tiny.map(wt)),
    );
  }

  const stale = p.items.filter((i) => i.stale).map((i) => i.symbol);
  if (stale.length)
    add('info', 'stale', `시세를 못 받은 종목 ${stale.length}개`, `${stale.join(', ')}. 평가액이 오래된 값일 수 있습니다.`, stale);

  const order = { danger: 0, warning: 1, info: 2 };
  out.sort((a, b) => order[a.level] - order[b.level]);
  return {
    findings: out,
    ok: !out.some((f) => f.level !== 'info'),
    summary: { total, count: items.length, top_symbol: top.symbol, top_weight: q1(tw), leveraged_weight: q1(lw), usd_weight: q1(usd) },
  };
}

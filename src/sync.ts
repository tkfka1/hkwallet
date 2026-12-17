/**
 * 증권사·거래소 잔고 읽기(조회 전용). Python `invest.py`의 `_sync_*`와 같은 요청, 같은 해석이다.
 * 주문 API는 부르지 않는다. 키는 연결 키 보관함에서 읽고, 로그나 오류 문구에 싣지 않는다.
 */
import { createHash, createHmac } from 'node:crypto';
import { addDays } from './dates.ts';
import { type Http, HttpError, type Resp } from './http.ts';
import type { Invest } from './invest.ts';
import { d, InvestError } from './invest-base.ts';
import { signJwt } from './jwt.ts';
import { Decimal } from './money.ts';
import { won } from './util.ts';

/**
 * 증권사·거래소 허용 IP에 넣을 이 서버의 공인(나가는) IP. 운영 환경이 HKWALLET_EGRESS_IP로 알려 준다.
 * 모르면 안내 문구에 「이 서버의 공인 IP」라고만 쓴다.
 */
export function egressIp(): string {
  return (process.env.HKWALLET_EGRESS_IP ?? '').trim() || '이 서버의 공인 IP';
}

type Row5 = [string, Decimal, Decimal, string];
type Obj = Record<string, unknown>;
type Out = Record<string, unknown> & { symbols: string[] };

const obj = (x: unknown): Obj => (x && typeof x === 'object' && !Array.isArray(x) ? (x as Obj) : {});
const arr = (x: unknown): Obj[] => (Array.isArray(x) ? (x as Obj[]) : []);
/** Python `str(x)`처럼. 값이 없으면 'None'. (토스는 숫자를 문자열로 준다) */
const pyStr = (x: unknown): string =>
  x === null || x === undefined ? 'None' : typeof x === 'boolean' ? (x ? 'True' : 'False') : String(x);
const or = <T>(x: T | null | undefined | '' | 0 | false, dflt: T): T => (x ? (x as T) : dflt);
const body = (r: Resp): Obj => (r.status < 500 ? obj(r.json()) : {});
const mostCommonValue = (xs: Decimal[]): Decimal => {
  const counts = new Map<string, { v: Decimal; n: number }>();
  for (const v of xs) {
    const k = v.toFixed();
    const e = counts.get(k);
    if (e) e.n += 1;
    else counts.set(k, { v, n: 1 });
  }
  return [...counts.values()].reduce((a, b) => (b.n > a.n ? b : a)).v;
};

function cryptoRows(items: [string, Decimal, Decimal][]): [Row5[], Decimal] {
  const rows: Row5[] = [];
  let krw = new Decimal(0);
  for (const [cur0, q, avg] of items) {
    const cur = cur0.toUpperCase();
    if (cur === 'KRW') krw = q;
    else if (q.gt(0)) rows.push([`KRW-${cur}`, q, avg, cur]);
  }
  return [rows, krw];
}

export async function syncProvider(inv: Invest, provider: string, aid: number, c: Http, actor: string): Promise<Out> {
  const fn = { upbit, bithumb, coinone, digitalx, toss, kis, kiwoom }[provider];
  if (!fn) throw new InvestError('모르는 연결입니다');
  return fn(inv, aid, c, actor);
}

async function chanceFee(
  inv: Invest,
  c: Http,
  base: string,
  ak: string,
  sk: string,
  alg: 'HS256' | 'HS512',
  aid: number,
  actor: string,
  label: string,
): Promise<string | null> {
  /** 업비트·빗썸 /v1/orders/chance의 원화 마켓 매수 수수료율. '주문조회' 권한이 없으면 건너뛴다. */
  const q = 'market=KRW-BTC';
  const payload: Obj = {
    access_key: ak,
    nonce: inv.env.uuid(),
    query_hash: createHash('sha512').update(q).digest('hex'),
    query_hash_alg: 'SHA512',
  };
  if (alg === 'HS256') payload.timestamp = Date.now();
  let fee: Decimal;
  try {
    const r = await c.get(`${base}/v1/orders/chance?${q}`, { headers: { Authorization: `Bearer ${signJwt(payload, sk, alg)}` } });
    if (r.status !== 200) return null;
    fee = d(obj(r.json()).bid_fee);
  } catch {
    return null;
  }
  await inv.fees.setRate(aid, 'crypto', fee, 'api', `${label} API 원화 마켓`, actor);
  return fee.toFixed();
}

async function upbit(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('upbit');
  const ak = k.access_key;
  const sk = k.secret_key;
  if (!ak || !sk)
    throw new InvestError("업비트 조회 키가 없습니다. 관리 → 연결에서 업비트 Access Key와 Secret Key를 넣어 주세요 ('자산조회'만 켠 키)");
  const token = signJwt({ access_key: ak, nonce: inv.env.uuid() }, sk, 'HS512');
  const r = await c.get('https://api.upbit.com/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
  if (r.status >= 400) {
    if (r.text.includes('no_authorization_ip'))
      throw new InvestError(`업비트가 이 서버 IP를 막았습니다. 업비트 Open API 키의 허용 IP에 ${egressIp()}를 넣어 주세요`);
    throw new InvestError(`업비트가 ${r.status}로 답했습니다. 키 권한('자산조회')과 허용 IP를 확인해 주세요`);
  }
  const rows: Row5[] = [];
  let krw = new Decimal(0);
  for (const a of arr(r.json())) {
    const q = d(a.balance).plus(d(or(a.locked as string, '0')));
    if (a.currency === 'KRW') krw = q;
    else if (a.unit_currency === 'KRW') rows.push([`KRW-${a.currency}`, q, d(a.avg_buy_price), String(a.currency)]);
  }
  const out = await inv.applySync(aid, ['crypto'], rows, krw, actor, 'upbit-sync');
  out.fee = await chanceFee(inv, c, 'https://api.upbit.com', ak, sk, 'HS512', aid, actor, '업비트');
  return out;
}

async function bithumb(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('bithumb');
  const ak = k.access_key;
  const sk = k.secret_key;
  if (!ak || !sk) throw new InvestError('빗썸 키가 없습니다. 관리 → 연결에서 빗썸 Access Key와 Secret Key를 넣어 주세요');
  const token = signJwt({ access_key: ak, nonce: inv.env.uuid(), timestamp: Date.now() }, sk, 'HS256');
  const r = await c.get('https://api.bithumb.com/v1/accounts', { headers: { Authorization: `Bearer ${token}` } });
  if (r.status >= 400) {
    if (r.text.toLowerCase().includes('ip'))
      throw new InvestError(`빗썸이 이 서버 IP를 막았습니다. 빗썸 API 키의 허용 IP에 ${egressIp()}를 넣어 주세요`);
    throw new InvestError(`빗썸이 ${r.status}로 답했습니다. 키 권한('자산조회')과 허용 IP를 확인해 주세요`);
  }
  const [rows, krw] = cryptoRows(
    arr(r.json())
      .filter((a) => a.currency === 'KRW' || (a.unit_currency ?? 'KRW') === 'KRW')
      .map((a): [string, Decimal, Decimal] => [
        String(a.currency),
        d(a.balance).plus(d(or(a.locked as string, '0'))),
        d(or(a.avg_buy_price as string, '0')),
      ]),
  );
  const out = await inv.applySync(aid, ['crypto'], rows, krw, actor, 'bithumb-sync');
  out.fee = await chanceFee(inv, c, 'https://api.bithumb.com', ak, sk, 'HS256', aid, actor, '빗썸');
  return out;
}

async function coinone(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('coinone');
  const ak = k.access_key;
  const sk = k.secret_key;
  if (!ak || !sk) throw new InvestError('코인원 키가 없습니다. 관리 → 연결에서 Access Token과 Secret Key를 넣어 주세요');
  const call = async (path: string): Promise<Obj> => {
    const raw = JSON.stringify({ access_token: ak, nonce: inv.env.uuid() });
    const b64 = Buffer.from(raw).toString('base64');
    const sig = createHmac('sha512', sk).update(b64).digest('hex');
    const r = await c.post(`https://api.coinone.co.kr${path}`, {
      content: raw,
      headers: { 'Content-Type': 'application/json', 'X-COINONE-PAYLOAD': b64, 'X-COINONE-SIGNATURE': sig },
    });
    const data = body(r);
    if (r.status >= 400 || data.result !== 'success')
      throw new InvestError(`코인원이 ${data.error_code || r.status}로 답했습니다. 키 권한을 확인해 주세요`);
    return data;
  };
  const data = await call('/v2.1/account/balance/all');
  const [rows, krw] = cryptoRows(
    arr(data.balances).map((b): [string, Decimal, Decimal] => [
      String(b.currency),
      d(or(b.available as string, '0')).plus(d(or(b.limit as string, '0'))),
      d(or(b.average_price as string, '0')),
    ]),
  );
  const out = await inv.applySync(aid, ['crypto'], rows, krw, actor, 'coinone-sync');
  try {
    const fr = arr((await call('/v2.1/account/trade_fee')).fee_rates)
      .filter((x) => x.quote_currency === 'KRW')
      .map((x) => d(x.taker));
    if (fr.length) {
      const fee = mostCommonValue(fr); // 가장 많은 종목에 붙는 요율
      await inv.fees.setRate(aid, 'crypto', fee, 'api', '코인원 API 원화 마켓(가장 흔한 요율)', actor);
      out.fee = fee.toFixed();
    }
  } catch (e) {
    if (!(e instanceof InvestError || e instanceof TypeError)) throw e;
  }
  return out;
}

async function digitalx(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('digitalx');
  const ak = k.api_key;
  const sk = k.secret_key;
  if (!ak || !sk) throw new InvestError('디지털엑스 키가 없습니다. 관리 → 연결에서 API Key와 Secret Key를 넣어 주세요');
  const base = 'https://api.digitalx.miraeasset.com';
  const call = async (path: string): Promise<Obj[]> => {
    let q = `timestamp=${Date.now()}`;
    q += `&signature=${createHmac('sha256', sk).update(q).digest('hex')}`;
    const r = await c.get(`${base}${path}?${q}`, { headers: { 'X-KAPI-KEY': ak } });
    const data = body(r);
    if (r.status >= 400 || !data.success) {
      const err = data.error && typeof data.error === 'object' ? obj(data.error).code : data.error;
      throw new InvestError(`디지털엑스가 ${err || r.status}로 답했습니다. 키 권한과 허용 IP를 확인해 주세요`);
    }
    return arr(data.data);
  };
  const [rows, krw] = cryptoRows(
    (await call('/v2/balance')).map((b): [string, Decimal, Decimal] => [
      String(b.currency),
      d(b.balance),
      d(or(b.avgPrice as string, '0')),
    ]),
  );
  const out = await inv.applySync(aid, ['crypto'], rows, krw, actor, 'digitalx-sync');
  try {
    const fr = (await call('/v2/tradingFeePolicy')).filter((x) => String(x.symbol ?? '').endsWith('_krw')).map((x) => d(x.takerFeeRate));
    if (fr.length) {
      const fee = mostCommonValue(fr);
      await inv.fees.setRate(aid, 'crypto', fee, 'api', '디지털엑스 API 원화 마켓 테이커(가장 흔한 요율)', actor);
      out.fee = fee.toFixed();
    }
  } catch (e) {
    if (!(e instanceof InvestError || e instanceof TypeError)) throw e;
  }
  return out;
}

async function kiwoom(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('kiwoom');
  if (!k.app_key || !k.secret_key) throw new InvestError('키움증권 App Key와 Secret Key를 관리 → 연결에 넣어 주세요');
  const demo = !!(await inv.credentials.options('kiwoom')).demo;
  const base = demo ? 'https://mockapi.kiwoom.com' : 'https://api.kiwoom.com';
  const t = await c.post(`${base}/oauth2/token`, {
    json: { grant_type: 'client_credentials', appkey: k.app_key, secretkey: k.secret_key },
    headers: { 'Content-Type': 'application/json;charset=UTF-8' },
  });
  const td = body(t);
  if (t.status >= 400 || !td.token) throw new InvestError(`키움증권 로그인 실패: ${td.return_msg || t.status}`);
  const call = async (apiId: string, b: Obj): Promise<Obj> => {
    const r = await c.post(`${base}/api/dostk/acnt`, {
      json: b,
      headers: { 'api-id': apiId, authorization: `Bearer ${td.token}`, 'Content-Type': 'application/json;charset=UTF-8' },
    });
    const data = body(r);
    if (
      r.status >= 400 ||
      !(data.return_code === 0 || data.return_code === '0' || data.return_code === undefined || data.return_code === null)
    ) {
      throw new InvestError(`키움증권 ${apiId} 조회 실패: ${data.return_msg || r.status}`);
    }
    return data;
  };
  const data = await call('kt00018', { qry_tp: '1', dmst_stex_tp: 'KRX' });
  const rows: Row5[] = arr(data.acnt_evlt_remn_indv_tot).map((x) => {
    let code = String(x.stk_cd ?? '').trim();
    if (['A', 'J', 'Q'].includes(code.slice(0, 1))) code = code.slice(1);
    return [code, d(or(x.rmnd_qty as string, '0')), d(or(x.pur_pric as string, '0')), String(x.stk_nm || '').trim()];
  });
  let cash: Decimal | null = null;
  try {
    const e = (await call('kt00001', { qry_tp: '3' })).entr;
    cash = e !== null && e !== undefined && e !== '' ? d(e) : null;
  } catch (e) {
    if (!(e instanceof InvestError)) throw e;
    cash = null;
  }
  return inv.applySync(aid, ['kr'], rows, cash, actor, 'kiwoom-sync');
}

async function kis(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('kis');
  const account = k.account ?? '';
  if (!k.app_key || !k.app_secret || !account.includes('-'))
    throw new InvestError('한국투자증권 App Key, App Secret, 계좌번호(12345678-01)를 관리 → 연결에 넣어 주세요');
  const demo = !!(await inv.credentials.options('kis')).demo;
  const base = demo ? 'https://openapivts.koreainvestment.com:29443' : 'https://openapi.koreainvestment.com:9443';
  const t = await c.post(`${base}/oauth2/tokenP`, {
    json: { grant_type: 'client_credentials', appkey: k.app_key, appsecret: k.app_secret },
  });
  if (t.status >= 400) throw new InvestError(`한국투자증권 로그인이 ${t.status}로 실패했습니다`);
  const at = account.indexOf('-');
  const cano = account.slice(0, at);
  const prdt = account.slice(at + 1);
  const h = {
    authorization: `Bearer ${obj(t.json()).access_token}`,
    appkey: k.app_key,
    appsecret: k.app_secret,
    tr_id: demo ? 'VTTC8434R' : 'TTTC8434R',
    custtype: 'P',
  };
  const r = await c.get(`${base}/uapi/domestic-stock/v1/trading/inquire-balance`, {
    headers: h,
    params: {
      CANO: cano,
      ACNT_PRDT_CD: prdt,
      AFHR_FLPR_YN: 'N',
      OFL_YN: '',
      INQR_DVSN: '02',
      UNPR_DVSN: '01',
      FUND_STTL_ICLD_YN: 'N',
      FNCG_AMT_AUTO_RDPT_YN: 'N',
      PRCS_DVSN: '00',
      CTX_AREA_FK100: '',
      CTX_AREA_NK100: '',
    },
  });
  const data = body(r);
  if (r.status >= 400 || !(data.rt_cd === '0' || data.rt_cd === undefined || data.rt_cd === null))
    throw new InvestError(`한국투자증권 잔고 조회 실패: ${data.msg1 || r.status}`);
  const rows: Row5[] = arr(data.output1).map((x) => [String(x.pdno), d(x.hldg_qty), d(x.pchs_avg_pric), String(x.prdt_name ?? '')]);
  const o2 = arr(data.output2)[0] ?? {};
  const cash = o2.dnca_tot_amt ? d(o2.dnca_tot_amt) : null;
  return inv.applySync(aid, ['kr'], rows, cash, actor, 'kis-sync');
}

// ---- 토스 ----
async function tossFetchTrades(c: Http, base: string, h: Record<string, string>, since: string | null): Promise<Obj[]> {
  const items: Obj[] = [];
  let cursor: string | null = null;
  for (let i = 0; i < 80; i++) {
    // 한 번에 100건씩, 최대 8,000건
    const params: Record<string, string | number> = { transactionTypes: 'BUY,SELL,DIVIDEND', limit: 100 };
    if (since) params.from = since;
    if (cursor) params.cursor = cursor;
    const r = await c.get(`${base}/api/v1/transactions`, { headers: h, params });
    if (r.status !== 200) throw new InvestError(`토스증권 거래 내역이 ${r.status}로 실패했습니다`);
    const res = obj(obj(r.json()).result);
    items.push(...arr(res.transactions));
    cursor = (res.nextCursor as string | null | undefined) ?? null;
    if (!res.hasNext || !cursor) break;
  }
  return items;
}

/** 결제 끝난 매수·매도·배당을 원화로 바꿔 invest_trades에 넣는다. 같은 거래는 한 번만 들어간다. */
export async function tossImportTrades(inv: Invest, aid: number, items: Obj[], fxNow: Decimal): Promise<number> {
  let n = 0;
  for (const t of items) {
    const kind = ({ BUY: 'buy', SELL: 'sell', DIVIDEND: 'dividend' } as Record<string, string>)[String(t.transactionType)];
    if (!kind || !t.settled || t.isCancellation || !t.symbol) continue;
    const usd = t.currency === 'USD';
    const fx = usd ? (t.exchangeRate ? d(t.exchangeRate) : fxNow) : new Decimal(1);
    const stamp = String(t.transactionTime || `${t.settlementDate}T00:00:00+09:00`);
    // 이 글자 그대로의 sha1이 거래 id다. 바꾸면 이미 가져온 거래가 다시 들어온다.
    const tid = `tt_${createHash('sha1')
      .update(`${aid}|${t.transactionType}|${t.symbol}|${stamp}|${pyStr(t.quantity)}|${pyStr(t.amount)}`)
      .digest('hex')
      .slice(0, 20)}`;
    const qty = d(or(t.quantity as string, '0'));
    const gross = d(or(t.amount as string, '0')).times(fx);
    const fee = d(or(t.commission as string, '0')).times(fx);
    const tax = d(or(t.tax as string, '0')).times(fx);
    const net = t.netAmount ? d(t.netAmount).times(fx) : null;
    const price = t.filledPrice ? d(t.filledPrice).times(fx) : qty.isZero() ? gross : gross.div(qty);
    let amount: Decimal;
    if (kind === 'buy') amount = (net ?? gross.plus(fee)).neg();
    else if (kind === 'sell') amount = net ?? gross.minus(fee).minus(tax);
    else amount = net ?? gross.minus(tax);
    const r = await inv.L.run(
      "INSERT OR IGNORE INTO invest_trades VALUES (?, 'real', ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, 'toss-import', '', ?)",
      tid,
      aid,
      stamp.slice(0, 10),
      String(t.symbol).toUpperCase(),
      kind,
      qty.toFixed(),
      price.toDecimalPlaces(4, Decimal.ROUND_HALF_EVEN).toFixed(),
      won(fee).toFixed(),
      won(tax).toFixed(),
      won(amount).toFixed(),
      stamp,
    );
    n += r.changes;
  }
  return n;
}

/** 가져온 거래를 순서대로 다시 계산해 매도·배당의 실현 손익을 채운다(이동평균, 수수료는 매입 원가에 포함). 종목별 (수량, 평균 단가)를 돌려준다. */
export async function replayImported(inv: Invest, aid: number): Promise<Map<string, [Decimal, Decimal]>> {
  const pos = new Map<string, [Decimal, Decimal]>(); // [수량, 총 원가]
  const rows = await inv.L.all(
    "SELECT * FROM invest_trades WHERE mode = 'real' AND account_id = ? AND source = 'toss-import' ORDER BY created_at, id",
    aid,
  );
  const updates: [string | null, string][] = [];
  for (const r of rows) {
    const q = new Decimal(r.qty as string);
    const amt = new Decimal(r.amount as string);
    let st = pos.get(r.symbol as string);
    if (!st) {
      st = [new Decimal(0), new Decimal(0)];
      pos.set(r.symbol as string, st);
    }
    if (r.side === 'buy') {
      st[0] = st[0].plus(q);
      st[1] = st[1].plus(amt.neg());
    } else if (r.side === 'sell') {
      if (st[0].plus('0.000001').gte(q) && st[0].gt(0)) {
        const cost = st[1].div(st[0]).times(q);
        updates.push([won(amt.minus(cost)).toFixed(), r.id as string]);
        st[0] = st[0].minus(q);
        st[1] = st[1].minus(cost);
      } else {
        // 가져온 내역에 없는 매수분이 섞여 있다
        updates.push([null, r.id as string]);
        st[0] = new Decimal(0);
        st[1] = new Decimal(0);
      }
    } else updates.push([won(amt).toFixed(), r.id as string]);
  }
  for (const [realized, id] of updates) await inv.L.run('UPDATE invest_trades SET realized = ? WHERE id = ?', realized, id);
  const out = new Map<string, [Decimal, Decimal]>();
  for (const [k, v] of pos) if (v[0].gt(0)) out.set(k, [v[0], v[1].div(v[0])]);
  return out;
}

async function toss(inv: Invest, aid: number, c: Http, actor: string): Promise<Out> {
  const k = await inv.credentials.get('toss');
  if (!k.client_id || !k.client_secret)
    throw new InvestError('토스증권 키가 없습니다. 관리 → 연결에서 Client ID와 Client Secret을 넣어 주세요');
  const base = 'https://openapi.tossinvest.com';
  const t = await c.post(`${base}/oauth2/token`, {
    data: { grant_type: 'client_credentials', client_id: k.client_id, client_secret: k.client_secret },
  });
  if (t.status >= 400) {
    if (t.text.includes('IP address not allowed'))
      throw new InvestError(`토스증권이 이 서버 IP를 막았습니다. 토스증권 Open API 설정의 허용 IP에 ${egressIp()}를 추가해 주세요`);
    throw new InvestError(`토스증권 로그인이 ${t.status}로 실패했습니다. 키를 확인해 주세요`);
  }
  const h = { Authorization: `Bearer ${obj(t.json()).access_token}` };
  const acc = await c.get(`${base}/api/v1/accounts`, { headers: h });
  if (acc.status >= 400) throw new InvestError(`토스증권 계좌 목록이 ${acc.status}로 실패했습니다`);
  const accJson = acc.json();
  const res = 'result' in obj(accJson) ? obj(accJson).result : accJson;
  const accounts = Array.isArray(res) ? (res as Obj[]) : arr(obj(res).accounts);
  const seq = accounts.find((a) => a.accountType === 'BROKERAGE')?.accountSeq;
  if (seq === undefined || seq === null) throw new InvestError('토스증권 종합매매 계좌를 찾지 못했습니다');
  const acctH = { ...h, 'X-Tossinvest-Account': String(seq) };
  const hr = await c.get(`${base}/api/v1/holdings`, { headers: acctH });
  if (hr.status >= 400) throw new InvestError(`토스증권 보유 종목이 ${hr.status}로 실패했습니다`);
  const holdItems = arr(obj(obj(hr.json()).result).items);
  let fx: Decimal | null = null;
  let rows: Row5[] = [];
  for (const it of holdItems) {
    const sym = String(it.symbol).toUpperCase();
    const q = d(it.quantity);
    let avg = d(it.averagePurchasePrice);
    if (((it.currency as string | undefined) || 'KRW') !== 'KRW') {
      fx = fx ?? (await inv.prices.usdkrw());
      avg = avg.times(fx); // 달러 평균가를 지금 환율로 원화 환산(매수 당시 환율과 다를 수 있다)
    }
    rows.push([sym, q, avg, String(it.name || '')]);
  }
  let cash: Decimal | null = null;
  try {
    // 원화 + 달러(지금 환율) 매수 가능 현금
    let total = new Decimal(0);
    for (const cur of ['KRW', 'USD']) {
      const bp = await c.get(`${base}/api/v1/buying-power`, { headers: acctH, params: { currency: cur } });
      if (bp.status === 200) {
        const v = d(or(obj(obj(bp.json()).result).cashBuyingPower as string, '0'));
        total = total.plus(cur === 'KRW' ? v : v.times(fx ?? (await inv.prices.usdkrw())));
        cash = total;
      }
    }
  } catch (e) {
    if (!(e instanceof HttpError || e instanceof InvestError || e instanceof TypeError)) throw e;
  }
  const fees: Record<string, unknown> = {};
  try {
    const cm = await c.get(`${base}/api/v1/commissions`, { headers: acctH });
    if (cm.status === 200) {
      for (const x of arr(obj(cm.json()).result)) {
        const m = ({ KR: 'kr', US: 'us' } as Record<string, string>)[String(x.marketCountry)];
        if (m) {
          const end = x.endDate as string | undefined;
          await inv.fees.setRate(
            aid,
            m,
            x.commissionRate,
            'api',
            `토스증권 API${end && !end.startsWith('9999') ? `, ${end}까지` : ''}`,
            actor,
          );
          fees[m] = x.commissionRate;
        }
      }
    }
  } catch (e) {
    if (!(e instanceof HttpError || e instanceof InvestError || e instanceof TypeError)) throw e;
  }
  // 거래 내역을 가져와 실현 손익을 채우고, 미국 주식의 원화 평균 단가를 산 날 환율로 맞춘다.
  let imported = 0;
  const fromHistory: string[] = [];
  try {
    const since = await inv.getSetting(`toss_tx_from:${aid}`);
    const items = await tossFetchTrades(c, base, acctH, since);
    imported = await tossImportTrades(inv, aid, items, fx ?? (await inv.prices.usdkrw()));
    const days = items.map((t) => t.settlementDate as string | undefined).filter((x): x is string => !!x);
    if (days.length) await inv.setSetting(`toss_tx_from:${aid}`, addDays([...days].sort()[days.length - 1] as string, -10));
    const replay = await replayImported(inv, aid);
    const byCur = new Map(holdItems.map((it) => [String(it.symbol).toUpperCase(), it.currency as string | undefined]));
    const fixed: Row5[] = [];
    for (const [sym, q, avg, name] of rows) {
      const rq = replay.get(sym);
      if (byCur.get(sym) !== 'KRW' && rq && rq[0].minus(q).abs().lt('0.0001') && rq[1].gt(0)) {
        fixed.push([sym, q, rq[1], name]);
        fromHistory.push(sym);
      } else fixed.push([sym, q, avg, name]);
    }
    rows = fixed;
  } catch (e) {
    if (!(e instanceof InvestError || e instanceof HttpError || e instanceof TypeError)) throw e;
    console.warn(`toss history skipped: ${e.name}`);
  }
  const out = await inv.applySync(aid, ['kr', 'us'], rows, cash, actor, 'toss-sync');
  out.fee = Object.keys(fees).length ? fees : null;
  out.trades_imported = imported;
  out.avg_from_history = fromHistory;
  return out;
}

/** 바깥 서버로 나가는 요청. 시험에서는 이 모양을 흉내 내는 가짜로 바꿔 끼운다. */
/** 연결 실패·시간 초과·오류 상태. 이름은 Python httpx의 예외 이름(ConnectError, ReadTimeout, HTTPStatusError)을 따른다(화면에 보이는 문구가 같도록). */
export class HttpError extends Error {
  constructor(message: string, name = 'ConnectError') {
    super(message);
    this.name = name;
  }
}

export interface Resp {
  status: number;
  text: string;
  json(): unknown;
}

export interface Http {
  get(url: string, o?: { headers?: Record<string, string>; params?: Record<string, string | number> }): Promise<Resp>;
  post(
    url: string,
    o?: { headers?: Record<string, string>; json?: unknown; data?: Record<string, string>; content?: string },
  ): Promise<Resp>;
}

function wrap(status: number, text: string): Resp {
  return {
    status,
    text,
    json: () => {
      try {
        return JSON.parse(text);
      } catch {
        throw new HttpError('응답이 JSON이 아닙니다');
      }
    },
  };
}

/** 운영에서 쓰는 구현(fetch). 연결 실패·시간 초과는 HttpError로 바꾼다. 상태 코드는 그대로 돌려준다. */
export function fetchHttp(timeoutMs = 10_000): Http {
  const headers0 = { 'User-Agent': 'Mozilla/5.0 hkwallet' };
  async function send(method: string, url: string, headers: Record<string, string>, body?: string): Promise<Resp> {
    try {
      const r = await fetch(url, {
        method,
        headers: { ...headers0, ...headers },
        body,
        signal: AbortSignal.timeout(timeoutMs),
        redirect: 'manual',
      });
      return wrap(r.status, await r.text());
    } catch (e) {
      const timeout = e instanceof Error && (e.name === 'TimeoutError' || e.name === 'AbortError');
      throw new HttpError(e instanceof Error ? e.name : 'fetch', timeout ? 'ReadTimeout' : 'ConnectError');
    }
  }
  return {
    get(url, o = {}) {
      const u = new URL(url);
      for (const [k, v] of Object.entries(o.params ?? {})) u.searchParams.set(k, String(v));
      return send('GET', u.toString(), o.headers ?? {});
    },
    post(url, o = {}) {
      const headers = { ...(o.headers ?? {}) };
      let body: string | undefined;
      if (o.json !== undefined) {
        body = JSON.stringify(o.json);
        headers['Content-Type'] ??= 'application/json';
      } else if (o.data) {
        body = new URLSearchParams(o.data).toString();
        headers['Content-Type'] ??= 'application/x-www-form-urlencoded';
      } else if (o.content !== undefined) body = o.content;
      return send('POST', url, headers, body);
    },
  };
}

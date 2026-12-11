/**
 * Cloudflare Access 로그인 확인 (kongroo-dot, Python 구현과 같은 방식).
 *
 * Access가 원본으로 보내는 `Cf-Access-Jwt-Assertion`(RS256 JWT)을 앱이 직접 검증한다.
 * 발급자·대상(AUD)·만료·허용 이메일을 본다. 공개 키는 `<발급자>/cdn-cgi/access/certs`에서 받아 1시간 캐시한다.
 */
import { createPublicKey, verify } from 'node:crypto';

export interface Identity {
  email: string;
  sub: string;
}

export class AccessError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'AccessError';
  }
}

interface Jwk {
  kid?: string;
  kty?: string;
  n?: string;
  e?: string;
  [k: string]: unknown;
}

export interface AccessOptions {
  issuer: string;
  audience: string;
  owners: string[];
  required: boolean;
  /** 테스트에서 공개 키를 직접 넣는다. */
  fetchKeys?: () => Promise<Jwk[]>;
  now?: () => number;
}

const b64 = (s: string) => Buffer.from(s, 'base64url');

export class AccessVerifier {
  readonly required: boolean;
  private readonly o: AccessOptions;
  private keys: Jwk[] = [];
  private fetchedAt = 0;

  constructor(options: AccessOptions) {
    this.o = {
      ...options,
      issuer: options.issuer.replace(/\/+$/, ''),
      owners: options.owners.map((s) => s.trim().toLowerCase()).filter(Boolean),
    };
    this.required = options.required;
  }

  private async key(kid: string | undefined) {
    const now = Date.now();
    const load = async () => {
      this.keys = this.o.fetchKeys
        ? await this.o.fetchKeys()
        : (((await (await fetch(`${this.o.issuer}/cdn-cgi/access/certs`)).json()) as { keys: Jwk[] }).keys ?? []);
      this.fetchedAt = now;
    };
    if (!this.keys.length || now - this.fetchedAt > 3_600_000) await load();
    let jwk = this.keys.find((k) => k.kid === kid);
    if (!jwk && now - this.fetchedAt > 60_000) {
      await load(); // 키가 바뀌었을 수 있다. 1분에 한 번만 다시 받는다.
      jwk = this.keys.find((k) => k.kid === kid);
    }
    if (!jwk) throw new Error('unknown kid');
    return createPublicKey({ key: jwk as never, format: 'jwk' });
  }

  /** JWT가 없으면 null(필수일 때는 오류). 있는데 틀리면 AccessError. 맞으면 Identity. */
  async verify(token: string | null | undefined): Promise<Identity | null> {
    if (!token) {
      if (this.required) throw new AccessError('Cloudflare Access 로그인이 필요합니다');
      return null;
    }
    const bad = () => new AccessError('Cloudflare Access 로그인 정보가 맞지 않습니다. 다시 로그인해 주세요');
    let claims: Record<string, unknown>;
    try {
      const [h, p, s] = token.split('.');
      if (!h || !p || !s || token.split('.').length !== 3) throw new Error('shape');
      const header = JSON.parse(b64(h).toString()) as { alg?: string; kid?: string };
      if (header.alg !== 'RS256') throw new Error('alg');
      const key = await this.key(header.kid);
      if (!verify('RSA-SHA256', Buffer.from(`${h}.${p}`), key, b64(s))) throw new Error('signature');
      claims = JSON.parse(b64(p).toString()) as Record<string, unknown>;
    } catch {
      throw bad();
    }
    const now = (this.o.now?.() ?? Date.now()) / 1000;
    const aud = ([] as unknown[]).concat(claims.aud ?? []);
    const num = (v: unknown) => (typeof v === 'number' ? v : Number.NaN);
    const ok =
      claims.iss === this.o.issuer &&
      aud.includes(this.o.audience) &&
      typeof claims.sub === 'string' &&
      num(claims.exp) > now &&
      num(claims.iat) <= now + 60 &&
      !(claims.nbf !== undefined && num(claims.nbf) > now + 60);
    if (!ok) throw bad();
    const email = String(claims.email ?? '').toLowerCase();
    if (this.o.owners.length && !this.o.owners.includes(email)) throw new AccessError('이 계정은 hkwallet을 쓸 수 없습니다');
    return { email, sub: claims.sub as string };
  }
}

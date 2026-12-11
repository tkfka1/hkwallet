/** 업비트·빗썸이 요구하는 HS256/HS512 JWT 서명(외부 패키지 없이). */
import { createHmac } from 'node:crypto';

const b64 = (x: Buffer | string) => Buffer.from(x).toString('base64url');

export function signJwt(payload: Record<string, unknown>, key: string, alg: 'HS256' | 'HS512'): string {
  const head = b64(JSON.stringify({ alg, typ: 'JWT' }));
  const body = b64(JSON.stringify(payload));
  const mac = createHmac(alg === 'HS256' ? 'sha256' : 'sha512', key)
    .update(`${head}.${body}`)
    .digest();
  return `${head}.${body}.${b64(mac)}`;
}

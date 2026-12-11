/**
 * Fernet 암호화(AES-128-CBC + HMAC-SHA256). Python `cryptography.fernet`과 서로 읽고 쓸 수 있다.
 * 형식: base64url( 0x80 | 시각(8바이트) | IV(16) | 암호문 | HMAC(32) ). 명세 https://github.com/fernet/spec
 * 외부 패키지는 쓰지 않는다(Node용 구현은 GPL이거나 오래 방치돼 있다).
 */
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

export class InvalidToken extends Error {
  constructor() {
    super('InvalidToken');
    this.name = 'InvalidToken';
  }
}

export class Fernet {
  private readonly signing: Buffer;
  private readonly encryption: Buffer;

  /** key: URL-safe base64로 쓴 32바이트 */
  constructor(key: string) {
    const raw = Buffer.from(key, 'base64url');
    if (raw.length !== 32) throw new Error('Fernet 키는 32바이트(base64url)여야 합니다');
    this.signing = raw.subarray(0, 16);
    this.encryption = raw.subarray(16);
  }

  /** 비밀 문자열에서 키를 만든다. Python `credentials._fernet`과 같은 방식이다. */
  static fromSecret(raw: string, salt = 'hkwallet-credentials:'): Fernet {
    return new Fernet(
      createHash('sha256')
        .update(Buffer.concat([Buffer.from(salt), Buffer.from(raw)]))
        .digest()
        .toString('base64url'),
    );
  }

  encrypt(plain: string | Buffer, opts: { iv?: Buffer; nowSec?: number } = {}): string {
    const iv = opts.iv ?? randomBytes(16);
    const ts = Buffer.alloc(8);
    ts.writeBigUInt64BE(BigInt(opts.nowSec ?? Math.floor(Date.now() / 1000)));
    const c = createCipheriv('aes-128-cbc', this.encryption, iv);
    const body = Buffer.concat([c.update(typeof plain === 'string' ? Buffer.from(plain) : plain), c.final()]);
    const head = Buffer.concat([Buffer.from([0x80]), ts, iv, body]);
    const mac = createHmac('sha256', this.signing).update(head).digest();
    // Python은 패딩(=)이 있는 base64url만 읽는다.
    const b = Buffer.concat([head, mac]).toString('base64url');
    return b + '='.repeat((4 - (b.length % 4)) % 4);
  }

  decrypt(token: string): Buffer {
    let data: Buffer;
    try {
      data = Buffer.from(token, 'base64url');
    } catch {
      throw new InvalidToken();
    }
    if (data.length < 1 + 8 + 16 + 16 + 32 || data[0] !== 0x80) throw new InvalidToken();
    const head = data.subarray(0, data.length - 32);
    const mac = data.subarray(data.length - 32);
    const want = createHmac('sha256', this.signing).update(head).digest();
    if (!timingSafeEqual(mac, want)) throw new InvalidToken();
    const iv = head.subarray(9, 25);
    try {
      const d = createDecipheriv('aes-128-cbc', this.encryption, iv);
      return Buffer.concat([d.update(head.subarray(25)), d.final()]);
    } catch {
      throw new InvalidToken();
    }
  }
}

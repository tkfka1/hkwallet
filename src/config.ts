import { resolve } from 'node:path';

/** 환경 변수는 Python 구현과 같은 이름(HKWALLET_*)을 쓴다. 같은 helm values로 전환할 수 있게. */
export interface Config {
  webOrigin: string;
  mcpOrigin: string;
  dataDir: string;
  port: number;
  accessIssuer?: string;
  accessAud?: string;
  ownerEmails: string[];
  accessRequired: boolean;
  /** 내부 호스트에서만 받는 고정 토큰(Codex, Claude Code). 공개 MCP 호스트에서는 받지 않는다. */
  mcpToken?: string;
  /** 토큰 앞 글자. 새로 발급하는 토큰은 `hkw_at_…` 모양이다. */
  tokenPrefix: string;
  /** 접속 주소를 프록시 헤더(cf-connecting-ip, x-forwarded-for)에서 읽을지. 아니면 소켓 주소를 쓴다(hkaimcp 템플릿과 같다). */
  trustProxy: boolean;
  /** PostgreSQL 주소(postgres://사용자@호스트:5432/DB). 없으면 데이터 폴더의 SQLite */
  databaseUrl?: string;
  /** PostgreSQL 서버 인증서의 CA 파일 */
  databaseCa?: string;
}

function origin(value: string | undefined, name: string): string {
  const url = new URL(value ?? 'http://localhost:8787');
  if (url.pathname !== '/' || url.search) throw new Error(`${name}은 https://example.com 같은 주소만 넣습니다`);
  return url.origin;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const web = origin(env.HKWALLET_WEB_ORIGIN, 'HKWALLET_WEB_ORIGIN');
  const mcp = origin(env.HKWALLET_MCP_ORIGIN ?? env.HKWALLET_WEB_ORIGIN, 'HKWALLET_MCP_ORIGIN');
  return {
    webOrigin: web,
    mcpOrigin: mcp,
    dataDir: resolve(env.HKWALLET_DATA_DIR ?? './data'),
    port: Number(env.PORT ?? env.HKWALLET_PORT ?? 8787),
    ...(env.HKWALLET_ACCESS_ISSUER && { accessIssuer: env.HKWALLET_ACCESS_ISSUER.replace(/\/+$/, '') }),
    ...(env.HKWALLET_ACCESS_AUD && { accessAud: env.HKWALLET_ACCESS_AUD }),
    ownerEmails: (env.HKWALLET_OWNER_EMAILS ?? '')
      .split(',')
      .map((s) => s.trim().toLowerCase())
      .filter(Boolean),
    accessRequired: env.HKWALLET_ACCESS_REQUIRED === '1',
    ...(env.HKWALLET_MCP_TOKEN && { mcpToken: env.HKWALLET_MCP_TOKEN }),
    tokenPrefix: 'hkw',
    // Cloudflare Access를 쓰면 Cloudflare 뒤에 있으므로 그 헤더를 믿는다. 직접 정하려면 HKWALLET_TRUST_PROXY=true/false.
    ...(env.DATABASE_URL && { databaseUrl: env.DATABASE_URL }),
    ...((env.HKWALLET_DATABASE_CA ?? env.PGSSLROOTCERT) && { databaseCa: env.HKWALLET_DATABASE_CA ?? env.PGSSLROOTCERT }),
    trustProxy: env.HKWALLET_TRUST_PROXY ? env.HKWALLET_TRUST_PROXY === 'true' : Boolean(env.HKWALLET_ACCESS_ISSUER),
  };
}

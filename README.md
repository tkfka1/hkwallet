# hkwallet

내 돈 전체(은행, 카드, 증권, 코인, 연금, 부동산, 대출)를 한곳에서 보는 **혼자 쓰는 자체 설치형** 가계부·자산 관리 서비스입니다.
AI 앱(Claude, ChatGPT, Grok, Cursor 등)이 MCP로 장부를 읽고 정리할 수 있습니다.

- **재산**: 계좌, 자산 구성, 목표, 대출 상환표
- **소비**: 거래, 예산, 고정비·구독, 소비 분석, 월간 리포트, CSV 가져오기, 분류 제안
- **투자**: 증권사·거래소 잔고를 조회 전용 키로 읽기(토스증권, 한국투자증권, 키움, 업비트, 빗썸, 코인원, 디지털엑스),
  모의투자, 전략 백테스트, 프로필 단위 모의 자동매매(가상 체결), 위험 점검, 리밸런싱 제안
- **자산 도우미**: 오른쪽 채팅. 쓰고 있는 구독(Claude, ChatGPT, Grok)으로 서버의 AI CLI에 로그인해 돌리거나 API 키를 넣습니다.
  조회는 바로 하고, 장부를 바꾸는 일은 화면에서 허용해야 합니다
- **MCP 서버**: OAuth 2.1(읽기·쓰기 권한), 연결 키, 알림 웹훅(Grok Bot, Paseo Hub, Bearer, 디스코드), MCP events

> **실제 주문은 내지 않습니다.** 증권사·거래소 키는 잔고 조회에만 쓰고, 모의투자와 자동매매는 모두 가상 체결입니다.
> 투자 권유가 아니며, 이 소프트웨어를 쓴 결과는 쓰는 사람의 책임입니다(LICENSE의 무보증 조항).

## 빠르게 해 보기

Node 24 이상이 필요합니다.

```sh
git clone https://github.com/tkfka1/hkwallet.git
cd hkwallet
npm ci
cp .env.example .env      # HKWALLET_ENCRYPTION_KEY를 채우면 키 저장이 됩니다(openssl rand -base64 32)
npm run demo              # 빈 장부에 가상 데이터(지어낸 계좌·거래)를 넣습니다. 건너뛰어도 됩니다
npm start                 # http://127.0.0.1:8787
```

처음 열면 비밀번호를 정하는 화면이 나옵니다. 그 뒤로는 그 비밀번호로 로그인합니다.
설치 방법(Docker, 리버스 프록시, 백업, 업데이트)은 [docs/self-hosting.md](docs/self-hosting.md)에 있습니다.

## 데이터와 비밀값

모든 데이터는 `HKWALLET_DATA_DIR`(기본 `./data`) 한 폴더에 생기고, 파일 권한은 600입니다.

| 파일 | 내용 |
| --- | --- |
| `ledger.db` | 장부, 설정, 암호화한 증권사·거래소·AI 키, 활동 기록 |
| `notify.db` | 알림, 받는 곳, 전송 큐 |
| `oauth.db` | 로그인 비밀번호(해시), 앱 연결, 연결 키(해시) |
| `ai/<cli>/` | 구독 AI CLI의 로그인 정보(각 CLI가 직접 저장) |
| `state/` | 모의 봇 상태 |

이 폴더와 `.env`는 저장소에 올리지 마세요(`.gitignore`에 들어 있습니다). 실제 거래·잔고, 금융 API 키, AI 로그인 정보는 이 폴더에만 있습니다.

## 명령

```sh
npm start                          # 서버
npm run check                      # 린트 + 타입 검사 + 테스트
npm run demo                       # 빈 장부에 가상 데모 데이터
node src/cli.ts tools              # 도구 목록
node src/cli.ts call get_net_worth # 도구 직접 실행(활동 기록에 cli로 남습니다)
node src/cli.ts reset-password     # 로그인 비밀번호를 지웁니다(다음 접속 때 새로 정함)
```

## 환경 변수

| 이름 | 뜻 |
| --- | --- |
| `HKWALLET_WEB_ORIGIN`, `HKWALLET_MCP_ORIGIN` | 화면 주소와 MCP 주소. 둘이 다른 호스트면 MCP 호스트에는 OAuth와 `/mcp`만 열립니다 |
| `HKWALLET_DATA_DIR`, `PORT` | 데이터 폴더(기본 `./data`), 포트(기본 8787) |
| `HKWALLET_ENCRYPTION_KEY` | 증권사·거래소·AI 키 암호화 키. 없으면 키를 저장하지 않습니다 |
| `DATABASE_URL`, `HKWALLET_DATABASE_CA` | 선택. PostgreSQL에 저장(비밀번호는 `PGPASSWORD`, CA 파일로 TLS 확인). 없으면 데이터 폴더의 SQLite. 옮기기: `node src/cli.ts migrate-to-postgres <데이터 폴더>` |
| `HKWALLET_EGRESS_IP` | 선택. 증권사·거래소 허용 IP 안내에 보여 줄 서버의 공인 IP |
| `HKWALLET_TRUST_PROXY` | 접속 주소를 `cf-connecting-ip`·`x-forwarded-for`에서 읽을지(`true`/`false`). 프록시 뒤에서만 켭니다 |
| `HKWALLET_ACCESS_ISSUER`, `HKWALLET_ACCESS_AUD`, `HKWALLET_OWNER_EMAILS`, `HKWALLET_ACCESS_REQUIRED` | 선택. Cloudflare Access JWT를 앱이 직접 검사 |
| `HKWALLET_MCP_TOKEN` | 선택. 내부 주소 전용 고정 MCP 토큰(공개 MCP 호스트에서는 받지 않습니다) |
| `HKWALLET_LLM_BASE_URL`, `_API_KEY`, `_MODEL` | 선택. 자산 도우미를 API 키로 돌릴 때(OpenAI 호환) |

샘플은 [.env.example](.env.example)에 있습니다.

## 구조

```
src/            서버 (app, api, mcp, registry = 도구 모음, ledger, invest, notify, agent …)
src/trading/    전략, 엔진, 가상 체결, 백테스트, 러너, 모의 봇
src/tools/      웹 API·MCP·자산 도우미·CLI가 함께 쓰는 도구 정의
public/         화면(빌드 없는 정적 파일, hkaiservice 디자인)
test/           테스트. test/golden은 고정된 기준 결과(모두 지어낸 데이터)
examples/       가져오기 시험용 가상 카드 CSV
```

스택: Node 24(TypeScript를 그대로 실행), Hono, 공식 MCP SDK + [hkaimcp](https://github.com/tkfka1/hkaimcp), zod, `node:sqlite` 또는 PostgreSQL, decimal.js, Biome, `node --test`.

## 라이선스

[MIT](LICENSE). 의존 패키지는 MIT·ISC·BSD 라이선스입니다.
Docker 이미지에 함께 설치하는 AI CLI는 각자의 약관을 따릅니다: Claude Code(Anthropic 상용 약관), Codex(Apache-2.0), Grok Build(xAI 약관).

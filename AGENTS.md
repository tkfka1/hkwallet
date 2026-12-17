# AGENTS.md

hkwallet은 [hkaimcp 표준 스택](https://github.com/tkfka1/hkaimcp/blob/main/docs/stack.md)을 따른다.

## 스택

- Node 24, TypeScript를 그대로 실행한다(빌드 없음). 지울 수 있는 문법만 쓴다: `enum`, `namespace`, 생성자 매개변수 속성 금지. 로컬 파일은 `.ts`까지 써서 가져온다.
- HTTP는 Hono, MCP는 `@modelcontextprotocol/sdk`(상태 없는 `McpServer` + `WebStandardStreamableHTTPServerTransport`).
- OAuth, 웹훅, 서명, SSRF 방어는 `hkaimcp`. 다시 만들지 않는다. hkaimcp는 npm에 없어서 `package.json`의 GitHub Release 주소로 설치한다.
- 저장은 `node:sqlite`(기본) 또는 PostgreSQL(`DATABASE_URL`). SQL은 `src/db.ts`의 `Db`로만 쓰고 모든 DB 호출은 비동기다. 검사는 `zod`, 돈 계산은 `decimal.js`. 화면은 hkaiservice + `public/`의 빌드 없는 HTML/JS(`--hk-*` 토큰만).
- 린트·포맷은 Biome, 테스트는 `node --test`.

## 규칙

- 도구는 `src/tools/`에 한 번 정의하면 웹 API, MCP, 자산 도우미, CLI가 함께 쓴다. 조회는 `read`, 바꾸는 것은 `write`, 지우는 것은 `destructive`.
- 알림은 `notifier.emit(kind, title, text, data, dedupe)`. 웹훅 본문에는 id와 종류만 싣고 내용은 `get_notification`으로 읽게 한다.
- 사용자 웹훅 주소를 직접 `fetch`하지 않는다(hkaimcp 방어를 거친다).
- 모든 요청은 활동 기록에 남기되 비밀값은 남기지 않는다. 상태를 바꾸는 웹 요청은 같은 Origin만 받는다.
- 실제 주문 API는 부르지 않는다. 모의투자와 자동매매는 가상 체결이다.
- 실제 거래·잔고, API 키, AI 로그인 정보, 운영 주소를 코드·테스트·문서에 넣지 않는다. 시험 데이터는 지어낸 값만 쓴다.
- 끝내기 전에 `npm run check`가 통과해야 한다. MCP·OAuth를 바꿨으면 서버를 띄워 `npx hkaimcp check <주소>/mcp --register --strict`도 통과시킨다(CI가 같은 검사를 한다). 새 동작에는 `test/`에 시험을 더한다.

# 자체 설치 가이드

hkwallet은 한 사람이 자기 서버에서 쓰는 앱입니다. 여러 사람이 함께 쓰는 서비스로 만들어지지 않았습니다.

## 1. 준비

- Node.js 24 이상 (`node --version`), 또는 Docker
- 데이터 폴더를 둘 디스크(장부는 수십 MB 안쪽)
- 밖에서 열려면 HTTPS 리버스 프록시(Caddy, nginx, Cloudflare Tunnel 등)

## 2. Node로 실행

```sh
git clone https://github.com/tkfka1/hkwallet.git && cd hkwallet
npm ci
cp .env.example .env
```

`.env`에서 최소한 다음을 정합니다.

- `HKWALLET_WEB_ORIGIN`: 브라우저에서 여는 주소. 프록시 뒤라면 `https://wallet.example.com`처럼 바깥 주소
- `HKWALLET_ENCRYPTION_KEY`: `openssl rand -base64 32`로 만든 값. 증권사·거래소·AI 키를 이 키로 암호화합니다

```sh
npm start
```

`http://127.0.0.1:8787`을 열고 비밀번호를 정합니다. 둘러보기만 하려면 서버를 켜기 전에 `npm run demo`로 가상 데이터를 넣으세요.
데모 데이터는 장부가 비어 있을 때만 들어가고, 실제 장부에는 섞이지 않습니다.

## 3. Docker로 실행

```sh
docker build -t hkwallet .
mkdir -p data && sudo chown 1000:1000 data
docker run -d --name hkwallet --restart unless-stopped \
  --env-file .env -e HKWALLET_DATA_DIR=/data \
  -v "$PWD/data:/data" -p 127.0.0.1:8787:8787 hkwallet
```

이미지에는 오른쪽 채팅용 AI CLI(Claude Code, Codex, Grok Build)가 들어 있습니다. 쓰지 않아도 됩니다.
컨테이너는 UID 1000으로 돌고, `/data`만 씁니다(`--read-only --tmpfs /tmp`로 돌려도 됩니다).

## 4. 밖에서 열기

- 앱 앞에 HTTPS 프록시를 두고 `HKWALLET_WEB_ORIGIN`을 그 주소로 맞춥니다. 로그인 쿠키는 https 주소일 때 `Secure`가 붙습니다.
- 프록시가 `X-Forwarded-For`나 `CF-Connecting-IP`를 넣는다면 `HKWALLET_TRUST_PROXY=true`로 둡니다. 프록시 없이 직접 열 때는 켜지 마세요(주소를 꾸며 로그인 횟수 제한을 피할 수 있습니다).
- 한 번 더 막고 싶으면 Cloudflare Access를 앞에 두고 `HKWALLET_ACCESS_*`를 채웁니다. 앱이 Access JWT를 직접 검사합니다.
- AI 앱이 MCP로 붙는 주소는 `<HKWALLET_MCP_ORIGIN>/mcp`입니다. MCP는 OAuth로 따로 승인하므로 Access 바깥에 두려면 MCP용 호스트를 나눠 `HKWALLET_MCP_ORIGIN`에 넣습니다.

## 5. 연결하기 (모두 선택)

화면의 **관리 → 연결**에서 합니다.

- **증권사·거래소**: 각 회사의 Open API에서 **조회 권한만** 켠 키를 넣습니다. 주문 권한은 켜지 마세요. 허용 IP에는 서버의 공인 IP를 넣고, 같은 값을 `HKWALLET_EGRESS_IP`로 알려 주면 화면 안내에 그 IP가 나옵니다.
- **구독 AI(오른쪽 채팅)**: Claude, ChatGPT, Grok 중 쓰는 구독으로 「로그인」합니다. 로그인 정보는 `data/ai/<cli>/`에 각 CLI가 저장합니다. 사용량은 그 구독에서 나갑니다.
- **AI 앱(MCP)**: 앱의 커넥터에 MCP 주소를 넣으면 승인 화면이 뜹니다. OAuth를 못 하는 앱(Codex CLI, Claude Code 등)은 「연결 키」를 만들어 `Authorization: Bearer`로 넣습니다.
- **알림**: 설정 → 알림에서 디스코드·Paseo Hub·Bearer 웹훅을 넣거나, 연결한 Grok Bot에게 알림을 설정해 달라고 합니다.

## 6. CSV 가져오기

**소비 → 가져오기**에서 은행·카드 CSV를 올리고 열을 고릅니다. `examples/card-sample.csv`로 시험할 수 있습니다
(날짜 `이용일`, 거래처 `가맹점`, 금액 `이용금액`, 사용액이 양수이므로 「부호 뒤집기」). 같은 파일을 두 번 넣어도 중복되지 않습니다.

## 7. 백업과 업데이트

- 백업: 서버를 멈추고 데이터 폴더 전체와 `HKWALLET_ENCRYPTION_KEY`를 함께 보관합니다. 키가 없으면 저장한 API 키를 풀 수 없습니다(다시 넣으면 됩니다).
  돌고 있는 채로 받으려면 `sqlite3 data/ledger.db ".backup ledger.bak"`처럼 SQLite 백업을 씁니다.
- 업데이트: `git pull && npm ci` 뒤 다시 시작합니다. 표는 시작할 때 저절로 고쳐집니다. 올리기 전에 백업하세요.
- 비밀번호를 잊었으면 서버에서 `node src/cli.ts reset-password`를 실행합니다.

## 8. 지켜야 할 것

- 데이터 폴더와 `.env`를 저장소, 이슈, 채팅에 올리지 마세요. 실제 거래·잔고, 키, AI 로그인 정보가 들어 있습니다.
- 실제 주문 API는 부르지 않습니다. 모의투자와 자동매매는 가상 체결입니다.
- 모든 요청(조회 포함)은 활동 기록에 남고, 비밀값은 가려서 적습니다.

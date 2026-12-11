import type { PendingView } from 'hkaimcp';
import { MUSE_REQUEST, notifyMode } from './apps.ts';

/** 서버가 그리는 화면: OAuth 승인과 안내. hkaiservice 모양을 따른다. */

const escapeHtml = (value: string) =>
  value.replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c] as string);

const BASE_CSP =
  "default-src 'none'; style-src 'self' https://cdn.jsdelivr.net 'unsafe-inline'; font-src https://cdn.jsdelivr.net; script-src 'self' https://cdn.jsdelivr.net; connect-src 'self'; img-src 'self' data:; frame-ancestors 'none'; base-uri 'none'";
/**
 * 승인 화면에는 form-action을 두지 않는다. 브라우저는 form-action을 폼을 보낸 뒤의 리다이렉트에도 적용하는데,
 * 승인하면 앱 자신의 콜백(cursor.com, chatgpt.com, 로컬 포트…)으로 가야 하기 때문이다. (2026-12-08 Cursor 연결에서 겪었다)
 */
export const CONSENT_CSP = BASE_CSP;
export const MESSAGE_CSP = BASE_CSP;

/** 앱 화면(index.html)의 CSP. Python web.py의 APP_CSP와 같다. */
export const APP_CSP =
  "default-src 'none'; script-src 'self' https://cdn.jsdelivr.net; style-src 'self' https://cdn.jsdelivr.net; style-src-attr 'unsafe-inline'; font-src https://cdn.jsdelivr.net; img-src 'self' data:; connect-src 'self'; manifest-src 'self'; form-action 'self'; frame-ancestors 'none'; base-uri 'none'";

const HK_CSS = 'https://cdn.jsdelivr.net/gh/tkfka1/hkaiservice@v0.5.3/dist/hkaiservice.css';
const HK_CSS_SRI = 'sha384-k9kprV01kVddzfIcyGh2X+xfmqon5E5OJrTvGSGJ+00BK738DjxANTcY4cdJhZgp';

function page(title: string, body: string): string {
  return `<!doctype html>
<html lang="ko" data-accent="sage">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1, viewport-fit=cover">
  <title>${escapeHtml(title)}</title>
  <link rel="stylesheet" href="https://cdn.jsdelivr.net/gh/orioncactus/pretendard@v1.3.9/dist/web/variable/pretendardvariable-dynamic-subset.min.css" integrity="sha384-GIdEBaqGN9mNkDkMkzMHW8EKUqtpPIe/sLj1X7DIrnc9uPtLROJgmuDlh+3rBw0j" crossorigin="anonymous">
  <link rel="stylesheet" href="${HK_CSS}" integrity="${HK_CSS_SRI}" crossorigin="anonymous">
  <style>body{min-height:100dvh;display:grid;place-items:center;padding:24px;background:var(--hk-color-bg-subtle,#f2f4f6)} .box{width:min(440px,100%)}</style>
</head>
<body>
<main class="box hk-panel hk-stack">
${body}
</main>
</body>
</html>`;
}

const platformNames = { grok: 'Grok Bot', muse: 'Meta Muse' } as const;

export function consentPage(serviceName: string, request: PendingView): string {
  const who = request.platform ? platformNames[request.platform] : (request.clientName ?? request.redirectLabel);
  const scopes = request.scopes
    .map(
      (
        scope,
      ) => `<label class="hk-check hk-check--row"><input type="radio" name="access" value="${escapeHtml(scope.name)}" ${scope.name === 'read' ? '' : 'checked'}>
  <span><strong>${scope.name === 'write' ? '조회와 장부 수정' : '조회만'}</strong><span class="hk-row-desc">${escapeHtml(scope.description)}</span></span></label>`,
    )
    .join('\n');
  return page(
    `연결 승인 · ${serviceName}`,
    `<div class="hk-panel__header"><h1 class="hk-panel__title">${escapeHtml(who ?? '')} 연결</h1></div>
<p class="hk-panel__desc"><strong>${escapeHtml(request.redirectLabel)}</strong>에서 ${escapeHtml(serviceName)} 장부에 접근하려고 합니다. 허용할 권한을 고르세요.</p>
${request.clientIdHost ? `<p class="hk-panel__desc">앱 정보를 올린 곳: <strong>${escapeHtml(request.clientIdHost)}</strong></p>` : ''}
${request.clientName && request.clientName !== who ? `<p class="hk-text-muted hk-text-caption">앱이 밝힌 이름: ${escapeHtml(request.clientName)}${request.clientIdHost ? '' : ' (확인되지 않은 정보)'}</p>` : ''}
<form method="post" action="/oauth/consent" class="hk-stack">
  <input type="hidden" name="request" value="${escapeHtml(request.id)}">
  <fieldset class="hk-fieldset hk-stack"><legend class="hk-label">허용할 권한</legend>
${scopes}
  </fieldset>
  <label class="hk-check hk-check--row"><input type="checkbox" name="notify" value="on" checked>
    <span><strong>알림 받기</strong><span class="hk-row-desc">큰 지출, 예산, 구독 결제, 도구 변경 같은 알림입니다. ${
      notifyMode(request) === 'muse'
        ? `Meta Muse는 알림을 받지 못하고 정해 둔 때마다 확인합니다. 허용한 뒤 Muse에게 이렇게 말하세요: 「${escapeHtml(MUSE_REQUEST)}」`
        : `연결한 ${request.platform === 'grok' ? 'Grok Bot' : '앱'}이 웹훅 설정 안내를 받고 직접 설정합니다.`
    }</span></span></label>
  <div class="hk-actions">
    <button class="hk-btn" type="submit" name="decision" value="deny">거절</button>
    <button class="hk-btn hk-btn--primary" type="submit" name="decision" value="approve">허용</button>
  </div>
</form>
<p class="hk-text-muted hk-text-caption">연결은 30일 동안 쓰지 않으면 끊깁니다. 설정 → 연결에서 언제든 끊을 수 있습니다. 주문과 송금은 할 수 없습니다.</p>`,
  );
}

export function messagePage(serviceName: string, title: string, text: string): string {
  return page(
    serviceName,
    `<div class="hk-panel__header"><h1 class="hk-panel__title">${escapeHtml(title)}</h1></div>
<p class="hk-panel__desc">${escapeHtml(text)}</p>`,
  );
}

/** 처음 실행: 비밀번호 정하기. 로그인: 비밀번호 넣기. */
export function ownerPage(mode: 'setup' | 'login', next: string, error?: string): string {
  const setup = mode === 'setup';
  return page(
    setup ? 'hkwallet 시작하기' : 'hkwallet 로그인',
    `<div class="hk-panel__header"><h1 class="hk-panel__title">${setup ? 'hkwallet 시작하기' : 'hkwallet 로그인'}</h1></div>
<p class="hk-panel__desc">${setup ? '처음 한 번, 이 장부를 지킬 비밀번호를 정합니다. 8자 이상으로 정하고 잊지 않게 보관해 주세요. 비밀번호는 암호화한 값만 저장합니다.' : '비밀번호를 넣어 주세요. 한 번 로그인하면 이 기기에서 30일 동안 유지됩니다.'}</p>
${error ? `<p class="hk-text-ui" role="alert" style="color: var(--hk-color-danger, #d22)">${escapeHtml(error)}</p>` : ''}
<form method="post" action="${setup ? '/setup' : '/login'}" class="hk-stack">
  <input type="hidden" name="next" value="${escapeHtml(next)}">
  <div class="hk-field"><label class="hk-label" for="pw">${setup ? '새 비밀번호' : '비밀번호'}</label>
  <input class="hk-input" id="pw" name="password" type="password" autocomplete="${setup ? 'new-password' : 'current-password'}" required ${setup ? 'minlength="8"' : ''} autofocus></div>
  ${setup ? '<div class="hk-field"><label class="hk-label" for="pw2">한 번 더</label><input class="hk-input" id="pw2" name="confirm" type="password" autocomplete="new-password" required minlength="8"></div>' : ''}
  <div class="hk-actions"><button class="hk-btn hk-btn--primary" type="submit">${setup ? '시작하기' : '로그인'}</button></div>
</form>`,
  );
}

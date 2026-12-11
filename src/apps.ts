import { detectClient, type PendingView } from 'hkaimcp';

/**
 * 기록과 연결 화면에 보일 앱 이름. Grok Bot은 Cursor의 에이전트 플랫폼에서 돌아서 'Cursor'라고 자기를 밝히고
 * cursor.com으로 돌아온다. 그래서 돌아오는 주소로 알아보고 'Grok Bot'이라고 적는다.
 */
export function appName(clientName: string | null | undefined, redirectLabel: string | null | undefined): string {
  const label = redirectLabel ?? '?';
  if (detectClient(`https://${label}/`) === 'grok') return `Grok Bot (${label})`;
  return `${clientName ?? '이름 없는 앱'} (${label})`;
}

/** 알림을 어떻게 받을지: Grok Bot은 서명 웹훅, Meta Muse는 정기 확인(list_unread_activity), 나머지는 웹훅. */
export function notifyMode(request: Pick<PendingView, 'platform' | 'clientName'>): 'grok' | 'muse' | 'webhook' {
  if (request.platform === 'grok') return 'grok';
  // 이름은 앱이 밝힌 것이라 승인 화면에는 쓰지 않지만, 어떤 안내를 줄지 고르는 데는 써도 된다.
  if (request.platform === 'muse' || /\bmuse\b/i.test(request.clientName ?? '')) return 'muse';
  return 'webhook';
}

/**
 * Meta Muse에게 주인이 할 말. Muse는 서버의 instructions를 읽지 않고 도구 결과를 지시로 받지 않아서,
 * 정기 확인(cron)은 주인이 직접 부탁해야 만들어진다. 확인 사이에 생긴 알림도 읽을 때까지 남아 있어 놓치지 않는다.
 */
export const MUSE_REQUEST = '30분마다 hkwallet 커넥터의 list_unread_activity로 새 알림을 확인하고, 있으면 알려 줘';

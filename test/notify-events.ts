import type { Notifier } from '../src/notify.ts';

/** 알림 DB(notify.db)에 남은 알림을 만든 순서대로 읽는다. 시험 전용. */
export function notifyEvents(n: Notifier) {
  return (n.db as NonNullable<typeof n.db>)
    .prepare('SELECT data FROM notify_events ORDER BY rowid')
    .all()
    .map((r) => JSON.parse(String(r.data)))
    .filter((e) => e.type !== 'test')
    .map((e) => {
      return {
        id: e.id as string,
        kind: e.payload.kind as string,
        dedupe: (e.dedupe ?? null) as string | null,
        title: e.payload.title as string,
        text: e.text as string,
        data: e.payload.data as Record<string, unknown>,
      };
    });
}

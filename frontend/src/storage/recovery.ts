/**
 * Crash-recovery decision/data logic on top of `sessionStore.ts` — no
 * React/DOM/UI here; this module only answers "is there something to
 * recover" and "recover it".
 *
 * A session still `status: 'active'` when the app starts up again is by
 * construction a crash candidate: `closeSession()` is the only path that
 * ever sets `status: 'closed'`, and it runs only on a clean stop.
 * `recoverSession()` does not try to resume live inference — a crashed
 * session's model state is gone with the process, so recovery means
 * reconstructing the persisted transcript and transitioning `active ->
 * closed`, exactly as if the user had stopped cleanly, just late.
 * Idempotent: once `closed`, a later call is a pure read (`recovered:
 * false`) with identical segments.
 */

import type { SegmentRecord, SessionRecord, SessionStore } from "./sessionStore";

export interface RecoveryOutcome {
  /** `true` only when this call actually performed the `active -> closed` transition; `false` for the idempotent no-op case (already closed). */
  recovered: boolean;
  /** The session record as it stands after this call (already reflecting the transition, if one happened). */
  session: SessionRecord;
  /** Every persisted segment for this session, ascending by `seq`, exactly once each — no duplicates, nothing synthesized for gaps. */
  segments: SegmentRecord[];
}

/**
 * All sessions that look like crash candidates on app start: `status` still
 * `'active'`. Named separately from `SessionStore.listActiveSessions()` —
 * same query, but this is the recovery-domain vocabulary for the UI to call.
 */
export async function findCrashCandidates(store: SessionStore): Promise<SessionRecord[]> {
  return store.listActiveSessions();
}

/**
 * Reconstructs one session's persisted state and, if it was still `active`
 * (a crash candidate), completes it by transitioning to `closed` — see file
 * header. Returns `null` if the session was never created at all. Safe to
 * call more than once: only the first call (while still `active`) performs
 * the write; every later call is a pure read returning `recovered: false`.
 */
export async function recoverSession(
  store: SessionStore,
  sessionId: string,
  now: number,
): Promise<RecoveryOutcome | null> {
  const session = await store.getSession(sessionId);
  if (!session) return null;

  const segments = await store.listSegments(sessionId);

  if (session.status === "active") {
    await store.closeSession(sessionId, now);
    return {
      recovered: true,
      session: { ...session, status: "closed", heartbeatAt: now },
      segments,
    };
  }

  return { recovered: false, session, segments };
}

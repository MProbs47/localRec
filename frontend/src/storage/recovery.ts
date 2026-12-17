/** Only a clean stop sets `closed`, so an `active` session at startup is a crash candidate. Recovery cannot resume inference; it closes the session. Idempotent. */

import type { SegmentRecord, SessionRecord, SessionStore } from "./sessionStore";

export interface RecoveryOutcome {
  recovered: boolean;
  session: SessionRecord;
  /** Ascending by `seq`, exactly once each. */
  segments: SegmentRecord[];
}

export async function findCrashCandidates(store: SessionStore): Promise<SessionRecord[]> {
  return store.listActiveSessions();
}

/** Returns `null` for a session that was never created. */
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

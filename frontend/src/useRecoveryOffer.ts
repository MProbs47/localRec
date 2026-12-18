import { type RefObject, useCallback, useEffect, useRef, useState } from "react";
import { type Problem, problemOf } from "./diagnostics/problem";
import type { SessionController } from "./session/sessionController";
import { recoverSession } from "./storage/recovery";
import type { SessionRecord, SessionStore } from "./storage/sessionStore";

/**
 * The crash-recovery offer: scan on mount, offer, resolve. `recoveryConsumedRef`
 * is the one-shot guard, set by the caller at dispatch regardless of outcome and
 * checked by the scan before it lands an offer.
 */
export function useRecoveryOffer(
  store: SessionStore | null,
  controller: SessionController,
  reportProblem: (p: Problem) => void,
  recoveryConsumedRef: RefObject<boolean>,
) {
  const [recoveryCandidate, setRecoveryCandidate] = useState<SessionRecord | null>(null);
  const inFlightRef = useRef(false);

  useEffect(() => {
    if (!store) return;
    let cancelled = false;

    void store
      .listActiveSessions()
      .then((candidates) => {
        if (cancelled || candidates.length === 0) return;
        if (recoveryConsumedRef.current) return;
        // Arrival guard: the async lookup can resolve after a recording has
        // already begun. The latch and this guard defend different facts:
        // the latch says "this user has already started something", the
        // guard says "a session is running right now".
        if (controller.getSnapshot().phase !== "idle") return;
        setRecoveryCandidate(candidates[0]);
      })
      .catch((error: unknown) => {
        reportProblem(
          problemOf("RECOVERY_SCAN_FAILED", {
            context: { error: error instanceof Error ? error.message : String(error) },
          }),
        );
      });

    return () => {
      cancelled = true;
    };
    // All four identities are stable, so this still runs once per mount.
  }, [store, reportProblem, controller, recoveryConsumedRef]);

  const resolveRecovery = useCallback(
    async (action: "recover" | "discard") => {
      const candidate = recoveryCandidate;
      if (!store || !candidate || inFlightRef.current) return;
      inFlightRef.current = true;
      try {
        if (action === "recover") {
          const outcome = await recoverSession(store, candidate.id, Date.now());
          if (outcome) {
            controller.adoptRecoveredTranscript(
              outcome.segments.map((s) => ({ text: s.text, startMs: s.startMs, endMs: s.endMs })),
            );
          }
        } else {
          await store.closeSession(candidate.id, Date.now());
        }
        setRecoveryCandidate(null);
      } catch (error: unknown) {
        reportProblem(
          problemOf("RECOVERY_FAILED", {
            context: { error: error instanceof Error ? error.message : String(error) },
          }),
        );
      } finally {
        inFlightRef.current = false;
      }
    },
    [recoveryCandidate, store, controller, reportProblem],
  );

  return { recoveryCandidate, resolveRecovery };
}

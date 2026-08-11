/**
 * One persistent, dismissible status line for problems that happen DURING a
 * run, rendered alongside whatever screen is active rather than replacing it
 * (plan 011, KTD15 / R19).
 *
 * **Why this exists now and did not before.** Every message in this app is a
 * full-screen takeover, and `FirstRunScreens.tsx` records "no toast system" as
 * a deliberate choice. That was right while every failure ended the run. Ranged
 * processing changes the shape: a 4 h recording is ~24 ranges and a run takes
 * about three hours, so a single range failing, or a disk write being refused,
 * is something the user must see **while the run continues**. A run that keeps
 * going while no longer saving is the failure this exists to make impossible
 * (R22).
 *
 * **An addition, not a replacement.** Fatal failures keep the full-screen path
 * they already own. This line is only for the non-blocking kind, which
 * previously had no channel at all and was silently swallowed.
 *
 * **Deliberately one line, one state, dismissible.** The temptation here is a
 * status system bigger than the problem. The test is R19's: can a range failure
 * be shown without ending the run? Everything past that is a separate plan — so
 * there is no queue, no severity ladder, no auto-dismiss timer. A second
 * problem replaces the first and un-dismisses the line, because the newest
 * problem is the one worth reading.
 */
import { t } from '../i18n';

/**
 * A run-scoped problem: something went wrong, the run continues, the user must
 * know. Dismissing clears it; the next report sets a fresh one, so a dismissal
 * hides ONE message rather than the channel.
 */
export interface RunProblem {
  /** Already-localised text. Short enough for one line on the device display. */
  readonly message: string;
  /**
   * "This one does not get overwritten." Set only for a failure that changes
   * what the run is still doing — today exactly one thing: the recording is no
   * longer being saved (R22).
   *
   * The plain newest-wins rule is right for problems of equal weight, and wrong
   * across this one boundary. A stray promise rejection landing on the app's
   * `unhandledrejection` backstop is enough to replace "nothing is being saved
   * any more" with something inconsequential, and the sentence the user needed
   * is then gone with no trace. A sticky problem still replaces a sticky one —
   * a second write failure is newer news about the same thing — and dismissing
   * still clears it, because that is the user's own decision.
   */
  readonly sticky?: boolean;
}

export function RunStatus({ problem, onDismiss }: { problem: RunProblem | null; onDismiss: () => void }) {
  if (!problem) return null;
  return (
    <div className="run-status" role="status" aria-live="polite">
      <span className="run-status__message">{problem.message}</span>
      <button
        type="button"
        className="run-status__dismiss"
        onClick={onDismiss}
        aria-label={t('runStatus.dismissLabel')}
      >
        ×
      </button>
    </div>
  );
}

/**
 * Lives in `worker/model` because both worker entries and the engine may import this block, while
 * none of them may import `diagnostics` from a worker (see `docs/architecture.toml`). The closed
 * code list is enforced on receipt by the journal.
 *
 * The one message both workers post to the main thread for the Diagnostics
 * Journal: a code and a structured-clone-safe string detail. No timestamp —
 * the main thread stamps on receipt (each worker has its own time origin).
 */
export type DiagnosticMessage = { type: "diagnostic"; code: string; detail: string };

export function diagnosticMessage(code: string, reason: unknown): DiagnosticMessage {
  return {
    type: "diagnostic",
    code,
    detail: reason instanceof Error ? reason.message : String(reason),
  };
}

/** A raw worker message that is a diagnostic with a string detail; anything else is not one. */
export function isDiagnosticMessage(data: unknown): data is DiagnosticMessage {
  const candidate = data as Partial<DiagnosticMessage> | null | undefined;
  return candidate?.type === "diagnostic" && typeof candidate.detail === "string";
}

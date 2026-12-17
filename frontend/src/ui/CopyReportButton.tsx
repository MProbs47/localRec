import { useState } from "react";

/**
 * The copy-a-report affordance shared by `ErrorScreen` and `RunStatus`: puts
 * `report` on the clipboard, with a fallback `<pre>` for hand-selection when
 * the Clipboard API is absent or the write fails. `navigator.clipboard` is
 * guarded and `writeText()` never throws.
 *
 * English button labels, deliberately not translated: this is support text
 * a user pastes into an issue, and one wording across every locale is what
 * makes those pastes comparable.
 */
export function CopyReportButton({ report }: { report: string }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");

  const handleCopy = () => {
    const clipboard = typeof navigator === "object" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") {
      setCopyStatus("failed"); // no Clipboard API — the <pre> below takes over
      return;
    }
    clipboard.writeText(report).then(
      () => setCopyStatus("copied"),
      () => setCopyStatus("failed"), // permission denied, insecure context, ... — never throws
    );
  };

  return (
    <>
      <button type="button" className="copy-report__button" onClick={handleCopy}>
        {copyStatus === "copied"
          ? "Copied"
          : copyStatus === "failed"
            ? "Copy failed — select below"
            : "Copy error details"}
      </button>
      {copyStatus === "failed" && <pre className="copy-report__pre">{report}</pre>}
    </>
  );
}

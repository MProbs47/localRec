import { useState } from "react";

/**
 * A function `report` is read at click time, not render time; the `<pre>`
 * shows exactly the text that was attempted. `navigator.clipboard` is guarded
 * and `writeText()` rejections are handled, so a copy never throws. Labels stay English on purpose:
 * one wording across locales keeps pasted support text comparable.
 */
export function CopyReportButton({ report }: { report: string | (() => string) }) {
  const [copyStatus, setCopyStatus] = useState<"idle" | "copied" | "failed">("idle");
  const [attempted, setAttempted] = useState("");

  const handleCopy = () => {
    const text = typeof report === "function" ? report() : report;
    setAttempted(text);
    const clipboard = typeof navigator === "object" ? navigator.clipboard : undefined;
    if (!clipboard || typeof clipboard.writeText !== "function") {
      setCopyStatus("failed"); // no Clipboard API — the <pre> below takes over
      return;
    }
    clipboard.writeText(text).then(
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
      {copyStatus === "failed" && <pre className="copy-report__pre">{attempted}</pre>}
    </>
  );
}

/**
 * Catches a render throw that would otherwise empty the root into a blank
 * page, and renders a message with the same copy-details affordance the
 * error screen has, so a crash still leaves via the clipboard on machines
 * where DevTools is policy-blocked.
 *
 * A class component on purpose: `componentDidCatch`/`getDerivedStateFromError`
 * have no hook equivalent, which is why this is the one class in the tree.
 */
import { Component, type ErrorInfo, type ReactNode } from "react";
import { buildStamp } from "../diagnostics/build";
import { formatProblemReport } from "../diagnostics/report";
import { t } from "../i18n";
import { problemOf } from "../session/problem";

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Test seam — called with every caught error. */
  onError?: (error: unknown, info: { componentStack?: string | null }) => void;
}

interface ErrorBoundaryState {
  /** The details a reader can copy: the message plus where in the tree it came from. */
  details: string | null;
  copied: boolean;
  /** Only in the copied report: on screen it would bury the message. */
  componentStack: string | null;
}

/** `Boom.tsx?v=1:19:17`, `/a/b/Boom.tsx:19:17` and `https://h/a.js:1:2` all become `Boom.tsx:19:17`; anything else stays as it was. */
function fileAndPosition(location: string): string {
  const match = /([^/\\?#:]+)(?:[?#][^:]*)?(:\d+:\d+)$/.exec(location);
  return match ? `${match[1]}${match[2]}` : location;
}

const PATH_LEFT = /[/\\]/;

/**
 * The report is pasted into public issues, so a frame keeps at most its name
 * and `file:line:column` (V8 `at Name (loc)` / `at loc`, Firefox and Safari
 * `Name@loc`). Fail closed: a frame that still shows a directory or URL
 * after shortening loses its location, or the whole line when it has no name.
 */
function withoutPaths(componentStack: string): string {
  return componentStack
    .split("\n")
    .map((line) => {
      const parenthesised = /^(\s*at )(.*?) ?\((.*)\)$/.exec(line);
      const bare = /^(\s*at )(.*)$/.exec(line);
      const mozilla = /^([^@]*)@(.*)$/.exec(line);
      let safe = "";
      let kept = "";
      if (parenthesised) {
        kept = `${parenthesised[1]}${parenthesised[2]}`;
        safe = `${kept} (${fileAndPosition(parenthesised[3])})`;
      } else if (bare) {
        kept = bare[1].trimEnd();
        safe = `${bare[1]}${fileAndPosition(bare[2])}`;
      } else if (mozilla) {
        kept = mozilla[1];
        safe = `${mozilla[1]}@${fileAndPosition(mozilla[2])}`;
      } else {
        safe = line;
        kept = "";
      }
      return PATH_LEFT.test(safe) ? kept : safe;
    })
    .join("\n");
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { details: null, copied: false, componentStack: null };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return {
      details: error instanceof Error ? `${error.name}: ${error.message}` : String(error),
      copied: false,
    };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (info.componentStack) this.setState({ componentStack: info.componentStack });
    this.props.onError?.(error, info);
  }

  /** Copies the generalized `APP_CRASHED` report (`formatProblemReport`), the same shape every other error surface produces, including the build stamp. */
  #copy = (): void => {
    const details = this.state.details;
    if (!details) return;
    const { componentStack } = this.state;
    const detail = componentStack
      ? `${details}\ncomponent stack:${withoutPaths(componentStack)}`
      : details;
    const problem = problemOf("APP_CRASHED", { detail });
    const report = formatProblemReport(problem, {
      build: buildStamp,
      userAgent: typeof navigator === "object" ? navigator.userAgent : "unknown",
    });
    void navigator.clipboard
      ?.writeText(report)
      .then(() => this.setState({ copied: true }))
      .catch(() => {
        /* a clipboard the browser refuses is not worth a second error screen */
      });
  };

  render(): ReactNode {
    if (this.state.details === null) return this.props.children;
    return (
      <div className="first-run first-run--error" role="alert">
        <p className="first-run__message">{t("errorBoundary.headline")}</p>
        <p className="first-run__error-detail">{this.state.details}</p>
        {/* Every error carries its visible identity — code + build stamp,
            never translated (codes are English-only support text). */}
        <p className="first-run__error-code">APP_CRASHED · {buildStamp}</p>
        {/* English, like the error screen's identical button: this is support
            text a user pastes into an issue, and one wording across all
            locales is what makes those pastes comparable. */}
        <button type="button" className="first-run__copy" onClick={this.#copy}>
          {this.state.copied ? "Copied" : "Copy error details"}
        </button>
      </div>
    );
  }
}

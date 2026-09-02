/**
 * Catches a render throw that would otherwise empty the root into a blank
 * page, and renders a message with the same copy-details affordance the
 * error screen has, so a crash still leaves via the clipboard on machines
 * where DevTools is policy-blocked.
 *
 * A class component on purpose: `componentDidCatch`/`getDerivedStateFromError`
 * have no hook equivalent, which is why this is the one class in the tree.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t } from '../i18n';
import { problemOf } from '../session/problem';
import { formatProblemReport } from '../diagnostics/report';
import { buildStamp } from '../diagnostics/build';

interface ErrorBoundaryProps {
  children: ReactNode;
  /** Test seam — production writes to the console. */
  onError?: (error: unknown, info: { componentStack?: string | null }) => void;
}

interface ErrorBoundaryState {
  /** The details a reader can copy: the message plus where in the tree it came from. */
  details: string | null;
  copied: boolean;
}

export class ErrorBoundary extends Component<ErrorBoundaryProps, ErrorBoundaryState> {
  state: ErrorBoundaryState = { details: null, copied: false };

  static getDerivedStateFromError(error: unknown): Partial<ErrorBoundaryState> {
    return { details: error instanceof Error ? `${error.name}: ${error.message}` : String(error), copied: false };
  }

  componentDidCatch(error: unknown, info: ErrorInfo): void {
    if (this.props.onError) {
      this.props.onError(error, info);
      return;
    }
    // eslint-disable-next-line no-console
    console.error('[render] uncaught error:', error, info.componentStack);
  }

  /** Copies the generalized `APP_CRASHED` report (`formatProblemReport`), the same shape every other error surface produces, including the build stamp. */
  #copy = (): void => {
    const details = this.state.details;
    if (!details) return;
    const problem = problemOf('APP_CRASHED', { detail: details });
    const report = formatProblemReport(problem, {
      build: buildStamp,
      userAgent: typeof navigator === 'object' ? navigator.userAgent : 'unknown',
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
        <p className="first-run__message">{t('errorBoundary.headline')}</p>
        <p className="first-run__error-detail">{this.state.details}</p>
        {/* Every error carries its visible identity — code + build stamp,
            never translated (codes are English-only support text). */}
        <p className="first-run__error-code">
          APP_CRASHED · {buildStamp}
        </p>
        {/* English, like the error screen's identical button: this is support
            text a user pastes into an issue, and one wording across all
            locales is what makes those pastes comparable. */}
        <button type="button" className="first-run__copy" onClick={this.#copy}>
          {this.state.copied ? 'Copied' : 'Copy error details'}
        </button>
      </div>
    );
  }
}

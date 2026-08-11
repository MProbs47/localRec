/**
 * The app had no error boundary anywhere, so a throw during render emptied the
 * root into a blank white page — the worst possible outcome three hours into a
 * run, because it looks identical to a crashed browser and offers nothing to
 * report (plan 011, U11).
 *
 * Renders a message with the same copy-details affordance the error screen
 * already has, so a render failure leaves the machine through the clipboard
 * (the support case that motivated that button involved an organisation whose
 * policy blocks DevTools).
 *
 * A class component on purpose: `componentDidCatch`/`getDerivedStateFromError`
 * have no hook equivalent, which is why this is the one class in the tree.
 */
import { Component, type ErrorInfo, type ReactNode } from 'react';
import { t } from '../i18n';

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

  #copy = (): void => {
    const details = this.state.details;
    if (!details) return;
    void navigator.clipboard
      ?.writeText(details)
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

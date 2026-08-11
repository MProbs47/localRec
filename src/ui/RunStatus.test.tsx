// @vitest-environment jsdom
/**
 * KTD15's whole test, stated as R19 states it: can a run-scoped problem be
 * shown WITHOUT ending the run? Everything asserted here is that one line's
 * contract — it appears, it is dismissible, and a dismissal hides one message
 * rather than the channel.
 */
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import '@testing-library/jest-dom/vitest';
import { RunStatus, type RunProblem } from './RunStatus';

afterEach(cleanup);

const problem = (message: string): RunProblem => ({ message });

describe('RunStatus', () => {
  it('renders nothing at all when there is no problem', () => {
    const { container } = render(<RunStatus problem={null} onDismiss={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it('shows the problem alongside whatever else is on screen, not instead of it', () => {
    render(
      <>
        <p>the transcript so far</p>
        <RunStatus problem={problem('Achtung: Audio wird gerade nicht mehr gespeichert.')} onDismiss={() => {}} />
      </>,
    );

    expect(screen.getByText('Achtung: Audio wird gerade nicht mehr gespeichert.')).toBeInTheDocument();
    // The run's own screen is untouched — this is an addition, not a takeover.
    expect(screen.getByText('the transcript so far')).toBeInTheDocument();
  });

  it('announces itself politely rather than interrupting', () => {
    render(<RunStatus problem={problem('Abschnitt 3 konnte nicht gelesen werden.')} onDismiss={() => {}} />);
    const status = screen.getByRole('status');
    expect(status).toHaveAttribute('aria-live', 'polite');
  });

  it('is dismissible', () => {
    const onDismiss = vi.fn();
    render(<RunStatus problem={problem('etwas ging schief')} onDismiss={onDismiss} />);

    fireEvent.click(screen.getByRole('button'));
    expect(onDismiss).toHaveBeenCalledTimes(1);
  });

  it('shows a second problem after the first was dismissed', () => {
    const { rerender } = render(<RunStatus problem={problem('erstes Problem')} onDismiss={() => {}} />);
    expect(screen.getByText('erstes Problem')).toBeInTheDocument();

    // Dismissal is the caller clearing the problem — the line goes away.
    rerender(<RunStatus problem={null} onDismiss={() => {}} />);
    expect(screen.queryByText('erstes Problem')).not.toBeInTheDocument();

    // And the next problem shows: dismissing hid ONE message, not the channel.
    rerender(<RunStatus problem={problem('zweites Problem')} onDismiss={() => {}} />);
    expect(screen.getByText('zweites Problem')).toBeInTheDocument();
  });
});

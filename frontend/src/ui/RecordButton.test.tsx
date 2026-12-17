// @vitest-environment jsdom
/**
 * U12 §5: symbol swap and a11y state per mode. Geometry lives in theme.css
 * (jsdom has no layout).
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { RecordButton } from "./RecordButton";

afterEach(() => {
  cleanup();
});

describe("RecordButton", () => {
  it("shows the resting symbol (black disc + red play triangle) and start label when not recording", () => {
    const { container, getByRole } = render(<RecordButton recording={false} onClick={() => {}} />);
    expect(container.querySelector(".record-button__play")).not.toBeNull();
    expect(container.querySelector(".record-button__square")).toBeNull();
    const button = getByRole("button");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("Aufnahme starten");
  });

  it("shows the red stop square and stop label when recording", () => {
    const { container, getByRole } = render(<RecordButton recording onClick={() => {}} />);
    expect(container.querySelector(".record-button__square")).not.toBeNull();
    expect(container.querySelector(".record-button__play")).toBeNull();
    const button = getByRole("button");
    expect(button.getAttribute("aria-pressed")).toBe("true");
    expect(button.getAttribute("aria-label")).toBe("Aufnahme stoppen");
  });

  // While an import is processed the device is busy, so the stop square shows,
  // but `processing` must never claim "pressed" or rename the button to "stop".
  it("shows the stop square while processing, without touching the a11y state", () => {
    const { container, getByRole } = render(
      <RecordButton recording={false} processing onClick={() => {}} />,
    );
    expect(container.querySelector(".record-button__square")).not.toBeNull();
    expect(container.querySelector(".record-button__play")).toBeNull();
    const button = getByRole("button");
    expect(button.getAttribute("aria-pressed")).toBe("false");
    expect(button.getAttribute("aria-label")).toBe("Aufnahme starten");
  });

  it("fires onClick when enabled and never when disabled", () => {
    const onClick = vi.fn();
    const { getByRole, rerender } = render(<RecordButton recording={false} onClick={onClick} />);
    fireEvent.click(getByRole("button"));
    expect(onClick).toHaveBeenCalledTimes(1);

    rerender(<RecordButton recording={false} disabled onClick={onClick} />);
    expect((getByRole("button") as HTMLButtonElement).disabled).toBe(true);
    fireEvent.click(getByRole("button"));
    expect(onClick).toHaveBeenCalledTimes(1); // still 1 — disabled swallows the click
  });
});

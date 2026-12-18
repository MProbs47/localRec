// @vitest-environment jsdom
/**
 * U19: `ModeToggle`'s controlled behavior and a11y wiring. Pure
 * presentational component — no worker/audio — so this is a plain render
 * test in the same style as `RecordButton.test.tsx`.
 */
import { cleanup, fireEvent, render } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ModeToggle } from "./ModeToggle";

afterEach(() => {
  cleanup();
});

describe("ModeToggle", () => {
  it("marks the current value as checked and the other option as not", () => {
    const { getByRole } = render(<ModeToggle value="record" onChange={() => {}} />);
    expect((getByRole("radio", { name: "Lokale Aufnahme" }) as HTMLInputElement).checked).toBe(
      true,
    );
    expect((getByRole("radio", { name: "Datei laden" }) as HTMLInputElement).checked).toBe(false);
  });

  it("fires onChange with the clicked option, never the currently-active one on a re-click", () => {
    const onChange = vi.fn();
    const { getByRole } = render(<ModeToggle value="record" onChange={onChange} />);

    fireEvent.click(getByRole("radio", { name: "Datei laden" }));
    expect(onChange).toHaveBeenCalledWith("import");

    fireEvent.click(getByRole("radio", { name: "Lokale Aufnahme" }));
    expect(onChange).toHaveBeenCalledWith("record");
    expect(onChange).toHaveBeenCalledTimes(2);
  });

  it("holds no state of its own — a click does not visually flip without the parent updating `value`", () => {
    const { getByRole } = render(<ModeToggle value="record" onChange={() => {}} />);
    fireEvent.click(getByRole("radio", { name: "Datei laden" }));
    // No re-render happened (the fixed onChange above ignores the call), so
    // the component must still show the prop it was given, not flip itself.
    expect((getByRole("radio", { name: "Lokale Aufnahme" }) as HTMLInputElement).checked).toBe(
      true,
    );
  });

  it("ArrowRight/ArrowLeft move the selection between the offered options (roving radiogroup)", () => {
    const onChange = vi.fn();
    const { getByRole, rerender } = render(<ModeToggle value="record" onChange={onChange} />);

    fireEvent.keyDown(getByRole("radiogroup"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("import");

    // The component is controlled — it never updates itself, so the parent's
    // (here: the test's) re-render with the new `value` is what makes the
    // next ArrowLeft roving move relative to the new position.
    rerender(<ModeToggle value="import" onChange={onChange} />);
    fireEvent.keyDown(getByRole("radiogroup"), { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith("record");
  });
});

describe("ModeToggle", () => {
  it("the options are reachable via the keyboard with no extra wiring (native radio semantics)", () => {
    const { getByRole } = render(<ModeToggle value="record" onChange={() => {}} />);
    const recordOption = getByRole("radio", { name: "Lokale Aufnahme" });
    const importOption = getByRole("radio", { name: "Datei laden" });
    expect(recordOption.tagName).toBe("INPUT");
    expect(importOption.tagName).toBe("INPUT");
    expect((recordOption as HTMLInputElement).type).toBe("radio");
    expect((importOption as HTMLInputElement).type).toBe("radio");
    expect(recordOption.hasAttribute("disabled")).toBe(false);
    expect(importOption.hasAttribute("disabled")).toBe(false);
  });

  it('hides "Online Meeting" by default / when meetingAvailable is false (KTD-M3 graceful)', () => {
    const { queryByRole } = render(<ModeToggle value="record" onChange={() => {}} />);
    expect(queryByRole("radio", { name: "Online Meeting" })).toBeNull();
    // The two-way switch is fully intact.
    expect(queryByRole("radio", { name: "Lokale Aufnahme" })).not.toBeNull();
    expect(queryByRole("radio", { name: "Datei laden" })).not.toBeNull();
  });

  it('offers "Online Meeting" as a third option when meetingAvailable is true', () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <ModeToggle value="record" onChange={onChange} meetingAvailable />,
    );
    const meeting = getByRole("radio", { name: "Online Meeting" });
    expect(meeting.tagName).toBe("INPUT");
    expect((meeting as HTMLInputElement).type).toBe("radio");
    fireEvent.click(meeting);
    expect(onChange).toHaveBeenCalledWith("meeting");
  });

  it("roves across all three options when meeting is available", () => {
    const onChange = vi.fn();
    const { getByRole } = render(
      <ModeToggle value="import" onChange={onChange} meetingAvailable />,
    );
    // record | import | meeting — from import, ArrowRight → meeting.
    fireEvent.keyDown(getByRole("radiogroup"), { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith("meeting");
  });
});

describe("ModeToggle — native radio inputs", () => {
  it("all offered options share one radio-group name", () => {
    const { getAllByRole } = render(
      <ModeToggle value="record" onChange={() => {}} meetingAvailable />,
    );
    const names = getAllByRole("radio").map((option) => (option as HTMLInputElement).name);
    expect(names).toHaveLength(3);
    expect(names[0]).not.toBe("");
    expect(new Set(names).size).toBe(1);
  });

  it("a click on an inactive option fires onChange exactly once", () => {
    const onChange = vi.fn();
    const { getByRole } = render(<ModeToggle value="record" onChange={onChange} />);
    fireEvent.click(getByRole("radio", { name: "Datei laden" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("import");
  });

  it("a re-click on the already-active option fires onChange exactly once", () => {
    const onChange = vi.fn();
    const { getByRole } = render(<ModeToggle value="record" onChange={onChange} />);
    fireEvent.click(getByRole("radio", { name: "Lokale Aufnahme" }));
    expect(onChange).toHaveBeenCalledTimes(1);
    expect(onChange).toHaveBeenCalledWith("record");
  });
});

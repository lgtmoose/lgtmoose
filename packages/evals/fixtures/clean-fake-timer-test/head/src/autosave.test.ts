import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createAutosave } from "./autosave.js";

beforeEach(() => {
  vi.useFakeTimers();
});

afterEach(() => {
  vi.useRealTimers();
});

describe("createAutosave", () => {
  it("saves the last draft once, after edits stop for the delay", () => {
    const save = vi.fn();
    const autosave = createAutosave(save, 500);
    autosave.changed({ id: "d1", text: "H" });
    vi.advanceTimersByTime(300);
    autosave.changed({ id: "d1", text: "Hi" });
    vi.advanceTimersByTime(499);
    expect(save).not.toHaveBeenCalled();
    vi.advanceTimersByTime(1);
    expect(save).toHaveBeenCalledTimes(1);
    expect(save).toHaveBeenCalledWith({ id: "d1", text: "Hi" });
  });

  it("saves nothing after cancel", () => {
    const save = vi.fn();
    const autosave = createAutosave(save, 500);
    autosave.changed({ id: "d1", text: "Hi" });
    autosave.cancel();
    vi.advanceTimersByTime(10_000);
    expect(save).not.toHaveBeenCalled();
  });
});

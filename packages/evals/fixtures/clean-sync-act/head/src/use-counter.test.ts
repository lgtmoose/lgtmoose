// @vitest-environment jsdom
import { act, renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { useCounter } from "./use-counter.js";

describe("useCounter", () => {
  it("adds the step on each increment", () => {
    const { result } = renderHook(() => useCounter(0, 5));
    act(() => {
      result.current.increment();
    });
    act(() => {
      result.current.increment();
    });
    expect(result.current.count).toBe(10);
  });

  it("counts by one when no step is given", () => {
    const { result } = renderHook(() => useCounter(3));
    act(() => {
      result.current.increment();
    });
    expect(result.current.count).toBe(4);
  });

  it("resets to the initial value", () => {
    const { result } = renderHook(() => useCounter(2, 2));
    act(() => {
      result.current.increment();
      result.current.increment();
    });
    expect(result.current.count).toBe(6);
    act(() => {
      result.current.reset();
    });
    expect(result.current.count).toBe(2);
  });
});

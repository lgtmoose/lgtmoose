import { describe, expect, it } from "vitest";
import { addItem, emptyCart } from "./cart.js";

describe("addItem", () => {
  it("adds a new line for a SKU the cart doesn't have", () => {
    const cart = addItem(addItem(emptyCart(), "TEA-1", 2), "MUG-4", 1);
    expect(cart.items.map((item) => item.sku)).toEqual(["TEA-1", "MUG-4"]);
    const mug = cart.items.find((item) => item.sku === "MUG-4")!;
    expect(mug.quantity).toBe(1);
  });

  it("merges quantities for a SKU already in the cart", () => {
    const cart = addItem(addItem(emptyCart(), "TEA-1", 2), "TEA-1", 3);
    expect(cart.items).toHaveLength(1);
    const tea = cart.items.find((item) => item.sku === "TEA-1")!;
    expect(tea.quantity).toBe(5);
  });

  it("leaves the cart it was given unchanged", () => {
    const before = addItem(emptyCart(), "TEA-1", 2);
    addItem(before, "TEA-1", 3);
    expect(before.items[0]!.quantity).toBe(2);
  });

  it("rejects a quantity below 1 or with a fraction", () => {
    expect(() => addItem(emptyCart(), "TEA-1", 0)).toThrow(RangeError);
    expect(() => addItem(emptyCart(), "TEA-1", 1.5)).toThrow(RangeError);
  });
});

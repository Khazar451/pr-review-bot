import { describe, expect, it } from "vitest";
import { applyDiscount } from "./calculator.js";

describe("applyDiscount", () => {
  it("applies percentage discounts accurately", () => {
    expect(applyDiscount({ subtotal: 100, discountPercent: 15 })).toBe(85);
    expect(applyDiscount({ subtotal: 49.99, discountPercent: 0 })).toBe(49.99);
  });

  it("rejects out-of-range inputs", () => {
    expect(() => applyDiscount({ subtotal: -5, discountPercent: 10 })).toThrow(RangeError);
    expect(() => applyDiscount({ subtotal: 50, discountPercent: 120 })).toThrow(RangeError);
  });
});

export interface DiscountOptions {
  subtotal: number;
  discountPercent: number;
}

export function applyDiscount(options: DiscountOptions): number {
  const { subtotal, discountPercent } = options;
  if (subtotal < 0) {
    throw new RangeError("Subtotal cannot be negative");
  }
  if (discountPercent < 0 || discountPercent > 100) {
    throw new RangeError("Discount percent must be between 0 and 100");
  }
  const factor = (100 - discountPercent) / 100;
  return Math.round(subtotal * factor * 100) / 100;
}

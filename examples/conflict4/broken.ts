export function computeFee(expr: string, amount: number): number {
<<<<<<< HEAD
  return eval(expr) + amount;
=======
  return amount * 1.05;
>>>>>>> feature/fee-v2
}

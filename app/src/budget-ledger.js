// All amounts are integer microdollars. Input is charged at a conservative,
// manifest-pinned ceiling (including possible cache write rates), not a quoted bill.
const integer = (x) => Number.isSafeInteger(x) && x >= 0;
export function newBudget(limitMicros = 0) {
  if (!integer(limitMicros)) throw new Error("invalid_budget");
  return { limitMicros, spentUpperMicros: 0, reservations: {}, breached: false };
}
export function estimateCost(inputTokens, outputTokens, price) {
  if (!integer(inputTokens) || !integer(outputTokens) || !price ||
      !Number.isFinite(price.inputCeiling) || price.inputCeiling <= 0 ||
      !Number.isFinite(price.output) || price.output <= 0) throw new Error("unknown_pricing");
  const amount = Math.ceil(inputTokens * price.inputCeiling + outputTokens * price.output);
  if (!integer(amount)) throw new Error("invalid_cost");
  return amount;
}
export function reserve(budget, id, amount) {
  if (!integer(amount) || Object.hasOwn(budget.reservations, id)) throw new Error("invalid_reservation");
  const held = Object.values(budget.reservations).reduce((n, r) => n + r, 0);
  if (budget.breached || budget.spentUpperMicros + held + amount > budget.limitMicros) throw new Error("budget_exhausted");
  budget.reservations[id] = amount;
}
export function settle(budget, id, amount) {
  if (!Object.hasOwn(budget.reservations, id) || !integer(amount)) throw new Error("invalid_settlement");
  const reserved = budget.reservations[id];
  budget.spentUpperMicros += amount;
  delete budget.reservations[id];
  if (amount > reserved || budget.spentUpperMicros > budget.limitMicros) budget.breached = true;
}

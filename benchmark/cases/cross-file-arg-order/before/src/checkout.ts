import { formatPrice } from "./price.js";

export function checkoutTotal(totalCents: number): string {
  return formatPrice(totalCents, "USD");
}

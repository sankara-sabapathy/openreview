export function formatPrice(cents: number, currency: string): string {
  return `${currency.toUpperCase()} ${(cents / 100).toFixed(2)}`;
}

export function priceLabel(cents: number, currency: string): string {
  return `Total: ${formatPrice(cents, currency)}`;
}

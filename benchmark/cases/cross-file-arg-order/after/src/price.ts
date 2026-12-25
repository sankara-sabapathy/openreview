export function formatPrice(currency: string, cents: number): string {
  return `${currency.toUpperCase()} ${(cents / 100).toFixed(2)}`;
}

export function priceLabel(cents: number, currency: string): string {
  return `Total: ${formatPrice(currency, cents)}`;
}

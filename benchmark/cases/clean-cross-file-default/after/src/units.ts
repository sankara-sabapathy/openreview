export function area(width: number, height: number, unit = "cm"): string {
  const total = width * height;
  return `${total} ${unit}²`;
}

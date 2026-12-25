export function area(width: number, height: number, unit = "cm"): string {
  return `${width * height} ${unit}²`;
}

// All amounts are non-negative integer cents.
export function subtotal(lines) {
  return lines.reduce((sum, line) => sum + line.unit, 0)
}

export function shippingFee(amount) {
  return amount > 5000 ? 0 : 600
}

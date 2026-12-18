// available and requested are non-negative integers.
export function canReserve(available, requested) {
  return requested > 0 && requested < available
}

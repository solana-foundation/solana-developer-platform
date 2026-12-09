/** Convert a provider lifecycle timestamp in Unix seconds to a UTC ISO date. */
export function epochSecondsIso(value: string): string {
  const milliseconds = Number(BigInt(value) * 1_000n);
  const date = new Date(milliseconds);
  if (!Number.isSafeInteger(milliseconds) || Number.isNaN(date.getTime())) {
    throw new Error(`Provider lifecycle timestamp ${value} is outside the ISO date range`);
  }
  return date.toISOString();
}

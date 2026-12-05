/*
 * Temporary control probe (removed in the next commit).
 * It contains errors that only `strict` reports: null-checking and implicit any.
 * If the audit reports exactly these two, the strict flags in tsconfig are
 * effective in CI. Nothing imports this file.
 */
export function probeNullCheck(value?: string): string {
  return value;
}

export function probeImplicitAny(value) {
  return value;
}

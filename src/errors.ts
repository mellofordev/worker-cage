export function describeError(error: unknown): string {
  if (!(error instanceof Error)) return String(error);
  const cause = error instanceof AggregateError ? error.errors[0] : error.cause;
  if (cause === undefined) return error.message;
  return [error.message, describeError(cause)].filter(Boolean).join(": ");
}

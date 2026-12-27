/**
 * When the failure card may continue a run by itself.
 *
 * Only a short-lived rate limit earns an automatic Continue, and only once in
 * a row. A second rate limit straight after the first means waiting half a
 * minute did not help, and a used-up plan allowance ("usage_limit") never
 * lifts that quickly: retrying those in a loop sends a new request, and adds a
 * new "Continue" message to the chat, every half minute for as long as the
 * window stays open.
 */
export const RATE_LIMIT_WAIT_SECONDS = 30;

export function autoContinueSeconds(options: {
  errorCode: string | undefined;
  isLatest: boolean;
  /** The run before this one in the chat also ended on a rate limit. */
  repeatedRateLimit: boolean;
}): number | null {
  if (!options.isLatest || options.errorCode !== "rate_limit" || options.repeatedRateLimit) return null;
  return RATE_LIMIT_WAIT_SECONDS;
}

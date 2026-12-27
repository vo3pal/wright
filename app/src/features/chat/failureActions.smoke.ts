import assert from "node:assert/strict";
import { autoContinueSeconds, RATE_LIMIT_WAIT_SECONDS } from "./failureActions";

const first = { errorCode: "rate_limit", isLatest: true, repeatedRateLimit: false };
assert.equal(autoContinueSeconds(first), RATE_LIMIT_WAIT_SECONDS, "A first rate limit is retried after a short wait.");
assert.equal(autoContinueSeconds({ ...first, repeatedRateLimit: true }), null, "A second rate limit in a row is left to the user: the wait did not help.");
assert.equal(autoContinueSeconds({ ...first, errorCode: "usage_limit" }), null, "A used-up plan allowance is never retried automatically.");
assert.equal(autoContinueSeconds({ ...first, isLatest: false }), null, "Only the newest turn acts by itself.");
for (const errorCode of ["auth", "credits", "timeout", "provider_error", "context", undefined]) {
  assert.equal(autoContinueSeconds({ ...first, errorCode }), null, `${errorCode ?? "no code"} does not continue by itself.`);
}
console.log("Failure card: one automatic Continue for a rate limit, none for a repeat or a plan usage limit.");

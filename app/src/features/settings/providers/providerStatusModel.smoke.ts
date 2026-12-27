import assert from "node:assert/strict";
import type { ProviderSummary } from "@/bridge/providers";
import { providerRowStatus, providerStatus } from "./providerStatusModel";

const summary = (overrides: Partial<ProviderSummary>): ProviderSummary => ({
  id: "antigravity",
  kind: "antigravity",
  name: "Antigravity",
  baseUrl: "https://antigravity.google",
  model: "gemini-4-neon",
  configured: false,
  active: false,
  ...overrides,
});

// Active CLI provider before its first cli_provider_status returns: never flash "Sign in needed".
const activeAgyUnchecked = summary({ active: true, configured: false });
assert.equal(
  providerRowStatus(activeAgyUnchecked, { cliKnown: false, cliCheck: "checking", canCheck: true, activeWorking: true }),
  "active",
  "active CLI provider already running on the host shows In use immediately",
);
assert.equal(
  providerRowStatus(activeAgyUnchecked, { cliKnown: false, cliCheck: "checking", canCheck: true, activeWorking: false }),
  "checking",
  "active CLI provider still checking shows Checking instead of Sign in needed",
);
assert.equal(
  providerRowStatus(activeAgyUnchecked, { cliKnown: false, cliCheck: "idle", canCheck: true, activeWorking: false }),
  "checking",
  "active CLI provider queued for initial check shows Checking before the effect fires",
);
assert.equal(
  providerRowStatus(activeAgyUnchecked, { cliKnown: false, cliCheck: "error", canCheck: true, activeWorking: false }),
  "check_error",
  "a timed-out CLI check shows Couldn't check instead of Sign in needed",
);

// Inactive CLI provider before its first check returns: never flash "Connect" then jump to "Use | Manage".
const inactiveClaudeUnchecked = summary({ id: "claude-code", kind: "claude-code", name: "Claude Code", baseUrl: "https://claude.ai", active: false, configured: false });
assert.equal(
  providerRowStatus(inactiveClaudeUnchecked, { cliKnown: false, cliCheck: "checking", canCheck: true }),
  "checking",
);
assert.equal(
  providerRowStatus(inactiveClaudeUnchecked, { cliKnown: false, cliCheck: "idle", canCheck: false }),
  "none",
  "non-manageable preview does not spin forever",
);

// Once CLI status is known, real status takes over.
assert.equal(
  providerRowStatus(summary({ active: true, configured: true }), { cliKnown: true, cliCheck: "ready", canCheck: true }),
  "active",
);
assert.equal(
  providerRowStatus(summary({ active: true, configured: false }), { cliKnown: true, cliCheck: "ready", canCheck: true }),
  "signin",
  "active CLI confirmed signed out shows Sign in needed",
);
assert.equal(
  providerRowStatus(summary({ active: false, configured: true }), { cliKnown: true, cliCheck: "ready", canCheck: true }),
  "connected",
);
assert.equal(
  providerRowStatus(summary({ active: false, configured: false }), { cliKnown: true, cliCheck: "ready", canCheck: true }),
  "none",
);

// Non-CLI providers are unaffected by cliKnown.
assert.equal(
  providerRowStatus(summary({ id: "chatgpt", kind: "chatgpt", name: "ChatGPT", baseUrl: "https://chatgpt.com/backend-api/codex", active: true, configured: false }), { cliKnown: false, cliCheck: "checking", canCheck: true }),
  "signin",
);
assert.equal(
  providerStatus(summary({ id: "openrouter", kind: "openrouter", name: "OpenRouter", baseUrl: "https://openrouter.ai/api/v1", active: true, configured: false })),
  "none",
);

console.log("  ok   - provider row status avoids false sign-in flash for CLI providers");

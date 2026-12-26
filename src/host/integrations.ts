/**
 * Secrets for optional integrations (an image API key, an
 * MCP server's token). The desktop shell keeps them in the operating system's
 * credential store and hands them to this process over stdin: once at start,
 * and again whenever the user changes one. They are never written to disk
 * here, never sent to the webview, and never placed in a model's context.
 */

export const SECRET_NAME = /^[a-z][a-z0-9_.-]{0,79}$/;
const MAX_SECRET_LENGTH = 8_192;
const MAX_SECRETS = 256;

/** A `{ name: value }` object of well-formed secrets, or undefined. */
export function parseSecretMap(value: unknown): Record<string, string> | undefined {
  if (!value || typeof value !== "object" || Array.isArray(value)) return undefined;
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length > MAX_SECRETS) return undefined;
  const result: Record<string, string> = {};
  for (const [name, secret] of entries) {
    if (!SECRET_NAME.test(name) || typeof secret !== "string" || !secret || secret.length > MAX_SECRET_LENGTH) return undefined;
    if (name !== "opencloud.api_key") result[name] = secret;
  }
  return result;
}

/** The stdin frame the desktop shell writes after a secret changes. */
export function parseIntegrationSecretsFrame(line: string): Record<string, string> | undefined {
  // The shell's JSON writer may order keys differently, so test before parsing.
  if (!line.includes('"integration_secrets"')) return undefined;
  try {
    const frame = JSON.parse(line) as { type?: unknown; secrets?: unknown };
    return frame.type === "integration_secrets" ? parseSecretMap(frame.secrets) : undefined;
  } catch {
    return undefined;
  }
}

/** The longest ChatGPT sign-in the shell may hand over: the bound a provider credential has. */
const MAX_SESSION_LENGTH = 16_384;

/** A ChatGPT sign-in as the desktop shell sends it: a string of bounded length, else nothing. */
export function readChatGptSession(value: unknown): string | null {
  return typeof value === "string" && value.length > 0 && value.length <= MAX_SESSION_LENGTH ? value : null;
}

/**
 * The stdin frame the desktop shell writes when the user connects ChatGPT
 * while another provider runs the chats: the saved sign-in, used for pictures
 * only, or null when there is none. Undefined for any other line.
 */
export function parseChatGptSessionFrame(line: string): { session: string | null } | undefined {
  if (!line.includes('"chatgpt_session"')) return undefined;
  try {
    const frame = JSON.parse(line) as { type?: unknown; session?: unknown };
    return frame.type === "chatgpt_session" ? { session: readChatGptSession(frame.session) } : undefined;
  } catch {
    return undefined;
  }
}

export class IntegrationSecrets {
  private values = new Map<string, string>();

  constructor(initial: Record<string, string> = {}) {
    this.replace(initial);
  }

  replace(values: Record<string, string>): void {
    this.values = new Map(Object.entries(values));
  }

  get(name: string): string | undefined {
    return this.values.get(name);
  }

  has(name: string): boolean {
    return this.values.has(name);
  }

  /** Names only; this is all the webview is ever told. */
  names(): string[] {
    return [...this.values.keys()].sort();
  }
}

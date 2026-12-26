import { randomUUID } from "node:crypto";
import type { OpenAIOAuthSession } from "@openai-oauth/core";

// Private stdio frames are consumed by Rust BEFORE any webview event routing.
const pending = new Map<string, { resolve: () => void; reject: (error: Error) => void; timer: ReturnType<typeof setTimeout> }>();
export function persistNativeOAuthSession(session: OpenAIOAuthSession, previousAccessToken: string): Promise<void> {
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => { pending.delete(id); reject(new Error("Credential storage did not confirm the renewed session.")); }, 10_000);
    timer.unref?.();
    pending.set(id, { resolve, reject, timer });
    process.stdout.write(JSON.stringify({ type: "native_oauth_refresh", id, session, previousAccessToken }) + "\n");
  });
}
export function acceptNativeCredentialAck(line: string): boolean {
  let value: unknown; try { value = JSON.parse(line); } catch { return false; }
  if (!value || typeof value !== "object" || (value as { type?: unknown }).type !== "native_oauth_persisted") return false;
  const ack = value as { id?: string; ok?: boolean };
  const waiter = typeof ack.id === "string" ? pending.get(ack.id) : undefined;
  if (waiter && ack.id) {
    pending.delete(ack.id); clearTimeout(waiter.timer);
    if (ack.ok === true) waiter.resolve(); else waiter.reject(new Error("Could not save the renewed ChatGPT session. Reconnect in Settings."));
  }
  return true;
}

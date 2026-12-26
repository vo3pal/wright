import { createHash, randomUUID } from "node:crypto";
import { CloudProblem, label, row } from "../tools/robloxcloud/client.js";
import type { IntegrationState, QueueEntry } from "./protocol.js";

export type CloudTarget = NonNullable<QueueEntry["cloud"]>;
export type Account = NonNullable<IntegrationState["roblox"]>;
export function accountStatus(value: unknown): Account {
  const { configured, name, link } = row(value);
  if (configured !== true) return { configured: false };
  return typeof link === "string" && /^[\w-]{32,64}$/.test(link) && label(name)
    ? { configured, link, name: label(name), ...(row(value).needsReauth === true && { needsReauth: true }) } : { configured };
}

const waiting = new Map<string, (value: unknown) => void>();
export function requestAccess(link: string, signal: AbortSignal, rejected?: string): Promise<string> {
  signal.throwIfAborted();
  const id = randomUUID();
  return new Promise((resolve, reject) => {
    const cancel = () => waiting.get(id)?.(null);
    const timer = setTimeout(cancel, 18_000);
    signal.addEventListener("abort", cancel, { once: true });
    waiting.set(id, value => {
      clearTimeout(timer);
      signal.removeEventListener("abort", cancel);
      waiting.delete(id);
      if (typeof value === "string" && value.length > 0 && value.length <= 16384) resolve(value);
      else reject(new CloudProblem("Sign in with Roblox again in Settings > Extensions > Roblox Cloud."));
    });
    // A fingerprint lets native code coalesce concurrent 401s without echoing tokens.
    const stale = rejected && createHash("sha256").update(rejected).digest("base64url");
    process.stdout.write(JSON.stringify({ type: "roblox_access_request", link, id, stale }) + "\n");
  });
}

export function acceptAccountFrame(line: string, update: (value: Account) => void) {
  if (!line.includes('"roblox_')) return false;
  let frame;
  try { frame = row(JSON.parse(line)); } catch { return false; }
  if (frame.type === "roblox_account_status") update(accountStatus(frame.account));
  else if (frame.type === "roblox_access_result") waiting.get(String(frame.id))?.(frame.access);
  else return false;
  return true;
}

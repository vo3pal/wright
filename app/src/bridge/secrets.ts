/** Integration secrets (an image API key, an MCP token).
 * A value is passed once to the native shell, which keeps it in Windows
 * Credential Manager and hands it to the host process. Only the names of the
 * secrets that are set ever come back to React. */
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "@/lib/tauri";

function requireDesktop(): void {
  if (!isTauriRuntime()) throw new Error("Keys can be saved in the Wright desktop app.");
}

export const secretClient = {
  /** Names of the secrets that are set. */
  async status(): Promise<string[]> {
    if (!isTauriRuntime()) return [];
    return invoke<string[]>("secret_status");
  },

  async set(name: string, value: string): Promise<string[]> {
    requireDesktop();
    return invoke<string[]>("secret_set", { name, value });
  },

  async clear(name: string): Promise<string[]> {
    requireDesktop();
    return invoke<string[]>("secret_clear", { name });
  },
};

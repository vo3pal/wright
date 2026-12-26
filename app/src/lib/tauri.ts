/**
 * Tauri injects its internal bridge into the native webview. A regular Vite
 * browser preview does not have that bridge, so Tauri APIs must be gated.
 */
export function isTauriRuntime(): boolean {
  if (typeof window === "undefined") return false;

  return typeof (
    window as Window & { __TAURI_INTERNALS__?: unknown }
  ).__TAURI_INTERNALS__ !== "undefined";
}

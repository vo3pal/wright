import { isTauriRuntime } from "@/lib/tauri";

/**
 * Avoid importing Vite's ambient types into the production protocol surface.
 * Vite still provides `import.meta.env` at runtime, while the structural cast
 * keeps the app's strict TypeScript setup self-contained.
 */
function isViteDevelopment(): boolean {
  return (
    (import.meta as ImportMeta & { env?: { DEV?: boolean } }).env?.DEV === true
  );
}

/** True only for a deliberately requested local Vite fixture. */
export function isDemoHostEnabled(): boolean {
  if (typeof window === "undefined" || isTauriRuntime() || !isViteDevelopment()) {
    return false;
  }
  return new URLSearchParams(window.location.search).get("demo") === "1";
}

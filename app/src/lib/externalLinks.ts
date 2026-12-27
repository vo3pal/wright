/**
 * The desktop webview opens nothing outside the app: a link with
 * target="_blank" is simply dropped. Every click on an http or https link that
 * leaves the app is caught here and handed to the default browser by the
 * Rust side (`open_external_link`). In a plain browser preview links behave
 * as usual, so nothing is installed there.
 */
import { invoke } from "@tauri-apps/api/core";
import { isTauriRuntime } from "./tauri";

/** The address to open in the browser for a click on this target, or null to leave the click alone. */
export function externalLinkTarget(target: EventTarget | null, appOrigin: string): string | null {
  const element = target instanceof Element ? target.closest("a[href]") : null;
  if (!(element instanceof HTMLAnchorElement) || element.hasAttribute("download")) return null;
  let url: URL;
  try { url = new URL(element.href); } catch { return null; }
  if (url.protocol !== "http:" && url.protocol !== "https:") return null;
  return url.origin === appOrigin ? null : url.href;
}

export function installExternalLinkHandler(): void {
  if (!isTauriRuntime()) return;
  const open = (event: MouseEvent) => {
    // Left click, and middle click (which arrives as auxclick).
    if (event.defaultPrevented || (event.type === "click" ? event.button !== 0 : event.button !== 1)) return;
    const href = externalLinkTarget(event.target, window.location.origin);
    if (!href) return;
    event.preventDefault();
    void invoke("open_external_link", { url: href }).catch((error: unknown) => console.warn("Could not open the link:", error));
  };
  document.addEventListener("click", open, true);
  document.addEventListener("auxclick", open, true);
}

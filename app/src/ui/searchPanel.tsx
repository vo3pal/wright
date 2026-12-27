/** What the two search panels (chats and projects, a plan's notes) share beyond their styles (`.qs` in base.css). */
import { useLayoutEffect, type RefObject } from "react";
import { ArrowDown, ArrowUp, CornerDownLeft } from "lucide-react";

/**
 * Puts a search panel in the middle of the window while nothing is typed (`resting`), and leaves its
 * top there while a search changes the list's height, so the field never moves under the typing.
 */
export function useOpenCentred(panel: RefObject<HTMLElement | null>, resting: boolean): void {
  useLayoutEffect(() => {
    const element = panel.current;
    if (!element || !resting) return;
    const height = element.offsetHeight;
    const place = () => element.style.setProperty("--qs-top", `${Math.max(16, Math.round((window.innerHeight - height) / 2))}px`);
    place();
    window.addEventListener("resize", place);
    return () => window.removeEventListener("resize", place);
  }, [panel, resting]);
}

/**
 * The keys under the list. They are drawn as icons: Geist has no Enter arrow (U+21B5), and the first
 * panel to show one waited about 0.4 s while Windows looked for a font that does.
 */
export function SearchKeyHints() {
  return (
    <div className="qs-footer" aria-hidden="true">
      <span className="qs-footer-item">
        <span className="qs-footer-keys"><kbd><ArrowUp size={11} strokeWidth={2} /></kbd><kbd><ArrowDown size={11} strokeWidth={2} /></kbd></span>
        Navigate
      </span>
      <span className="qs-footer-item"><kbd>esc</kbd>Close</span>
      <span className="qs-footer-item qs-footer-end"><kbd><CornerDownLeft size={11} strokeWidth={2} /></kbd>Open</span>
    </div>
  );
}

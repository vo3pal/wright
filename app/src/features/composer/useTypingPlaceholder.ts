/**
 * Types example prompts into the empty composer's placeholder, holds, deletes
 * them, and moves on to the next. It writes `data-placeholder` straight onto the
 * editor element so the (expensive) editor never re-renders per keystroke; the
 * static prop stays as the fallback when the effect is off.
 */
import { useEffect, type RefObject } from "react";
import { buildPromptQueue } from "./placeholderPrompts";

const TYPE_MS = 38;
const DELETE_MS = 16;
const HOLD_MS = 1900;
const GAP_MS = 420;
const START_DELAY_MS = 700;

export function useTypingPlaceholder(
  containerRef: RefObject<HTMLElement | null>,
  enabled: boolean,
  fallback: string,
) {
  useEffect(() => {
    const editor = containerRef.current?.querySelector<HTMLElement>(".reference-editor");
    if (!editor) return;
    const reduced = window.matchMedia?.("(prefers-reduced-motion: reduce)").matches;
    const restore = () => {
      editor.setAttribute("data-placeholder", fallback);
      editor.removeAttribute("data-typing");
      editor.removeAttribute("data-anim");
    };
    if (!enabled || reduced) {
      restore();
      return;
    }

    const queue = buildPromptQueue();
    let index = 0;
    let timer: number | undefined;
    let cancelled = false;

    const show = (text: string, typing: boolean) => {
      // A zero-width space keeps the line height while the text is empty.
      editor.setAttribute("data-placeholder", text || "​");
      editor.setAttribute("data-anim", "true");
      if (typing) editor.setAttribute("data-typing", "true");
      else editor.removeAttribute("data-typing");
    };
    const later = (fn: () => void, ms: number) => {
      timer = window.setTimeout(() => { if (!cancelled) fn(); }, ms);
    };

    const typeIn = (prompt: string, length: number) => {
      show(prompt.slice(0, length), true);
      if (length < prompt.length) {
        // Slight human wobble; pause a little longer after punctuation/spaces.
        const ch = prompt[length - 1];
        const jitter = Math.random() * 38 + (ch === " " ? 18 : 0) + (/[,.:]/.test(ch ?? "") ? 140 : 0);
        later(() => typeIn(prompt, length + 1), TYPE_MS + jitter - 12);
      } else {
        show(prompt, false);
        later(() => deleteOut(prompt, prompt.length), HOLD_MS + Math.min(prompt.length * 14, 900));
      }
    };
    const deleteOut = (prompt: string, length: number) => {
      show(prompt.slice(0, length), true);
      if (length > 0) later(() => deleteOut(prompt, length - 1), DELETE_MS);
      else {
        index = (index + 1) % queue.length;
        later(() => typeIn(queue[index], 1), GAP_MS);
      }
    };

    show("", false);
    later(() => typeIn(queue[index], 1), START_DELAY_MS);
    return () => {
      cancelled = true;
      if (timer !== undefined) window.clearTimeout(timer);
      restore();
    };
  }, [containerRef, enabled, fallback]);
}

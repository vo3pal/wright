import { studioReferenceHref, studioReferencePath } from "./studioReference";

/** Model-authored links may select verified Studio paths or open web URLs. */
export function safeExternalHref(value: string): string {
  try {
    const url = new URL(value);
    return url.protocol === "https:" || url.protocol === "http:" ? url.href : "";
  } catch { return ""; }
}

/** A link to a note of the game's plan: `plan:Systems/Shop#Prices`. It never leaves the app. */
export function planHref(value: string): string {
  // eslint-disable-next-line no-control-regex
  return /^plan:[^\u0000-\u001f]{1,300}$/.test(value) ? value : "";
}

export function safeMarkdownUrl(value: string): string {
  if (chatReferenceId(value)) return value;
  if (planHref(value)) return value;
  const path = studioReferencePath(value);
  return path ? studioReferenceHref(path) : safeExternalHref(value);
}

/** An opaque ID only. The renderer checks membership in the surrounding chat before reading any bytes. */
export const chatReferenceId = (value: string): string | undefined => /^chat:([a-f0-9]{24})$/.exec(value)?.[1];

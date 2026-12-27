/**
 * Reminders that arrive with the tool result that needs them. Models load
 * wright-ui and wright-modules and still build emoji icons or a hand-written
 * DataStore saver, forgetting that saved pictures, image generation and the
 * module catalog exist (seen in real chats, 2026-11-22). A line in the system
 * prompt is far from the moment of building; a note on the result is not.
 *
 * Each hint is given at most once per run, only when its tool is published,
 * and not when the run already used that tool. It is appended to the new
 * result only, so no earlier message changes.
 */
import { workKinds } from "./evidence.js";

const EMOJI = /\p{Extended_Pictographic}/u;
const NOT_ICONS = new Set(["©", "®", "™", "‼", "⁉"]);
const TEXT_VALUES = [/"Text"\s*:\s*"((?:[^"\\]|\\.)*)"/g, /"property"\s*:\s*"Text"\s*,\s*"value"\s*:\s*"((?:[^"\\]|\\.)*)"/g];
const SCRIPT_TOOLS = new Set(["create_script", "write_script", "patch_script"]);
const IMAGE_TOOLS = new Set(["find_saved_images", "generate_image"]);
const MODULE_TOOLS = new Set(["search_modules", "install_module"]);

/** The distinct emoji a call puts into UI text, in order. */
export function emojiIcons(name: string, params: Record<string, unknown>): string[] {
  if (!workKinds(name, params).includes("ui")) return [];
  const body = JSON.stringify(params);
  const found = new Set<string>();
  for (const pattern of TEXT_VALUES) {
    for (const match of body.matchAll(pattern)) {
      for (const char of match[1]!) if (EMOJI.test(char) && !NOT_ICONS.has(char)) found.add(char);
    }
  }
  return [...found];
}

export class CraftHints {
  private readonly used = new Set<string>();
  private readonly given = new Set<string>();
  private pending: string[] = [];

  constructor(private readonly published: () => ReadonlySet<string>) {}

  reset(): void {
    this.used.clear();
    this.given.clear();
    this.pending = [];
  }

  /**
   * Note one finished call. Returns the hints to append to its result: at
   * once for a top-level call, and for a call inside multi, with the multi's
   * own result, which is the one the model reads.
   */
  observe(name: string, params: Record<string, unknown>, ok: boolean, nested: boolean): string[] {
    this.used.add(name);
    if (ok) {
      const hint = this.iconHint(name, params) ?? this.saveHint(name, params);
      if (hint) this.pending.push(hint);
    }
    if (nested || !this.pending.length) return [];
    const out = this.pending;
    this.pending = [];
    return out;
  }

  private once(key: string, text: string): string | null {
    if (this.given.has(key)) return null;
    this.given.add(key);
    return text;
  }

  private iconHint(name: string, params: Record<string, unknown>): string | null {
    const tools = this.published();
    if (!tools.has("find_saved_images") || [...IMAGE_TOOLS].some((tool) => this.used.has(tool))) return null;
    const emoji = emojiIcons(name, params);
    if (!emoji.length) return null;
    const list = emoji.slice(0, 8).join(" ");
    return this.once("icons", `Note from Wright: this UI uses emoji as icons (${list}). Check that they render in Studio. If a glyph is missing, a label or an existing picture from find_saved_images can work instead.`);
  }

  private saveHint(name: string, params: Record<string, unknown>): string | null {
    if (!SCRIPT_TOOLS.has(name) || !this.published().has("search_modules") || [...MODULE_TOOLS].some((tool) => this.used.has(tool))) return null;
    const body = JSON.stringify(params);
    if (!/DataStoreService/.test(body) || /ProfileStore/.test(body)) return null;
    return this.once("saving", "Note from Wright: this script saves with DataStoreService directly. Call search_modules \"save player data\" before going further: the catalog has ProfileStore (session locking, retries, safe shutdown), " +
      "and it also lists modules the user installed from GitHub before. Keep hand-written DataStore code only if the user asked for it or the module does not fit, and say which.");
  }
}

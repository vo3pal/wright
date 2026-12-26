/**
 * Roblox Studio as a program on this computer: is it installed and open, and
 * open it. The desktop side is app/src-tauri/src/studio_app.rs; the browser
 * preview pretends.
 */
import { invoke } from "@tauri-apps/api/core";
import type { StudioAppState } from "@/features/onboarding/onboardingModel";
import { isTauriRuntime } from "@/lib/tauri";
import { isDemoHostEnabled } from "./demoMode";

/** Brought forward, started, or still starting from a moment ago. */
export type OpenStudioResult = "focused" | "started" | "starting";

/** Preview: `?studioapp=missing` has no Studio installed, `?studioapp=restart` one that was open before the plugin was installed. */
const demoFlag = () => new URLSearchParams(window.location.search).get("studioapp");
let demoRunning = false;

/** Bring an open Studio forward, or start it. Rejects with a sentence for the user. */
export async function openStudio(): Promise<OpenStudioResult> {
  if (isDemoHostEnabled()) {
    if (demoFlag() === "missing") throw new Error("Roblox Studio isn’t installed on this computer.");
    if (demoFlag() === "restart") return "focused";
    const result = demoRunning ? "focused" : "started";
    demoRunning = true;
    (await import("./demoHost")).openDemoStudio();
    return result;
  }
  if (!isTauriRuntime()) throw new Error("Roblox Studio can be opened from the Wright desktop app.");
  return invoke<OpenStudioResult>("open_roblox_studio");
}

/** Null where the desktop side cannot be asked. */
export async function studioAppState(): Promise<StudioAppState | null> {
  if (isDemoHostEnabled()) {
    const flag = demoFlag();
    if (flag === "missing") return { installed: false, running: false, needsRestart: false };
    if (flag === "restart") return { installed: true, running: true, needsRestart: true };
    if (flag === "startpage") return { installed: true, running: true, needsRestart: false, startPageOnly: true };
    return { installed: true, running: demoRunning, needsRestart: false };
  }
  if (!isTauriRuntime()) return null;
  try {
    return await invoke<StudioAppState>("roblox_studio_state");
  } catch {
    return null;
  }
}

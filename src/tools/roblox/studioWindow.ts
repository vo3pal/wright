/**
 * Studio's window, as the operating system sees it.
 *
 * A minimised Studio keeps running scripts and still answers a screenshot
 * request, but the picture has no 3D scene in it: only UI over a flat
 * background. Nothing inside Studio reports this, so the host asks Windows.
 * It can also put a minimised Studio back on screen for a moment, behind the
 * window the user is working in and without taking keyboard focus, so a
 * picture can be taken, then minimise it again.
 */
import { spawn } from "node:child_process";
import { join } from "node:path";

export type StudioWindowState =
  /** On screen (it may be covered by other windows; Studio still draws). */
  | "visible"
  | "minimised"
  /** Not Windows, Studio not found, or several Studio windows and no clear match. */
  | "unknown";

export interface StudioWindowReveal {
  /** Minimise the window again, unless the user has switched to it meanwhile. */
  hide(): Promise<void>;
}

export interface StudioWindow {
  state(placeName?: string): Promise<StudioWindowState>;
  /** Show a minimised Studio without activating it. Null when it was not minimised or could not be shown. */
  reveal(placeName?: string): Promise<StudioWindowReveal | null>;
}

const HELPER_TIMEOUT_MS = 8_000;

// The place name and window handle arrive through the environment, never
// inside the script text: a place name is whatever the place's author typed.
const SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
Add-Type @"
using System; using System.Runtime.InteropServices;
public static class WrightWindow {
  [DllImport("user32.dll")] public static extern bool ShowWindow(IntPtr h, int n);
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr h);
  [DllImport("user32.dll")] public static extern bool IsWindow(IntPtr h);
  [DllImport("user32.dll")] public static extern bool SetWindowPos(IntPtr h, IntPtr after, int x, int y, int cx, int cy, uint flags);
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint processId);
}
"@
$action = $env:WRIGHT_WINDOW_ACTION
if ($action -eq 'hide') {
  $h = [IntPtr][Int64]$env:WRIGHT_WINDOW_HANDLE
  $owner = 0
  if (-not [WrightWindow]::IsWindow($h)) { 'left'; exit }
  [WrightWindow]::GetWindowThreadProcessId($h, [ref]$owner) | Out-Null
  $process = Get-Process -Id $owner -ErrorAction SilentlyContinue
  # Leave it alone if the user has clicked into Studio since.
  if ($process -and $process.ProcessName -eq 'RobloxStudioBeta' -and -not [WrightWindow]::IsIconic($h) -and [WrightWindow]::GetForegroundWindow() -ne $h) {
    [WrightWindow]::ShowWindow($h, 7) | Out-Null
    'hidden'
  } else { 'left' }
  exit
}
$all = @(Get-Process RobloxStudioBeta -ErrorAction SilentlyContinue | Where-Object { $_.MainWindowHandle -ne [IntPtr]::Zero })
if ($all.Count -eq 0) { 'unknown'; exit }
if ($all.Count -gt 1) {
  $place = $env:WRIGHT_PLACE_NAME
  $all = @($all | Where-Object { $place -and $_.MainWindowTitle.StartsWith($place + ' - ') })
  if ($all.Count -ne 1) { 'unknown'; exit }
}
$h = $all[0].MainWindowHandle
if (-not [WrightWindow]::IsIconic($h)) { 'visible'; exit }
if ($action -ne 'reveal') { 'minimised'; exit }
$front = [WrightWindow]::GetForegroundWindow()
# 4 = SW_SHOWNOACTIVATE: back to its last size (maximised stays maximised), keyboard focus untouched.
[WrightWindow]::ShowWindow($h, 4) | Out-Null
# Slot it directly behind the window the user is in. 0x13 = no size, no move, no activate.
if ($front -ne [IntPtr]::Zero -and $front -ne $h) { [WrightWindow]::SetWindowPos($h, $front, 0, 0, 0, 0, 0x13) | Out-Null }
if ([WrightWindow]::IsIconic($h)) { 'minimised' } else { 'revealed:' + $h.ToInt64() }
`;

function runHelper(action: "state" | "reveal" | "hide", extra: Record<string, string>): Promise<string> {
  return new Promise((resolve) => {
    let output = "";
    let settled = false;
    const finish = (value: string) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const powershell = join(process.env.SystemRoot ?? "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
    const child = spawn(
      powershell,
      ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-EncodedCommand", Buffer.from(SCRIPT, "utf16le").toString("base64")],
      { env: { ...process.env, WRIGHT_WINDOW_ACTION: action, ...extra }, stdio: ["ignore", "pipe", "ignore"], windowsHide: true },
    );
    const timer = setTimeout(() => { child.kill(); finish(""); }, HELPER_TIMEOUT_MS);
    child.stdout.on("data", (chunk: Buffer) => { output += chunk.toString("utf8"); });
    child.on("error", () => finish(""));
    child.on("close", () => finish(output.trim().split(/\r?\n/).pop() ?? ""));
  });
}

/** The real thing. Tests and other platforms get a StudioWindow of their own, or none. */
export const systemStudioWindow: StudioWindow | undefined = process.platform !== "win32" ? undefined : {
  async state(placeName) {
    const answer = await runHelper("state", { WRIGHT_PLACE_NAME: placeName ?? "" });
    return answer === "visible" || answer === "minimised" ? answer : "unknown";
  },
  async reveal(placeName) {
    const answer = await runHelper("reveal", { WRIGHT_PLACE_NAME: placeName ?? "" });
    const handle = /^revealed:(\d+)$/.exec(answer)?.[1];
    if (!handle) return null;
    return { hide: async () => { await runHelper("hide", { WRIGHT_WINDOW_HANDLE: handle }); } };
  },
};

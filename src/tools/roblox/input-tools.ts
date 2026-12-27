import type { Tool, ToolExecutionContext, ToolResult } from "../../agent/types.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { viewParams, type ViewState } from "./capture-tools.js";
import { toToolResult } from "./helpers.js";

interface UiElement {
  kind: string;
  path: string;
  class: string;
  text?: string;
  x: number;
  y: number;
  width: number;
  height: number;
}

const NEEDS_PLAY: Extract<ToolResult, { ok: false }> = {
  ok: false,
  code: "no_playtest",
  error: 'This needs a running playtest in "play" mode, which has a player and a screen. Call start_playtest with mode "play" first.',
};

/**
 * Playing the game the way a player would: keys, clicks and typing, plus a
 * list of what is on screen. These work on the play client; the play server
 * relays to it.
 */
export function createInputTools(bridge: StudioTarget, view: ViewState): Tool[] {
  const dispatch = (command: string, params: Record<string, unknown>, context?: ToolExecutionContext, timeoutMs?: number) =>
    bridge.dispatch(command, params, {
      signal: context?.signal,
      operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}` : undefined,
      timeoutMs,
    });

  /**
   * A playtest is running. Whether it has a player is Studio's to say: the
   * bridge hears from the play server, which looks the same as Run mode, so
   * client work is sent and the plugin refuses it when there is no client.
   */
  const playing = () => bridge.connected && (bridge.studioMode === "play" || bridge.studioMode === "run");

  const sendInput: Tool = {
    name: "send_input",
    description:
      "Act as the player in a running playtest (play mode): press or hold a key, click the screen, or type into the focused text box. " +
      "Input goes through the game's real controls, so WASD walks the character and a click activates the button under it. " +
      "For a UI element, ui_click is more reliable than clicking coordinates. Afterwards, check the effect with screenshot, ui_snapshot, " +
      "get_playtest_output or run_luau on the server.",
    parameters: [
      { name: "type", description: '"key", "click" or "text".', required: true, type: "string" },
      { name: "key", description: 'For "key": an Enum.KeyCode name such as W, A, S, D, Space, E, LeftShift, Return.', required: false, type: "string" },
      { name: "hold", description: 'For "key" with action "press": seconds to hold the key (default 0.1, max 5). Hold W for 2 to walk forward for two seconds.', required: false, type: "number" },
      { name: "action", description: 'For "key": "press" (down then up, default), "down" (keep holding) or "up" (release).', required: false, type: "string" },
      { name: "x", description: 'For "click": x in pixels of the most recent screenshot.', required: false, type: "number" },
      { name: "y", description: 'For "click": y in pixels of the most recent screenshot.', required: false, type: "number" },
      { name: "button", description: 'For "click": "left" (default), "right" or "middle".', required: false, type: "string" },
      { name: "text", description: 'For "text": what to type into the focused text box. Focus one first with ui_click.', required: false, type: "string" },
      { name: "submit", description: 'For "text": press Enter afterwards. Default false.', required: false, type: "boolean" },
    ],
    example: '{ "type": "key", "key": "W", "hold": 2 }',
    validate: (p) => {
      if (p.type === "key") return typeof p.key === "string" && p.key.trim() ? null : 'A "key" input needs key.';
      if (p.type === "click") return typeof p.x === "number" && typeof p.y === "number" ? null : 'A "click" input needs x and y.';
      if (p.type === "text") return typeof p.text === "string" && p.text ? null : 'A "text" input needs text.';
      return 'type must be "key", "click" or "text".';
    },
    describeApproval: (p) => ({
      title: p.type === "key" ? `Press ${String(p.key)} in the playtest`
        : p.type === "click" ? `Click at (${String(p.x)}, ${String(p.y)}) in the playtest`
        : "Type into the playtest",
      detail: p.type === "text" ? String(p.text).slice(0, 200) : "Simulated player input. Nothing in the saved place changes.",
    }),
    execute: async (p, context): Promise<ToolResult> => {
      if (!playing()) return NEEDS_PLAY;
      const hold = typeof p.hold === "number" ? p.hold : undefined;
      const params: Record<string, unknown> = { target: "client", kind: p.type, ...viewParams(view) };
      if (p.type === "key") Object.assign(params, { key: String(p.key).trim(), mode: p.action ?? "press", ...(hold !== undefined ? { hold } : {}) });
      if (p.type === "click") Object.assign(params, { x: p.x, y: p.y, button: p.button ?? "left" });
      if (p.type === "text") Object.assign(params, { text: p.text, submit: p.submit === true });
      const r = await dispatch("send_input", params, context, 15_000 + Math.min(5, hold ?? 0) * 1_000);
      return toToolResult(r, (d) => {
        const data = d as { key?: string; mode?: string; held?: number; x?: number; y?: number; button?: string; length?: number; submitted?: boolean };
        if (p.type === "key") {
          return data.mode === "down" ? `Holding ${data.key}. Release it with action "up".`
            : data.mode === "up" ? `Released ${data.key}.`
            : `Pressed ${data.key}${data.held && data.held > 0.15 ? ` for ${data.held.toFixed(1)}s` : ""}.`;
        }
        if (p.type === "click") return `Clicked ${data.button ?? "left"} at (${data.x}, ${data.y}).`;
        return `Typed ${data.length} character${data.length === 1 ? "" : "s"}${data.submitted ? " and pressed Enter" : ""}.`;
      });
    },
  };

  const uiSnapshot: Tool = {
    name: "ui_snapshot",
    readOnly: true,
    description:
      "List the buttons, text boxes and text labels that are visible on screen right now, with their text, path and position. " +
      "During a playtest in play mode this is the player's UI (PlayerGui); in edit mode it is StarterGui as laid out in the viewport. " +
      "Use it to find what to click, and to read on-screen text (a score, a label) after an action instead of guessing from a picture.",
    parameters: [
      { name: "filter", description: "Only elements whose path or text contains this.", required: false, type: "string" },
      { name: "limit", description: "Most elements to return (default 80, max 150). Buttons and text boxes come first.", required: false, type: "integer" },
    ],
    example: '{ "filter": "shop" }',
    execute: async (p, context): Promise<ToolResult> => {
      const params: Record<string, unknown> = { ...viewParams(view), ...(playing() ? { target: "client" } : {}) };
      if (typeof p.filter === "string" && p.filter.trim()) params.filter = p.filter.trim();
      if (typeof p.limit === "number") params.limit = p.limit;
      const r = await dispatch("ui_snapshot", params, context, 30_000);
      return toToolResult(r, (d) => {
        const data = d as { root?: string; elements?: UiElement[]; total?: number; hiddenOrOffScreen?: number; imageWidth?: number; imageHeight?: number; focusedTextBox?: string };
        const elements = data.elements ?? [];
        const header = `${data.root ?? "UI"}: ${data.total ?? elements.length} visible element${(data.total ?? elements.length) === 1 ? "" : "s"}` +
          `${data.hiddenOrOffScreen ? `, ${data.hiddenOrOffScreen} hidden or off screen` : ""}` +
          `${data.imageWidth && data.imageHeight ? `. Positions are pixels in a ${data.imageWidth}x${data.imageHeight} screenshot` : ""}.`;
        if (!elements.length) return `${header}\nNothing matching is on screen.`;
        const lines = elements.map((element) =>
          `- [${element.kind}] ${element.text ? `"${element.text}" ` : ""}${element.path} at (${element.x}, ${element.y}), ${element.width}x${element.height}`);
        const more = (data.total ?? elements.length) > elements.length ? `\n... and ${(data.total ?? 0) - elements.length} more. Narrow it with filter.` : "";
        return `${header}\n${lines.join("\n")}${more}${data.focusedTextBox ? `\nFocused text box: ${data.focusedTextBox}` : ""}`;
      });
    },
  };

  const uiClick: Tool = {
    name: "ui_click",
    description:
      "Click a UI element in a running playtest (play mode) the way a player would, found by its path from ui_snapshot or by its text. " +
      "It refuses, and says why, when the element is hidden, off screen, or covered by something that would take the click. " +
      "Clicking a text box focuses it for send_input with type \"text\".",
    parameters: [
      { name: "path", description: "Path from ui_snapshot, e.g. PlayerGui.Menu.PlayButton.", required: false, type: "string" },
      { name: "text", description: "The element's visible text, e.g. \"Play\". Use path when more than one element has that text.", required: false, type: "string" },
    ],
    example: '{ "text": "Play" }',
    validate: (p) => (typeof p.path === "string" && p.path.trim()) || (typeof p.text === "string" && p.text.trim()) ? null : "Pass path or text.",
    describeApproval: (p) => ({
      title: `Click ${typeof p.text === "string" && p.text.trim() ? `"${p.text.trim()}"` : String(p.path)} in the playtest`,
      detail: "Simulated player input. Nothing in the saved place changes.",
    }),
    execute: async (p, context): Promise<ToolResult> => {
      if (!playing()) return NEEDS_PLAY;
      const params: Record<string, unknown> = { target: "client", ...viewParams(view) };
      if (typeof p.path === "string" && p.path.trim()) params.path = p.path.trim();
      else params.text = String(p.text).trim();
      const r = await dispatch("ui_click", params, context, 15_000);
      return toToolResult(r, (d) => {
        const data = d as { path?: string; text?: string; x?: number; y?: number };
        return `Clicked ${data.text ? `"${data.text}" ` : ""}${data.path} at (${data.x}, ${data.y}). Check what changed with ui_snapshot or screenshot.`;
      });
    },
  };

  return [sendInput, uiSnapshot, uiClick];
}

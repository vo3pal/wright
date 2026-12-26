import assert from "node:assert/strict";
import { setImmediate as tick } from "node:timers/promises";
import { emit, listen } from "@tauri-apps/api/event";
import { mockIPC, mockWindows } from "@tauri-apps/api/mocks";
import { chatPanel, createLayout, listPanels, showPanel } from "./layoutModel";
import { useLayoutStore } from "./layoutStore";
import { installWindows, openPaneWindow } from "./windows";

const storage = new Map<string, string>();
Object.assign(globalThis, {
  window: { crypto, screenX: 0, screenY: 0 },
  document: { hasFocus: () => false },
  localStorage: {
    getItem: (key: string) => storage.get(key) ?? null,
    setItem: (key: string, value: string) => storage.set(key, value),
    removeItem: (key: string) => storage.delete(key),
  },
});
mockWindows("main");
const pending: Array<{ succeed: () => void; fail: () => void }> = [];
mockIPC((command) => {
  if (command === "plugin:window|get_all_windows") return ["main"];
  if (command === "plugin:webview|create_webview_window") {
    return new Promise<void>((resolve, reject) => {
      pending.push({ succeed: resolve, fail: () => reject("simulated creation failure") });
    });
  }
  throw new Error(`Unexpected IPC: ${command}`);
}, { shouldMockEvents: true });

const panel = chatPanel("original");
const panels = () => listPanels(useLayoutStore.getState().layout);
useLayoutStore.setState({ layout: createLayout(panel), restored: true });
openPaneWindow(panel);
assert.deepEqual(panels(), [panel], "a pending native request does not close the tab");
pending.shift()!.fail();
await tick();
assert.deepEqual(panels(), [panel], "a failed pop-out leaves the source intact");
assert.equal([...storage.keys()].some((key) => key.startsWith("wright.layout.v1.pane-")), false);

openPaneWindow(panel);
useLayoutStore.getState().apply((layout) => showPanel(layout, chatPanel("replacement")));
pending.shift()!.succeed();
await tick();
assert.deepEqual(panels(), [{ ...panel, threadId: "replacement" }], "a late confirmation cannot close a different chat");
openPaneWindow(panels()[0]!);
pending.shift()!.succeed();
await tick();
assert.deepEqual(panels(), [], "a successful move closes the original tab");

// Strict Mode mounts twice before asynchronous listener registration finishes.
storage.clear();
installWindows()();
const stop = installWindows();
const answers: string[] = [];
const unlisten = await listen<{ id: string }>("wright://panel-transferred", ({ payload }) => answers.push(payload.id));
await tick();
const request = { to: "main", action: "open", panel, place: { x: 0, y: 0, width: 600, height: 600 } };
await emit("wright://transfer-panel", { ...request, id: "first" });
assert.equal(pending.length, 1, "only the current listener creates a window");
assert.deepEqual(answers, []);
pending.shift()!.fail();
await tick();
assert.deepEqual(answers, [], "the sending pop-out must keep its tab on failure");
await emit("wright://transfer-panel", { ...request, id: "second" });
pending.shift()!.succeed();
await tick();
assert.deepEqual(answers, ["second"]);
unlisten();
stop();
console.log("ok - pane transfers wait for native window creation");

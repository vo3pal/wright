import type { ProfileFrame, ProfileKind, ProfileMark, ProfileReport, ProfileTarget } from "./protocol.js";

/**
 * The mock Studio's stand-in for screenshots, snippets inside a playtest, and
 * simulated input. It follows the same rules as the plugin: a running game can
 * capture but not read pixels, client work needs play mode, and a click only
 * lands on something visible.
 */

export interface MockRuntimeResult {
  success: boolean;
  data?: unknown;
  error?: string;
  code?: string;
}

export const MOCK_VIEWPORT = { width: 640, height: 360 };

interface MockElement {
  kind: "button" | "textbox" | "label";
  path: string;
  class: string;
  text?: string;
  x: number;
  y: number;
  width: number;
  height: number;
  visible: boolean;
}

const fail = (error: string, code?: string): MockRuntimeResult => ({ success: false, error, ...(code ? { code } : {}) });

export class MockRuntime {
  private readonly contents = new Map<string, string>();
  private readonly captures = new Map<string, Buffer>();
  private nextId = 1;
  private readonly small = new Set<string>();
  /** How many of the next captures come back small, as a Studio behind other windows sometimes hands them. */
  smallCaptures = 0;
  private clicks = 0;
  private readonly recording = new Map<ProfileTarget, {
    id: string; start: number; seconds: number; budgetMs: number; clicks: number;
    scripts: boolean; microprofiler: boolean; match: string; marks: ProfileMark[];
  }>();
  private focused = false;
  private typed = "";
  /** Every input the mock received, in order, for tests to inspect. */
  readonly inputs: Array<Record<string, unknown>> = [];
  readonly snippets: Array<{ target: string; code: string }> = [];

  /** A new playtest starts with a fresh screen. */
  reset(sessionId?: string, profile?: unknown): void {
    this.clicks = 0;
    this.focused = false;
    this.typed = "";
    this.recording.clear();
    for (const target of ["client", "server"] as const) {
      if (sessionId && (profile === target || profile === "both")) {
        this.profile({ target, action: "start", id: sessionId, sessionId }, target, sessionId);
      }
    }
  }

  disconnectProfile(target: ProfileTarget): void {
    this.recording.delete(target);
  }

  /** Clicks on the mock Play button leave one extra frame held and introduce
   * a client-only stall. Never pass off synthetic values as live measurements. */
  profile(p: Record<string, unknown>, target: ProfileTarget, sessionId?: string): MockRuntimeResult {
    if (p.target !== target || (target !== "edit" && (!sessionId || sessionId !== p.sessionId))) {
      return fail("Wrong profile DataModel or session.", "target_mismatch");
    }
    const client = target === "client";
    const kind = (p.action === "snapshot" ? p.view : p.action === "heap" ? "heap" : "recording") as ProfileKind;
    const prior = this.recording.get(target);
    if (prior && Date.now() - prior.start >= (prior.seconds + 120) * 1000) this.recording.delete(target);
    if (kind !== "recording" && kind !== "stats" && this.recording.has(target)) {
      return fail("Stop the recording before an expensive snapshot.", "profile_busy");
    }
    const report: ProfileReport = { target, kind, capturedAt: Date.now(), sections: {}, notes: ["Mock Studio, simulated measurements."] };
    let match = String(p.match ?? "").toLowerCase();
    const add = (key: string, name: string, value: number, unit: string, detail?: string) => {
      const rows = `${name} ${detail ?? ""}`.toLowerCase().includes(match) ? [{ name, value, detail }] : [];
      report.sections[key] = { rows, matched: rows.length, unit };
    };
    const reading = (atMs: number, clicks: number) => ({
      atMs, stats: { InstanceCount: 300 + clicks, ...(client ? { SceneTriangleCount: 3200 } : {}) },
      memoryTracking: true, memory: { Process: 512, LuaHeap: 10 + clicks },
    });
    const source = client ? "Players.<player>.PlayerScripts.Menu" : "ServerScriptService.Match";
    if (kind === "recording") {
      if (target === "edit") return fail("Start a playtest first.", "no_playtest");
      if (p.action === "start") {
        if (this.recording.has(target)) return fail("Recording already active.", "profile_busy");
        this.recording.set(target, {
          id: String(p.id), start: Date.now(), seconds: Number(p.seconds ?? 120), budgetMs: Number(p.budgetMs ?? 1000 / 60),
          scripts: p.scripts === true, microprofiler: p.microprofiler === true, marks: [], clicks: this.clicks, match,
        });
      }
      const active = this.recording.get(target);
      if (!active || active.id !== p.id) return fail("No such recording.", "profile_expired");
      const elapsedMs = Math.min(Date.now() - active.start, active.seconds * 1000);
      const state = elapsedMs >= active.seconds * 1000 ? "ready" : "recording";
      if (p.action === "cancel" || p.action === "stop") this.recording.delete(target);
      if (p.action === "mark") {
        if (state === "ready") return fail("Sampling ended. Call stop to read it.", "profile_finished");
        if (active.marks.length >= 32) return fail("Use up to 32 named marks.", "invalid_arguments");
        active.marks.push({ label: String(p.label), frame: 10, atMs: 160 });
      }
      if (p.action !== "stop") return { success: true, data: {
        id: active.id, target, frames: 0, elapsedMs, state: p.action === "cancel" ? "cancelled" : state,
        scripts: active.scripts, microprofiler: active.microprofiler, notes: report.notes,
      } };
      const stalled = client && this.clicks > active.clicks;
      let time = 0;
      const frames = Array.from({ length: 60 }, (_, i): ProfileFrame => {
        const interval = stalled && i >= 10 && i < 15 ? 50 : 16;
        time += interval;
        return client ? [time, interval, 2, 1, 3, 4] : [time, interval, 1, 2];
      });
      match = active.match;
      Object.assign(report, {
        frames, elapsedMs: time, budgetMs: active.budgetMs, marks: active.marks, scripts: active.scripts,
        microprofiler: active.microprofiler, readings: [reading(0, active.clicks), reading(time, this.clicks)],
        reason: state === "ready" ? "time limit" : "stopped",
      });
      if (active.scripts) {
        report.scriptWindow = { startMs: active.start, endMs: active.start + time, frequencyHz: 1000 };
        add("scriptSelf", `${source}:12 update`, stalled ? 200 : 4, "ms/s");
        add("scriptCpu", `${source}:12 update`, stalled ? 210 : 6, "ms/s");
        add("scriptStacks", `${source}:12 update`, stalled ? 200 : 4, "ms/s", `Game > ${source}:12 update`);
      }
    } else if (kind === "heap") {
      add("ownership", `root > update:12 =${source}`, 4096, "bytes");
      add("roots", "Menu (Frame)", 1 + this.clicks, "instances", `table <- update:12 =${source} (upvalue)`);
    } else if (kind !== "microprofiler") {
      report.readings = [reading(0, this.clicks)];
      if (kind === "memory") {
        if (!p.section || p.section === "retained") add("retained", `${source} / Frame`, 1 + this.clicks, "instances");
        if (!p.section || p.section === "scripts") add("scripts", source, 4096 * (1 + this.clicks), "bytes");
      }
      if (kind === "scene" && target !== "server" && (!p.section || p.section === "triangles" || p.section === "draws")) {
        add("triangles", "Opaque", 3200, "triangles");
        add("draws", "Opaque", 24, "draws");
      }
      if (kind === "scene") {
        if (!p.section || p.section === "audio") add("audio", "Menu sound", 4096, "bytes", "2 owners: Menu.Open, Menu.Close");
        if (!p.section || p.section === "animations") add("animations", "Walk", 16384, "bytes");
        if (!p.section || p.section === "collision") add("collision", "Ground", 1, "reported size");
      }
      if (kind !== "stats" && (!p.section || p.section === "instances")) add("instances", "UI / Frame", 5 + this.clicks, "instances");
    }
    if (report.microprofiler || kind === "microprofiler") {
      if (p.frame != null && p.frame !== 21) return fail("No complete MicroProfiler frame with this ID.", "profile_unavailable");
      report.microWindow = { complete: 1, paused: 0, skipped: 0, medianMs: 50, worstFrame: 21, worstMs: 50, scopeFrame: 21 };
      add("microFrames", "21", 50, "ms");
      add("microLabels", "update / RBX Main", 20, "ms", "frame 21");
    }
    return { success: true, data: report };
  }

  private elements(root: string): MockElement[] {
    return [
      { kind: "button", path: `${root}.Menu.PlayButton`, class: "TextButton", text: "Play", x: 40, y: 40, width: 120, height: 40, visible: true },
      { kind: "textbox", path: `${root}.Menu.NameBox`, class: "TextBox", text: this.typed || "Your name", x: 40, y: 150, width: 200, height: 30, visible: true },
      { kind: "button", path: `${root}.Menu.HiddenButton`, class: "TextButton", text: "Secret", x: 300, y: 40, width: 80, height: 30, visible: false },
      { kind: "label", path: `${root}.Menu.Clicks`, class: "TextLabel", text: `Clicks: ${this.clicks}`, x: 40, y: 100, width: 200, height: 24, visible: true },
    ];
  }

  private scale(p: Record<string, unknown>): number {
    const imageWidth = Number(p.imageWidth), imageHeight = Number(p.imageHeight);
    if (imageWidth > 0 && imageHeight > 0 &&
        Math.abs(imageWidth / imageHeight - MOCK_VIEWPORT.width / MOCK_VIEWPORT.height) < 0.02) {
      return imageWidth / MOCK_VIEWPORT.width;
    }
    const maxSide = Number(p.maxSide) || 1280;
    return Math.min(1, maxSide / Math.max(MOCK_VIEWPORT.width, MOCK_VIEWPORT.height));
  }

  private read(contentId: string, maxSide: unknown): MockRuntimeResult {
    const source = this.contents.get(contentId);
    if (!source) return fail("Studio would not let Wright read the screenshot. (unknown temporary id)", "image_api_disabled");
    const limit = Math.min(2048, Math.max(256, Number(maxSide) || 1280));
    const native = this.small.has(contentId) ? { width: 256, height: 144 } : MOCK_VIEWPORT;
    const scale = Math.min(1, limit / Math.max(native.width, native.height));
    const width = Math.max(1, Math.round(native.width * scale));
    const height = Math.max(1, Math.round(native.height * scale));
    const pixels = Buffer.alloc(width * height * 4);
    const blue = source === "edit" ? 64 : 200;
    for (let y = 0; y < height; y++) {
      for (let x = 0; x < width; x++) {
        const at = (y * width + x) * 4;
        pixels[at] = Math.round((x / Math.max(1, width - 1)) * 255);
        pixels[at + 1] = Math.round((y / Math.max(1, height - 1)) * 255);
        pixels[at + 2] = blue;
        pixels[at + 3] = 255;
      }
    }
    const captureId = `capture-${this.nextId++}`;
    this.captures.set(captureId, pixels);
    while (this.captures.size > 3) this.captures.delete(this.captures.keys().next().value!);
    return { success: true, data: {
      captureId, width, height, nativeWidth: native.width, nativeHeight: native.height, bytes: pixels.length,
    } };
  }

  private begin(mode: string): MockRuntimeResult {
    const contentId = `rbxtemp://mock-${this.nextId++}`;
    this.contents.set(contentId, mode);
    if (this.smallCaptures > 0) { this.smallCaptures--; this.small.add(contentId); }
    return { success: true, data: { contentId, viewportWidth: MOCK_VIEWPORT.width, viewportHeight: MOCK_VIEWPORT.height } };
  }

  /**
   * Handle one command, or return undefined when it is not one of these.
   * `mode` is the DataModel answering; `peer` is true for the edit DataModel
   * connected beside a playtest.
   */
  handle(command: string, p: Record<string, unknown>, context: { mode: string; peer: boolean }): MockRuntimeResult | undefined {
    const running = context.mode !== "edit";
    const needsClient = (): MockRuntimeResult | null => context.mode === "play" ? null
      : fail('No player has joined this playtest, so there is no client to use. Run mode has none; start the playtest in "play" mode.', "no_client");

    switch (command) {
      case "capture_screenshot": {
        if (running) return fail("capture_screenshot is for edit mode.", "wrong_data_model");
        if (p.lookAt === "Workspace.Missing") return fail("Instance not found: Workspace.Missing");
        const begun = this.begin("edit");
        const result = this.read((begun.data as { contentId: string }).contentId, p.maxSide);
        return { ...result, data: { ...(result.data as object), viewportWidth: MOCK_VIEWPORT.width, viewportHeight: MOCK_VIEWPORT.height,
          ...(typeof p.lookAt === "string" && p.lookAt ? { lookAt: p.lookAt } : {}), ...(p.hideUi === true ? { uiHidden: true } : {}),
          ...(p.orientation ? { orientation: p.orientation } : {}) } };
      }
      case "capture_begin": {
        const hidden = (begun: MockRuntimeResult): MockRuntimeResult => p.hideUi === true ? { ...begun, data: { ...(begun.data as object), uiHidden: true } } : begun;
        if (!running) return hidden(this.begin("edit"));
        if (p.target === "client") { const blocked = needsClient(); if (blocked) return blocked; }
        return hidden(this.begin(context.mode));
      }
      case "capture_read":
        if (running) return fail("A running game cannot read screenshot pixels; the edit DataModel does that.", "wrong_data_model");
        return this.read(String(p.contentId ?? ""), p.maxSide);
      case "capture_chunk": {
        const pixels = this.captures.get(String(p.captureId ?? ""));
        if (!pixels) return fail("That screenshot is no longer held. Take it again.", "capture_expired");
        const offset = Math.floor(Number(p.offset) || 0);
        if (offset < 0 || offset >= pixels.length) return fail("Chunk offset is outside the screenshot.");
        const length = Math.min(Math.max(1, Math.floor(Number(p.length) || 768 * 1024)), 768 * 1024, pixels.length - offset);
        return { success: true, data: {
          offset, length, data: pixels.subarray(offset, offset + length).toString("base64"), done: offset + length >= pixels.length,
        } };
      }
      case "capture_release":
        this.captures.delete(String(p.captureId ?? ""));
        return { success: true, data: { released: true } };

      case "runtime_eval": {
        if (!running) return fail("No playtest is running. Start one, then run the snippet again.", "no_playtest");
        const target = p.target === "client" ? "client" : "server";
        if (target === "client") { const blocked = needsClient(); if (blocked) return blocked; }
        const code = String(p.code ?? "");
        this.snippets.push({ target, code });
        const failure = /^\s*error\("([^"]*)"\)/.exec(code);
        if (failure) return { success: false, code: "luau_error", error: `Luau error: ${failure[1]}`, data: { output: [], returned: [], truncated: false } };
        return { success: true, data: { output: [`ran ${code.length} characters on the ${target}`], returned: [String(this.clicks)], truncated: false } };
      }

      case "send_input": {
        const blocked = needsClient(); if (blocked) return blocked;
        this.inputs.push({ ...p });
        if (p.kind === "key") {
          if (typeof p.key !== "string" || !/^[A-Za-z0-9]+$/.test(p.key)) return fail(`Unknown key "${String(p.key)}".`);
          return { success: true, data: { kind: "key", key: p.key, mode: p.mode ?? "press" } };
        }
        if (p.kind === "click") {
          const scale = this.scale(p);
          const x = Number(p.x) / scale, y = Number(p.y) / scale;
          if (!(x >= 0 && y >= 0 && x <= MOCK_VIEWPORT.width && y <= MOCK_VIEWPORT.height)) {
            return fail(`(${String(p.x)}, ${String(p.y)}) is outside the screenshot.`);
          }
          const hit = this.elements("PlayerGui").find((element) => element.visible && element.kind !== "label" &&
            x >= element.x && x <= element.x + element.width && y >= element.y && y <= element.y + element.height);
          if (hit?.path.endsWith("PlayButton")) this.clicks++;
          this.focused = hit?.kind === "textbox";
          return { success: true, data: { kind: "click", x: p.x, y: p.y, button: p.button ?? "left" } };
        }
        if (p.kind === "text") {
          if (!this.focused) return fail("No text box has focus. Click one first (ui_click), then type.", "no_focus");
          this.typed += String(p.text ?? "");
          return { success: true, data: { kind: "text", length: String(p.text ?? "").length, submitted: p.submit === true } };
        }
        return fail('kind must be "key", "click" or "text".');
      }

      case "ui_snapshot": {
        if (running) { const blocked = needsClient(); if (blocked) return blocked; }
        const root = running ? "PlayerGui" : "StarterGui";
        const scale = this.scale(p);
        const filter = typeof p.filter === "string" && p.filter ? p.filter.toLowerCase() : null;
        const all = this.elements(root);
        const visible = all.filter((element) => element.visible)
          .filter((element) => !filter || element.path.toLowerCase().includes(filter) || (element.text ?? "").toLowerCase().includes(filter));
        const ordered = [...visible.filter((element) => element.kind !== "label"), ...visible.filter((element) => element.kind === "label")];
        return { success: true, data: {
          root,
          elements: ordered.slice(0, Number(p.limit) || 80).map(({ visible: _visible, ...element }) => ({
            ...element,
            x: Math.round(element.x * scale), y: Math.round(element.y * scale),
            width: Math.round(element.width * scale), height: Math.round(element.height * scale),
          })),
          total: visible.length,
          hiddenOrOffScreen: all.length - all.filter((element) => element.visible).length,
          imageWidth: Math.round(MOCK_VIEWPORT.width * scale),
          imageHeight: Math.round(MOCK_VIEWPORT.height * scale),
        } };
      }

      case "ui_layout_check": {
        if (running) return fail("ui_layout_check lays the UI out in the edit window. Stop the playtest first.", "playtest_active");
        const path = typeof p.path === "string" && p.path ? p.path : "StarterGui.Menu";
        if (path !== "StarterGui.Menu" && !path.startsWith("StarterGui.Menu.")) return fail(`Instance not found: ${path}`);
        const sizes = Array.isArray(p.sizes) ? p.sizes as Array<{ name: string; width: number; height: number; touch: boolean }> : [];
        if (!sizes.length) return fail("Missing sizes.");
        const shown = this.elements("StarterGui").filter((element) => element.visible);
        return { success: true, data: { guis: ["StarterGui.Menu"], textMeasured: true, topBar: 58, sizes: sizes.map((size) => {
          // The mock's controls keep their size on every screen, so only a touch screen finds them small.
          const issues = size.touch ? shown.filter((element) => element.kind !== "label" && Math.min(element.width, element.height) < 44)
            .map((element) => ({ kind: "small_target", path: element.path, class: element.class, text: element.text, width: element.width, height: element.height })) : [];
          return { ...size, elements: shown.length, issues, counts: issues.length ? { small_target: issues.length } : {}, offScreen: 0, offScreenPaths: [], truncated: false };
        }) } };
      }

      case "ui_click": {
        const blocked = needsClient(); if (blocked) return blocked;
        const elements = this.elements("PlayerGui");
        const wanted = typeof p.text === "string" ? p.text.toLowerCase() : null;
        const target = typeof p.path === "string" && p.path
          ? elements.find((element) => element.path === p.path || element.path === `PlayerGui.${String(p.path)}`)
          : elements.find((element) => element.kind !== "label" && element.visible && (element.text ?? "").toLowerCase() === wanted);
        if (!target) return fail("No UI element matches. Call ui_snapshot to see what is on screen.", "not_found");
        if (!target.visible) return fail(`${target.path} is hidden (it, or something it sits inside, is not visible), so a player could not click it.`, "hidden");
        this.inputs.push({ kind: "ui_click", path: target.path });
        if (target.path.endsWith("PlayButton")) this.clicks++;
        this.focused = target.kind === "textbox";
        const scale = this.scale(p);
        return { success: true, data: {
          path: target.path, class: target.class, text: target.text,
          x: Math.round((target.x + target.width / 2) * scale), y: Math.round((target.y + target.height / 2) * scale),
        } };
      }
    }
    return undefined;
  }
}

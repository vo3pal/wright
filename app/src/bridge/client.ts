/**
 * HostClient — the frontend's single doorway to the host process.
 *
 * Transport is Tauri IPC: commands go out via the `host_send` command, host
 * frames arrive as `host-event` events (parsed JSON per NDJSON line). React
 * never opens a port or spawns a process.
 */

import { invoke } from "@tauri-apps/api/core";
import { listen } from "@tauri-apps/api/event";
import type { DemoHost } from "@/bridge/demoHost";
import { isDemoHostEnabled } from "@/bridge/demoMode";
import type { HostCommand, HostEvent } from "@/protocol/messages";
import { isTauriRuntime } from "@/lib/tauri";

type EventHandler = (event: HostEvent) => void;
type HostAck = Extract<HostEvent, { type: "ack" }>;

const PREVIEW_HOST_UNAVAILABLE =
  "The Wright backend is available only in the desktop app.";

/** Distributive Omit: preserves the HostCommand discriminated union. */
type CommandInput<T, K extends keyof never> = T extends unknown
  ? Omit<T, K>
  : never;

/** Each window is its own client; the label keeps their command ids apart. */
const WINDOW_TAG = typeof window === "undefined" ? "main"
  : (new URLSearchParams(window.location.search).get("window") || "main").slice(0, 40);
let counter = 0;
function nextId(): string {
  counter += 1;
  return `ui-${WINDOW_TAG}-${Date.now().toString(36)}-${counter}`;
}

class HostClient {
  private handlers = new Set<EventHandler>();
  private ackWaiters = new Map<
    string,
    {
      resolve: (event: HostAck) => void;
      timer: number;
      focusStudioAfterSuccess: boolean;
    }
  >();
  private startPromise: Promise<void> | null = null;
  /** Loaded on demand, so a production build never downloads the preview fixture. Commands queue on it in order. */
  private demoHost: Promise<DemoHost> | null = null;

  /** Subscribe to every host frame. Returns an unsubscribe function. */
  subscribe(handler: EventHandler): () => void {
    this.handlers.add(handler);
    return () => this.handlers.delete(handler);
  }

  /** Begin listening for host frames. Idempotent. */
  start(): Promise<void> {
    if (this.startPromise) return this.startPromise;
    this.startPromise = (async () => {
      if (isDemoHostEnabled()) {
        this.demoHost = import("@/bridge/demoHost").then(({ createDemoHost }) => {
          const host = createDemoHost();
          host.start((event) => this.dispatch(event));
          return host;
        });
        await this.demoHost;
        return;
      }
      // Vite/browser preview deliberately has no Tauri bridge. Keep the UI
      // renderable there while preserving the desktop-only IPC boundary.
      if (!isTauriRuntime()) return;
      await Promise.all([
        listen<HostEvent>("host-event", (event) => {
          this.dispatch(event.payload);
        }),
        listen<{ code: number | null; reason: string }>("host-exit", (event) => {
          this.dispatch({
            type: "error",
            message: `The Wright backend stopped (${event.payload.reason}). Restart it from Settings, or relaunch the app.`,
          });
        }),
      ]);
    })();
    return this.startPromise;
  }

  private dispatch(event: HostEvent): void {
    if (event.type === "ack") {
      const waiter = this.ackWaiters.get(event.id);
      if (waiter) {
        this.ackWaiters.delete(event.id);
        window.clearTimeout(waiter.timer);
        if (event.ok && waiter.focusStudioAfterSuccess) {
          void invoke("focus_roblox_studio")
            .then(() => waiter.resolve(event))
            .catch((error) => {
              const reason = error instanceof Error ? error.message : String(error);
              waiter.resolve({
                ...event,
                ok: false,
                error: `Studio selected the item, but its window could not be brought to the foreground: ${reason}`,
              });
            });
        } else {
          waiter.resolve(event);
        }
        return;
      }
    }
    for (const handler of this.handlers) {
      try {
        handler(event);
      } catch (error) {
        console.error("[wright] event handler failed", error);
      }
    }
  }

  /** Fire-and-forget command. */
  send(command: CommandInput<HostCommand, "id"> & { id?: string }): void {
    if (command.type === "select_instance") {
      void this.request(command)
        .then((ack) => {
          if (!ack.ok) console.error("[wright] Studio selection failed", ack.error);
        })
        .catch((error) => console.error("[wright] Studio selection failed", error));
      return;
    }

    const id = command.id ?? nextId();
    const outbound = { ...command, id } as HostCommand;
    if (this.demoHost) {
      void this.demoHost.then((host) => host.send(outbound));
      return;
    }
    if (!isTauriRuntime()) return;
    void invoke("host_send", { line: JSON.stringify(outbound) }).catch((error) => {
      console.error("[wright] host_send failed", error);
      const detail = error instanceof Error ? error.message : String(error);
      if (/host process is not running/i.test(detail)) {
        this.dispatch({
          type: "error",
          message: "The Wright host process is not running. Restart it from Settings, or relaunch the app.",
        });
      }
    });
  }

  /** Command with an acknowledgement waiter (bounded 15s). */
  request(
    command: CommandInput<HostCommand, "id"> & { id?: string },
    timeoutMs = 15_000,
  ): Promise<HostAck> {
    const id = command.id ?? nextId();
    if (!this.demoHost && !isTauriRuntime()) {
      return Promise.resolve({
        type: "ack",
        id,
        ok: false,
        error: PREVIEW_HOST_UNAVAILABLE,
      });
    }
    return new Promise((resolve, reject) => {
      const timer = window.setTimeout(() => {
        this.ackWaiters.delete(id);
        reject(new Error(`host command ${command.type} timed out`));
      }, timeoutMs);
      this.ackWaiters.set(id, {
        resolve,
        timer,
        focusStudioAfterSuccess:
          command.type === "select_instance" && !this.demoHost && isTauriRuntime(),
      });
      const outbound = { ...command, id } as HostCommand;
      if (this.demoHost) {
        void this.demoHost.then((host) => host.send(outbound));
        return;
      }
      void invoke("host_send", {
        line: JSON.stringify(outbound),
      }).catch((error) => {
        window.clearTimeout(timer);
        this.ackWaiters.delete(id);
        reject(error instanceof Error ? error : new Error(String(error)));
      });
    });
  }

  async restartHost(): Promise<void> {
    if (!isTauriRuntime()) return;
    await invoke("host_restart");
  }
}

export const hostClient = new HostClient();

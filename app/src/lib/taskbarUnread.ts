import { getCurrentWindow } from "@tauri-apps/api/window";
import { isTauriRuntime } from "./tauri";

async function overlayImage(count: number): Promise<Uint8Array> {
  const canvas = document.createElement("canvas");
  canvas.width = 64;
  canvas.height = 64;
  const context = canvas.getContext("2d");
  if (!context) throw new Error("Could not create taskbar badge");
  context.fillStyle = "#b4a1f5";
  context.beginPath();
  context.arc(32, 32, 30, 0, Math.PI * 2);
  context.fill();
  const label = count > 99 ? "99+" : String(count);
  context.fillStyle = "#241d33";
  context.font = `700 ${label.length === 1 ? 43 : label.length === 2 ? 35 : 27}px Arial, sans-serif`;
  context.textAlign = "center";
  context.textBaseline = "middle";
  context.fillText(label, 32, 34);
  const blob = await new Promise<Blob>((resolve, reject) => {
    canvas.toBlob((value) => value ? resolve(value) : reject(new Error("Could not encode taskbar badge")), "image/png");
  });
  return new Uint8Array(await blob.arrayBuffer());
}

let pending = Promise.resolve();

/** Windows needs an overlay icon; setBadgeCount is unsupported there. */
export function setTaskbarUnreadCount(count: number): void {
  if (!isTauriRuntime()) return;
  pending = pending.then(async () => {
    await getCurrentWindow().setOverlayIcon(count > 0 ? await overlayImage(count) : undefined);
  }).catch((error) => {
    console.warn("Could not update taskbar unread count", error);
  });
}

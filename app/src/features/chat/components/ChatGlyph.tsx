import { ClassIcon } from "@/lib/classIcon";

const STUDIO_GLYPHS = {
  read: "File",
  hierarchy: "DataModel",
  properties: "Configuration",
  search: "DebuggerWatch",
  scan: "ScriptDebugger",
  code: "Script",
  command: "CommandInstance",
  plan: "PluginMenu",
  bulk: "UIListLayout",
  group: "DataModel",
  ui: "ScreenGui",
  skill: "LuaSourceContainer",
  docs: "ScriptDocument",
  store: "MarketplaceService",
  folder: "Folder",
  upload: "StudioPublishService",
  move: "Handles",
  camera: "Camera",
  click: "Mouse",
  keyboard: "KeyboardService",
  package: "PackageLink",
  image: "Decal",
  mesh: "MeshPart",
  material: "MaterialVariant",
  animation: "Animation",
  timer: "TimerService",
} as const;

export type ChatGlyphName = keyof typeof STUDIO_GLYPHS;

export function ChatGlyph({ name }: { name: ChatGlyphName }) {
  return <ClassIcon className={STUDIO_GLYPHS[name]} decorative />;
}

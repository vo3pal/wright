import { createBrandRegistry } from "./modelIcons";

// Vite emits local SVG assets, so the picker needs no CDN requests and works
// under the desktop CSP/offline. New library icons join the registry on build.
const assets = import.meta.glob<string>([
  "/node_modules/@lobehub/icons-static-svg/icons/*.svg",
  "!/node_modules/@lobehub/icons-static-svg/icons/*-text*.svg",
  "!/node_modules/@lobehub/icons-static-svg/icons/*-brand*.svg",
], { eager: true, query: "?url&no-inline", import: "default" });

export const modelIconRegistry = createBrandRegistry(assets);

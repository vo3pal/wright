import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";
import { fileURLToPath } from "node:url";

export default defineConfig({
  plugins: [react(), tailwindcss()],
  resolve: {
    alias: {
      "@": fileURLToPath(new URL("./src", import.meta.url)),
      // These browser exports require document/DOMParser at module load.
      // Use their DOM-free implementations in both window and worker builds.
      "decode-named-character-reference": fileURLToPath(new URL("./node_modules/decode-named-character-reference/index.js", import.meta.url)),
      "hast-util-from-html-isomorphic": fileURLToPath(new URL("./node_modules/hast-util-from-html-isomorphic/index.js", import.meta.url)),
    },
  },
  // Tauri dev expects a fixed port and no auto-open.
  server: {
    port: 1420,
    strictPort: true,
    host: "127.0.0.1",
  },
  build: {
    target: "es2022",
    chunkSizeWarningLimit: 1200,
  },
  // Tauri exposes env through import.meta.env; keep default prefixes.
  clearScreen: false,
});

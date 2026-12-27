import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import "@fontsource-variable/geist";
import "@fontsource-variable/geist-mono/wght.css";
import App from "./App";
import { hostClient } from "./bridge/client";
import { ContextMenuLayer } from "./features/shell/ContextMenuLayer";
import { installExternalLinkHandler } from "./lib/externalLinks";
import "./styles/base.css";
import "./features/chat/cards/devforum.css";

// Apply the persisted theme before first paint to avoid a flavor flash.
try {
  document.documentElement.dataset.theme =
    localStorage.getItem("wright.theme") === "latte" ? "latte" : "mocha";
} catch {
  document.documentElement.dataset.theme = "mocha";
}

// Register host IPC listeners in parallel with React's initial mount.
void hostClient.start();
installExternalLinkHandler();

createRoot(document.getElementById("root")!).render(
  <StrictMode>
    <App />
    <ContextMenuLayer />
  </StrictMode>,
);

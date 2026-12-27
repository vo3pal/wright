/**
 * The dialogs the app menu's Help opens: every keyboard shortcut in one list,
 * and what this copy of Wright is.
 */
import appIconUrl from "../../../src-tauri/icons/64x64.png";
import { version } from "../../../package.json";
import { isTauriRuntime } from "@/lib/tauri";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useUiStore } from "@/state/uiStore";
import { Modal } from "@/ui/Modal";
import { CommandsDialog, StatusDialog } from "./CommandDialogs";

type Shortcut = [action: string, keys: string];

function shortcutGroups(sendWithCtrl: boolean): Array<{ title: string; shortcuts: Shortcut[] }> {
  return [
    { title: "General", shortcuts: [
      ["Search chats", "Ctrl K"],
      ["Show or hide the sidebar", "Ctrl B"],
      ["Settings", "Ctrl ,"],
      ["Keyboard shortcuts", "Ctrl /"],
      ...(isTauriRuntime() ? [["Zoom in", "Ctrl +"], ["Zoom out", "Ctrl -"], ["Reset zoom", "Ctrl 0"]] as Shortcut[] : []),
    ] },
    { title: "Panes", shortcuts: [
      ["Split right", "Ctrl \\"],
      ["Split down", "Ctrl Shift \\"],
      ["New tab", "Ctrl T"],
      ["Close tab or pane", "Ctrl W"],
      ["Next or previous pane", "Ctrl Alt → ←"],
      ["Go to pane 1 to 9", "Ctrl 1–9"],
      ["Show or hide changes", "Ctrl Shift G"],
      ["Show or hide the plan", "Ctrl Shift P"],
    ] },
    { title: "Chats in the sidebar", shortcuts: [
      ["Open to the right", "Ctrl Click"],
      ["Open in a new tab", "Middle-click"],
    ] },
    { title: "Composer", shortcuts: [
      ["Send", sendWithCtrl ? "Ctrl Enter" : "Enter"],
      ["Send now while running", sendWithCtrl ? "Ctrl Shift Enter" : "Ctrl Enter"],
      ["New line", sendWithCtrl ? "Enter" : "Shift Enter"],
      ["Commands", "/"],
      ["Mention from Studio", "@"],
      ["Start or finish dictation", "Ctrl Shift M"],
    ] },
  ];
}

function ShortcutsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const sendKey = usePreferencesStore((state) => state.sendKey);
  return <Modal open={open} onClose={onClose} title="Keyboard shortcuts" width={460}>
    <div className="shortcut-list">
      {shortcutGroups(sendKey === "mod-enter").map((group) => <section key={group.title} className="shortcut-group">
        <h3>{group.title}</h3>
        {group.shortcuts.map(([action, keys]) => <div key={action} className="shortcut-row">
          <span>{action}</span>
          <span className="shortcut-keys">{keys.split(" ").map((key, index) => <kbd key={index}>{key}</kbd>)}</span>
        </div>)}
      </section>)}
    </div>
  </Modal>;
}

function AboutDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  const info = useConnectionStore((state) => state.connection.status === "connected" ? state.connection.info : null);
  return <Modal open={open} onClose={onClose} title="About Wright" width={420}>
    <div className="about-head">
      <img src={appIconUrl} alt="" aria-hidden width={40} height={40} />
      <div><strong>Wright</strong><span>Version {version}</span></div>
    </div>
    <dl className="sidebar-project-details">
      <div><dt>Studio plugin</dt><dd>{info?.pluginVersion ? `v${info.pluginVersion.replace(/^v/i, "")}` : "Not connected"}</dd></div>
      {info?.studioVersion && <div><dt>Roblox Studio</dt><dd>{info.studioVersion}</dd></div>}
      <div><dt>Licence</dt><dd>MIT</dd></div>
    </dl>
  </Modal>;
}

export function AppDialogs() {
  const dialog = useUiStore((state) => state.appDialog);
  const setAppDialog = useUiStore((state) => state.setAppDialog);
  const chat = useUiStore((state) => state.appDialogChat);
  const close = () => setAppDialog(null);
  return <>
    <ShortcutsDialog open={dialog === "shortcuts"} onClose={close} />
    <AboutDialog open={dialog === "about"} onClose={close} />
    <StatusDialog open={dialog === "status"} chat={chat} onClose={close} />
    <CommandsDialog open={dialog === "commands"} onClose={close} />
  </>;
}

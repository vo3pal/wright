/**
 * The dialogs two slash commands open in a chat that has nothing in it yet:
 * /status says what the chat is running on, and /help lists every command.
 * In a chat with messages the same answers go into the chat instead.
 */
import { useEffect, useState } from "react";
import { hostClient } from "@/bridge/client";
import { usePromptCommands } from "@/features/composer/promptCommands";
import { LOCAL_COMMANDS, type SlashCommandInfo } from "@/features/composer/slashModel";
import { useComposerStore } from "@/state/composerStore";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import type { DialogChat } from "@/state/uiStore";
import { Modal } from "@/ui/Modal";
import { statusRows, type StatusRow } from "./statusRows";

export function StatusList({ rows }: { rows: readonly StatusRow[] }) {
  return <dl className="sidebar-project-details status-details selectable">
    {rows.map((row) => <div key={row.label}>
      <dt>{row.label}</dt>
      <dd>{row.value}{row.details?.map((line) => <span key={line}>{line}</span>)}</dd>
    </div>)}
  </dl>;
}

export function StatusDialog({ open, chat, onClose }: { open: boolean; chat: DialogChat | null; onClose: () => void }) {
  // The rows read the stores directly; these keep the open dialog in step with them.
  useThreadsStore((state) => state);
  useConnectionStore((state) => state);
  useComposerStore((state) => state.access);
  usePreferencesStore((state) => state.accessMode);
  const [now, setNow] = useState(Date.now);

  // The plan's numbers are asked for again each time, as the account menu does.
  useEffect(() => {
    if (!open) return;
    setNow(Date.now());
    if (useConnectionStore.getState().hostAlive) void hostClient.request({ type: "get_usage", refresh: true }, 30_000).catch(() => undefined).finally(() => setNow(Date.now()));
  }, [open]);

  return <Modal open={open} onClose={onClose} title="Status" width={480}>
    {open && <StatusList rows={statusRows(chat, now)} />}
  </Modal>;
}

const GROUP_ORDER = ["Chat", "Panels and settings", "Studio"] as const;

/** Every command: the app's own, then the ones the host knows (prompts, the user's files, skills). */
export function CommandList() {
  const known = usePromptCommands((state) => state.commands);
  useEffect(() => { void usePromptCommands.getState().refresh(); }, []);
  const from = (source: SlashCommandInfo["source"]) => known.filter((command) => command.source === source);
  const groups: Array<{ title: string; commands: readonly SlashCommandInfo[] }> = [
    ...GROUP_ORDER.map((title) => ({ title, commands: LOCAL_COMMANDS.filter((command) => !("hidden" in command && command.hidden) && command.group === title) })),
    { title: "Prompts sent to the agent", commands: from("prompt") },
    { title: "Your commands", commands: from("custom") },
    { title: "Skills", commands: from("skill") },
  ].filter((group) => group.commands.length > 0);
  return <div className="shortcut-list">
    <p className="command-list-note">Type / at the start of a message. Tab completes a command, Enter runs it.</p>
    {groups.map((group) => <section key={group.title} className="shortcut-group">
      <h3>{group.title}</h3>
      {group.commands.map((command) => <div key={command.name} className="shortcut-row command-row">
        <span className="command-row-name">/{command.name}{command.argumentHint && <span> {command.argumentHint}</span>}</span>
        <span className="command-row-detail">{command.description}</span>
      </div>)}
    </section>)}
  </div>;
}

export function CommandsDialog({ open, onClose }: { open: boolean; onClose: () => void }) {
  return <Modal open={open} onClose={onClose} title="Commands" width={520}>
    {open && <CommandList />}
  </Modal>;
}

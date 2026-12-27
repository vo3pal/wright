/**
 * What the app's own slash commands do, and which of them a chat can use right
 * now. Their names and descriptions live in slashModel, which stays pure; this
 * file is the part that touches the stores and the host.
 */
import { invoke } from "@tauri-apps/api/core";
import { hostClient } from "@/bridge/client";
import { SETTINGS_CATEGORIES } from "@/features/settings/settingsCatalog";
import { statusRows } from "@/features/shell/statusRows";
import { useLayoutStore } from "@/features/workspace/layoutStore";
import { isTauriRuntime } from "@/lib/tauri";
import { MAX_COMPACT_INSTRUCTIONS_CHARS, MAX_GOAL_CHARS, type AccessMode, type HostCommand, type ThreadGoal } from "@/protocol/messages";
import { goalStatusLine } from "./GoalBar";
import { useCommandLog } from "@/state/commandLogStore";
import { useConnectionStore } from "@/state/connectionStore";
import { resolveSignatureCommand, useSignatureStore } from "@/state/signatureStore";
import { useThreadsStore } from "@/state/threadsStore";
import { useUiStore, type SettingsSection } from "@/state/uiStore";
import { LOCAL_COMMANDS, type LocalCommandName, type SlashChoice, type SlashCommandInfo } from "./slashModel";

/** The chat a command was typed in. */
export interface SlashContext {
  /** Null for a chat that has not sent its first message. */
  threadId: string | null;
  projectId?: string;
  /** A task is running in this chat. */
  running: boolean;
  /** A message is waiting to run in this chat. */
  queued: boolean;
  /** "chatgpt", "claude-code", "openrouter" and so on. */
  providerKind: string;
  /** The chat's goal, when it has one. */
  goal?: ThreadGoal;
  /** The mode this chat's next run would use. */
  access: AccessMode;
  /** The chat shows a transcript, so an answer can go into it instead of a dialog. */
  inline: boolean;
  /** The chat to act on, created first when nothing has been sent in it yet. */
  openThread: () => Promise<{ threadId: string; created: boolean }>;
}

/** What a command answers: one line, a view to put in the chat, or nothing. It throws to say why it did not run. */
export type CommandOutput = string | { view: "status" | "commands" } | void;

type Handler = (context: SlashContext, argument: string) => Promise<CommandOutput> | CommandOutput;

type Request = HostCommand extends infer Command ? Command extends { id: string } ? Omit<Command, "id"> : never : never;

async function ask(command: Request, failure: string) {
  const ack = await hostClient.request(command);
  if (!ack.ok) throw new Error(ack.error ?? failure);
  return ack;
}

const SETTINGS_CHOICES: SlashChoice[] = SETTINGS_CATEGORIES.map((category) => ({
  value: category.label.toLowerCase(),
  description: category.description,
}));

/** A settings page by the name on its tab, its id, or the start of either. */
function settingsSection(typed: string): SettingsSection | undefined {
  const wanted = typed.trim().toLowerCase();
  const names = (category: (typeof SETTINGS_CATEGORIES)[number]) => [category.label.toLowerCase(), category.id];
  return (SETTINGS_CATEGORIES.find((category) => names(category).includes(wanted))
    ?? SETTINGS_CATEGORIES.find((category) => names(category).some((name) => name.startsWith(wanted))))?.id;
}

/** Settings opens on the next frames; the rules box is focused once it is there. */
function focusProjectRules(attempt = 0): void {
  const field = document.querySelector<HTMLTextAreaElement>('textarea[aria-label="Project rules"]');
  if (field) {
    field.scrollIntoView({ block: "center" });
    field.focus();
  } else if (attempt < 30) {
    requestAnimationFrame(() => focusProjectRules(attempt + 1));
  }
}

const HANDLERS: Record<LocalCommandName, Handler> = {
  new: ({ projectId }) => {
    useThreadsStore.getState().startNewChat(projectId!);
  },
  rename: async ({ threadId }, title) => {
    if (!title) throw new Error("Type the new title after /rename.");
    await ask({ type: "rename_thread", threadId: threadId!, title }, "Wright could not rename this chat.");
    return "Chat renamed.";
  },
  stop: async ({ threadId }) => {
    await ask({ type: "stop", threadId: threadId! }, "Wright could not stop that task.");
  },
  status: ({ threadId, projectId, inline }) => {
    if (inline) return { view: "status" };
    useUiStore.getState().setAppDialog("status", { threadId, projectId });
  },
  compact: async ({ threadId }, instructions) => {
    if (instructions.length > MAX_COMPACT_INSTRUCTIONS_CHARS) throw new Error(`Keep what to keep under ${MAX_COMPACT_INSTRUCTIONS_CHARS.toLocaleString()} characters.`);
    await ask({ type: "compact_thread", threadId: threadId!, ...(instructions ? { instructions } : {}) }, "Wright could not compact this chat.");
  },
  goal: async (context, argument) => {
    const { goal, access } = context;
    if (!argument) return goal ? `Goal: ${goal.objective} (${goalStatusLine(goal)})` : "No goal is set. Type /goal and what you want done.";
    const word = argument.toLowerCase();
    if (word === "pause" || word === "resume" || word === "clear") {
      if (!context.threadId || !goal) throw new Error("This chat has no goal.");
      await ask({ type: "goal", threadId: context.threadId, action: word, access }, "Wright could not change the goal.");
      return word === "clear" ? "Goal cleared." : word === "pause" ? "Goal paused. A run in progress finishes its step." : undefined;
    }
    if (argument.length > MAX_GOAL_CHARS) throw new Error(`Keep the goal under ${MAX_GOAL_CHARS.toLocaleString()} characters. Put longer instructions in a script or note and point the goal at it.`);
    const { threadId, created } = await context.openThread();
    try {
      await ask({ type: "goal", threadId, action: "set", objective: argument, access }, "Wright could not set that goal.");
    } catch (error) {
      // A chat made only to hold this goal does not stay behind empty.
      if (created) void hostClient.request({ type: "delete_thread", threadId }).catch(() => {});
      throw error;
    }
    if (created) useThreadsStore.getState().selectThread(threadId);
  },
  changes: () => {
    useLayoutStore.getState().toggleSidePanel("changes");
  },
  plan: () => {
    useLayoutStore.getState().toggleSidePanel("plan");
  },
  tasks: () => {
    useLayoutStore.getState().toggleSidePanel("tasks");
  },
  settings: (_context, typed) => {
    const section = typed ? settingsSection(typed) : undefined;
    if (typed && !section) throw new Error(`There is no "${typed}" page in Settings. The pages are ${SETTINGS_CHOICES.map((choice) => choice.value).join(", ")}.`);
    useUiStore.getState().openSettings(section);
  },
  rules: () => {
    useUiStore.getState().openSettings("agent");
    focusProjectRules();
  },
  help: ({ threadId, projectId, inline }) => {
    if (inline) return { view: "commands" };
    useUiStore.getState().setAppDialog("commands", { threadId, projectId });
  },
  studio: async () => {
    // Tauri rejects with a plain string.
    await invoke("focus_roblox_studio").catch((error: unknown) => { throw new Error(error instanceof Error ? error.message : String(error)); });
  },
  resync: async () => {
    const ack = await ask({ type: "resync_studio" }, "Studio did not answer.");
    const state = ack.data as { mode?: string; targetVerified?: boolean } | undefined;
    return `Studio answered: ${state?.mode ?? "unknown"} mode, edits ${state?.targetVerified ? "allowed" : "paused"}.`;
  },
  uploads: async () => {
    await ask({ type: "open_uploads_folder" }, "Wright could not open the uploads folder.");
    return "Opened the uploads folder.";
  },
  signature: (_context, argument) => {
    const store = useSignatureStore.getState();
    const outcome = resolveSignatureCommand(store.signature, argument);
    if ("error" in outcome) throw new Error(outcome.error);
    store.setSignature(outcome.next);
    return outcome.message;
  },
};

/** Why a command cannot run in this chat right now, if it cannot. */
function unavailable(name: LocalCommandName, context: SlashContext): string | undefined {
  switch (name) {
    case "new": return context.projectId ? undefined : "Open a place in Studio first.";
    case "rename": return context.threadId ? undefined : "This chat has no messages yet.";
    case "stop": return context.threadId && context.running ? undefined : "Nothing is running in this chat.";
    case "compact":
      if (context.providerKind === "claude-code") return "Claude Code keeps this chat's context itself and compacts it when needed.";
      if (context.providerKind === "antigravity") return "Antigravity keeps this chat's context itself and compacts it when needed.";
      if (!context.threadId) return "This chat has no messages yet.";
      if (context.running) return "Wait for the task to finish, or stop it first.";
      return context.queued ? "A message is waiting to run in this chat." : undefined;
    default: return undefined;
  }
}

/** What the user may do to the goal as it stands. Reaching it and blocking it are the agent's to report. */
function goalChoices(goal: ThreadGoal | undefined): SlashChoice[] {
  if (!goal) return [];
  return [
    ...(goal.status === "active" ? [{ value: "pause", description: "Start no further run until you resume" }] : []),
    ...(goal.status === "paused" || goal.status === "blocked" ? [{ value: "resume", description: "Carry on toward the goal" }] : []),
    { value: "clear", description: "Remove the goal" },
  ];
}

/** The app's commands as the menu lists them for one chat. */
export function localSlashCommands(context: SlashContext): SlashCommandInfo[] {
  return LOCAL_COMMANDS
    // Only the desktop app can bring another window forward.
    .filter((command) => command.name !== "studio" || isTauriRuntime())
    .map((command) => ({
      ...command,
      unavailable: unavailable(command.name, context),
      ...(command.name === "settings" ? { choices: SETTINGS_CHOICES } : {}),
      ...(command.name === "goal" ? { choices: goalChoices(context.goal) } : {}),
    }));
}

/** Run one of the app's commands. Resolves with what to show, or nothing; rejects with the reason it did not run. */
export async function runLocalCommand(name: LocalCommandName, context: SlashContext, argument: string): Promise<CommandOutput> {
  const reason = unavailable(name, context);
  if (reason) throw new Error(reason);
  return HANDLERS[name](context, argument);
}

/**
 * Put a command's answer into the chat it was typed in, after `afterRunId`
 * (the newest turn when it ran). A failure is its reason. /status asks for the
 * plan's usage again and fills its rows in once that answers.
 */
export function postCommandAnswer(threadId: string, projectId: string | undefined, text: string, afterRunId: string | null, output: Exclude<CommandOutput, void> | Error): void {
  const log = useCommandLog.getState();
  if (output instanceof Error) {
    log.add(threadId, { text, afterRunId, result: { kind: "text", text: output.message || "That command could not run.", failed: true } });
  } else if (typeof output === "string") {
    log.add(threadId, { text, afterRunId, result: { kind: "text", text: output } });
  } else if (output.view === "commands") {
    log.add(threadId, { text, afterRunId, result: { kind: "commands" } });
  } else {
    const chat = { threadId, projectId };
    const refreshing = useConnectionStore.getState().hostAlive;
    const id = log.add(threadId, { text, afterRunId, result: { kind: "status", rows: statusRows(chat), refreshing } });
    if (refreshing) {
      void hostClient.request({ type: "get_usage", refresh: true }, 30_000).catch(() => undefined)
        .finally(() => useCommandLog.getState().update(threadId, id, { kind: "status", rows: statusRows(chat) }));
    }
  }
}

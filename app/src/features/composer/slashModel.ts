/**
 * Slash commands in the composer: when a message is a command being typed,
 * which commands match it, and what a sent message asks for. Pure, so the same
 * rules run in tests without a window.
 *
 * A command is recognised only at the very start of the message. Everything
 * after its name is its argument. A name nobody knows is an ordinary message.
 */

/** Where a command comes from: the app, the chat's session, or a prompt sent to the agent. */
export type SlashSource = "app" | "session" | "prompt" | "custom" | "skill";

/** One fixed answer a command accepts after its name. */
export interface SlashChoice {
  value: string;
  description?: string;
}

export interface SlashCommandInfo {
  name: string;
  aliases?: readonly string[];
  description: string;
  /** "<title>" for a required argument, "[focus]" for an optional one. */
  argumentHint?: string;
  source: SlashSource;
  choices?: readonly SlashChoice[];
  /** Why it cannot run right now. Listed, but not runnable. */
  unavailable?: string;
  /** Hidden from the "/" menu and /help, but runnable when typed directly. */
  hidden?: boolean;
}

export interface LocalCommand {
  name: string;
  aliases?: readonly string[];
  description: string;
  argumentHint?: string;
  source: "app" | "session";
  /** Heading it is listed under in the command list. */
  group: "Chat" | "Panels and settings" | "Studio";
  /** Hidden from the "/" menu and /help, but runnable when typed directly. */
  hidden?: boolean;
}

/**
 * Commands the app answers itself, in the order a bare "/" lists them. The
 * host reserves these names (RESERVED_COMMAND_NAMES in src/host/commands.ts),
 * so a prompt, a skill or a file of the user's can never take one.
 */
export const LOCAL_COMMANDS = [
  { name: "new", description: "Start a new chat in this place", source: "app", group: "Chat" },
  { name: "rename", argumentHint: "<title>", description: "Rename this chat", source: "app", group: "Chat" },
  { name: "stop", description: "Stop the task running in this chat", source: "app", group: "Chat" },
  { name: "status", aliases: ["usage"], description: "Model, context, Studio and plan usage for this chat", source: "app", group: "Chat" },
  { name: "compact", argumentHint: "[what to keep]", description: "Summarise this chat's context to free room", source: "session", group: "Chat" },
  { name: "goal", argumentHint: "[objective]", description: "Keep working until an objective is reached", source: "session", group: "Chat" },
  { name: "changes", description: "Show or hide what this chat changed", source: "app", group: "Panels and settings" },
  { name: "plan", description: "Show or hide this game's plan", source: "app", group: "Panels and settings" },
  { name: "tasks", description: "Show or hide this chat's task list", source: "app", group: "Panels and settings" },
  { name: "settings", argumentHint: "[section]", description: "Open Settings", source: "app", group: "Panels and settings" },
  { name: "rules", description: "Edit the project rules sent with every request", source: "app", group: "Panels and settings" },
  { name: "help", description: "List every command", source: "app", group: "Panels and settings" },
  { name: "studio", description: "Switch to Roblox Studio", source: "app", group: "Studio" },
  { name: "resync", description: "Ask Studio for its real state again", source: "app", group: "Studio" },
  { name: "uploads", description: "Open the folder upload_asset reads from", source: "app", group: "Studio" },
  { name: "signature", aliases: ["sig"], argumentHint: "[text | off]", description: "Append a signature to every message you send", source: "app", group: "Chat", hidden: true },
] as const satisfies readonly LocalCommand[];

export type LocalCommandName = (typeof LOCAL_COMMANDS)[number]["name"];

export function isLocalCommand(name: string): name is LocalCommandName {
  return LOCAL_COMMANDS.some((command) => command.name === name);
}

/** What is being typed: a command's name, or its argument. */
export interface SlashState {
  stage: "name" | "argument";
  /** The name as typed so far, lower case, without the slash. */
  name: string;
  /** The text that filters the list: the name up to the caret, or the argument up to the caret. */
  query: string;
  /** The range of the message a chosen entry replaces. */
  start: number;
  end: number;
}

const NAME_SO_FAR = /^[a-z0-9-]*$/i;

export function activeSlash(text: string, caret: number | null): SlashState | null {
  if (caret === null || caret < 1 || !text.startsWith("/")) return null;
  const newline = text.indexOf("\n");
  const lineEnd = newline < 0 ? text.length : newline;
  if (caret > lineEnd) return null;
  const line = text.slice(0, lineEnd);
  const gap = line.search(/\s/);
  const nameEnd = gap < 0 ? line.length : gap;
  const name = line.slice(1, nameEnd);
  // "/Workspace/Part looks wrong" is a path, not a command.
  if (!NAME_SO_FAR.test(name)) return null;
  if (caret <= nameEnd) return { stage: "name", name: name.toLowerCase(), query: line.slice(1, caret).toLowerCase(), start: 0, end: nameEnd };
  if (!name) return null;
  const rest = line.slice(nameEnd);
  const argumentStart = nameEnd + rest.length - rest.trimStart().length;
  if (caret < argumentStart) return null;
  return { stage: "argument", name: name.toLowerCase(), query: line.slice(argumentStart, caret), start: argumentStart, end: lineEnd };
}

export function findCommand<T extends { name: string; aliases?: readonly string[] }>(name: string, commands: readonly T[]): T | undefined {
  const wanted = name.toLowerCase();
  return commands.find((command) => command.name === wanted) ?? commands.find((command) => command.aliases?.includes(wanted));
}

const SOURCE_ORDER: Record<SlashSource, number> = { app: 0, session: 0, prompt: 1, custom: 2, skill: 3 };

/**
 * Commands matching what was typed, best first: the exact name, names that
 * start with it, aliases, then names that contain it. A bare "/" lists every
 * command except skills, which appear once letters match one.
 */
export function matchCommands<T extends SlashCommandInfo>(query: string, commands: readonly T[]): T[] {
  const visible = commands.filter((command) => !command.hidden);
  const typed = query.toLowerCase();
  if (!typed) return visible.filter((command) => command.source !== "skill");
  const ranked = visible.flatMap((command, index) => {
    const aliases = command.aliases ?? [];
    const rank = command.name === typed ? 0
      : command.name.startsWith(typed) ? 1
      : aliases.some((alias) => alias.startsWith(typed)) ? 2
      : command.name.includes(typed) ? 3 : -1;
    return rank < 0 ? [] : [{ command, rank, index }];
  });
  return ranked
    .sort((a, b) => a.rank - b.rank || SOURCE_ORDER[a.command.source] - SOURCE_ORDER[b.command.source] || a.index - b.index)
    .map((entry) => entry.command);
}

/** One row of the menu. */
export interface SlashItem {
  key: string;
  label: string;
  hint?: string;
  description: string;
  source: SlashSource;
  /** Why it cannot be chosen. */
  disabled?: string;
  /** What replaces the typed range when it is chosen. */
  insert: string;
  /** Enter runs it at once: it needs nothing more typed. */
  submit: boolean;
}

export function slashItems(state: SlashState, commands: readonly SlashCommandInfo[]): SlashItem[] {
  if (state.stage === "name") {
    return matchCommands(state.query, commands).map((command) => ({
      key: command.name,
      label: `/${command.name}`,
      hint: command.argumentHint,
      description: command.description,
      source: command.source,
      disabled: command.unavailable,
      insert: command.argumentHint || command.choices?.length ? `/${command.name} ` : `/${command.name}`,
      submit: !command.argumentHint?.startsWith("<"),
    }));
  }
  const command = findCommand(state.name, commands);
  if (!command?.choices?.length || command.unavailable || command.hidden) return [];
  const typed = state.query.trim().toLowerCase();
  return command.choices
    .filter((choice) => choice.value.toLowerCase().startsWith(typed))
    .map((choice) => ({
      key: `${command.name} ${choice.value}`,
      label: choice.value,
      description: choice.description ?? "",
      source: command.source,
      insert: choice.value,
      submit: true,
    }));
}

/** The row highlighted before any arrow key: none while an argument is still empty, so Enter sends what was typed. */
export function defaultSlashIndex(state: SlashState, items: readonly SlashItem[]): number | null {
  if (items.length === 0) return null;
  return state.stage === "argument" && state.query.trim() === "" ? null : 0;
}

export interface SlashSubmission<T> {
  command: T;
  argument: string;
  /** Where the argument starts in the message, for anything positioned in it. */
  argumentStart: number;
}

/**
 * Where a fully typed command ends: the message's first word when it names a
 * known command, or null. The composer colours that word; nothing else in the
 * message is ever a command.
 */
export function commandTokenEnd(text: string, commands: readonly { name: string; aliases?: readonly string[] }[]): number | null {
  const match = /^\/([a-z0-9][a-z0-9-]*)(?=\s|$)/i.exec(text);
  return match && findCommand(match[1]!, commands) ? match[0].length : null;
}

/** The command a message being sent asks for, or null when it is an ordinary message. */
export function parseSubmission<T extends { name: string; aliases?: readonly string[] }>(text: string, commands: readonly T[]): SlashSubmission<T> | null {
  const match = /^\/([a-z0-9][a-z0-9-]*)(?:\s+|$)/i.exec(text);
  if (!match) return null;
  const command = findCommand(match[1]!, commands);
  if (!command) return null;
  return { command, argument: text.slice(match[0].length).trim(), argumentStart: match[0].length };
}

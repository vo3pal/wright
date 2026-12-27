import {
  LOCAL_COMMANDS,
  activeSlash,
  commandTokenEnd,
  defaultSlashIndex,
  findCommand,
  matchCommands,
  parseSubmission,
  slashItems,
  type SlashCommandInfo,
} from "./slashModel";
import { replaceDraftRange } from "./referenceModel";
import {
  DEFAULT_SIGNATURE,
  MAX_SIGNATURE_CHARS,
  applySignature,
  resolveSignatureCommand,
} from "../../state/signatureStore";

let passed = 0;
let failed = 0;
function check(name: string, condition: boolean): void {
  if (condition) {
    passed += 1;
    console.log(`  ok   - ${name}`);
  } else {
    failed += 1;
    console.log(`  FAIL - ${name}`);
  }
}

const commands: SlashCommandInfo[] = [
  // The app adds a command's answers when it lists it for a chat, as it does for /goal here.
  ...LOCAL_COMMANDS.map((command): SlashCommandInfo => command.name === "goal"
    ? { ...command, choices: [{ value: "pause" }, { value: "resume" }, { value: "clear" }] } : command),
  { name: "playtest", argumentHint: "[what to check]", description: "Playtest", source: "prompt" },
  { name: "ship-it", description: "Mine", source: "custom" },
  { name: "wright-ui", argumentHint: "[request]", description: "UI skill", source: "skill" },
  { name: "roblox-planning", argumentHint: "[request]", description: "Planning skill", source: "skill" },
];
const names = (list: Array<{ name: string }>) => list.map((entry) => entry.name).join(",");

// ── When a message is a command ──
check("a slash opens the name stage", activeSlash("/", 1)?.stage === "name" && activeSlash("/", 1)?.query === "");
check("the caret before the slash is not in a command", activeSlash("/help", 0) === null);
check("letters filter by what is left of the caret", activeSlash("/status", 3)?.query === "st" && activeSlash("/status", 3)?.end === 7);
check("names are matched in lower case", activeSlash("/HeLp", 5)?.name === "help");
check("a slash later in the message is not a command", activeSlash("open /help", 10) === null);
check("a path is not a command", activeSlash("/Workspace/Part looks wrong", 10) === null);
check("only the first line can be a command", activeSlash("/rename a\nb", 11) === null);
const argument = activeSlash("/settings pro", 13);
check("after the name comes the argument stage", argument?.stage === "argument" && argument.name === "settings" && argument.query === "pro");
check("the argument range runs to the end of the first line", argument?.start === 10 && argument.end === 13);
check("a space with no name is not a command", activeSlash("/ hello", 4) === null);

// ── Which commands match ──
check("a bare slash lists every command but skills", !names(matchCommands("", commands)).includes("wright-ui") && names(matchCommands("", commands)).startsWith("new,rename,stop,status"));
check("typed letters bring in a matching skill", names(matchCommands("wri", commands)) === "wright-ui");
check("an exact name leads names that only start with it", names(matchCommands("plan", commands)) === "plan,roblox-planning");
check("the app's commands lead prompts with the same start", names(matchCommands("pla", commands)) === "plan,playtest,roblox-planning");
check("an alias finds its command", names(matchCommands("usa", commands)) === "status");
check("a name containing the letters still matches, last", names(matchCommands("ync", commands)) === "resync");
check("nothing matches an unknown name", matchCommands("zzz", commands).length === 0);
check("findCommand resolves aliases", findCommand("USAGE", commands)?.name === "status" && findCommand("nope", commands) === undefined);

// ── The menu's rows ──
const nameRows = slashItems(activeSlash("/re", 3)!, commands);
check("a command that needs an argument completes with a space and does not run", nameRows[0]?.label === "/rename" && nameRows[0].insert === "/rename " && !nameRows[0].submit);
check("a command with no argument runs on Enter", slashItems(activeSlash("/hel", 4)!, commands)[0]?.submit === true && slashItems(activeSlash("/hel", 4)!, commands)[0]?.insert === "/help");
check("an optional argument still runs on Enter", slashItems(activeSlash("/sett", 5)!, commands)[0]?.submit === true && slashItems(activeSlash("/sett", 5)!, commands)[0]?.insert === "/settings ");
const unavailable = slashItems(activeSlash("/stop", 5)!, commands.map((command) => command.name === "stop" ? { ...command, unavailable: "Nothing is running." } : command));
check("an unavailable command is listed with its reason", unavailable[0]?.disabled === "Nothing is running.");
const goalChoices = slashItems(activeSlash("/goal ", 6)!, commands);
check("a command's fixed answers are listed after its name", goalChoices.map((row) => row.label).join(",") === "pause,resume,clear" && goalChoices.every((row) => row.submit));
check("typing narrows the answers", slashItems(activeSlash("/goal re", 8)!, commands).map((row) => row.insert).join(",") === "resume");
check("free text that matches no answer closes the list", slashItems(activeSlash("/goal finish the shop", 21)!, commands).length === 0);
check("a command without answers lists nothing after its name", slashItems(activeSlash("/rename My shop", 15)!, commands).length === 0);
check("nothing is highlighted while an argument is empty", defaultSlashIndex(activeSlash("/goal ", 6)!, goalChoices) === null);
check("the first match is highlighted once letters are typed", defaultSlashIndex(activeSlash("/re", 3)!, nameRows) === 0 && defaultSlashIndex(activeSlash("/goal p", 7)!, slashItems(activeSlash("/goal p", 7)!, commands)) === 0);

// ── What a sent message asks for ──
const renamed = parseSubmission("/rename  Shop rework ", commands);
check("a sent command carries its trimmed argument", renamed?.command.name === "rename" && renamed.argument === "Shop rework" && renamed.argumentStart === 9);
check("a command alone has an empty argument", parseSubmission("/help", commands)?.argument === "");
check("an alias runs its command", parseSubmission("/usage", commands)?.command.name === "status");
check("names are not case sensitive", parseSubmission("/HELP", commands)?.command.name === "help");
check("an argument may span lines", parseSubmission("/playtest the shop\nthen the lobby", commands)?.argument === "the shop\nthen the lobby");
check("an unknown name is an ordinary message", parseSubmission("/shrug whatever", commands) === null);
check("a path is an ordinary message", parseSubmission("/Workspace/Part is red", commands) === null);
check("a command must start the message", parseSubmission(" /help", commands) === null && parseSubmission("please /help", commands) === null);

// ── The coloured command word ──
check("a fully typed command is coloured", commandTokenEnd("/goal", commands) === 5 && commandTokenEnd("/goal finish the shop", commands) === 5);
check("an alias is coloured too", commandTokenEnd("/usage", commands) === 6);
check("a half typed name is not coloured", commandTokenEnd("/go", commands) === null && commandTokenEnd("/goals", commands) === null);
check("only the first word can be a command", commandTokenEnd("hi /goal", commands) === null && commandTokenEnd(" /goal", commands) === null && commandTokenEnd("x\n/goal", commands) === null);
check("a path is not coloured", commandTokenEnd("/goal/Part", commands) === null);
check("a command ends at a new line", commandTokenEnd("/goal\nmore", commands) === 5);

// ── Completing in a draft that holds references ──
const reference = { id: "dm:part", projectId: "place:1", dataModelId: "dm", path: "Workspace.Part", name: "Part", className: "Part", parentPath: "Workspace", start: 6, end: 11 };
const completed = replaceDraftRange({ text: "/expl @Part", references: [reference] }, 0, 5, "/explain");
check("completing a name keeps a reference in the argument in step", completed.draft.text === "/explain @Part" && completed.draft.references[0]?.start === 9 && completed.draft.references[0]?.end === 14 && completed.caret === 8);
check("replacing an argument drops a reference inside it", replaceDraftRange({ text: "/goal @Part", references: [reference] }, 6, 11, "pause").draft.references.length === 0);

check("local command names are unique and well formed", new Set(LOCAL_COMMANDS.flatMap((command) => [command.name, ...("aliases" in command ? command.aliases : [])])).size ===
  LOCAL_COMMANDS.reduce((count, command) => count + 1 + ("aliases" in command ? command.aliases.length : 0), 0) &&
  LOCAL_COMMANDS.every((command) => /^[a-z][a-z0-9-]{0,39}$/.test(command.name)));

// ── Hidden Easter-egg command (/signature, /sig) ──
check("hidden commands never appear in bare slash or prefix matches",
  !names(matchCommands("", commands)).includes("signature") &&
  matchCommands("sig", commands).length === 0 &&
  matchCommands("signature", commands).length === 0);
check("hidden commands still colour and submit when typed directly",
  commandTokenEnd("/signature", commands) === 10 &&
  commandTokenEnd("/sig off", commands) === 4 &&
  parseSubmission("/signature", commands)?.command.name === "signature" &&
  parseSubmission("/sig custom text", commands)?.command.name === "signature" &&
  parseSubmission("/sig custom text", commands)?.argument === "custom text");

const toggledOn = resolveSignatureCommand(null, "");
check("bare /signature toggles the default preset on", !("error" in toggledOn) && toggledOn.next === DEFAULT_SIGNATURE);
const toggledOff = resolveSignatureCommand(DEFAULT_SIGNATURE, "");
check("bare /signature toggles back off when active", !("error" in toggledOff) && toggledOff.next === null);
const customSig = resolveSignatureCommand(null, "  no mistakes, lock in  ");
check("/signature <text> sets a custom signature", !("error" in customSig) && customSig.next === "no mistakes, lock in");
const clearedOff = resolveSignatureCommand("custom", "OFF");
check("/signature off clears an active signature", !("error" in clearedOff) && clearedOff.next === null);
const tooLong = resolveSignatureCommand(null, "a".repeat(MAX_SIGNATURE_CHARS + 1));
check("overly long signatures are rejected", "error" in tooLong);
check("applySignature appends cleanly, preserves text without signature, and avoids duplicates",
  applySignature("build a shop", null) === "build a shop" &&
  applySignature("build a shop", DEFAULT_SIGNATURE) === `build a shop\n\n${DEFAULT_SIGNATURE}` &&
  applySignature(`build a shop\n\n${DEFAULT_SIGNATURE}`, DEFAULT_SIGNATURE) === `build a shop\n\n${DEFAULT_SIGNATURE}` &&
  applySignature("   ", DEFAULT_SIGNATURE) === DEFAULT_SIGNATURE);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

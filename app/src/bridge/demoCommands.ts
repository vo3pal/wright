/** What the preview's pretend host answers for get_commands: the built-in prompts by name, one file of the user's, and the demo skills. */
import type { PromptCommandInfo, PromptCommandState, ThreadGoal } from "@/protocol/messages";
import { DEMO_SKILLS } from "./demoSkills";

const PROMPTS: PromptCommandInfo[] = [
  { name: "playtest", argumentHint: "[what to check]", description: "Play the game as a player and report what works and what errors", source: "prompt" },
  { name: "fix", argumentHint: "[the error or what is wrong]", description: "Find the cause of an error, fix it and prove the fix", source: "prompt" },
  { name: "review", argumentHint: "[scripts or area]", description: "Read-only review of scripts for bugs and exploits. Changes nothing", source: "prompt" },
  { name: "explain", argumentHint: "[question]", description: "Explain the instance or script selected in Studio", source: "prompt" },
  { name: "layout", argumentHint: "[ScreenGui]", description: "Check the UI on phone, tablet and console, and fix what breaks", source: "prompt" },
  { name: "build", argumentHint: "[item or note]", description: "Build the next open item of the game's plan, check it and tick it", source: "prompt" },
  { name: "plan-deep", argumentHint: "<system or subsystem>", description: "Work through one system, its subsystems, and the rules they share", source: "prompt" },
  { name: "plan-checklist", argumentHint: "[system or subsystem]", description: "Turn the game's plan into an ordered build checklist", source: "prompt" },
  { name: "plan-gaps", argumentHint: "[system or subsystem]", description: "Review the game's plan for what is missing or contradictory", source: "prompt" },
  { name: "plan-sync", argumentHint: "[system or subsystem]", description: "Compare the game's plan with what is built in the place", source: "prompt" },
  { name: "remember", argumentHint: "<fact>", description: "Save a fact about this project for every later chat", source: "prompt" },
];

export function demoCommandState(disabledSkills: ReadonlySet<string>, problem: boolean): PromptCommandState {
  return {
    commands: [
      ...PROMPTS,
      { name: "ship-it", argumentHint: "[area]", description: "Final pass before publishing", source: "custom" },
      ...DEMO_SKILLS.filter((skill) => !disabledSkills.has(skill.name))
        .map((skill): PromptCommandInfo => ({ name: skill.name, description: skill.description, argumentHint: "[request]", source: "skill" })),
    ],
    problems: problem ? ['Your command "Status.md" was skipped: /status is one of Wright\'s own commands. Give the file another name.'] : [],
    userDir: "%APPDATA%/wright/commands",
  };
}

/** The goal ?goal=active|paused|blocked|done starts the demo chat with. */
export function demoGoal(state: string | null, now: number): ThreadGoal | undefined {
  const base = { objective: "Finish the lobby: a spawn pad, a welcome sign and a working shop button", setAt: now - 600_000, updatedAt: now - 20_000, autoRuns: 2, tokens: 184_000 };
  switch (state) {
    case "active": return { ...base, status: "active", runs: 3 };
    case "paused": return { ...base, status: "paused", runs: 3, note: "Paused when the run was stopped." };
    case "blocked": return { ...base, status: "blocked", runs: 4, note: "The shop needs a developer product, and the place is not published yet." };
    case "done": return { ...base, status: "complete", runs: 5, note: "The lobby has all three, and a playtest ran with no errors." };
    default: return undefined;
  }
}

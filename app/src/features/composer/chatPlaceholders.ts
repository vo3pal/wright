/**
 * In-chat composer placeholder lines: follow-up prompts and keyboard/feature
 * tips shown while an existing chat's composer is empty.
 */

export type PlaceholderKey = "Ctrl" | "Shift" | "Enter" | "@" | "/" | "M" | "G" | "P" | "K" | "\\";

export type PlaceholderPart = string | { keys: readonly PlaceholderKey[] };

export interface PlaceholderLine {
  id: string;
  parts: readonly PlaceholderPart[];
}

export function runningPlaceholderLine(sendKey: "enter" | "mod-enter"): PlaceholderLine {
  return {
    id: "running",
    parts: [
      "Queue a message while Wright works, or press ",
      { keys: sendKey === "mod-enter" ? ["Ctrl", "Shift", "Enter"] : ["Ctrl", "Enter"] },
      " to send now",
    ],
  };
}

export function buildChatPlaceholderLines({
  sendKey,
  showVoiceButton = true,
}: {
  sendKey: "enter" | "mod-enter";
  showVoiceButton?: boolean;
}): PlaceholderLine[] {
  const redirectKeys: readonly PlaceholderKey[] = sendKey === "mod-enter" ? ["Ctrl", "Shift", "Enter"] : ["Ctrl", "Enter"];
  const newlineKeys: readonly PlaceholderKey[] = sendKey === "mod-enter" ? ["Enter"] : ["Shift", "Enter"];

  const tips: PlaceholderLine[] = [
    {
      id: "tip-mention",
      parts: ["Tip: Type ", { keys: ["@"] }, " to mention a Studio instance or plan note"],
    },
    {
      id: "tip-slash",
      parts: ["Tip: Type ", { keys: ["/"] }, " for commands like /goal, /compact, or /plan"],
    },
    {
      id: "tip-redirect",
      parts: ["Tip: Press ", { keys: redirectKeys }, " while Wright works to send immediately"],
    },
    {
      id: "tip-attach",
      parts: ["Tip: Paste screenshots or drop files here to attach them"],
    },
    ...(showVoiceButton ? [{
      id: "tip-voice",
      parts: ["Tip: Press ", { keys: ["Ctrl", "Shift", "M"] as readonly PlaceholderKey[] }, " to dictate with your voice"],
    }] : []),
    {
      id: "tip-changes",
      parts: ["Tip: Press ", { keys: ["Ctrl", "Shift", "G"] }, " to toggle the Changes panel"],
    },
    {
      id: "tip-plan",
      parts: ["Tip: Press ", { keys: ["Ctrl", "Shift", "P"] }, " to open your game's Plan"],
    },
    {
      id: "tip-search",
      parts: ["Tip: Press ", { keys: ["Ctrl", "K"] }, " to search across chats and places"],
    },
    {
      id: "tip-shortcuts",
      parts: ["Tip: Press ", { keys: ["Ctrl", "/"] }, " to see all keyboard shortcuts"],
    },
    {
      id: "tip-goal",
      parts: ["Tip: Use /goal to keep Wright working until a feature is done"],
    },
    {
      id: "tip-compact",
      parts: ["Tip: Use /compact to summarize a long chat and free up context"],
    },
    {
      id: "tip-rules",
      parts: ["Tip: Use /rules to save project conventions for every request"],
    },
    {
      id: "tip-newline",
      parts: ["Tip: Press ", { keys: newlineKeys }, " for a new line"],
    },
    {
      id: "tip-split",
      parts: ["Tip: Press ", { keys: ["Ctrl", "\\"] }, " to split the workspace side by side"],
    },
  ];

  const followUps: PlaceholderLine[] = [
    { id: "followup-default", parts: ["Follow up with Wright…"] },
    { id: "followup-next", parts: ["Ask a follow-up, or tell Wright what to adjust…"] },
    { id: "followup-change", parts: ["Describe what to tweak or build next…"] },
  ];

  const shuffledTips = shuffle(tips);
  const shuffledFollowUps = shuffle(followUps);
  const queue: PlaceholderLine[] = [];
  let t = 0;
  let f = 0;
  while (t < shuffledTips.length) {
    queue.push(shuffledTips[t++]);
    if (t < shuffledTips.length) queue.push(shuffledTips[t++]);
    if (f < shuffledFollowUps.length) queue.push(shuffledFollowUps[f++]);
  }
  return queue;
}

function shuffle<T>(items: readonly T[]): T[] {
  const copy = items.slice();
  for (let i = copy.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [copy[i], copy[j]] = [copy[j], copy[i]];
  }
  return copy;
}

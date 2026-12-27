import { deriveSubmissionState, enterAction } from "./submissionState";
import { buildChatPlaceholderLines, runningPlaceholderLine } from "./chatPlaceholders";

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

const base = {
  text: "Build a lobby",
  connected: true,
  connecting: false,
  providerReady: true,
  providerError: false,
  sending: false,
  projectIsConnected: true,
  targetProjectName: "Lobby",
  runningHere: false,
};

check("a ready draft can submit", deriveSubmissionState(base).canSubmit);
check(
  "provider errors block every submission path",
  !deriveSubmissionState({ ...base, providerError: true }).canSubmit,
);
check(
  "an in-flight acknowledgement blocks duplicate sends",
  deriveSubmissionState({ ...base, sending: true }).kind === "sending" &&
    !deriveSubmissionState({ ...base, sending: true }).canSubmit,
);
check(
  "a different connected place produces a durable queue action",
  deriveSubmissionState({ ...base, projectIsConnected: false }).kind === "waiting-for-project" &&
    deriveSubmissionState({ ...base, projectIsConnected: false }).canSubmit,
);
check(
  "sending during a task queues without interrupting it",
  deriveSubmissionState({ ...base, runningHere: true }).kind === "queue",
);
check(
  "a task in another chat does not queue this chat's message",
  deriveSubmissionState(base).kind === "ready",
);
check(
  "an empty message cannot be queued during a task",
  !deriveSubmissionState({ ...base, text: " ", runningHere: true }).canSubmit,
);

check(
  "while Wright waits on a question, typed words are its answer",
  deriveSubmissionState({ ...base, runningHere: true, answering: true }).kind === "answer" &&
    deriveSubmissionState({ ...base, runningHere: true, answering: true }).canSubmit &&
    !deriveSubmissionState({ ...base, text: "", runningHere: true, answering: true }).canSubmit,
);
check(
  "a question does not open a disconnected composer",
  deriveSubmissionState({ ...base, connected: false, runningHere: true, answering: true }).kind === "disconnected",
);

check(
  "attached files alone can be sent",
  deriveSubmissionState({ ...base, text: "", attachmentsReady: 1 }).canSubmit,
);
check(
  "sending waits until every attachment has uploaded",
  !deriveSubmissionState({ ...base, attachmentsReady: 1, attachmentsUploading: 1 }).canSubmit &&
    deriveSubmissionState({ ...base, attachmentsUploading: 1 }).kind === "attaching",
);

const none = { shiftKey: false, ctrlKey: false, metaKey: false, altKey: false };
check(
  "enter send key queues on Enter, redirects on Ctrl+Enter, and inserts a newline on Shift+Enter",
  enterAction("enter", none) === "queue" &&
    enterAction("enter", { ...none, ctrlKey: true }) === "redirect" &&
    enterAction("enter", { ...none, metaKey: true }) === "redirect" &&
    enterAction("enter", { ...none, shiftKey: true }) === "newline" &&
    enterAction("enter", { ...none, ctrlKey: true, shiftKey: true }) === "newline",
);
check(
  "mod-enter send key queues on Ctrl+Enter, redirects on Ctrl+Shift+Enter, and inserts a newline on Enter",
  enterAction("mod-enter", none) === "newline" &&
    enterAction("mod-enter", { ...none, ctrlKey: true }) === "queue" &&
    enterAction("mod-enter", { ...none, ctrlKey: true, shiftKey: true }) === "redirect" &&
    enterAction("mod-enter", { ...none, metaKey: true, shiftKey: true }) === "redirect",
);
check(
  "running feedback reflects the configured send key",
  deriveSubmissionState({ ...base, runningHere: true, sendKey: "enter" }).feedback?.includes("Ctrl+Enter") === true &&
    deriveSubmissionState({ ...base, runningHere: true, sendKey: "mod-enter" }).feedback?.includes("Ctrl+Shift+Enter") === true,
);

const enterLines = buildChatPlaceholderLines({ sendKey: "enter", showVoiceButton: true });
const modEnterLines = buildChatPlaceholderLines({ sendKey: "mod-enter", showVoiceButton: false });
const keysOf = (parts: readonly (string | { keys: readonly string[] })[]) =>
  parts.flatMap((part) => (typeof part === "string" ? [] : [...part.keys]));

check(
  "in-chat placeholder lines include tips, follow-ups, and respect voice/sendKey preferences",
  enterLines.length > 10 &&
    enterLines.some((line) => line.id.startsWith("tip-")) &&
    enterLines.some((line) => line.id.startsWith("followup-")) &&
    enterLines.some((line) => line.id === "tip-voice") &&
    !modEnterLines.some((line) => line.id === "tip-voice") &&
    keysOf(runningPlaceholderLine("enter").parts).join("+") === "Ctrl+Enter" &&
    keysOf(runningPlaceholderLine("mod-enter").parts).join("+") === "Ctrl+Shift+Enter",
);

console.log(`\n${passed} passed, ${failed} failed`);
process.exit(failed === 0 ? 0 : 1);

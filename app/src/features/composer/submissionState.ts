export type SubmissionKind =
  | "empty"
  | "ready"
  | "sending"
  | "host-unavailable"
  | "provider-missing"
  | "provider-error"
  | "connecting"
  | "disconnected"
  | "waiting-for-project"
  | "queue"
  | "answer"
  | "attaching";

export interface SubmissionState {
  kind: SubmissionKind;
  canSubmit: boolean;
  actionLabel: string;
  feedback: string | null;
}

export type EnterAction = "queue" | "redirect" | "newline";

export function enterAction(
  sendKey: "enter" | "mod-enter",
  modifiers: { shiftKey: boolean; ctrlKey: boolean; metaKey: boolean; altKey: boolean },
): EnterAction {
  const mod = modifiers.ctrlKey || modifiers.metaKey;
  if (modifiers.altKey) return "newline";
  if (sendKey === "enter") {
    if (mod && !modifiers.shiftKey) return "redirect";
    return !modifiers.shiftKey ? "queue" : "newline";
  }
  if (mod && modifiers.shiftKey) return "redirect";
  return mod ? "queue" : "newline";
}

export function deriveSubmissionState({
  text,
  connected,
  connecting,
  providerReady,
  providerError,
  sending,
  hostAlive = true,
  projectIsConnected,
  targetProjectName,
  runningHere,
  answering = false,
  sendKey = "enter",
  attachmentsReady = 0,
  attachmentsUploading = 0,
}: {
  text: string;
  /** Uploaded files that will be sent with the message. */
  attachmentsReady?: number;
  /** Files still being prepared or uploaded. */
  attachmentsUploading?: number;
  connected: boolean;
  connecting: boolean;
  providerReady: boolean;
  providerError: boolean;
  sending: boolean;
  hostAlive?: boolean;
  projectIsConnected: boolean;
  targetProjectName: string;
  runningHere: boolean;
  /** Wright is waiting on a question: plain typed words answer it. */
  answering?: boolean;
  sendKey?: "enter" | "mod-enter";
}): SubmissionState {
  if (sending) {
    return { kind: "sending", canSubmit: false, actionLabel: "Sending message", feedback: "Sending…" };
  }
  if (!hostAlive) {
    return {
      kind: "host-unavailable",
      canSubmit: false,
      actionLabel: "Restore the connection to send",
      feedback: "Wright’s connection service is unavailable. Your draft is saved.",
    };
  }
  if (!providerReady) {
    return {
      kind: "provider-missing",
      canSubmit: false,
      actionLabel: "Set up a model provider to send",
      feedback: "Set up a model provider to send.",
    };
  }
  if (providerError) {
    return {
      kind: "provider-error",
      canSubmit: false,
      actionLabel: "Fix the model provider to send",
      feedback: "Your model provider needs attention.",
    };
  }
  if (connecting) {
    return {
      kind: "connecting",
      canSubmit: false,
      actionLabel: "Waiting for Studio",
      feedback: "Studio is on standby. The plugin will retry automatically.",
    };
  }
  if (!connected) {
    return {
      kind: "disconnected",
      canSubmit: false,
      actionLabel: "Connect Studio to send",
      feedback: "Connect Studio to send. Your draft is saved.",
    };
  }

  // Attached files alone are a message.
  const hasText = text.trim().length > 0 || attachmentsReady > 0;
  if (attachmentsUploading > 0) {
    return {
      kind: "attaching",
      canSubmit: false,
      actionLabel: "Waiting for attachments",
      feedback: "Attaching files…",
    };
  }
  if (!projectIsConnected) {
    return {
      kind: "waiting-for-project",
      canSubmit: hasText,
      actionLabel: `Queue message for ${targetProjectName}`,
      feedback: `Will wait for ${targetProjectName} to connect.`,
    };
  }
  if (runningHere && answering) {
    return {
      kind: "answer",
      canSubmit: hasText,
      actionLabel: "Send answer",
      feedback: "Press Enter to answer Wright’s question in your own words.",
    };
  }
  if (runningHere) {
    return {
      kind: "queue",
      canSubmit: hasText,
      actionLabel: "Queue message",
      feedback: sendKey === "mod-enter"
        ? "Press Ctrl+Enter to queue your message, or Ctrl+Shift+Enter to send now."
        : "Press Enter to queue your message, or Ctrl+Enter to send now.",
    };
  }
  return {
    kind: hasText ? "ready" : "empty",
    canSubmit: hasText,
    actionLabel: "Send message",
    feedback: null,
  };
}

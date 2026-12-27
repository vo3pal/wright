/**
 * The failure card shown when a run ends unfinished:
 * one sentence on what happened, one on what is safe to assume about Studio,
 * and Continue / Retry / Copy details. Provider errors get their own action
 * (Settings for auth, a billing link for credits, one automatic retry after a
 * rate limit) chosen from the error code, never from the message text.
 */
import { useEffect, useRef, useState } from "react";
import { AlertCircle, ArrowRight, Check, Copy, CreditCard, LoaderCircle, RefreshCw, Settings } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useThreadsStore } from "@/state/threadsStore";
import { useConnectionStore } from "@/state/connectionStore";
import { useUiStore } from "@/state/uiStore";
import { terminalMessage, type Turn } from "@/state/turnReducer";
import { autoContinueSeconds } from "./failureActions";
import { continueRequest, isOperationTurn, resendRequest, turnLabel } from "./turnCommand";

/** What is safe to assume about Studio after this ending; nothing when the run changed nothing. */
export function studioSafetyText(turn: Turn): string | null {
  if (turn.status === "indeterminate") {
    return "The last change may or may not have reached Studio. Check it there before continuing.";
  }
  return turn.stats.instances > 0
    ? "Changes made before this point are in Studio and stay there. Continue picks up from them."
    : null;
}

/** Endings caused by the model provider keep the alert icon; the rest are about the run in Studio. */
const PROVIDER_ERRORS = new Set(["auth", "credits", "rate_limit", "usage_limit"]);

export function failureDetails(turn: Turn): string {
  return [
    terminalMessage(turn) ?? "The run ended before finishing.",
    `Reason: ${turn.terminationReason ?? turn.status}${turn.errorCode ? ` (${turn.errorCode})` : ""}`,
    turn.terminationHealth ? `Health: ${turn.terminationHealth}` : null,
    turn.model ? `Model: ${turn.model}` : null,
    `Run: ${turn.runId}`,
    `Request: ${turnLabel(turn)}`,
  ].filter(Boolean).join("\n");
}

export function RunFailureNotice({ turn, threadId, isLatest, repeatedRateLimit = false }: {
  turn: Turn; threadId: string; isLatest: boolean;
  /** The run before this one also ended on a rate limit, so this one does not retry by itself. */
  repeatedRateLimit?: boolean;
}) {
  const openSettings = useUiStore((state) => state.openSettings);
  const provider = useConnectionStore((state) => state.providerKind);
  const busyHere = useThreadsStore((state) =>
    threadId in state.runs || state.queue.some((entry) => entry.threadId === threadId));
  const [pending, setPending] = useState<"continue" | "retry" | null>(null);
  const [sent, setSent] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [copied, setCopied] = useState(false);
  // /compact asked the agent for nothing, so there is no task to continue: it can only be tried again.
  const operation = isOperationTurn(turn);
  const [countdown, setCountdown] = useState<number | null>(
    operation ? null : autoContinueSeconds({ errorCode: turn.errorCode, isLatest, repeatedRateLimit }),
  );
  const copyTimer = useRef<number | null>(null);

  const send = (kind: "continue" | "retry") => {
    if (pending || busyHere || sent) return;
    setPending(kind);
    setError(null);
    setCountdown(null);
    void hostClient.request(kind === "continue" ? continueRequest(turn, threadId) : resendRequest(turn, threadId)).then((ack) => {
      if (ack.ok) setSent(true);
      else setError(ack.error ?? "Wright could not start the run.");
    }).catch((reason) => {
      setError(reason instanceof Error ? reason.message : "Wright could not start the run.");
    }).finally(() => setPending(null));
  };

  // A first rate limit: count down, then continue automatically, once.
  useEffect(() => {
    if (countdown === null) return;
    if (countdown <= 0) {
      send("continue");
      return;
    }
    const timer = window.setTimeout(() => setCountdown((value) => (value === null ? null : value - 1)), 1_000);
    return () => window.clearTimeout(timer);
  }, [countdown]);

  useEffect(() => () => { if (copyTimer.current !== null) window.clearTimeout(copyTimer.current); }, []);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(failureDetails(turn));
      setCopied(true);
      if (copyTimer.current !== null) window.clearTimeout(copyTimer.current);
      copyTimer.current = window.setTimeout(() => setCopied(false), 1_800);
    } catch {
      setError("Could not copy to the clipboard.");
    }
  };

  const stepLimited = turn.terminationReason === "iteration_limit";
  const headline = stepLimited
    ? "Wright reached its step limit for one run. The progress so far is saved."
    : terminalMessage(turn) ?? "This run ended before finishing.";
  const disabled = !!pending || busyHere || sent;
  const safety = studioSafetyText(turn);

  return (
    <div className={`run-failure ${turn.status === "indeterminate" ? "is-indeterminate" : ""}`} role="status">
      {turn.errorCode && PROVIDER_ERRORS.has(turn.errorCode)
        ? <AlertCircle size={15} strokeWidth={1.75} className="run-failure-icon" aria-hidden="true" />
        : <img src="/brand/roblox-studio.png" width={16} height={16} alt="" className="run-failure-icon is-studio" />}
      <div className="run-failure-body">
        <p className="run-failure-title selectable">{headline}</p>
        {safety && <p className="run-failure-detail">{safety}</p>}
        {isLatest && turn.errorCode === "rate_limit" && repeatedRateLimit && (
          <p className="run-failure-detail">The provider is still limiting requests after one automatic retry. Wait a few minutes before continuing, or pick another model.</p>
        )}
        {isLatest && (
          <div className="run-failure-actions">
            {!operation && <button type="button" className="run-failure-button" disabled={disabled} onClick={() => send("continue")}>
              {pending === "continue" ? <LoaderCircle size={13} className="animate-spin" /> : <ArrowRight size={13} strokeWidth={1.75} />}
              {sent && pending === null ? "Continuing…" : countdown !== null ? `Continue in ${countdown} s` : "Continue"}
            </button>}
            {!stepLimited && (
              <button type="button" className="run-failure-button" disabled={disabled} onClick={() => send("retry")}>
                {pending === "retry" ? <LoaderCircle size={13} className="animate-spin" /> : <RefreshCw size={13} strokeWidth={1.75} />}
                Retry
              </button>
            )}
            {turn.errorCode === "auth" && (
              <button type="button" className="run-failure-button" onClick={() => openSettings("providers")}>
                <Settings size={13} strokeWidth={1.75} />Open Settings
              </button>
            )}
            {turn.errorCode === "credits" && (
              provider === "openrouter" ? (
                <a className="run-failure-button" href="https://openrouter.ai/settings/credits" target="_blank" rel="noopener noreferrer">
                  <CreditCard size={13} strokeWidth={1.75} />Add credits
                </a>
              ) : (
                <button type="button" className="run-failure-button" onClick={() => openSettings("providers")}>
                  <CreditCard size={13} strokeWidth={1.75} />Check billing
                </button>
              )
            )}
            {countdown !== null && (
              <button type="button" className="run-failure-button is-quiet" onClick={() => setCountdown(null)}>Cancel</button>
            )}
            <button type="button" className="run-failure-button is-quiet" onClick={() => void copy()} aria-label="Copy failure details">
              {copied ? <Check size={13} strokeWidth={1.75} className="text-pass" /> : <Copy size={13} strokeWidth={1.75} />}
              {copied ? "Copied" : "Copy details"}
            </button>
          </div>
        )}
        {error && <p role="alert" className="run-failure-error">{error}</p>}
      </div>
    </div>
  );
}

/**
 * A tool call that is waiting for the user (the access modes), shown in the
 * backing around the composer, where a question from Wright also appears. It
 * says what will happen in plain words, shows the exact code or prompt when
 * there is one, and offers Approve and Deny. "Allow edits for this run" is
 * offered only for ordinary edits; an action that cannot be undone is always
 * decided one at a time.
 *
 * A call that waits for a sign-in instead (a picture, with no ChatGPT
 * subscription connected) shows the same card with Connect and Cancel.
 */
import { useEffect, useState } from "react";
import { Check, LoaderCircle, LogIn, ShieldAlert, ShieldQuestion, Unplug } from "lucide-react";
import { hostClient } from "@/bridge/client";
import { providerClient } from "@/bridge/providers";
import { HighlightedCode } from "@/lib/syntaxHighlight";
import type { ApprovalDecision } from "@/protocol/messages";
import { useProvidersStore } from "@/state/providersStore";
import type { ApprovalState } from "@/state/turnReducer";
import "@/features/composer/dock/dock.css";


function FilePreview({ runId, approvalId, summary }: ApprovalState) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    if (!runId) return;
    let live = true;
    void hostClient.request({ type: "cloud_preview", runId, approvalId }).then(reply => {
      const url = (reply.data as { src?: string })?.src;
      if (live && url && /^data:image\/(png|jpeg);base64,/.test(url)) setSrc(url);
    }).catch(() => {});
    return () => { live = false; };
  }, [approvalId, runId]);
  return src ? <img width={96} height={96} className="max-h-24 object-contain" src={src} alt={summary.image?.file} /> : <p>{summary.image?.file}</p>;
}

export function ApprovalCard({ approval, threadId }: { approval: ApprovalState; threadId: string }) {
  const [sending, setSending] = useState<ApprovalDecision | null>(null);
  const [error, setError] = useState<string | null>(null);
  const irreversible = approval.risk === "irreversible";
  const { summary } = approval;

  // Once answered, the tool's own card (or a "declined" note) tells the story.
  if (approval.status !== "waiting") return null;
  if (approval.connect) return <ConnectPrompt approval={approval} threadId={threadId} />;

  const decide = (decision: ApprovalDecision) => {
    if (sending) return;
    setSending(decision);
    setError(null);
    void hostClient.request({ type: "resolve_approval", threadId, approvalId: approval.approvalId, decision })
      .then((ack) => { if (!ack.ok) setError(ack.error ?? "Wright could not record that answer."); })
      .catch((reason) => setError(reason instanceof Error ? reason.message : "Wright could not record that answer."))
      .finally(() => setSending(null));
  };

  return (
    <section className={`dock-prompt dock-approval ${irreversible ? "is-irreversible" : ""}`} role="group" aria-label={`Approval needed: ${summary.title}`}>
      <header className="dock-approval-head">
        <div className="dock-approval-eyebrow">
          {irreversible ? <ShieldAlert size={13} strokeWidth={1.8} aria-hidden="true" /> : <ShieldQuestion size={13} strokeWidth={1.8} aria-hidden="true" />}
          <span>{irreversible ? "Needs your approval. This cannot be undone." : "Needs your approval"}</span>
        </div>
        <h3 className="dock-approval-title selectable">{summary.title}</h3>
        {summary.detail && <p className="dock-approval-detail selectable">{summary.detail}</p>}
      </header>
      {summary.preview && (
        <div className={`dock-approval-preview selectable ${summary.preview.language === "text" ? "is-prose" : ""}`}>
          {summary.image && <FilePreview key={approval.approvalId} {...approval} />}
          <pre><HighlightedCode code={summary.preview.text} language={summary.preview.language} /></pre>
          {summary.preview.truncated && <p className="dock-approval-truncated">Only the beginning is shown here.</p>}
        </div>
      )}
      <footer className="dock-approval-actions">
        <button type="button" className="dock-primary-button" disabled={sending !== null} onClick={() => decide("approve")}>
          {sending === "approve" ? <LoaderCircle size={13} className="animate-spin" /> : <Check size={13} strokeWidth={2.2} />} Approve
        </button>
        {!irreversible && (
          <button type="button" className="dock-button" disabled={sending !== null} onClick={() => decide("approve_run")}>
            {sending === "approve_run" && <LoaderCircle size={13} className="animate-spin" />} Allow edits for this run
          </button>
        )}
        <button type="button" className="dock-button" disabled={sending !== null} onClick={() => decide("deny")}>
          {sending === "deny" && <LoaderCircle size={13} className="animate-spin" />} Deny
        </button>
      </footer>
      {error && <p className="dock-prompt-error" role="alert">{error}</p>}
    </section>
  );
}

/**
 * The call needs a ChatGPT subscription and none is connected. Connect signs
 * in from here: the chat keeps its provider, nothing restarts, and the call
 * runs once the sign-in has reached the backend. Cancel declines the call.
 */
function ConnectPrompt({ approval, threadId }: { approval: ApprovalState; threadId: string }) {
  const [busy, setBusy] = useState<"connect" | "cancel" | null>(null);
  const [error, setError] = useState<string | null>(null);
  const { summary } = approval;

  const answer = async (decision: ApprovalDecision) => {
    const ack = await hostClient.request({ type: "resolve_approval", threadId, approvalId: approval.approvalId, decision });
    if (!ack.ok) throw new Error(ack.error ?? "Wright could not record that answer.");
  };
  // The desktop shell reports a failed sign-in as plain words.
  const failed = (reason: unknown) => setError(reason instanceof Error ? reason.message : typeof reason === "string" && reason ? reason : "Wright could not record that answer.");

  const connect = () => {
    if (busy) return;
    setBusy("connect");
    setError(null);
    void providerClient.connectChatGpt()
      .then((state) => {
        useProvidersStore.getState().apply(state);
        return answer("approve");
      })
      .catch(failed)
      .finally(() => setBusy(null));
  };
  const cancel = () => {
    if (busy === "cancel") return;
    setBusy("cancel");
    setError(null);
    void answer("deny").catch(failed).finally(() => setBusy(null));
  };

  return (
    <section className="dock-prompt dock-approval" role="group" aria-label={summary.title}>
      <header className="dock-approval-head">
        <div className="dock-approval-eyebrow">
          <Unplug size={13} strokeWidth={1.8} aria-hidden="true" />
          <span>Needs a ChatGPT subscription</span>
        </div>
        <h3 className="dock-approval-title selectable">{summary.title}</h3>
        {summary.detail && <p className="dock-approval-detail selectable">{summary.detail}</p>}
      </header>
      {summary.preview && (
        <div className={`dock-approval-preview selectable ${summary.preview.language === "text" ? "is-prose" : ""}`}>
          <pre><HighlightedCode code={summary.preview.text} language={summary.preview.language} /></pre>
          {summary.preview.truncated && <p className="dock-approval-truncated">Only the beginning is shown here.</p>}
        </div>
      )}
      <footer className="dock-approval-actions">
        <button type="button" className="dock-primary-button" disabled={busy !== null} onClick={connect}>
          {busy === "connect" ? <LoaderCircle size={13} className="animate-spin" /> : <LogIn size={13} strokeWidth={2.2} />}
          {busy === "connect" ? "Waiting for sign-in" : "Connect ChatGPT"}
        </button>
        <button type="button" className="dock-button" disabled={busy === "cancel"} onClick={cancel}>
          {busy === "cancel" && <LoaderCircle size={13} className="animate-spin" />} Cancel
        </button>
      </footer>
      {error && <p className="dock-prompt-error" role="alert">{error}</p>}
    </section>
  );
}

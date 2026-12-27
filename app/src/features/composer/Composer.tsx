/**
 * Composer.
 *
 * Position axis (centered ↔ docked) is driven ONLY by "has this thread
 * started"; connection state is a separate axis layered on top (muted
 * styling + placeholder swap). The composer stays enabled during a run —
 * Enter during a run queues a message above the input; Send now explicitly
 * redirects the task. The round send control becomes Stop while running.
 */
import { memo, useContext, useEffect, useId, useMemo, useRef, useState, type KeyboardEvent } from "react";
import { PaneFocusContext } from "@/features/chat/ChatContext";
import { planKeyOf } from "@/features/plan/planModel";
import { flushPlan } from "@/features/plan/planStore";
import { AccessModeSelector } from "./AccessModeSelector";
import { ArrowUp, Cable, CircleAlert, CornerDownLeft, LoaderCircle, PenLine, SquareSlash, X } from "lucide-react";
import { AttachmentTray, ComposerAddMenu, DropOverlay, useComposerAttachments } from "./ComposerAttachments";
import { addAttachments, dragHasFiles } from "./attachments";
import { hostClient } from "@/bridge/client";
import type { MessageAttachment, SpeedSelection } from "@/protocol/messages";
import { useComposerStore, type ComposerDraft } from "@/state/composerStore";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { applySignature, useSignatureStore } from "@/state/signatureStore";
import { useIsRunning, useThreadsStore } from "@/state/threadsStore";
import { useUiStore } from "@/state/uiStore";
import { IconButton } from "@/ui/IconButton";
import { StopTaskButton } from "@/ui/StopTaskButton";
import { ContextMeter } from "./ContextMeter";
import { ModelSelector } from "./ModelSelector";
import { ReferenceEditor, type ReferenceEditorHandle } from "./ReferenceEditor";
import { questionAnswerText } from "./referenceModel";
import { QueuedMessage } from "./QueuedMessage";
import { StudioPlaytestNotice } from "./StudioPlaytestNotice";
import { ComposerDock } from "./dock/ComposerDock";
import { questionActions, useWaitingQuestion } from "./dock/questionStore";
import { TodoTracker } from "@/features/chat/cards/TodoTracker";
import { deriveSubmissionState } from "./submissionState";
import { localSlashCommands, postCommandAnswer, runLocalCommand, type SlashContext } from "./slashCommands";
import { isLocalCommand, parseSubmission, type LocalCommandName, type SlashCommandInfo } from "./slashModel";
import { usePromptCommands } from "./promptCommands";
import { useTypingPlaceholder } from "./useTypingPlaceholder";
import { buildChatPlaceholderLines, runningPlaceholderLine, type PlaceholderLine } from "./chatPlaceholders";
import { VoiceButton } from "@/features/voice/VoiceButton";
import { VoiceRecorder } from "@/features/voice/VoiceRecorder";
import { useVoiceStore, voice } from "@/features/voice/voiceStore";
import { projectName } from "@/features/shell/sidebarModel";
import { studioConnectionPresentation } from "@/features/onboarding/studioConnection";
import { CloudLabel, CloudPicker, useCloudTargets } from "./cloudTarget";
import type { QueueEntry } from "@/protocol/messages";

const EMPTY_DRAFT: ComposerDraft = { text: "", references: [] };

function renderPlaceholderLine(line: PlaceholderLine) {
  return (
    <span key={line.id} className="reference-placeholder-line">
      {line.parts.map((part, index) => typeof part === "string" ? part : (
        <span key={index} className="reference-placeholder-keys">
          {part.keys.map((key) => (
            <kbd key={key}>{key === "Enter" ? <CornerDownLeft size={11} strokeWidth={2} /> : key}</kbd>
          ))}
        </span>
      ))}
    </span>
  );
}

export const Composer = memo(function Composer({
  threadId,
  projectId,
  centered,
  initialCloud,
  leaveCloud,
  onJumpToTasks,
}: {
  initialCloud?: QueueEntry["cloud"];
  leaveCloud?: () => void;
  /** Null for a chat that does not exist yet: the first send creates it. */
  threadId: string | null;
  /** Required when `threadId` is null — the project the chat belongs to. */
  projectId?: string;
  centered: boolean;
  /** Scrolls the transcript to the running task list, from the shelf's tasks line. */
  onJumpToTasks?: () => void;
}) {
  const editorRef = useRef<ReferenceEditorHandle>(null);
  const paneFocused = useContext(PaneFocusContext);
  const feedbackId = useId();
  // Dictation started in this composer: its recorder has the right of the toolbar until the words are in the message.
  const composerId = useId();
  const voiceSession = useVoiceStore((s) => s.session?.composerId === composerId ? s.session : null);
  const sendRequestRef = useRef(0);
  const [sendError, setSendError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);
  // A chat that does not exist yet still keeps its draft, keyed per project so
  // switching away and back does not lose typed words.
  const draftKey = threadId ?? `new:${projectId ?? "unknown"}`;
  // Until first send there is no thread to own a premium speed. Never
  // promote this draft's choice to a default for other chats or panes.
  const [draftSpeed, setDraftSpeed] = useState<SpeedSelection>();
  const defaultModel = useConnectionStore((state) => state.model);
  const providerId = useConnectionStore((state) => state.providerId);
  useEffect(() => { setDraftSpeed(undefined); }, [draftKey, defaultModel, providerId]);
  const draft = useComposerStore((s) => s.drafts[draftKey] ?? EMPTY_DRAFT);
  const setDraft = useComposerStore((s) => s.setDraft);
  const clearDraft = useComposerStore((s) => s.clearDraft);
  const attachments = useComposerAttachments(draftKey);
  const readyAttachments = attachments.filter((item) => item.status === "ready" && item.attachment);
  const [dragging, setDragging] = useState(false);
  const dragDepth = useRef(0);
  const sendKey = usePreferencesStore((s) => s.sendKey);
  const autoFocusComposer = usePreferencesStore((s) => s.autoFocusComposer);
  const showVoiceButton = usePreferencesStore((s) => s.showVoiceButton);
  const signature = useSignatureStore((s) => s.signature);
  const clearSignature = useSignatureStore((s) => s.clearSignature);

  const connection = useConnectionStore((s) => s.connection);
  const hostAlive = useConnectionStore((s) => s.hostAlive);
  const hasConnectedOnce = useConnectionStore((s) => s.hasConnectedOnce);
  const providerError = useConnectionStore((s) => s.providerError);
  const providerAuth = useConnectionStore((s) => s.providerAuth);
  const openSettings = useUiStore((s) => s.openSettings);
  const threads = useThreadsStore((s) => s.threads);
  const queue = useThreadsStore((s) => s.queue);
  const projects = useThreadsStore((s) => s.projects);
  const selectThread = useThreadsStore((s) => s.selectThread);

  const connected = connection.status === "connected";
  const connecting = connection.status === "standby";
  // Chats run side by side: only this chat's own task affects this composer.
  const runningHere = useIsRunning(threadId);
  const queueEntries = queue.filter((q) => q.threadId === threadId);

  const thread = threads.find((t) => t.id === threadId);
  const targetProjectId = thread?.projectId ?? projectId;
  const project = projects.find((p) => p.id === targetProjectId);
  const linked = useConnectionStore(s => s.integrations.roblox?.link);
  const pickedCloud = useCloudTargets(s => threadId ? s[threadId] : undefined);
  const cloud = initialCloud ?? pickedCloud;
  const stale = cloud && (cloud.link !== linked || project?.id !== cloud.projectId || project?.universeId !== cloud.universeId);
  const leave = () => {
    if (threadId) useCloudTargets.setState({ [threadId]: undefined });
    leaveCloud?.();
    setSendError(null);
  };
  // One Studio window at a time: this chat can work only while its own place is the one open.
  const projectIsConnected = connected && !!targetProjectId && targetProjectId === connection.info?.projectKey;

  const providerReady = providerAuth.configured;
  // A question Wright is waiting on: the message box answers it, in the user's own words.
  const asking = useWaitingQuestion(threadId);
  const idleLines = useMemo(
    () => buildChatPlaceholderLines({ sendKey, showVoiceButton }),
    [sendKey, showVoiceButton, threadId],
  );
  const [idleLineIndex, setIdleLineIndex] = useState(0);
  useEffect(() => { setIdleLineIndex(0); }, [idleLines]);

  const canRedirect = runningHere && (cloud ? !stale : projectIsConnected);
  const showIdleTip = !cloud && !asking && !centered && !runningHere;
  const rotateIdleTip = showIdleTip && !sending && draft.text.length === 0;
  useEffect(() => {
    if (!rotateIdleTip || idleLines.length <= 1) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const timer = window.setInterval(() => {
      setIdleLineIndex((current) => (current + 1) % idleLines.length);
    }, 7_000);
    return () => window.clearInterval(timer);
  }, [rotateIdleTip, idleLines.length]);

  const placeholder = cloud ? "Ask about players, earnings, or your shop" : asking
    ? "Type your own answer, or pick one above"
    : centered
      ? "What would you like to build or change?"
      : runningHere
        ? "Queue a message while Wright works"
        : "Follow up with Wright…";
  const placeholderContent = !asking && !centered && canRedirect
    ? renderPlaceholderLine(runningPlaceholderLine(sendKey))
    : showIdleTip
      ? renderPlaceholderLine(idleLines[idleLineIndex % idleLines.length]!)
      : undefined;
  const contentRef = useRef<HTMLDivElement>(null);

  // The new-chat composer types example prompts into its empty placeholder.
  useTypingPlaceholder(contentRef, centered && threadId === null && !sending && draft.text.length === 0, placeholderContent ? "" : placeholder);

  // A request for a different project is allowed to enter the durable queue.
  // The host will label it "waiting for project" and will never run it against
  // the currently connected place. A fully disconnected Studio
  // target still cannot accept a new Studio task.
  // A provider error is actionable state, not a generic send failure. Do not
  // let a fresh send (or a same-thread redirect) discard useful work only to
  // immediately fail again; the Settings link below gives the user a direct
  // recovery path.
  const targetProjectName = project ? projectName(project) : "this place";
  const submission = deriveSubmissionState({
    text: draft.text,
    connected: cloud ? !stale : connected,
    connecting: !cloud && connecting,
    providerReady,
    providerError: !!providerError,
    sending,
    hostAlive,
    projectIsConnected: !!cloud || projectIsConnected,
    targetProjectName,
    runningHere,
    answering: !!asking,
    sendKey,
    attachmentsReady: readyAttachments.length,
    attachmentsUploading: attachments.filter((item) => item.status === "uploading").length,
  });
  const connectionRecovery = studioConnectionPresentation(connection, hostAlive, hasConnectedOnce);
  const connectionBlocker = submission.kind === "host-unavailable" || submission.kind === "connecting" || submission.kind === "disconnected";
  const blocker = sendError
    ? {
        title: "Message wasn’t sent",
        description: sendError,
        action: "Dismiss",
        onAction: () => setSendError(null),
      }
    : stale && hostAlive
      ? {
          title: "Roblox account or game changed",
          description: "Leave Cloud and choose the game again to check access.",
          action: "Leave Cloud",
          onAction: leave,
        }
    : connectionBlocker
      ? {
          title: connectionRecovery.title,
          description: connectionRecovery.detail ?? (submission.kind === "disconnected" && !connectionRecovery.attention ? null : connectionRecovery.description),
          action: hostAlive ? "Connection help" : "Open recovery settings",
          onAction: () => openSettings(connectionRecovery.settingsSection),
        }
      : submission.kind === "provider-missing"
        ? {
            title: "Model provider required",
            description: "Connect a model provider before starting a task.",
            action: "Open provider settings",
            onAction: () => openSettings("providers"),
          }
        : submission.kind === "provider-error"
          ? {
              title: "Model provider needs attention",
              description: "Check your provider connection before starting a task.",
              action: "Open provider settings",
              onAction: () => openSettings("providers"),
            }
          : null;

  // Blocking connection/provider states own the composer surface and must not
  // let autofocus move behind their recovery notice.
  const blocked = blocker !== null;
  useEffect(() => {
    // Several composers can be on screen; only the focused pane's takes the keyboard.
    if (autoFocusComposer && !blocked && paneFocused) editorRef.current?.focusAtCaret();
  }, [autoFocusComposer, blocked, threadId, centered, paneFocused]);

  // Dictated words land at this message box's caret. Detaching (another chat, or the composer gone) ends a recording with its words kept.
  useEffect(() => voice.attachEditor(composerId, draftKey, (spoken) => editorRef.current?.insertDictation(spoken)), [composerId, draftKey]);
  const recording = voiceSession !== null;
  useEffect(() => {
    if (!recording) return;
    // A notice that covers the message box ends the recording too; otherwise the keyboard goes to the box, for Enter and Escape.
    if (blocked) void voice.finish();
    else editorRef.current?.focusAtCaret();
  }, [recording, blocked]);
  // Ctrl Shift M starts dictation in the focused pane.
  useEffect(() => voice.onStartRequest(() => {
    if (!paneFocused || blocked || !usePreferencesStore.getState().showVoiceButton) return false;
    void voice.start({ composerId, draftKey });
    return true;
  }), [composerId, draftKey, paneFocused, blocked]);

  // What a "/" command at the start of the message can do in this chat.
  const providerKind = useConnectionStore((s) => s.providerKind);
  const goal = thread?.goal;
  const defaultAccess = usePreferencesStore((s) => s.accessMode);
  const access = useComposerStore((s) => s.access[draftKey]) ?? defaultAccess;
  /** The chat a command acts on. One that has sent nothing yet is created first, as a first message would. */
  const openThread = async (): Promise<{ threadId: string; created: boolean }> => {
    if (threadId) return { threadId, created: false };
    if (!projectId) throw new Error("Wright could not tell which place this chat belongs to.");
    const made = await hostClient.request({ type: "new_thread", projectId, speed: draftSpeed });
    const createdId = (made.data as { thread?: { id: string } } | undefined)?.thread?.id;
    if (!made.ok || !createdId) throw new Error(made.error ?? "Wright could not create that chat.");
    useComposerStore.getState().setAccess(createdId, access);
    return { threadId: createdId, created: true };
  };
  // A chat with messages shows a transcript: command answers go into it, beside any task still running.
  const hasTurns = useThreadsStore((s) => !!threadId && (s.turnsByThread[threadId]?.length ?? 0) > 0);
  const slashContext: SlashContext = { threadId, projectId: targetProjectId, running: runningHere, queued: queueEntries.length > 0, providerKind, goal, access, inline: hasTurns, openThread };
  const promptCommands = usePromptCommands((s) => s.commands);
  const commands = useMemo<SlashCommandInfo[]>(() => [...localSlashCommands(slashContext), ...promptCommands],
    [threadId, targetProjectId, runningHere, queueEntries.length > 0, providerKind, promptCommands, goal?.status]);
  // The host's commands are known before the first "/" is typed, so a command sent straight away is recognised.
  useEffect(() => { if (hostAlive) void usePromptCommands.getState().refresh(); }, [hostAlive]);
  const [commandNote, setCommandNote] = useState<{ text: string; failed: boolean } | null>(null);
  useEffect(() => {
    if (!commandNote) return;
    const timer = window.setTimeout(() => setCommandNote(null), commandNote.failed ? 8_000 : 4_000);
    return () => window.clearTimeout(timer);
  }, [commandNote]);

  /**
   * One of the app's own commands: it runs here and nothing is sent to the agent.
   * In a chat with messages, what was typed and its answer go into the chat;
   * otherwise a line shows above the composer.
   */
  const runCommand = (name: LocalCommandName, argument: string, draftAtRun: ComposerDraft) => {
    const requestId = sendRequestRef.current;
    const inChat = slashContext.inline && threadId ? threadId : null;
    const typed = draftAtRun.text.trim();
    const afterRunId = inChat ? useThreadsStore.getState().turnsByThread[inChat]?.at(-1)?.runId ?? null : null;
    setSendError(null);
    setCommandNote(null);
    void runLocalCommand(name, slashContext, argument)
      .then((output) => {
        // A command that did not run leaves its words in place to be corrected.
        if ((useComposerStore.getState().drafts[draftKey] ?? EMPTY_DRAFT) === draftAtRun) clearDraft(draftKey);
        if (!output) return;
        if (inChat) postCommandAnswer(inChat, targetProjectId, typed, afterRunId, output);
        else if (typeof output === "string" && requestId === sendRequestRef.current) setCommandNote({ text: output, failed: false });
      })
      .catch((error) => {
        const failure = error instanceof Error ? error : new Error("That command could not run.");
        if (inChat) postCommandAnswer(inChat, targetProjectId, typed, afterRunId, failure);
        else if (requestId === sendRequestRef.current) setCommandNote({ text: failure.message, failed: true });
      });
  };

  /**
   * A pending chat becomes real here, not when "New chat" was clicked. If the
   * task cannot start, the just-created chat is removed again so a failed send
   * never leaves an empty row in the sidebar.
   */
  const startRun = async (
    text: string,
    references: ComposerDraft["references"],
    files: MessageAttachment[],
    command?: string,
    mode: "queue" | "redirect" = "queue",
  ): Promise<string> => {
    const access = useComposerStore.getState().access[draftKey] ?? usePreferencesStore.getState().accessMode;
    const attached = { ...(cloud && { cloud }), ...(files.length ? { attachments: files } : {}), ...(command ? { command } : {}) };
    if (!cloud && project && (access === "plan" || command === "build" || command?.startsWith("plan-") || references.some((ref) => ref.kind === "plan"))) {
      await flushPlan(planKeyOf(project));
    }
    if (threadId) {
      const runMode = mode === "redirect" && runningHere && (cloud || projectIsConnected) ? "redirect" : "queue";
      const ack = await hostClient.request({ type: "run", threadId, text, references, ...attached, mode: runMode, access });
      if (!ack.ok) throw new Error(ack.error ?? "Wright could not start that task.");
      return threadId;
    }
    if (!projectId) throw new Error("Wright could not tell which place this chat belongs to.");
    const created = await hostClient.request({ type: "new_thread", projectId, speed: draftSpeed });
    const createdId = (created.data as { thread?: { id: string } } | undefined)?.thread?.id;
    if (!created.ok || !createdId) {
      throw new Error(created.error ?? "Wright could not create that chat.");
    }
    // The mode chosen for the new chat stays with the chat it became.
    useComposerStore.getState().setAccess(createdId, access);
    const ack = await hostClient.request({ type: "run", threadId: createdId, text, references, ...attached, mode: "queue", access });
    if (!ack.ok) {
      void hostClient.request({ type: "delete_thread", threadId: createdId }).catch(() => {});
      throw new Error(ack.error ?? "Wright could not start that task.");
    }
    if (cloud) useCloudTargets.setState({ [createdId]: cloud });
    return createdId;
  };

  const send = (typed?: ComposerDraft, mode: "queue" | "redirect" = "queue") => {
    const current = typed ?? draft;
    const command = parseSubmission(current.text, commands);
    if (cloud && (command || current.references.length || stale)) {
      setSendError(stale ? "Leave Cloud and choose the game again." : "Cloud only accepts questions without slash commands or Studio references.");
      return;
    }
    if (command && isLocalCommand(command.command.name)) {
      runCommand(command.command.name, command.argument, current);
      return;
    }
    // Plain words typed while a question waits are its answer. A prompt command or attached files are still a message.
    if (asking && !command && readyAttachments.length === 0) {
      if (hostAlive && questionActions.typed(asking, questionAnswerText(current))) clearDraft(draftKey);
      return;
    }
    // A prompt command travels by name; the host puts its text around what was typed after it.
    const rawText = command ? command.argument : current.text;
    const text = !command && !cloud ? applySignature(rawText, useSignatureStore.getState().signature) : rawText;
    const shift = command ? current.text.indexOf(command.argument, command.argumentStart) : 0;
    const references = command
      ? current.references.filter((reference) => reference.start >= shift).map((reference) => ({ ...reference, start: reference.start - shift, end: reference.end - shift }))
      : current.references;
    if (!submission.canSubmit) return;
    const draftAtSend = current;
    const sentAttachments = readyAttachments;
    const sentIds = new Set(sentAttachments.map((item) => item.localId));
    const requestId = sendRequestRef.current + 1;
    sendRequestRef.current = requestId;
    setSendError(null);
    // Clear the box right away so sending, queuing, and Ctrl+Enter handoffs feel
    // instantaneous; if the host refuses the request, restore the draft below.
    clearDraft(draftKey);
    if (sentIds.size > 0) {
      useComposerStore.getState().updateAttachments(draftKey, (items) => items.filter((item) => !sentIds.has(item.localId) && item.status !== "error"));
    }
    // Only lock the send button while creating a brand-new chat (prevents duplicate
    // empty threads on double-Enter); existing chats stay immediately ready to type.
    const lockSending = threadId === null;
    if (lockSending) setSending(true);
    void startRun(text, references, sentAttachments.map((item) => item.attachment!), command?.command.name, mode)
      .then((startedThreadId) => {
        if (requestId !== sendRequestRef.current) return;
        if (startedThreadId && startedThreadId !== threadId) selectThread(startedThreadId);
      })
      .catch((error) => {
        if (requestId !== sendRequestRef.current) return;
        const currentDraft = useComposerStore.getState().drafts[draftKey] ?? EMPTY_DRAFT;
        if (currentDraft.text.length === 0 && currentDraft.references.length === 0) {
          setDraft(draftKey, draftAtSend);
        }
        if (sentAttachments.length > 0) {
          useComposerStore.getState().updateAttachments(draftKey, (items) => {
            const existing = new Set(items.map((item) => item.localId));
            return [...sentAttachments.filter((item) => !existing.has(item.localId)), ...items];
          });
        }
        setSendError(
          error instanceof Error
            ? `${error.message} Your draft is still here.`
            : "Wright could not start that task. Your draft is still here.",
        );
      })
      .finally(() => {
        if (lockSending && requestId === sendRequestRef.current) setSending(false);
      });
  };

  /**
   * While dictation runs here, the key that sends finishes it instead, so
   * words not yet on screen are never sent, and Escape cancels it. A mention
   * or command list open in the message box keeps both keys.
   */
  const onVoiceKey = (event: KeyboardEvent<HTMLDivElement>): boolean => {
    if (!voiceSession || event.nativeEvent.isComposing || !(event.target instanceof HTMLElement)) return false;
    const box = event.target.closest('[aria-label="Message Wright"]');
    if (box?.getAttribute("aria-expanded") === "true") return false;
    const sends = !!box && event.key === "Enter" && (sendKey === "enter" ? !event.shiftKey : event.ctrlKey || event.metaKey);
    if (!sends && event.key !== "Escape") return false;
    event.preventDefault();
    event.stopPropagation();
    if (sends) void voice.finish();
    else voice.cancel();
    return true;
  };

  /**
   * With the message box empty, the arrow keys move through a waiting
   * question's options and Enter takes the one they are on. Seen before the
   * editor sees the key; letters are never taken, so typing still types.
   */
  const onQuestionKey = (event: KeyboardEvent<HTMLDivElement>) => {
    if (onVoiceKey(event)) return;
    if (!asking || draft.text.length > 0 || event.nativeEvent.isComposing) return;
    if (event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    if (!(event.target instanceof HTMLElement) || !event.target.closest('[aria-label="Message Wright"]')) return;
    const handled = event.key === "ArrowDown" ? questionActions.moveHighlight(asking, 1)
      : event.key === "ArrowUp" ? questionActions.moveHighlight(asking, -1)
      : event.key === "Enter" ? questionActions.enter(asking)
      : event.key === "Escape" ? questionActions.clearHighlight(asking)
      : false;
    if (!handled) return;
    event.preventDefault();
    event.stopPropagation();
  };

  useEffect(() => {
    // A reply for the previous chat must never clear this chat's draft or
    // replace its current feedback after the user navigates away.
    sendRequestRef.current += 1;
    setSendError(null);
    setSending(false);
    setCommandNote(null);
  }, [threadId]);

  return (
    <div className={`composer-frame mx-auto w-full max-w-[var(--chat-content-width)] ${centered && blocker ? "is-setup" : ""}`}>
      {/* The shelf: passive rows, tucked behind what is below. It hides itself when it has none. */}
      <div className="composer-shelf">
        {threadId && !centered && <TodoTracker threadId={threadId} onJumpToCard={onJumpToTasks} />}
        {cloud ? <CloudLabel name={stale ? "Account or game changed" : targetProjectName} onExit={leave} />
          : !centered && threadId && !projectIsConnected && !asking && linked && !runningHere && <CloudPicker threadId={threadId} projectId={targetProjectId} />}
        {!blocker && !cloud && <StudioPlaytestNotice projectId={targetProjectId} />}
        {queueEntries.length > 0 && <div className="shelf-queue" role="group" aria-label="Queued messages">
          {queueEntries.map((entry) => <QueuedMessage key={entry.queueId} entry={entry}
            canSendNow={hostAlive && (entry.cloud ? entry.cloud.link === linked : projectIsConnected)}
            waitingFor={targetProjectName} />)}
        </div>}
        {commandNote && !blocker && <div className="shelf-row" role={commandNote.failed ? "alert" : "status"}>
          <span className="shelf-icon" aria-hidden="true"><SquareSlash size={13} /></span>
          <span className={`shelf-text is-wrapping ${commandNote.failed ? "is-failed" : ""}`}>{commandNote.text}</span>
        </div>}
        {signature && !blocker && !cloud && <div className="shelf-row" title={signature}>
          <span className="shelf-icon" aria-hidden="true"><PenLine size={13} /></span>
          <span className="shelf-text">Signature: {signature}</span>
          <IconButton size="sm" className="shelf-icon-action" label="Remove signature" onClick={() => clearSignature()}>
            <X size={12} />
          </IconButton>
        </div>}
      </div>
      <ComposerDock threadId={threadId} asking={asking}>
      <div className={`composer-surface ${blocker ? "is-blocked" : ""} ${runningHere ? "has-active-run" : ""}`}
        data-draft-key={draftKey}
        onKeyDownCapture={onQuestionKey}
        onDragEnter={(event) => {
          if (blocker || !dragHasFiles(event)) return;
          event.preventDefault();
          dragDepth.current += 1;
          setDragging(true);
        }}
        onDragOver={(event) => {
          if (blocker || !dragHasFiles(event)) return;
          event.preventDefault();
          event.dataTransfer.dropEffect = "copy";
        }}
        onDragLeave={() => {
          dragDepth.current = Math.max(0, dragDepth.current - 1);
          if (dragDepth.current === 0) setDragging(false);
        }}
        onDrop={(event) => {
          dragDepth.current = 0;
          setDragging(false);
          if (blocker || !dragHasFiles(event)) return;
          event.preventDefault();
          addAttachments(draftKey, event.dataTransfer.files);
          editorRef.current?.focusAtCaret();
        }}>
        {dragging && <DropOverlay />}
        <div className="composer-content" ref={contentRef} inert={!!blocker} aria-hidden={blocker ? true : undefined}>
          <AttachmentTray chatKey={draftKey} />
          <ReferenceEditor
          ref={editorRef}
          draft={draft}
          draftKey={draftKey}
          projectId={targetProjectId}
          planKey={project && planKeyOf(project)}
          currentDataModelId={projectIsConnected ? connection.info?.dataModelId ?? null : null}
          connected={!cloud && projectIsConnected}
          placeholder={placeholder}
          placeholderContent={placeholderContent}
          centered={centered}
          autoFocus={autoFocusComposer && !blocker && paneFocused}
          sendKey={sendKey}
          describedBy={feedbackId}
          onChange={(next) => setDraft(draftKey, next)}
          onSubmit={send}
          slashCommands={commands}
          onSlashOpen={() => void usePromptCommands.getState().refresh()}
          onPasteFiles={(files) => addAttachments(draftKey, files)}
          />

          <div className="composer-toolbar">
          <ComposerAddMenu
            chatKey={draftKey}
            canMention={!cloud && !!project}
            onBeforeOpen={() => editorRef.current?.rememberCaret()}
            onMention={() => editorRef.current?.openReferences()}
            canCommand={!cloud && draft.text.length === 0}
            onCommands={() => editorRef.current?.openCommands()}
          />
          {!cloud && <AccessModeSelector chatKey={draftKey} />}
          <div className="composer-toolbar-end">
            {voiceSession ? <>
              <VoiceRecorder phase={voiceSession.phase} startedAt={voiceSession.startedAt} doneKey={sendKey === "enter" ? "Enter" : "Ctrl Enter"} />
              {runningHere && threadId && <span className="composer-send-placeholder" aria-hidden="true" />}
            </> : <>
            <ModelSelector threadId={threadId ?? undefined} draftSpeed={draftSpeed} onDraftSpeed={setDraftSpeed} />
            {/* The home composer has no chat to measure. */}
            {!centered && <ContextMeter threadId={threadId} />}
            <VoiceButton composerId={composerId} draftKey={draftKey} onBeforeStart={() => editorRef.current?.rememberCaret()} />
            {runningHere && threadId ? (
              <span className="composer-send-placeholder" aria-hidden="true" />
            ) : <button
              type="button"
              onClick={() => send()}
              disabled={!submission.canSubmit}
              aria-label={submission.actionLabel}
              aria-describedby={feedbackId}
              data-tooltip={submission.canSubmit ? "Send" : submission.actionLabel}
              className="composer-send"
            >
              {sending ? <LoaderCircle size={15} className="animate-spin" /> : <ArrowUp size={16} strokeWidth={2.2} />}
            </button>}
            </>}
          </div>
          </div>
        </div>
        {blocker && (
          <div className="composer-blocker" role={sendError ? "alert" : "status"} aria-live="polite">
            <div className="composer-blocker-copy">
              <div className="composer-blocker-heading">
                {sendError || submission.kind === "provider-missing" || submission.kind === "provider-error" || connectionRecovery.attention ? <CircleAlert size={16} /> : <Cable size={16} />}
                <strong>{blocker.title}</strong>
              </div>
              {blocker.description && <p>{blocker.description}</p>}
            </div>
            {blocker.action && blocker.onAction && (
              <button type="button" onClick={blocker.onAction}>{blocker.action}</button>
            )}
          </div>
        )}
        {runningHere && threadId && <StopTaskButton threadId={threadId} iconOnly iconSize={13}
          className="composer-send composer-stop" />}
      </div>
      </ComposerDock>

      <span id={feedbackId} className="sr-only" role="status" aria-live="polite">
        {!blocker ? submission.feedback : null}
      </span>

    </div>
  );
});

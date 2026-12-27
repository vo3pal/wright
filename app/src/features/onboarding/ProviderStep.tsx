/**
 * Step 1 of setup: connect an AI without leaving the wizard. Picking a choice
 * starts its sign-in at once (a browser for ChatGPT, the program's own sign-in
 * for Claude Code and the Antigravity CLI); a key provider opens its key field.
 * The sign-ins and the key form are the Providers page's own (useProviderManager).
 */
import { useEffect, useId, useRef, useState, type ReactNode } from "react";
import { AlertCircle, ArrowUpCircle, Check, ChevronLeft, ChevronRight, Copy, ExternalLink, LoaderCircle, RefreshCw, Terminal, UserCheck } from "lucide-react";
import type { ProviderKind, ProviderSummary } from "@/bridge/providers";
import type { CliProviderId, CliProviderStatus } from "@/protocol/messages";
import { useConnectionStore } from "@/state/connectionStore";
import { useOnboardingStore, useSetupProgress } from "@/state/onboardingStore";
import { CLI_PROGRAMS } from "@/features/settings/providers/CliProviderPanel";
import { ProviderConnection } from "@/features/settings/providers/ProviderConnection";
import { providerFormProblem } from "@/features/settings/providers/ProviderForm";
import { ProviderMark } from "@/features/settings/providers/ProviderMark";
import { DRAFT_ID, providerDefinition, providerStatus, providerTitle } from "@/features/settings/providers/providerCatalog";
import { formBusy, isCliProvider, programBusy, useProviderManager, type CliCheckState, type ProviderManager } from "@/features/settings/providers/useProviderManager";
import "@/features/settings/providers/providers.css";
import { WizardPage, useAdvanceWhenDone, type WizardAction, type WizardNote } from "./WizardPage";

/** What each choice uses, in a few plain words. */
const USES: Partial<Record<ProviderKind, string>> = {
  chatgpt: "Your ChatGPT plan",
  "claude-code": "Your Claude plan · Claude Code",
  antigravity: "Your Google AI plan · Antigravity CLI",
  openrouter: "Pay as you go with an API key",
  compatible: "A model running on this computer",
};
const usesOf = (kind: ProviderKind) => USES[kind] ?? "API key";
/** Account label shown on the second row of a CLI provider's status card. */
const ACCOUNT_LABELS: Record<CliProviderId, string> = { "claude-code": "Claude account", antigravity: "Google account" };

function Spinner({ size = 14 }: { size?: number }) {
  return <LoaderCircle size={size} className="animate-spin" aria-hidden="true" />;
}

function cliRowEnd(status: CliProviderStatus | undefined, checkState: CliCheckState): { content: ReactNode; tone?: "ok" | "warn" } {
  if (!status) {
    if (checkState === "checking") return { content: <><Spinner size={12} />Checking</> };
    if (checkState === "error") return { content: <>Retry<ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /></>, tone: "warn" };
    return { content: <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /> };
  }
  if (!status.installed) return { content: <>Install<ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /></> };
  const tooOld = !!status.tooOld || (!!status.problem && /too old/i.test(status.problem));
  if (tooOld) return { content: <>Update required<ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /></>, tone: "warn" };
  if (status.loggedIn) {
    if (status.updateAvailable) return { content: <>Signed in · Update<ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /></>, tone: "ok" };
    return { content: "Signed in", tone: "ok" };
  }
  if (status.updateAvailable) return { content: <>Update available<ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /></>, tone: "warn" };
  return { content: <>Sign in<ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" /></> };
}

interface ChoiceProps {
  summary: ProviderSummary;
  manager: ProviderManager;
  /** The provider in use is working. One that needs attention stays a button, so it can be fixed. */
  working: boolean;
  onChoose: (summary: ProviderSummary) => void;
  label?: string;
  detail?: string;
}

function Choice({ summary, manager, working, onChoose, label, detail }: ChoiceProps) {
  const item = providerDefinition(summary.kind);
  const status = providerStatus(summary);
  const cliStatus = isCliProvider(summary.kind) ? manager.cli[summary.kind] : undefined;
  const cliHasUpdate = !!cliStatus?.installed && (!!cliStatus.updateAvailable || !!cliStatus.tooOld);
  const connected = status === "active" && working && !cliHasUpdate;

  let end: ReactNode;
  let endTone: "ok" | "warn" | undefined;
  if (status === "active" && working) {
    if (cliHasUpdate) {
      end = <><Check size={14} strokeWidth={2.4} aria-hidden="true" />Connected · Update</>;
      endTone = "ok";
    } else {
      end = <><Check size={14} strokeWidth={2.4} aria-hidden="true" />Connected</>;
      endTone = "ok";
    }
  } else if (manager.busy?.kind === "select" && manager.busy.id === summary.id) {
    end = <Spinner />;
  } else if (isCliProvider(summary.kind)) {
    const cue = cliRowEnd(cliStatus, manager.cliCheck[summary.kind]);
    end = cue.content;
    endTone = cue.tone;
  } else if (status === "connected") {
    end = "Signed in";
    endTone = "ok";
  } else if (item.recommended) {
    end = "Recommended";
  } else {
    end = <ChevronRight size={15} strokeWidth={1.75} aria-hidden="true" />;
  }

  const inside = (
    <>
      <ProviderMark provider={item} />
      <span className="ob-choice-copy">
        <span className="ob-choice-name">{label ?? providerTitle(summary)}</span>
        <span className="ob-choice-detail">{detail ?? usesOf(summary.kind)}</span>
      </span>
      <span className={`ob-choice-end${endTone === "ok" ? " is-ok" : endTone === "warn" ? " is-warn" : ""}`}>{end}</span>
    </>
  );
  return (
    <li>
      {connected
        ? <div className="ob-choice is-connected">{inside}</div>
        : <button type="button" className="ob-choice" disabled={manager.actionsOff} onClick={() => onChoose(summary)}>{inside}</button>}
    </li>
  );
}

function CommandBox({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    });
  };
  return (
    <div className="ob-command">
      <span className="ob-command-prompt" aria-hidden="true">PS&gt;</span>
      <code>{command}</code>
      <button type="button" onClick={copy} aria-label={copied ? "Copied command" : "Copy command"} data-tooltip={copied ? "Copied" : "Copy"}>
        {copied ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

/** The chosen provider, in the panel: a way back, its name, optional trailing action, and what it needs now. */
function Detail({ summary, title, trailing, onBack, children }: {
  summary: ProviderSummary;
  title: string;
  trailing?: ReactNode;
  onBack: () => void;
  children: ReactNode;
}) {
  return (
    <div className="ob-detail">
      <div className="ob-detail-head">
        <button type="button" className="ob-icon-button" aria-label="Back to all choices" data-tooltip="Back" onClick={onBack}>
          <ChevronLeft size={16} strokeWidth={1.9} aria-hidden="true" />
        </button>
        <ProviderMark provider={providerDefinition(summary.kind)} />
        <h2>{title}</h2>
        {trailing && <div className="ob-detail-trailing">{trailing}</div>}
      </div>
      <div className="ob-detail-body">{children}</div>
    </div>
  );
}

export function ProviderStep() {
  const manager = useProviderManager();
  const { opened, rows, cli, cliCheck, cliError, cliManualUpdate } = manager;
  const go = useOnboardingStore((state) => state.go);
  const progress = useSetupProgress();
  const providerName = useConnectionStore((state) => state.provider);
  const providerKind = useConnectionStore((state) => state.providerKind);
  const providerError = useConnectionStore((state) => state.providerError);
  const [showMore, setShowMore] = useState(false);
  const [showManualUpdate, setShowManualUpdate] = useState(false);
  const formId = useId();
  const panel = useRef<HTMLDivElement>(null);
  /** The program picked from the list: once it is known to be installed, its sign-in starts by itself. */
  const intent = useRef<string | null>(null);
  /** The program whose sign-in was started from this page: once it finishes, Wright switches to it. */
  const signingInTo = useRef<string | null>(null);

  // A program that is selected but signed out is not a connection yet.
  const program = isCliProvider(providerKind) ? cli[providerKind] : undefined;
  const done = progress.provider && !(program && !(program.installed && program.loggedIn));
  useAdvanceWhenDone(done, "provider");

  const openedId = opened?.id;
  const openedKind = opened?.kind;
  const openedProgram = opened && isCliProvider(opened.kind) ? cli[opened.kind] : undefined;
  const openedCliHasUpdate = !!openedProgram?.installed && (!!openedProgram.updateAvailable || !!openedProgram.tooOld);
  const openedInUse = !!opened && opened.active && opened.configured;
  const openedSignedIn = !!opened && isCliProvider(opened.kind) && opened.configured && !opened.active;

  useEffect(() => { setShowManualUpdate(false); }, [openedId]);

  // The connection that was being set up is now the one in use and working: back to the list (unless updating it).
  useEffect(() => {
    if (openedInUse && done && !openedCliHasUpdate) manager.closeForm();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedInUse, done, openedCliHasUpdate]);

  useEffect(() => {
    if (!opened || !openedSignedIn || signingInTo.current !== opened.kind || manager.busy) return;
    signingInTo.current = null;
    void manager.select(opened);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedSignedIn, openedId]);

  // A program picked from the list: start its sign-in as soon as it answers installed and signed out (and not too old / errored).
  useEffect(() => {
    if (!opened || intent.current !== opened.id || !isCliProvider(opened.kind) || !openedProgram) return;
    intent.current = null;
    const tooOld = !!openedProgram.tooOld || /too old/i.test(openedProgram.problem ?? "");
    const checkProblem = !!openedProgram.problem && !/not signed in/i.test(openedProgram.problem);
    if (!openedProgram.installed || openedProgram.loggedIn || openedProgram.signingIn || openedProgram.updating || tooOld || checkProblem) return;
    signingInTo.current = opened.kind;
    manager.cliRequest(opened.kind, "login");
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedId, openedProgram]);

  // When waiting for the user to install a CLI in PowerShell, re-check automatically when they return to Wright.
  useEffect(() => {
    if (!opened || !isCliProvider(opened.kind)) return;
    const kind = opened.kind;
    const status = cli[kind];
    if (!status || status.installed) return;
    let lastFocusCheck = 0;
    const onFocus = () => {
      const now = Date.now();
      if (now - lastFocusCheck < 2_000) return;
      lastFocusCheck = now;
      manager.checkCli(kind);
    };
    window.addEventListener("focus", onFocus);
    return () => window.removeEventListener("focus", onFocus);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [openedKind, openedProgram?.installed]);

  useEffect(() => {
    if (openedId) panel.current?.querySelector<HTMLElement>("input:not(:disabled)")?.focus();
  }, [openedId]);

  const choose = (summary: ProviderSummary) => {
    const cliStatus = isCliProvider(summary.kind) ? cli[summary.kind] : undefined;
    const hasUpdate = !!cliStatus?.installed && (!!cliStatus.updateAvailable || !!cliStatus.tooOld);
    if (providerStatus(summary) === "connected" && !hasUpdate) {
      void manager.select(summary);
      return;
    }
    manager.openForm(summary);
    if (isCliProvider(summary.kind)) intent.current = summary.id;
    else if (providerDefinition(summary.kind).authMode === "oauth" && !summary.configured) void manager.login(summary);
  };
  const back = () => {
    intent.current = null;
    manager.closeForm();
  };

  const featured = [...rows.subscription, ...rows.apiKey.filter((entry) => providerDefinition(entry.kind).recommended)];
  const others = [...rows.apiKey.filter((entry) => !providerDefinition(entry.kind).recommended), ...rows.custom];

  let note: WizardNote | null = providerError ? { text: providerError, tone: "fail" }
    : manager.pageFeedback?.error ? { text: manager.pageFeedback.text, tone: "fail" }
      : manager.locked ? { text: "A task is running. Setup can continue when it finishes.", tone: "warn" }
        : done && manager.modelsError ? { text: `Couldn’t load models: ${manager.modelsError}`, tone: "fail" }
          : null;
  let primary: WizardAction = { label: "Continue", disabled: !done, onClick: () => go("studio") };
  let links: ReactNode = null;
  let body: ReactNode;

  if (opened && isCliProvider(opened.kind)) {
    const kind = opened.kind;
    const texts = CLI_PROGRAMS[kind];
    const busy = programBusy(manager);
    const checkState = cliCheck[kind];
    const checkErr = cliError[kind];
    const checking = busy === "check" || checkState === "checking";
    const updating = busy === "update" || !!openedProgram?.updating;
    const tooOld = !!openedProgram?.tooOld || (!!openedProgram?.problem && /too old/i.test(openedProgram.problem));
    const updateAvailable = tooOld || !!openedProgram?.updateAvailable || !!openedProgram?.outdated;
    const checkProblem = !!openedProgram?.installed && !openedProgram.loggedIn && !tooOld && !!openedProgram.problem && !/not signed in/i.test(openedProgram.problem);
    const manualCmd = cliManualUpdate[kind] || openedProgram?.updateCommand || texts.updateCommand;
    const checkAgain: WizardAction = {
      label: checking ? "Checking…" : "Check again",
      busy: checking,
      disabled: manager.actionsOff || updating,
      onClick: () => manager.cliRequest(kind, "check"),
    };

    // Row 1: Program status
    let programDetail = "Checking this computer…";
    let programDone = false;
    let programAttention = false;
    let programEnd: ReactNode = <Spinner />;
    if (!openedProgram) {
      if (checkState === "error") {
        programDetail = "Couldn’t verify installation";
        programAttention = true;
        programEnd = <AlertCircle size={15} strokeWidth={2} />;
      }
    } else if (updating) {
      programDetail = openedProgram.latestVersion ? `Updating to v${openedProgram.latestVersion}…` : "Updating…";
      programEnd = <Spinner />;
    } else if (!openedProgram.installed) {
      programDetail = "Not installed";
      programEnd = null;
    } else if (tooOld) {
      programDetail = openedProgram.latestVersion ? `Update required · v${openedProgram.latestVersion} available` : "Update required";
      programAttention = true;
      programEnd = <AlertCircle size={15} strokeWidth={2} />;
    } else if (checkProblem) {
      programDetail = "Couldn’t verify status";
      programAttention = true;
      programEnd = <AlertCircle size={15} strokeWidth={2} />;
    } else {
      programDone = true;
      programDetail = openedProgram.updateAvailable && openedProgram.latestVersion
        ? `v${openedProgram.latestVersion} available`
        : openedProgram.outdated
          ? "Update recommended"
          : openedProgram.latestVersion
            ? "Up to date"
            : "Installed";
      programEnd = updateAvailable ? (
        <button
          type="button"
          className="ob-row-action"
          disabled={manager.actionsOff || busy !== null || checking}
          onClick={() => manager.cliRequest(kind, "update")}
        >
          <ArrowUpCircle size={13} strokeWidth={2} aria-hidden="true" />
          Update
        </button>
      ) : (
        <Check size={15} strokeWidth={2.4} />
      );
    }

    // Row 2: Account status
    let accountDetail = "Waiting for program check…";
    let accountDone = false;
    let accountEnd: ReactNode = null;
    const signingIn = !!openedProgram?.signingIn || busy === "login";
    if (!openedProgram) {
      accountDetail = checkState === "error" ? "Waiting for program check" : "Checking…";
    } else if (!openedProgram.installed) {
      accountDetail = "Install the program first";
    } else if (tooOld) {
      accountDetail = "Update the program first";
    } else if (updating) {
      accountDetail = "Waiting for update…";
    } else if (checkProblem) {
      accountDetail = "Couldn’t check sign-in";
    } else if (signingIn) {
      accountDetail = "Waiting for sign-in…";
      accountEnd = <Spinner />;
    } else if (openedProgram.loggedIn) {
      accountDone = true;
      const acct = texts.account(openedProgram);
      const plan = openedProgram.plan ? (kind === "claude-code" ? `${openedProgram.plan} plan` : openedProgram.plan) : null;
      accountDetail = plan && acct !== "your Google account" && acct !== "your Claude account"
        ? `${acct} · ${plan}`
        : plan
          ? `${acct} · ${plan}`
          : acct;
      accountEnd = <Check size={15} strokeWidth={2.4} />;
    } else {
      accountDetail = "Not signed in";
    }

    // Detail content + primary button + footer links
    let below: ReactNode = null;
    if (!openedProgram) {
      if (checkState === "error") {
        below = <div className="ob-callout is-fail" role="alert">{checkErr || `Couldn’t check ${texts.program}. Make sure Wright’s service is running and try again.`}</div>;
        primary = checkAgain;
      } else {
        below = <p className="ob-text is-muted">Checking PATH and standard install folders on this computer.</p>;
        primary = { label: "Checking…", busy: true, disabled: true };
      }
    } else if (!openedProgram.installed) {
      below = (
        <>
          <p className="ob-text">Run this in PowerShell to install {texts.program}. Wright detects it automatically when you return.</p>
          <CommandBox command={texts.installCommand} />
        </>
      );
      primary = checkAgain;
      links = (
        <a className="ob-quiet" href={texts.docsUrl} target="_blank" rel="noopener noreferrer">
          {texts.installLabel}
          <ExternalLink size={12} aria-hidden="true" />
        </a>
      );
    } else if (tooOld) {
      below = (
        <>
          <p className="ob-text">
            {texts.program} v{openedProgram.version} is older than Wright supports. Update it to continue.
          </p>
          {(showManualUpdate || !!cliManualUpdate[kind]) && <CommandBox command={manualCmd} />}
        </>
      );
      primary = {
        label: updating ? `Updating ${texts.program}…` : `Update ${texts.program}`,
        busy: updating,
        disabled: manager.actionsOff || checking,
        onClick: () => manager.cliRequest(kind, "update"),
      };
      links = !showManualUpdate && !cliManualUpdate[kind] ? (
        <button type="button" className="ob-quiet" onClick={() => setShowManualUpdate(true)}>Update manually in PowerShell</button>
      ) : (
        <button type="button" className="ob-quiet" disabled={checking || updating} onClick={() => manager.cliRequest(kind, "check")}>Check again</button>
      );
    } else if (checkProblem) {
      below = <div className="ob-callout is-warn" role="status">{openedProgram.problem}</div>;
      primary = checkAgain;
    } else if (!openedProgram.loggedIn) {
      below = (
        <>
          <p className="ob-text is-muted">
            {signingIn
              ? texts.signingInHint
              : (texts.signInIntro ?? `Sign in with your ${texts.service} account. ${texts.program} keeps the sign-in; Wright never sees it.`)}
          </p>
          {cliManualUpdate[kind] && <CommandBox command={manualCmd} />}
        </>
      );
      primary = {
        label: signingIn ? "Waiting for sign-in" : texts.signIn,
        busy: signingIn,
        disabled: manager.actionsOff || busy !== null || updating,
        onClick: () => {
          signingInTo.current = kind;
          manager.cliRequest(kind, "login");
        },
      };
      if (signingIn) {
        links = (
          <button type="button" className="ob-quiet" onClick={() => manager.cliRequest(kind, "cancel_login")}>
            Cancel sign-in
          </button>
        );
      }
    } else {
      below = (
        <>
          <p className="ob-text is-muted">
            {updateAvailable && openedProgram.latestVersion
              ? `Ready to use. You can update to v${openedProgram.latestVersion} above or continue now.`
              : `Ready to use with your ${texts.service} plan.`}
          </p>
          {cliManualUpdate[kind] && <CommandBox command={manualCmd} />}
        </>
      );
      primary = openedInUse && done
        ? { label: "Continue", disabled: updating, onClick: () => go("studio") }
        : { label: `Use ${texts.service}`, busy: busy === "select", disabled: manager.actionsOff || updating, onClick: () => void manager.select(opened) };
    }

    if (manager.dialogFeedback) {
      note = { text: manager.dialogFeedback.text, tone: manager.dialogFeedback.error ? "fail" : "muted" };
    }

    const refreshButton = (
      <button
        type="button"
        className="ob-icon-button"
        disabled={checking || updating || signingIn}
        onClick={() => manager.cliRequest(kind, "check")}
        aria-label={`Check ${texts.program} again`}
        data-tooltip="Check again"
      >
        <RefreshCw size={14} strokeWidth={1.9} className={checking ? "animate-spin" : undefined} aria-hidden="true" />
      </button>
    );

    body = (
      <Detail summary={opened} title={texts.service} trailing={refreshButton} onBack={back}>
        <ul className="ob-rows">
          <li className={`ob-row${programDone ? " is-done" : ""}${programAttention ? " is-attention" : ""}`}>
            <span className="ob-row-tile" aria-hidden="true"><Terminal size={15} strokeWidth={1.85} /></span>
            <span className="ob-row-copy">
              <span className="ob-row-title-line">
                <span className="ob-row-title">{texts.program}</span>
                {openedProgram?.version && <span className="ob-version-tag">v{openedProgram.version}</span>}
              </span>
              <span className="ob-row-detail">{programDetail}</span>
            </span>
            <span className="ob-row-end" aria-hidden={!updateAvailable || tooOld || updating || undefined}>{programEnd}</span>
          </li>
          <li className={`ob-row${accountDone ? " is-done" : ""}`}>
            <span className="ob-row-tile" aria-hidden="true"><UserCheck size={15} strokeWidth={1.85} /></span>
            <span className="ob-row-copy">
              <span className="ob-row-title">{ACCOUNT_LABELS[kind]}</span>
              <span className="ob-row-detail">{accountDetail}</span>
            </span>
            <span className="ob-row-end" aria-hidden="true">{accountEnd}</span>
          </li>
        </ul>
        {below}
      </Detail>
    );
  } else if (opened && providerDefinition(opened.kind).authMode === "oauth" && !opened.configured) {
    const signingIn = formBusy(manager) === "login";
    body = (
      <Detail summary={opened} title="ChatGPT" onBack={back}>
        {signingIn
          ? <p className="ob-text ob-waiting"><Spinner />Finish signing in in the browser window that opened, then come back here.</p>
          : <p className="ob-text">Sign in with the ChatGPT account that has your plan. Your browser opens to finish.</p>}
      </Detail>
    );
    primary = { label: signingIn ? "Waiting for sign-in" : "Sign in with ChatGPT", busy: signingIn, disabled: manager.actionsOff, onClick: () => void manager.login(opened) };
    if (manager.dialogFeedback?.error) note = { text: manager.dialogFeedback.text, tone: "fail" };
  } else if (opened) {
    const saving = formBusy(manager) === "save";
    const problem = manager.form ? providerFormProblem(manager.form, opened, manager.apiKey) : "No form";
    body = (
      <Detail summary={opened} title={opened.id === DRAFT_ID ? "Local server" : providerTitle(opened)} onBack={back}>
        <div ref={panel} className="ob-form onboarding-surface">
          <ProviderConnection manager={manager} simple formId={formId} />
        </div>
        <p className="ob-text is-muted">{opened.kind === "compatible" ? "Runs on this computer. Nothing is sent anywhere else." : "Your key stays in Windows Credential Manager on this computer."}</p>
      </Detail>
    );
    primary = { label: "Connect", form: formId, busy: saving, disabled: manager.actionsOff || !!problem || !manager.dirty };
  } else if (showMore) {
    body = (
      <div className="ob-detail">
        <div className="ob-detail-head">
          <button type="button" className="ob-icon-button" aria-label="Back to the main choices" data-tooltip="Back" onClick={() => setShowMore(false)}>
            <ChevronLeft size={16} strokeWidth={1.9} aria-hidden="true" />
          </button>
          <h2>More ways to connect</h2>
        </div>
        <ul className="ob-choices is-scroll">
          {others.map((entry) => <Choice key={entry.id} summary={entry} manager={manager} working={done} onChoose={choose} />)}
          <Choice summary={manager.draft} label="Local server" detail="Ollama, LM Studio or your own" manager={manager} working={done} onChoose={choose} />
        </ul>
      </div>
    );
  } else {
    body = (
      <>
        <p className="ob-lead">Pick the AI Wright should use. You sign in with your own account.</p>
        {manager.loading ? <p className="ob-text ob-waiting"><Spinner />Loading…</p> : (
          <ul className="ob-choices">
            {featured.map((entry) => <Choice key={entry.id} summary={entry} manager={manager} working={done} onChoose={choose} />)}
          </ul>
        )}
        <button type="button" className="ob-more" onClick={() => setShowMore(true)}>
          More ways to connect
          <ChevronRight size={14} strokeWidth={1.9} aria-hidden="true" />
        </button>
      </>
    );
  }

  if (done && !opened && !note) note = { text: `Connected to ${providerName}`, tone: "muted" };

  return (
    <WizardPage label="Connect an AI" primary={primary} note={note} links={links}>
      <div className="ob-panel-body" key={opened?.id ?? (showMore ? "more" : "list")}>{body}</div>
    </WizardPage>
  );
}

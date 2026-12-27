/**
 * The panel of a subscription that runs through a program on this computer:
 * Claude through Claude Code, Gemini through the Antigravity CLI. It shows
 * whether the program is there and signed in, starts the program's own
 * sign-in, and picks the model new chats start with. Wright never sees a
 * credential, so there is no key field here.
 */
import { useState } from "react";
import { ArrowUpCircle, ArrowUpRight, Check, Copy, LoaderCircle, LogIn, LogOut, RefreshCw, Terminal, UserCheck, X } from "lucide-react";
import type { ProviderSummary } from "@/bridge/providers";
import type { CliProviderId, CliProviderStatus } from "@/protocol/messages";
import { SettingsButton, SettingsSelect } from "../SettingsControls";
import type { CliCheckState } from "./useProviderManager";

interface ModelChoice {
  value: string;
  label: string;
  detail: string;
}

/** What differs between the programs: names, how to install, how sign-in looks, which models to offer. */
interface CliProgram {
  /** The program's own name. */
  program: string;
  /** The subscription's name, as the buttons say it. */
  service: string;
  intro: string;
  installCommand: string;
  installLabel: string;
  docsUrl: string;
  signIn: string;
  /** Shown above the sign-in button. */
  signInIntro?: string;
  signingInHint: string;
  signedIn: (status: CliProviderStatus) => string;
  account: (status: CliProviderStatus) => string;
  signOutNote?: string;
  updateCommand: string;
  models: (status: CliProviderStatus) => ModelChoice[];
}

const LEVEL_NAMES: Record<string, string> = { low: "Low", medium: "Medium", high: "High", xhigh: "Extra", max: "Max" };

export const CLI_PROGRAMS: Record<CliProviderId, CliProgram> = {
  "claude-code": {
    program: "Claude Code",
    service: "Claude",
    intro: "Claude runs through Claude Code, Anthropic's own program. Install it, then come back here to sign in with your Claude plan. Wright does not install it for you.",
    installCommand: "irm https://claude.ai/install.ps1 | iex",
    installLabel: "Other ways to install",
    docsUrl: "https://code.claude.com/docs/en/setup",
    signIn: "Sign in with Claude",
    signingInHint: "Finish in the Claude Code window that opened. If your browser shows a code, paste it there.",
    signedIn: (status) => (status.plan ? `Signed in · ${status.plan} plan` : "Signed in through Claude Code"),
    account: (status) => status.email || "your Claude account",
    updateCommand: "claude update",
    // Names Claude Code accepts for every plan; it resolves each to the current model.
    models: () => [
      { value: "default", label: "Default", detail: "The model Claude recommends for your plan" },
      { value: "opus[1m]", label: "Opus", detail: "Most capable, 1M context" },
      { value: "sonnet", label: "Sonnet", detail: "Efficient for routine work" },
      { value: "haiku", label: "Haiku", detail: "Fastest" },
    ],
  },
  antigravity: {
    program: "Antigravity CLI",
    service: "Antigravity",
    intro:
      "Gemini runs through the Antigravity CLI (agy), Google's own program, on your Google AI plan. Install it, then come back here to sign in with Google. Wright does not install it for you, and never sees your Google sign-in.",
    installCommand: "irm https://antigravity.google/cli/install.ps1 | iex",
    installLabel: "Install guide",
    docsUrl: "https://antigravity.google/docs/getting-started",
    signIn: "Sign in with Google",
    signInIntro: "Sign in with the Google account that has your Google AI plan. The Antigravity CLI opens the browser and keeps the sign-in; Wright never sees it.",
    signingInHint: "Finish in the browser window that opened, then come back here.",
    signedIn: (status) => (status.plan ? `Signed in · ${status.plan}` : "Signed in through the Antigravity CLI"),
    account: (status) => status.email || "your Google account",
    signOutNote: "Signing out here also signs out agy on this computer.",
    updateCommand: "agy update",
    models: (status) =>
      (status.models ?? []).map((model) => ({
        value: model.value,
        label: model.displayName,
        detail: model.efforts.length
          ? `Thinking: ${model.efforts.map((effort) => LEVEL_NAMES[effort] ?? effort).join(", ")}`
          : "On your Google AI plan",
      })),
  },
};

export type CliBusy = "check" | "login" | "logout" | "update" | "save" | "select" | "test" | null;

function CopyableCommand({ command }: { command: string }) {
  const [copied, setCopied] = useState(false);
  const copy = () => {
    void navigator.clipboard?.writeText(command).then(() => {
      setCopied(true);
      window.setTimeout(() => setCopied(false), 1_600);
    });
  };
  return (
    <div className="provider-command-box">
      <span className="provider-command-prompt" aria-hidden="true">PS&gt;</span>
      <code>{command}</code>
      <button type="button" className="provider-command-copy" onClick={copy} aria-label={copied ? "Copied command" : "Copy command"}>
        {copied ? <Check size={13} strokeWidth={2.4} aria-hidden="true" /> : <Copy size={13} aria-hidden="true" />}
        <span>{copied ? "Copied" : "Copy"}</span>
      </button>
    </div>
  );
}

export function CliProviderPanel({
  provider,
  summary,
  status,
  checkState = status ? "ready" : "checking",
  checkError,
  manualUpdateCommand,
  busy,
  disabled,
  simple = false,
  onCheck,
  onLogin,
  onCancelLogin,
  onLogout,
  onUpdate,
  onUse,
  onTest,
  onModel,
}: {
  provider: CliProviderId;
  summary: ProviderSummary;
  /** Null until the first check answers. */
  status: CliProviderStatus | null;
  checkState?: CliCheckState;
  checkError?: string;
  manualUpdateCommand?: string;
  busy: CliBusy;
  /** A task is running or another action is in flight. */
  disabled: boolean;
  /** The setup wizard's panel: the program's state only. The wizard draws the one button that fits it. */
  simple?: boolean;
  onCheck: () => void;
  onLogin: () => void;
  onCancelLogin?: () => void;
  onLogout: () => void;
  onUpdate?: () => void;
  onUse: () => void;
  /** Checks that the model in use can call tools. Only given while this is the connection in use. */
  onTest?: () => void;
  onModel: (model: string) => void;
}) {
  const program = CLI_PROGRAMS[provider];
  const checking = busy === "check" || checkState === "checking";
  const updating = busy === "update" || !!status?.updating;

  const checkAgain = (
    <SettingsButton size="sm" disabled={busy !== null || checking} onClick={onCheck}>
      <RefreshCw size={13} className={checking ? "animate-spin" : undefined} aria-hidden="true" />
      Check again
    </SettingsButton>
  );

  if (!status) {
    if (checkState === "error") {
      return (
        <div className="provider-signin" role="alert">
          <p>{checkError || `Couldn’t check ${program.program} on this computer.`}</p>
          <div className="flex flex-wrap items-center gap-2">{checkAgain}</div>
        </div>
      );
    }
    return (
      <div className="provider-signin" role="status">
        <p>
          <LoaderCircle size={13} className="mr-1.5 inline animate-spin align-[-2px]" aria-hidden="true" />
          Looking for {program.program} on this computer…
        </p>
      </div>
    );
  }

  if (!status.installed) {
    return (
      <div className="provider-signin">
        {!simple && <p>{program.intro}</p>}
        <CopyableCommand command={program.installCommand} />
        <div className="flex flex-wrap items-center gap-2">
          {!simple && checkAgain}
          <a className="provider-link" href={program.docsUrl} target="_blank" rel="noopener noreferrer">
            {program.installLabel} <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        </div>
        {status.problem && status.path && <p className="provider-field-hint">{status.problem}</p>}
      </div>
    );
  }

  const tooOld = !!status.tooOld || (!!status.problem && /too old/i.test(status.problem));
  const updateAvailable = tooOld || !!status.updateAvailable || !!status.outdated;
  const updateCmd = manualUpdateCommand || status.updateCommand || program.updateCommand;
  const versionDetail = updating
    ? (status.latestVersion ? `Updating to v${status.latestVersion}…` : "Updating…")
    : tooOld
      ? `Update required${status.latestVersion ? ` · v${status.latestVersion} available` : ""}`
      : status.updateAvailable && status.latestVersion
        ? `Update available · v${status.latestVersion}`
        : status.outdated
          ? "Older than tested version"
          : status.latestVersion
            ? "Up to date"
            : "Installed";

  const programMetaRow = !simple && (
    <div className="provider-cli-status">
      <div className="provider-cli-row">
        <span className="provider-cli-icon" aria-hidden="true"><Terminal size={14} strokeWidth={1.85} /></span>
        <div className="min-w-0 flex-1">
          <div className="provider-cli-title">
            <strong>{program.program}</strong>
            {status.version && <span className="provider-version-tag">v{status.version}</span>}
          </div>
          <span className={`provider-cli-detail${tooOld ? " is-warn" : status.updateAvailable ? " is-accent" : ""}`}>
            {versionDetail}
          </span>
        </div>
        {updateAvailable && onUpdate ? (
          <SettingsButton
            variant={tooOld ? "primary" : "secondary"}
            size="sm"
            disabled={disabled || busy !== null || updating}
            onClick={onUpdate}
          >
            {updating ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <ArrowUpCircle size={13} aria-hidden="true" />}
            {updating ? "Updating…" : "Update"}
          </SettingsButton>
        ) : (
          <button
            type="button"
            className="provider-cli-refresh"
            disabled={busy !== null || checking}
            onClick={onCheck}
            aria-label={`Check ${program.program} again`}
            data-tooltip="Check again"
          >
            <RefreshCw size={13} className={checking ? "animate-spin" : undefined} aria-hidden="true" />
          </button>
        )}
      </div>
      {status.loggedIn && (
        <div className="provider-cli-row">
          <span className="provider-cli-icon is-done" aria-hidden="true"><UserCheck size={14} strokeWidth={1.85} /></span>
          <div className="min-w-0 flex-1">
            <div className="provider-cli-title"><strong>{program.account(status)}</strong></div>
            <span className="provider-cli-detail">{program.signedIn(status)}</span>
          </div>
          {!summary.active && (
            <SettingsButton variant="primary" size="sm" disabled={disabled || busy !== null || updating} onClick={onUse}>
              {busy === "select" ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <Check size={13} aria-hidden="true" />}
              Use {program.service}
            </SettingsButton>
          )}
          <SettingsButton variant="danger" size="sm" disabled={disabled || busy !== null || updating} onClick={onLogout}>
            {busy === "logout" ? <LoaderCircle size={13} className="animate-spin" aria-hidden="true" /> : <LogOut size={13} aria-hidden="true" />}
            Sign out
          </SettingsButton>
        </div>
      )}
    </div>
  );

  if (!status.loggedIn) {
    if (simple) {
      const note = status.signingIn ? program.signingInHint : status.problem && !/not signed in/i.test(status.problem) ? status.problem : null;
      return note ? <div className="provider-signin"><p className="provider-field-hint">{note}</p></div> : null;
    }
    return (
      <div className="provider-signin">
        {programMetaRow}
        {program.signInIntro && !tooOld && <p>{program.signInIntro}</p>}
        {manualUpdateCommand && <CopyableCommand command={updateCmd} />}
        <div className="flex flex-wrap items-center gap-2">
          {!tooOld && (
            <SettingsButton variant="primary" disabled={disabled || busy !== null || status.signingIn || updating} onClick={onLogin}>
              {status.signingIn || busy === "login" ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <LogIn size={14} aria-hidden="true" />
              )}
              {status.signingIn ? "Waiting for sign-in…" : program.signIn}
            </SettingsButton>
          )}
          {status.signingIn && onCancelLogin && (
            <SettingsButton size="sm" disabled={busy !== null && busy !== "login"} onClick={onCancelLogin}>
              <X size={13} aria-hidden="true" />
              Cancel
            </SettingsButton>
          )}
          {!status.signingIn && checkAgain}
        </div>
        {status.signingIn ? (
          <p className="provider-field-hint">{program.signingInHint}</p>
        ) : (
          status.problem && !/not signed in/i.test(status.problem) && !tooOld && <p className="provider-field-hint">{status.problem}</p>
        )}
      </div>
    );
  }

  if (simple) {
    return (
      <div className="provider-account">
        <div className="min-w-0 flex-1">
          <span>{program.signedIn(status)}</span>
          <strong>{program.account(status)}</strong>
        </div>
      </div>
    );
  }

  const choices = program.models(status);
  const known = choices.some((choice) => choice.value === summary.model);
  const options = known || !summary.model ? choices : [{ value: summary.model, label: summary.model, detail: "Saved model" }, ...choices];
  return (
    <div className="provider-form">
      {programMetaRow}
      {manualUpdateCommand && <CopyableCommand command={updateCmd} />}
      {program.signOutNote && <p className="provider-field-hint">{program.signOutNote}</p>}

      {options.length > 0 && (
        <div className="provider-field">
          <div className="provider-field-head">
            <span>Default model</span>
          </div>
          <SettingsSelect<string>
            value={summary.model}
            label={`Default ${program.service} model`}
            disabled={disabled || busy !== null || updating}
            minWidth={260}
            options={options}
            onChange={onModel}
          />
        </div>
      )}

      {onTest && (
        <div className="provider-form-footer">
          <SettingsButton variant="ghost" size="sm" disabled={disabled || busy !== null || updating} onClick={onTest}>
            {busy === "test" && <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />}
            {busy === "test" ? "Testing…" : "Test tools"}
          </SettingsButton>
        </div>
      )}
    </div>
  );
}

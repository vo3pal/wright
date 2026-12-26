import { useId, useState, type ReactNode } from "react";
import {
  ArrowUpRight,
  Check,
  ChevronDown,
  Eye,
  EyeOff,
  LoaderCircle,
  LogIn,
  LogOut,
  RefreshCw,
  Trash2,
} from "lucide-react";
import type { ProviderInput, ProviderSummary } from "@/bridge/providers";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";
import type { OpenRouterModel } from "@/protocol/messages";
import { SegmentedControl, SettingsButton, SettingsSelect } from "../SettingsControls";
import {
  DRAFT_ID,
  LOCAL_ENDPOINT_PRESETS,
  REASONING_EFFORT_CHOICES,
  endpointHost,
  providerDefinition,
} from "./providerCatalog";

export type ProviderBusy = "save" | "select" | "clear" | "login" | "logout" | "test";

/** Why this form cannot be saved yet, in words for the user; null when it can. */
export function providerFormProblem(form: ProviderInput, summary: ProviderSummary, apiKey: string): string | null {
  const item = providerDefinition(form.kind);
  const key = apiKey.trim();
  if (form.kind === "compatible" && !form.baseUrl.trim()) return "Enter the server's address.";
  if (form.kind === "compatible" && !form.model.trim()) return "Enter the model ID your server uses.";
  if (form.model.trim() && /\s/.test(form.model.trim())) return "A model ID cannot contain spaces.";
  if (item.authMode === "apiKey" && form.kind !== "compatible") {
    if (!summary.configured && !key) return "Paste your API key to connect.";
    if (key && key.length < 8) return "That key looks too short.";
  }
  return null;
}

function Field({
  label,
  htmlFor,
  aside,
  children,
}: {
  label: string;
  htmlFor?: string;
  aside?: ReactNode;
  children: ReactNode;
}) {
  return (
    <div className="provider-field">
      <div className="provider-field-head">
        <label htmlFor={htmlFor}>{label}</label>
        {aside}
      </div>
      {children}
    </div>
  );
}

export function ProviderForm({
  summary,
  form,
  apiKey,
  models,
  busy,
  locked,
  canManage,
  dirty,
  simple = false,
  formId,
  onChange,
  onApiKey,
  onSave,
  onCancel,
  onClearKey,
  onLogin,
  onLogout,
  onTest,
}: {
  summary: ProviderSummary;
  form: ProviderInput;
  apiKey: string;
  /** Suggestions for the model field; only known for the connection in use. */
  models: OpenRouterModel[];
  busy: ProviderBusy | null;
  /** A task is running, so the connection cannot change underneath it. */
  locked: boolean;
  canManage: boolean;
  dirty: boolean;
  /** The setup wizard's form: only what a first connection needs, and no buttons, which the wizard draws itself. */
  simple?: boolean;
  /** The form's id, for a submit button drawn outside it. */
  formId?: string;
  onChange: (patch: Partial<ProviderInput>) => void;
  onApiKey: (value: string) => void;
  onSave: () => void;
  onCancel: () => void;
  onClearKey: () => void;
  onLogin: () => void;
  onLogout: () => void;
  /** Checks that the model in use can call tools. Only given for the connection in use. */
  onTest?: () => void;
}) {
  const ids = useId();
  const [showKey, setShowKey] = useState(false);
  const item = providerDefinition(form.kind);
  const oauth = item.authMode === "oauth";
  const custom = form.kind === "compatible";
  const draft = summary.id === DRAFT_ID;
  const working = busy !== null;
  const frozen = !canManage || working || locked;
  const problem = providerFormProblem(form, summary, apiKey);
  const canSave = !frozen && !problem && dirty;
  const efforts = form.reasoningEfforts ?? [];

  const modelField = (
    <Field label={custom ? "Model ID" : "Default model"} htmlFor={`${ids}-model`}>
      <input
        id={`${ids}-model`}
        list={`${ids}-models`}
        className="provider-input"
        value={form.model}
        disabled={frozen}
        onChange={(event) => onChange({ model: event.target.value })}
        placeholder={custom ? "Model ID from your server" : "Automatic (from live catalog)"}
        spellCheck={false}
        autoComplete="off"
      />
      <datalist id={`${ids}-models`}>
        {models.map((entry) => (
          <option key={entry.id} value={entry.id}>
            {entry.name}
          </option>
        ))}
      </datalist>
    </Field>
  );

  const keyField = !oauth && (
    <Field
      label={custom ? "API key (optional)" : "API key"}
      htmlFor={`${ids}-key`}
      aside={
        item.keyUrl && (
          <a className="provider-link" href={item.keyUrl} target="_blank" rel="noopener noreferrer">
            Get API key <ArrowUpRight size={12} aria-hidden="true" />
          </a>
        )
      }
    >
      <span className="provider-key">
        <input
          id={`${ids}-key`}
          type={showKey ? "text" : "password"}
          className="provider-input font-mono"
          value={apiKey}
          disabled={frozen}
          onChange={(event) => onApiKey(event.target.value)}
          placeholder={summary.configured && !custom ? "••••••••••••••••" : "Paste your API key"}
          spellCheck={false}
          autoComplete="off"
        />
        <button
          type="button"
          className="provider-key-toggle"
          disabled={!apiKey}
          onClick={() => setShowKey((shown) => !shown)}
          aria-label={showKey ? "Hide API key" : "Show API key"}
        >
          {showKey ? <EyeOff size={15} /> : <Eye size={15} />}
        </button>
      </span>
    </Field>
  );

  return (
    <form
      id={formId}
      className="provider-form"
      onSubmit={(event) => {
        event.preventDefault();
        if (canSave) onSave();
      }}
    >
      {oauth && !summary.configured && (!simple || busy === "login") && (
        <div className="provider-signin">
          {!simple && (
            <SettingsButton variant="primary" disabled={frozen} onClick={onLogin}>
              {busy === "login" ? (
                <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
              ) : (
                <LogIn size={14} aria-hidden="true" />
              )}
              {busy === "login" ? "Waiting for sign-in…" : "Continue with ChatGPT"}
            </SettingsButton>
          )}
          {busy === "login" && (
            <p className="provider-field-hint">Finish signing in in the browser window that opened.</p>
          )}
        </div>
      )}

      {oauth && summary.configured && (
        <div className="provider-account">
          <div className="min-w-0 flex-1">
            <span>Signed in as</span>
            <strong>{summary.accountEmail || "your ChatGPT account"}</strong>
          </div>
          <SettingsButton size="sm" disabled={frozen} onClick={onLogin}>
            {busy === "login" ? (
              <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
            ) : (
              <RefreshCw size={13} aria-hidden="true" />
            )}
            Reconnect
          </SettingsButton>
          <SettingsButton variant="danger" size="sm" disabled={frozen} onClick={onLogout}>
            {busy === "logout" ? (
              <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
            ) : (
              <LogOut size={13} aria-hidden="true" />
            )}
            Sign out
          </SettingsButton>
        </div>
      )}

      {custom && simple && modelField}
      {custom && (
        <>
          {!simple && <div className="provider-field-grid">
            <Field label="Name" htmlFor={`${ids}-name`}>
              <input
                id={`${ids}-name`}
                className="provider-input"
                value={form.name}
                maxLength={80}
                disabled={frozen}
                onChange={(event) => onChange({ name: event.target.value })}
                placeholder="Ollama on this PC"
                autoComplete="off"
              />
            </Field>
            {modelField}
          </div>}

          <Field
            label="Server address"
            htmlFor={`${ids}-endpoint`}
            aside={
              <span className="provider-presets" role="group" aria-label="Common local servers">
                {LOCAL_ENDPOINT_PRESETS.map((preset) => (
                  <button
                    key={preset.value}
                    type="button"
                    disabled={frozen}
                    aria-pressed={form.baseUrl === preset.value}
                    onClick={() =>
                      onChange({
                        baseUrl: preset.value,
                        ...(form.name.trim() ? {} : { name: preset.label }),
                      })
                    }
                  >
                    {preset.label}
                  </button>
                ))}
              </span>
            }
          >
            <input
              id={`${ids}-endpoint`}
              className="provider-input font-mono"
              value={form.baseUrl}
              disabled={frozen}
              onChange={(event) => onChange({ baseUrl: event.target.value })}
              placeholder="https://your-server/v1"
              spellCheck={false}
              autoComplete="off"
            />
          </Field>
        </>
      )}

      {keyField}
      {!custom && !simple && (!oauth || summary.configured) && modelField}

      {!custom && !oauth && item.endpoints.length > 1 && (
        <Field label="Region">
          <SegmentedControl
            label="Region"
            value={form.baseUrl}
            options={item.endpoints}
            disabled={frozen}
            onChange={(baseUrl) => onChange({ baseUrl })}
          />
        </Field>
      )}

      {!simple && (custom || (oauth && summary.configured)) && (
        <details className="provider-advanced">
          <summary>
            Advanced options <ChevronDown size={14} aria-hidden="true" />
          </summary>
          <div className="provider-advanced-body">
            {oauth && (
              <Field label="Connection">
                <SettingsSelect
                  label="Connection"
                  value={form.baseUrl}
                  disabled={frozen}
                  minWidth={240}
                  options={item.endpoints.map((endpoint) => ({
                    value: endpoint.value,
                    label: endpoint.label,
                    detail: endpointHost(endpoint.value),
                  }))}
                  onChange={(baseUrl) => onChange({ baseUrl })}
                />
              </Field>
            )}
            {custom && (
              <>
                <Field label="API format">
                  <SegmentedControl
                    label="API format"
                    value={form.apiStyle ?? "chat"}
                    disabled={frozen}
                    options={[
                      { value: "chat", label: "Chat Completions" },
                      { value: "responses", label: "Responses" },
                    ]}
                    onChange={(apiStyle) => onChange({ apiStyle })}
                  />
                </Field>
                <Field label="Reasoning efforts this model accepts">
                  <div className="provider-efforts" role="group" aria-label="Reasoning efforts this model accepts">
                    {REASONING_EFFORT_CHOICES.map((effort) => {
                      const on = efforts.includes(effort);
                      return (
                        <button
                          key={effort}
                          type="button"
                          aria-pressed={on}
                          disabled={frozen}
                          onClick={() =>
                            onChange({
                              reasoningEfforts: on
                                ? efforts.filter((value) => value !== effort)
                                : [...efforts, effort],
                            })
                          }
                        >
                          {on && <Check size={12} aria-hidden="true" />}
                          {REASONING_EFFORT_LABELS[effort]}
                        </button>
                      );
                    })}
                  </div>
                </Field>
              </>
            )}
          </div>
        </details>
      )}

      {simple && problem && dirty && <p className="provider-form-problem">{problem}</p>}

      {!simple && (!oauth || summary.configured) && (
        <div className="provider-form-footer">
          {!oauth && !draft && summary.configured && (
            <SettingsButton variant="danger" size="sm" disabled={frozen} onClick={onClearKey}>
              {busy === "clear" ? (
                <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
              ) : (
                <Trash2 size={13} aria-hidden="true" />
              )}
              Remove key
            </SettingsButton>
          )}
          {onTest && (
            <SettingsButton variant="ghost" size="sm" disabled={frozen} onClick={onTest}>
              {busy === "test" && <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />}
              {busy === "test" ? "Testing…" : "Test tools"}
            </SettingsButton>
          )}
          <div className="provider-form-footer-end">
            {problem && dirty && <span className="provider-form-problem">{problem}</span>}
            <SettingsButton variant="ghost" size="sm" disabled={working} onClick={onCancel}>
              Cancel
            </SettingsButton>
            <SettingsButton type="submit" variant="primary" size="sm" disabled={!canSave}>
              {busy === "save" && <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />}
              {busy === "save"
                ? "Connecting…"
                : draft
                  ? "Add & connect"
                  : !summary.configured
                    ? "Save & connect"
                    : summary.active
                      ? "Save changes"
                      : "Save & use"}
            </SettingsButton>
          </div>
        </div>
      )}
    </form>
  );
}

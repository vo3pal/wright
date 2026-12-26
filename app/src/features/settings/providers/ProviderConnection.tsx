import type { CliProviderId } from "@/protocol/messages";
import { CliProviderPanel } from "./CliProviderPanel";
import { ProviderForm } from "./ProviderForm";
import { formBusy, isCliProvider, programBusy, type ProviderManager } from "./useProviderManager";

/**
 * The one connection being set up: its message, then the program's panel or
 * the key form. `simple` is the setup wizard's version, which keeps only what
 * a first connection needs and leaves the action button to the wizard's footer.
 */
export function ProviderConnection({ manager, simple = false, formId }: {
  manager: ProviderManager;
  simple?: boolean;
  /** The form's id, for a submit button drawn outside it. */
  formId?: string;
}) {
  const { opened, form, dialogFeedback } = manager;
  if (!opened) return null;
  return (
    <div className="provider-dialog">
      {dialogFeedback && (
        <p
          role={dialogFeedback.error ? "alert" : "status"}
          className={`provider-notice ${dialogFeedback.error ? "is-error" : ""}`}
        >
          {dialogFeedback.text}
        </p>
      )}
      {isCliProvider(opened.kind) ? (
        <CliProviderPanel
          provider={opened.kind}
          summary={opened}
          status={manager.cli[opened.kind] ?? null}
          checkState={manager.cliCheck[opened.kind]}
          checkError={manager.cliError[opened.kind]}
          manualUpdateCommand={manager.cliManualUpdate[opened.kind]}
          busy={programBusy(manager)}
          disabled={manager.actionsOff}
          simple={simple}
          onCheck={() => manager.cliRequest(opened.kind as CliProviderId, "check")}
          onLogin={() => manager.cliRequest(opened.kind as CliProviderId, "login")}
          onCancelLogin={() => manager.cliRequest(opened.kind as CliProviderId, "cancel_login")}
          onLogout={() => manager.cliRequest(opened.kind as CliProviderId, "logout")}
          onUpdate={() => manager.cliRequest(opened.kind as CliProviderId, "update")}
          onUse={() => void manager.select(opened)}
          onTest={opened.active && opened.configured ? () => void manager.testTools(opened) : undefined}
          onModel={(model) => void manager.saveModel(opened, model)}
        />
      ) : form && (
        <ProviderForm
          summary={opened}
          form={form}
          apiKey={manager.apiKey}
          models={
            opened.active && manager.hostRunsActive
              ? manager.models.filter((entry) => entry.outputModalities.includes("text"))
              : []
          }
          busy={formBusy(manager)}
          locked={manager.locked}
          canManage={manager.canManage}
          dirty={manager.dirty}
          simple={simple}
          formId={formId}
          onChange={manager.changeForm}
          onApiKey={manager.setApiKey}
          onSave={() => void manager.save(opened)}
          onCancel={manager.closeForm}
          onClearKey={() => void manager.clearKey(opened)}
          onLogin={() => void manager.login(opened)}
          onLogout={() => void manager.logout(opened)}
          onTest={opened.active && opened.configured ? () => void manager.testTools(opened) : undefined}
        />
      )}
    </div>
  );
}

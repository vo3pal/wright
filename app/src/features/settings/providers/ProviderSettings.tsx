import { useState } from "react";
import { Plus, Search, X } from "lucide-react";
import type { ProviderSummary } from "@/bridge/providers";
import { Modal } from "@/ui/Modal";
import { SettingsButton, SettingsPage } from "../SettingsControls";
import { ProviderConnection } from "./ProviderConnection";
import { ProviderRow } from "./ProviderRow";
import {
  DRAFT_ID,
  PROVIDER_DEFINITIONS,
  PROVIDER_SECTIONS,
  matchesProviderQuery,
  providerRowStatus,
  providerTitle,
} from "./providerCatalog";
import { isCliProvider, useProviderManager } from "./useProviderManager";
import "./providers.css";

const PAGE_KEYWORDS = [
  ...PROVIDER_DEFINITIONS.flatMap((item) => [item.label, ...item.keywords]),
  "api key",
  "sign in",
  "model",
  "connection",
  "test tools",
];

export function ProviderSettings() {
  const manager = useProviderManager();
  const { canManage, locked, loading, providers, rows, draft, opened, busy, actionsOff, pageFeedback, modelsError, hostAlive, activeWorking, cli, cliCheck } = manager;
  const [query, setQuery] = useState("");

  const sections = PROVIDER_SECTIONS.map((section) => ({
    ...section,
    rows: rows[section.id].filter((entry) => matchesProviderQuery(entry, query)),
  }));

  const rowStatus = (summary: ProviderSummary) =>
    providerRowStatus(
      summary,
      isCliProvider(summary.kind)
        ? {
            cliKnown: !!cli[summary.kind],
            cliCheck: cliCheck[summary.kind],
            canCheck: canManage && hostAlive,
            activeWorking: activeWorking && summary.active,
          }
        : undefined,
    );

  const anyVisible = sections.some((section) => section.rows.length > 0);
  // Nothing selected that works or could work after a sign-in: say so, since no row reads "In use".
  const nothingInUse =
    canManage && !loading && providers.every((entry) => !entry.active || rowStatus(entry) === "none");
  const showAddRow =
    (!query.trim() || "add custom connection local ollama lm studio".includes(query.trim().toLowerCase()));

  const row = (summary: ProviderSummary) => (
    <ProviderRow
      key={summary.id}
      summary={summary}
      status={rowStatus(summary)}
      selecting={busy?.kind === "select" && busy.id === summary.id}
      disabled={actionsOff}
      onOpen={() => manager.openForm(summary)}
      onUse={() => void manager.select(summary)}
    />
  );

  return (
    <SettingsPage
      title="Providers"
      keywords={PAGE_KEYWORDS}
      headerAction={
        <div className="provider-search">
          <Search size={13} strokeWidth={1.75} aria-hidden="true" />
          <input
            type="search"
            aria-label="Find a provider"
            placeholder="Filter providers…"
            value={query}
            onChange={(event) => setQuery(event.target.value)}
            onKeyDown={(event) => {
              if (event.key === "Escape" && query) {
                event.preventDefault();
                event.stopPropagation();
                setQuery("");
              }
            }}
          />
          {query && (
            <button type="button" aria-label="Clear provider search" onClick={() => setQuery("")}>
              <X size={13} />
            </button>
          )}
        </div>
      }
    >
      <div className="provider-notices">
        {!canManage && (
          <p className="provider-notice">
            Connecting accounts and saving keys happens in the Wright desktop app. This preview only shows the page.
          </p>
        )}
        {locked && (
          <p className="provider-notice is-warn" role="status">
            A task is running. Finish or stop it to change providers.
          </p>
        )}
        {nothingInUse && (
          <p className="provider-notice">
            No provider is in use yet. Sign in with a subscription or add an API key below.
          </p>
        )}
        {pageFeedback && (
          <p role={pageFeedback.error ? "alert" : "status"} className={`provider-notice ${pageFeedback.error ? "is-error" : ""}`}>
            {pageFeedback.text}
          </p>
        )}
        {modelsError && (
          <p role="alert" className="provider-notice is-error">
            Could not refresh models: {modelsError}
          </p>
        )}
      </div>

      {loading ? (
        <div className="provider-skeleton" aria-busy="true" aria-label="Loading providers">
          {[2, 4, 1].map((count, index) => (
            <div key={index}>
              <span className="provider-skeleton-label" />
              <ul className="provider-list">
                {Array.from({ length: count }, (_, line) => (
                  <li key={line} className="provider-skeleton-row">
                    <span />
                    <span />
                    <span />
                  </li>
                ))}
              </ul>
            </div>
          ))}
        </div>
      ) : (
        <>
          {sections.map(
            (section) =>
              (section.rows.length > 0 || (section.id === "custom" && showAddRow)) && (
                <section key={section.id} aria-labelledby={`provider-section-${section.id}`}>
                  <div className="settings-group-head">
                    <div>
                      <h2 id={`provider-section-${section.id}`} className="settings-group-title">
                        {section.title}
                      </h2>
                      <p className="settings-group-description">{section.description}</p>
                    </div>
                  </div>
                  <ul className="provider-list">
                    {section.rows.map(row)}
                    {section.id === "custom" && showAddRow && (
                      <li>
                        <button
                          type="button"
                          className="provider-add"
                          disabled={actionsOff}
                          onClick={() => manager.openForm(draft)}
                        >
                          <span className="provider-add-mark" aria-hidden="true">
                            <Plus size={15} />
                          </span>
                          Add custom connection
                        </button>
                      </li>
                    )}
                  </ul>
                </section>
              ),
          )}

          {!anyVisible && !showAddRow && (
            <div className="provider-empty">
              <p>No providers match “{query.trim()}”.</p>
              <SettingsButton size="sm" onClick={() => setQuery("")}>
                Show all providers
              </SettingsButton>
            </div>
          )}
        </>
      )}

      <Modal
        open={opened !== null}
        onClose={manager.closeForm}
        title={opened ? (opened.id === DRAFT_ID ? "New custom connection" : providerTitle(opened)) : undefined}
        width={460}
        className="provider-dialog-surface"
      >
        <ProviderConnection manager={manager} />
      </Modal>
    </SettingsPage>
  );
}

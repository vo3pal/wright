/**
 * What /status reports for one chat, as label and value lines. The dialog and
 * the answer /status leaves in the chat read the same rows.
 */
import { version } from "../../../package.json";
import { ACCESS_MODE_OPTIONS } from "@/features/composer/AccessModeSelector";
import { contextMeterHeadline, contextMeterModel } from "@/features/composer/contextMeterModel";
import { cleanModelName, modelIdLabel } from "@/features/composer/modelCatalog";
import { goalStatusLine } from "@/features/composer/GoalBar";
import { studioMenuSummary } from "@/features/onboarding/studioConnection";
import { formatTokens } from "@/lib/format";
import { REASONING_EFFORT_LABELS } from "@/lib/reasoningEffort";
import { chatModelFor } from "@/state/chatModel";
import { useComposerStore } from "@/state/composerStore";
import { useConnectionStore } from "@/state/connectionStore";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useThreadsStore } from "@/state/threadsStore";
import type { DialogChat } from "@/state/uiStore";
import { projectName } from "./sidebarModel";
import { untilText, usd } from "./usageModel";

export interface StatusRow {
  label: string;
  value: string;
  /** Quieter lines under the value. */
  details?: string[];
}

function usageLines(snapshot: ReturnType<typeof useConnectionStore.getState>["usage"], now: number): string[] {
  if (!snapshot) return [];
  if (snapshot.kind === "spend") {
    const spend = snapshot.spend;
    if (!spend) return [];
    const approx = spend.estimated ? "~" : "";
    return [
      `${approx}${usd(spend.todayUsd)} today, ${approx}${usd(spend.monthUsd)} this month`,
      ...(spend.limitUsd != null && spend.remainingUsd != null ? [`${usd(spend.remainingUsd)} left of ${usd(spend.limitUsd)}`] : []),
    ];
  }
  return snapshot.windows.map((window) => {
    const used = window.status === "rejected" ? "limit reached" : window.usedPercent !== null ? `${Math.round(window.usedPercent)}% used` : "within limit";
    return `${window.label}: ${used}${window.resetsAt !== null ? `, resets ${untilText(window.resetsAt, now)}` : ""}`;
  });
}

/** The rows as the stores stand right now. */
export function statusRows(chat: DialogChat | null, now = Date.now()): StatusRow[] {
  const threadId = chat?.threadId ?? null;
  const threads = useThreadsStore.getState();
  const { models, provider, connection, hostAlive, usage } = useConnectionStore.getState();
  const thread = threads.threads.find((candidate) => candidate.id === threadId);
  const turns = threadId ? threads.turnsByThread[threadId] ?? [] : [];
  const running = !!threadId && threadId in threads.runs;
  const queued = threads.queue.filter((entry) => entry.threadId === threadId).length;
  const { model, reasoningEffort } = chatModelFor(threadId);
  const mode = useComposerStore.getState().access[threadId ?? `new:${chat?.projectId ?? "unknown"}`] ?? usePreferencesStore.getState().accessMode;

  const catalogModel = models.find((candidate) => candidate.id === model);
  const context = contextMeterModel(model, catalogModel, turns);
  const project = threads.projects.find((candidate) => candidate.id === (thread?.projectId ?? chat?.projectId));
  const connectedProject = threads.projects.find((candidate) => candidate.id === connection.info?.projectKey);
  const studio = studioMenuSummary(connection, hostAlive, connectedProject ? projectName(connectedProject) : undefined);
  const access = ACCESS_MODE_OPTIONS.find((entry) => entry.value === mode);
  const effort = reasoningEffort !== "none" && (!catalogModel || !!catalogModel.reasoningEfforts?.length) ? REASONING_EFFORT_LABELS[reasoningEffort] : null;
  const usageRows = usageLines(usage, now);
  const present = (lines: Array<string | false | null | undefined>) => lines.filter((line): line is string => !!line);

  return [
    { label: "Chat", value: thread ? `${thread.title || "Untitled chat"}${running ? " · working" : ""}${queued ? ` · ${queued} queued` : ""}` : "New chat, not sent yet" },
    ...(project ? [{ label: "Place", value: projectName(project) }] : []),
    { label: "Model", value: present([catalogModel ? cleanModelName(catalogModel) : modelIdLabel(model) || "None chosen", effort && `${effort} reasoning`, provider]).join(" · ") },
    { label: "Mode", value: access ? `${access.label}. ${access.detail}` : mode },
    { label: "Context", value: threadId ? contextMeterHeadline(context) : "Nothing sent yet", details: present([context.compactAt !== undefined && `Compacts by itself at ${formatTokens(context.compactAt)}`]) },
    ...(thread?.goal ? [{ label: "Goal", value: thread.goal.objective, details: [`${goalStatusLine(thread.goal)}${thread.goal.tokens > 0 ? ` · ${formatTokens(thread.goal.tokens)} tokens` : ""}`] }] : []),
    { label: "Studio", value: present([studio.title, studio.detail, studio.mode && `${studio.mode} mode`]).join(" · "), details: present([studio.versions]) },
    usageRows.length > 0
      ? { label: usage?.plan ? `${usage.plan} plan` : "Usage", value: usageRows[0]!, details: usageRows.slice(1) }
      : { label: usage?.plan ? `${usage.plan} plan` : "Usage", value: "Not reported yet" },
    { label: "Wright", value: `Version ${version}` },
  ];
}

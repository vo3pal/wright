import type { OpenRouterModel } from "../../protocol/messages";
import type { TurnUsageState } from "../../state/turnReducer";
import {formatContextLength, formatTokens} from "../../lib/format";

type ContextTurn = {model?: string; status: string; usage: TurnUsageState};

/** The provider's newest compaction of its own context on this route, unless Wright compacted since. */
function latestProviderCompaction(turns: ContextTurn[], sameRoute: (entry: ContextTurn) => boolean, source: string | undefined) {
  for (const entry of [...turns].reverse()) {
    if (!sameRoute(entry)) continue;
    if (entry.usage.providerCompaction) return {...entry.usage.providerCompaction, source: entry.usage.budget?.source ?? source ?? "The provider"};
    if (entry.usage.compaction) return null;
  }
  return null;
}

/**
 * Wright's own estimate of a request runs consistently above or below what the
 * provider then counts. Once one request has been both estimated and counted,
 * the next estimate is read in the provider's terms, so the meter does not
 * jump for every request and fall back when its count arrives. A pair further
 * apart than this is not one thing measured twice, and is left alone.
 */
const CALIBRATION_MIN = 0.6;
const CALIBRATION_MAX = 1.4;
/** A rough rate for streamed text, only for the labelled estimate of a running message. */
const CHARS_PER_TOKEN = 4;

/** Current capacity and a submitted request are different facts. Never borrow
 * a same-named model's measured input from another endpoint or account. */
export function contextMeterModel(modelId: string, model: OpenRouterModel | undefined, turns: ContextTurn[], now = Date.now()) {
  const routeKey = model?.metadata?.routeKey;
  const sameRoute = (entry: ContextTurn) => entry.model === modelId && (!routeKey || entry.usage.budget?.routeKey === routeKey);
  const turn = [...turns].reverse().find((entry) => sameRoute(entry) && (entry.usage.budget || entry.usage.contextTokens > 0));
  const budget = turn?.usage.budget;
  const running = turn?.status === "running";
  const capacity = model?.requestBudget;
  const useCapturedBudget = !!budget && (running || !capacity);
  const limit = useCapturedBudget ? budget!.maxInputTokens : capacity?.maxInputTokens ?? null;
  const window = useCapturedBudget ? budget!.contextLength : capacity?.contextLength ?? model?.maxContextLength ?? model?.contextLength ?? null;
  const displayLimit = window ?? model?.maxInputTokens ?? limit;
  const compactAt = useCapturedBudget ? budget!.compactAtTokens : capacity?.compactAtTokens;
  const output = useCapturedBudget ? budget!.maxOutputTokens : capacity?.maxOutputTokens;
  const pair = budget?.estimated ? [...turns].reverse().find((entry) => sameRoute(entry) && entry.usage.calibration)?.usage.calibration : undefined;
  const ratio = pair ? pair.measured / pair.estimated : 1;
  const scale = ratio >= CALIBRATION_MIN && ratio <= CALIBRATION_MAX ? ratio : 1;
  const used = budget ? Math.round(budget.inputTokens * scale) : (turn?.usage.contextTokens || null);
  const estimated = budget?.estimated ?? false;
  // What the last counted request was made of. A provider drops its cached
  // copy some minutes after the last request; from then on the whole history
  // is billed as new input again, so it is shown as that.
  const measured = turn?.usage.contextTokens ?? 0;
  const measuredAt = turn?.usage.measuredAt;
  const cacheTtlMs = budget?.cacheTtlMs;
  const cacheExpired = !running && !!cacheTtlMs && measured > 0 && measuredAt !== undefined && now - measuredAt > cacheTtlMs;
  // While a run is going each request refreshes the cache, so the countdown starts once it is idle.
  const cacheExpiresInMs = !running && !cacheExpired && !!cacheTtlMs && measured > 0 && measuredAt !== undefined ? Math.max(0, cacheTtlMs - (now - measuredAt)) : null;
  const cached = cacheExpired ? 0 : Math.min(turn?.usage.cachedTokens ?? 0, measured);
  const cacheWrite = cacheExpired ? 0 : Math.min(turn?.usage.cacheWriteTokens ?? 0, measured - cached);
  const request = measured > 0 ? {cached, cacheWrite, input: measured - cached - cacheWrite, output: turn!.usage.outputTokens, total: measured} : null;
  // A provider that reports usage once per message (Antigravity): its real
  // totals once the message ends, and until then output estimated from what
  // has streamed, once calls have finished without reporting any usage.
  const message = request ? null : turn?.usage.messageUsage ?? null;
  const live = !request && !message && running && turn!.usage.calls > 0 && turn!.usage.promptTokensTotal === 0 && (turn!.usage.streamedChars ?? 0) > 0
    ? {output: Math.round(turn!.usage.streamedChars! / CHARS_PER_TOKEN), calls: turn!.usage.calls} : null;
  const providerCompaction = latestProviderCompaction(turns, sameRoute, budget?.source);
  return {usage: turn?.usage, budget, limit, providerCompaction, window, displayLimit, compactAt, output, used, estimated, request, message, live, cacheExpired, cacheExpiresInMs, cacheTtlMs,
    source: useCapturedBudget ? budget!.source : capacity?.source ?? model?.metadata?.source,
    diagnostic: model?.metadata?.diagnostic,
    historicalLimit: budget && limit !== budget.maxInputTokens ? budget.maxInputTokens : null,
    compacting: running && turn?.usage.compaction?.phase === "start",
    fraction: used !== null && displayLimit ? Math.min(1, used / displayLimit) : 0};
}

export function chatTotals(usages: TurnUsageState[]) {
  return usages.reduce((sum, usage) => ({tokens: sum.tokens + usage.totalTokens, costUsd: sum.costUsd + usage.costUsd,
    calls: sum.calls + usage.calls, promptTokens: sum.promptTokens + (usage.promptTokensTotal ?? 0),
    cachedTokens: sum.cachedTokens + (usage.cachedTokensTotal ?? 0)}), {tokens: 0, costUsd: 0, calls: 0, promptTokens: 0, cachedTokens: 0});
}

/** "55% (576k / 1M) context used": the one line that answers how full the chat is. */
export function contextMeterHeadline(view: ReturnType<typeof contextMeterModel>): string {
  if (view.used === null) return view.displayLimit ? `${formatContextLength(view.displayLimit)} context window` : "Context";
  const estimate = view.estimated ? "~" : "";
  if (!view.displayLimit) return `${estimate}${formatTokens(view.used)} context used`;
  return `${estimate}${Math.round(view.fraction * 100)}% (${formatTokens(view.used)} / ${formatContextLength(view.displayLimit)}) context used`;
}

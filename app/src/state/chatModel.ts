import { useShallow } from "zustand/react/shallow";
import type { ReasoningEffort } from "@/protocol/messages";
import { useConnectionStore } from "./connectionStore";
import { useThreadsStore } from "./threadsStore";

/**
 * The model and reasoning effort a chat runs on. A chat keeps its
 * own once chosen or first run; a new chat, or one saved before chats had
 * their own model, shows the default that new chats start with.
 */
export function useChatModel(threadId: string | null | undefined): { model: string; reasoningEffort: ReasoningEffort } {
  const fallback = useConnectionStore(useShallow((state) => ({ model: state.model, reasoningEffort: state.reasoningEffort })));
  const own = useThreadsStore(useShallow((state) => {
    const thread = threadId ? state.threads.find((candidate) => candidate.id === threadId) : undefined;
    return { model: thread?.model, reasoningEffort: thread?.reasoningEffort };
  }));
  // The host falls back to the default when a chat's model has left the catalog.
  const known = useConnectionStore((state) => !own.model || state.models.length === 0 || state.models.some((entry) => entry.id === own.model));
  // After a provider switch a chat's own model belongs to the old provider
  // until the new catalog says otherwise, so the default is the honest answer.
  const awaitingCatalog = useConnectionStore((state) => state.awaitingCatalog);
  if (!own.model || !known || awaitingCatalog) return fallback;
  return { model: own.model, reasoningEffort: own.reasoningEffort ?? fallback.reasoningEffort };
}

/** useChatModel for code outside a component: the same answer from the stores as they stand. */
export function chatModelFor(threadId: string | null | undefined): { model: string; reasoningEffort: ReasoningEffort } {
  const { model, reasoningEffort, models, awaitingCatalog } = useConnectionStore.getState();
  const thread = threadId ? useThreadsStore.getState().threads.find((candidate) => candidate.id === threadId) : undefined;
  const known = !thread?.model || models.length === 0 || models.some((entry) => entry.id === thread.model);
  if (!thread?.model || !known || awaitingCatalog) return { model, reasoningEffort };
  return { model: thread.model, reasoningEffort: thread.reasoningEffort ?? reasoningEffort };
}

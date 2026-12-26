import { createContext, useContext } from "react";
import { useThreadsStore } from "@/state/threadsStore";

/**
 * The chat a piece of transcript belongs to. Several chats can be on screen at
 * once, so anything that acts for "this chat" (a Studio link, Revert) reads it
 * from here instead of asking which chat happens to be focused.
 */
export const ChatThreadContext = createContext<string | null>(null);

export function useChatThreadId(): string | null {
  return useContext(ChatThreadContext);
}

/**
 * Whether the pane something sits in is the focused one. With several
 * composers on screen, only the focused pane's may take the keyboard.
 */
export const PaneFocusContext = createContext(true);

/** The Studio place the chat around this belongs to, so a "show in Studio" goes to that place's window. */
export function useChatProjectId(): string | undefined {
  const threadId = useChatThreadId();
  return useThreadsStore((state) => threadId ? state.threads.find((thread) => thread.id === threadId)?.projectId : undefined);
}

/** The same, read once, for code outside a component. */
export function projectOfThread(threadId: string | null | undefined): string | undefined {
  return threadId ? useThreadsStore.getState().threads.find((thread) => thread.id === threadId)?.projectId : undefined;
}

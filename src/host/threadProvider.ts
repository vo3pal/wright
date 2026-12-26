/**
 * The provider of chats saved before chats recorded it (`ThreadMeta.provider`),
 * worked out once at startup from what was saved beside them. A chat that
 * cannot be told stays unmarked until it next runs.
 */
import type { ThreadMeta, ThreadProvider } from "./protocol.js";

/** A chat as the index keeps it. */
interface IndexedThread {
  meta: ThreadMeta;
  /** The provider profile that last owned the chat's saved history. */
  historyProviderId?: string | null;
}

/**
 * The provider profiles whose kind the host can name; the app's list of
 * profiles never reaches it. A built-in profile's id is its kind (only a custom
 * connection has an id of its own), a profile that reported usage left its
 * kind and name in the snapshot, and the one in use is in the config.
 */
export function knownProfiles(
  kinds: Iterable<string>,
  snapshots: Record<string, { providerKind: string; providerName: string }> | undefined,
  active: { providerId: string; provider: string; providerName: string },
): Record<string, ThreadProvider> {
  const known: Record<string, ThreadProvider> = {};
  for (const kind of kinds) if (kind !== "compatible") known[kind] = { kind, name: kind };
  for (const [id, snapshot] of Object.entries(snapshots ?? {})) {
    if (snapshot.providerKind) known[id] = { kind: snapshot.providerKind, name: snapshot.providerName || snapshot.providerKind };
  }
  known[active.providerId] = { kind: active.provider, name: active.providerName };
  return known;
}

/**
 * Mark each chat that has a model and no provider. The profile that last owned
 * the chat's history is the first answer, but that id also moves when a chat is
 * only opened after a provider switch (`Store.getThread`). So it stands while
 * that profile's cached catalog lists the chat's model, or while it has no
 * catalog and no other profile lists the model. Otherwise the one profile that
 * lists the model is the answer; a model listed by none or by several is left.
 */
export function backfillThreadProviders(
  threads: IndexedThread[],
  profiles: Record<string, ThreadProvider>,
  catalogs: Record<string, { models: Array<{ id: string }> }> = {},
): void {
  for (const { meta, historyProviderId: last } of threads) {
    if (meta.provider || !meta.model) continue;
    const listing = Object.keys(catalogs).filter((id) => catalogs[id]!.models.some((model) => model.id === meta.model));
    const id = last && (listing.includes(last) || (!catalogs[last] && listing.length === 0)) ? last
      : listing.length === 1 ? listing[0]! : undefined;
    const provider = id === undefined ? undefined : profiles[id];
    if (provider) meta.provider = { ...provider };
  }
}

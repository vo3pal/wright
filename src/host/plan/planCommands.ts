/**
 * The `plan` command: what a window may ask of a game's plan. Every action
 * names a place; the plan is the one of the game that place belongs to. The
 * window never names a file path: notes go by their name in the plan, pictures
 * and sources by ids the host made.
 */
import type { MediaStore } from "../mediaStore.js";
import type { HostCommand, MessageAttachment, ProjectMeta } from "../protocol.js";
import { openFolder } from "../../tools/skills/index.js";
import type { PlanLibrary } from "./planLibrary.js";
import { exportPlanFolder } from "./planExport.js";
import { planKeyOf } from "./vault.js";

export interface PlanCommandHost {
  plans: PlanLibrary;
  media: MediaStore;
  chatAttachment: (threadId: string, projectId: string, mediaId: string) => MessageAttachment | undefined;
  projects: readonly ProjectMeta[];
  /** Writing in a plan keeps its place: a plan must not sit under chats that are about to expire. */
  keep: (project: ProjectMeta) => void;
  /** Whether "show the folder" may open the file manager (the desktop app, not a test). */
  reveal: boolean;
}

export type PlanCommandResult = { ok: true; data?: unknown } | { ok: false; error: string };

export async function runPlanCommand(raw: Extract<HostCommand, { type: "plan" }>, host: PlanCommandHost): Promise<PlanCommandResult> {
  const project = host.projects.find((candidate) => candidate.id === raw.projectId);
  if (!project) return { ok: false, error: "Unknown place." };
  const { plans } = host;
  const key = planKeyOf(project);
  const vault = plans.vaults.get(key);
  /** A result's own fields as the answer. A change that worked keeps the place. */
  const settle = (result: { ok: true } | { ok: false; error: string }, wrote = true): PlanCommandResult => {
    if (!result.ok) return result;
    if (wrote) host.keep(project);
    const { ok: _ok, ...data } = result;
    return { ok: true, data };
  };
  try {
    switch (raw.action) {
      case "open":
        return { ok: true, data: plans.index(key) };
      case "note":
        return settle(plans.open(key, raw.note), false);
      case "search":
        return { ok: true, data: { hits: plans.search(key, raw.query) } };
      case "push":
        return settle(plans.push(key, raw.note, raw.epoch, raw.version, raw.updates), raw.updates.length > 0);
      case "pull":
        return settle(plans.pull(key, raw.note, raw.epoch, raw.version), false);
      case "note_op":
        if (raw.op === "create") {
          const created = await plans.createNote(key, raw.note, raw.text ?? "", raw.draft);
          if (!created.ok || !raw.draft) return settle(created);
          return settle(plans.open(key, created.path));
        }
        if (raw.op === "rename") return settle(await plans.renameNote(key, raw.note, raw.to));
        if (raw.op === "move_folder") return settle(await plans.moveFolder(key, raw.note, raw.to));
        if (raw.op === "delete") return settle(await plans.deleteNote(key, raw.note), false);
        return settle(await plans.pin(key, raw.note, raw.op === "pin"), false);
      case "asset_claim": {
        const staged = await host.media.staged(raw.attachment);
        if (!staged) return { ok: false, error: "That picture is no longer waiting to be added. Paste it again." };
        return settle(await vault.addAsset(staged.path, raw.attachment.mediaType));
      }
      case "asset": {
        if (raw.path !== undefined) {
          const image = vault.readAsset(raw.path);
          return image ? { ok: true, data: image } : { ok: false, error: "That picture is no longer in the plan." };
        }
        const source = vault.readSource(raw.source ?? "");
        if (!source) return { ok: false, error: "That source is no longer in the plan." };
        return { ok: true, data: { info: source.info, ...(source.text !== undefined ? { text: source.text } : {}), ...(source.image ?? {}) } };
      }
      case "source_op": {
        if (raw.op === "update") return settle(await plans.updateSource(key, raw.sourceId, { title: raw.title, note: raw.note, enabled: raw.enabled }), false);
        if (raw.op === "remove") return settle(await plans.removeSource(key, raw.sourceId), false);
        if (raw.op === "copy_chat") {
          const attachment = host.chatAttachment(raw.threadId, project.id, raw.mediaId);
          const image = attachment && await host.media.read(raw.threadId, raw.mediaId);
          if (!attachment || !image || !host.chatAttachment(raw.threadId, project.id, raw.mediaId)) {
            return { ok: false, error: "This picture is no longer attached to a message in this place." };
          }
          // Staging a separate copy keeps the chat intact even when the source is later deleted.
          const copy = await host.media.stage({ ...image, name: attachment.name, width: attachment.width, height: attachment.height });
          const staged = await host.media.staged(copy);
          if (!staged) return { ok: false, error: "Could not copy this picture." };
          return settle(await plans.addSource(key, { kind: "image", title: copy.name, note: raw.note?.trim() ?? "",
            bytes: copy.bytes, mediaType: copy.mediaType, width: copy.width, height: copy.height }, staged));
        }
        const input = raw.source;
        const title = input.title.trim().slice(0, 120);
        const note = (input.note ?? "").trim().slice(0, 300);
        if (input.kind === "link") {
          const url = input.url.trim();
          if (!/^https?:\/\/[^\s/]+\S*$/i.test(url)) return { ok: false, error: "A link source needs a web address that starts with http:// or https://." };
          return settle(await plans.addSource(key, { kind: "link", title, note, url }));
        }
        if (input.kind === "instance") return settle(await plans.addSource(key, { kind: "instance", title, note, path: input.path, className: input.className }));
        const { attachment } = input;
        const staged = await host.media.staged(attachment);
        if (!staged) return { ok: false, error: "That file is no longer waiting to be added. Add it again." };
        return settle(await plans.addSource(key, {
          kind: input.kind, title, note, bytes: attachment.bytes, mediaType: attachment.mediaType,
          ...(attachment.width ? { width: attachment.width } : {}), ...(attachment.height ? { height: attachment.height } : {}),
        }, staged));
      }
      case "history": {
        if (raw.entry === undefined) return { ok: true, data: { entries: plans.history(key, raw.note) } };
        const text = plans.readHistory(key, raw.note, raw.entry);
        return text === undefined ? { ok: false, error: "That version is no longer saved." } : { ok: true, data: { text } };
      }
      case "restore":
        return settle(plans.restore(key, raw.note, raw.entry));
      case "revert_edit":
        return settle(plans.revertEdit(key, raw.note, raw.edit), false);
      case "reveal":
        return { ok: true, data: { dir: await openFolder(vault.dir, host.reveal) } };
      case "export": {
        const snapshot = await exportPlanFolder(plans, key);
        await openFolder(snapshot.dir, host.reveal);
        return { ok: true, data: snapshot };
      }
      case "clear":
        return settle(await plans.clear(key), false);
      case "import":
        return settle(await plans.importDocument(key, raw.title, raw.text, raw.split));
      case "adopt": {
        const from = host.projects.find((candidate) => candidate.id === raw.from);
        if (!from) return { ok: false, error: "Unknown place." };
        return settle(await plans.copy(planKeyOf(from), key));
      }
    }
  } catch (error) {
    return { ok: false, error: error instanceof Error ? error.message : String(error) };
  }
}

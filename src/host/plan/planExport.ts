import { createHash } from "node:crypto";
import { mkdir, mkdtemp, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import { mapPlanPictures } from "./planDoc.js";
import type { PlanLibrary } from "./planLibrary.js";

/** A new snapshot, never a sync directory. Neither the caller nor Markdown chooses a disk path. */
export async function exportPlanFolder(plans: PlanLibrary, key: string) {
  const vault = plans.vaults.get(key);
  await plans.flushVault(key);
  const index = plans.index(key);
  if (!index.notes.length) throw new Error("Write a note before exporting the plan.");
  const stale = new Error("The plan changed while exporting. Try exporting again.");
  const notes = index.notes.map(({ path }) => {
    const text = plans.indexedText(key, path);
    if (text === undefined) throw stale;
    return { path, text };
  });
  const enabled = new Set(index.sources.filter((s) => s.kind === "image" && s.enabled).map((s) => s.id));
  const parent = join(dirname(plans.vaults.root), "exports");
  await mkdir(parent, { recursive: true });
  const dir = await mkdtemp(join(parent, `Plan ${new Date().toISOString().slice(0, 10)} - `));
  const copied = new Map<string, string>();
  const files = new Set<string>();
  const missing = new Set<string>();
  for (const note of notes) {
    const refs = new Set<string>();
    mapPlanPictures(note.text, (address) => { refs.add(address); return address; });
    for (const address of refs) {
      if (copied.has(address) || missing.has(address)) continue;
      const id = address.slice(7);
      const source = address.startsWith("source:") && enabled.has(id) ? vault.readSource(id) : undefined;
      const image = address.startsWith("assets/") ? vault.readAsset(address) : source?.info.enabled && source.image;
      if (!image) { missing.add(address); continue; }
      const bytes = Buffer.from(image.data, "base64");
      const extension = image.mediaType === "image/jpeg" ? "jpg" : image.mediaType === "image/png" ? "png" : "webp";
      const name = `assets/${createHash("sha256").update(bytes).digest("hex").slice(0, 24)}.${extension}`;
      if (!files.has(name)) {
        if (!files.size) await mkdir(join(dir, "assets"));
        await writeFile(join(dir, name), bytes, { flag: "wx" });
        files.add(name);
      }
      copied.set(address, name);
    }
    const prefix = "../".repeat(note.path.split("/").length - 1);
    const markdown = mapPlanPictures(note.text, (address) => copied.has(address) ? prefix + copied.get(address) : address);
    const file = join(dir, `${note.path}.md`);
    await mkdir(dirname(file), { recursive: true });
    await writeFile(file, markdown, { flag: "wx" });
  }
  // Don't reveal a mixture of two versions after a concurrent rename, save or source switch.
  const latest = plans.index(key);
  if (latest.notes.length !== notes.length || notes.some(({ path, text }) => plans.indexedText(key, path) !== text) ||
    JSON.stringify(latest.sources) !== JSON.stringify(index.sources)) throw stale;
  return { dir, notes: notes.length, pictures: files.size, missing: [...missing] };
}

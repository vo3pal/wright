/**
 * The game plan in the browser preview: every plan lives in memory and is
 * gone on reload. It answers the `plan` command the way the host does, with
 * the same change-by-change sync, so the panel and its editor can be tried
 * without Studio or a backend. `?plan=1` starts with a sample plan,
 * `?plan=empty` with none.
 *
 * CodeMirror's state library is loaded on first use, so the preview's first
 * paint does not carry the editor.
 */
import type { ChangeSet, Text } from "@codemirror/state";
import type {
  HostCommand, HostEvent, MessageAttachment, PlanEditInfo, PlanHistoryEntry, PlanIndex, PlanNoteInfo, PlanSourceInfo, PlanUpdate, ProjectMeta,
} from "@/protocol/messages";
import { MAX_PLAN_NOTES, MAX_PLAN_PATH } from "@/protocol/messages";
import { cleanNotePath, noteFolder, noteTitle, planKeyOf, resolveLink } from "@/features/plan/planModel";

type PlanCommand = Extract<HostCommand, { type: "plan" }>;
type Result = { ok: true; data?: unknown } | { ok: false; error: string };
type State = typeof import("@codemirror/state");

interface DemoNote {
  path: string;
  doc: Text;
  epoch: string;
  /** Version of the first kept update. */
  base: number;
  updates: Array<{ clientID: string; changes: ChangeSet }>;
  edits: Array<PlanEditInfo & { version: number; inverse: ChangeSet; inserted: Array<[number, number]> }>;
  history: Array<PlanHistoryEntry & { text: string }>;
  pinned: boolean;
  updatedAt: number;
  userSnapshotAt: number;
}

interface DemoVault {
  notes: DemoNote[];
  assets: Map<string, { mediaType: string; data: string }>;
  sources: Array<PlanSourceInfo & { text?: string; image?: { mediaType: string; data: string } }>;
}

const id = (bytes: number): string => Array.from(crypto.getRandomValues(new Uint8Array(bytes)), (byte) => byte.toString(16).padStart(2, "0")).join("");
const version = (note: DemoNote): number => note.base + note.updates.length;

function stats(text: string): Pick<PlanNoteInfo, "chars" | "total" | "done" | "doing" | "links"> {
  let fenced = false;
  let total = 0, done = 0, doing = 0;
  const links = new Set<string>();
  for (const line of text.split("\n")) {
    if (/^ {0,3}(`{3,}|~{3,})/.test(line)) { fenced = !fenced; continue; }
    if (fenced) continue;
    const item = /^[ \t]*(?:[-*+]|\d{1,9}[.)])[ \t]+\[([ xX/])\][ \t]+\S/.exec(line);
    if (item) {
      total += 1;
      if (item[1] === "/") doing += 1;
      else if (item[1] !== " ") done += 1;
    }
    for (const match of line.replace(/`[^`]*`/g, "").matchAll(/\[\[([^\]|#\n]+)(?:#[^\]|\n]*)?(?:\|[^\]\n]*)?\]\]/g)) links.add(match[1]!.trim());
  }
  return { chars: text.length, total, done, doing, links: [...links] };
}

const SAMPLE: Array<[string, string]> = [
  ["Overview", [
    "# Stormbound",
    "",
    "A round-based survival game: gather, build a shelter, and outlast the storm. Rounds last five minutes; the last players standing share the pot.",
    "",
    "> [!note] How Wright uses this",
    "> This note is given to every chat about the game. The rest are read when a chat needs them.",
    "",
    "## Pillars",
    "",
    "- **Readable danger.** Every hazard is telegraphed two seconds before it lands.",
    "- **Building matters.** A good shelter is the difference between losing 10 health and 60.",
    "- *Short sessions.* A full round fits in a school break.",
    "",
    "## The plan",
    "",
    "- [x] Greybox the island with [@Island](studio:Workspace.Island \"Model\")",
    "- [/] [[Core loop]]",
    "- [ ] [[Shop]] and cosmetics",
    "- [ ] [[Systems/Storms/Overview|Storms]]: lightning, debris and gusts",
    "- [ ] Saving, results screen and daily streaks",
    "",
    "See also [[Art direction]] for the look.",
    "",
  ].join("\n")],
  ["Core loop", [
    "# Core loop",
    "",
    "1. **Gather** wood and stone for 90 seconds.",
    "2. **Build** with what you gathered.",
    "3. **Survive** the storm for 3 minutes.",
    "4. **Results**: coins for time survived and for players sheltered.",
    "",
    "## Done when",
    "",
    "- [x] A round starts once 2 players are in the lobby",
    "- [/] Chopping a tree for 3 seconds adds 5 Wood to the HUD",
    "- [ ] Placing a wall spends 10 Wood and the wall blocks debris",
    "- [ ] A player at 0 health spectates until the round ends",
    "",
    "| Phase | Seconds | Music |",
    "| --- | ---: | --- |",
    "| Gather | 90 | Calm |",
    "| Build | 60 | Rising |",
    "| Storm | 180 | Full |",
    "",
  ].join("\n")],
  ["Systems/Shop", [
    "# Shop",
    "",
    "Opens from the HUD's coin button. Cosmetics only: nothing bought here changes a round.",
    "",
    "## Done when",
    "",
    "- [ ] The shop opens from the HUD and closes with Escape or the X",
    "- [ ] Buying with 100 coins leaves 50 and adds the item to the inventory",
    "- [ ] A rejoin keeps what was bought",
    "",
    "```lua",
    "local PRICES = { Raincoat = 50, Lantern = 120, GoldAxe = 400 }",
    "```",
    "",
  ].join("\n")],
  ["Systems/Storms/Overview", [
    "# Storms",
    "",
    "Players can dodge [[Systems/Storms/Lightning/Overview|lightning]] or risk gathering one more piece of wood.",
    "",
    "## Done when",
    "- [ ] Debris: falls only on players with no roof within 20 studs above",
    "- [ ] Gusts: push unanchored builds; walls with a support stay",
    "",
    "---",
    "",
    "Open question: should storms get stronger each round, or stay random?",
    "",
  ].join("\n")],
  ["Systems/Storms/Lightning/Overview", [
    "# Lightning",
    "",
    "During [[Systems/Storms/Overview|storms]], choose a location, show a [[Systems/Storms/Lightning/Warning/Overview|warning]], then strike once.",
    "",
    "## Impact",
    "After the warning, take 40 health from each player at most 12 studs from the center. The ring never follows the player.",
    "",
    "## Done when",
    "- [ ] A player at 12 studs goes from 100 to 60 health. At 12.1 studs, health stays at 100.",
    "- [ ] Ending the round during a warning cancels the strike.",
  ].join("\n")],
  ["Systems/Storms/Lightning/Warning/Overview", [
    "# Warning",
    "",
    "Show a bright ring for two seconds before [[Systems/Storms/Lightning/Overview#Impact|impact]]. Match its radius to the impact area.",
    "",
    "## Presentation",
    "Follow [[Art direction]] and the [[Systems/Storms/Lightning/Warning/Phone cues|phone cues]].",
    "",
    "## Open question",
    "How should we warn players looking away from the ring?",
  ].join("\n")],
  ["Systems/Storms/Lightning/Warning/Phone cues", [
    "Keep the [[Systems/Storms/Lightning/Warning/Overview|warning]] readable under the player's thumb.",
    "",
    "## Proposal",
    "Pair the ring with a shrinking white border. Do not rely on sound or color alone.",
    "",
    "## Done when",
    "- [ ] With sound off and rain at its heaviest, the ring stays visible for the entire countdown.",
  ].join("\n")],
  ["Art direction", "# Art direction\n\nLow-poly, saturated, readable from far away. Rain must not obscure [[Systems/Storms/Lightning/Warning/Phone cues|phone cues]].\n"],
];

export class DemoPlan {
  private state: State | null = null;
  private readonly vaults = new Map<string, DemoVault>();

  constructor(
    private readonly emit: (event: HostEvent) => void,
    private readonly projects: () => readonly ProjectMeta[],
    private readonly uploads: Map<string, { mediaType: string; data: string }>,
    private readonly sampleFor: string | null,
    private readonly chatAttachment?: (threadId: string, projectId: string, mediaId: string) => MessageAttachment | undefined,
  ) {}

  private text(note: DemoNote): string { return note.doc.toString(); }

  private makeNote(path: string, text: string, pinned = false): DemoNote {
    return {
      path, doc: this.state!.Text.of(text.split("\n")), epoch: id(8), base: 0, updates: [], edits: [], history: [],
      pinned, updatedAt: Date.now(), userSnapshotAt: 0,
    };
  }

  private vault(key: string): DemoVault {
    let vault = this.vaults.get(key);
    if (!vault) {
      vault = { notes: [], assets: new Map(), sources: [] };
      if (key === this.sampleFor) {
        vault.notes = SAMPLE.map(([path, text], position) => this.makeNote(path, text, position === 0));
        // A picture source, drawn here so the preview needs no file: a storm over the island.
        const mood = btoa('<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 320 200"><defs><linearGradient id="s" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#1d2440"/><stop offset="1" stop-color="#5b4a8a"/></linearGradient></defs>'
          + '<rect width="320" height="200" fill="url(#s)"/><ellipse cx="160" cy="190" rx="150" ry="40" fill="#2f6b4f"/><path d="M40 60h90a26 26 0 0 0 0-52 34 34 0 0 0-64 8 24 24 0 0 0-26 44z" fill="#3a4266"/>'
          + '<path d="M180 80h100a24 24 0 0 0 0-48 30 30 0 0 0-58 6 22 22 0 0 0-42 42z" fill="#454d75"/><path d="M118 62l-16 34h14l-10 30 30-42h-16l12-22z" fill="#f6d86b"/><rect x="146" y="128" width="34" height="26" fill="#8a5a3c"/><path d="M140 130l23-18 23 18z" fill="#b7473f"/></svg>');
        vault.sources = [
          { id: id(8), kind: "image", title: "Mood: storm over the island", note: "the look we want when the storm hits", enabled: true, addedAt: Date.now() - 7_200_000, bytes: 1_024, mediaType: "image/svg+xml", width: 320, height: 200,
            image: { mediaType: "image/svg+xml", data: mood } },
          { id: id(8), kind: "link", title: "DevForum: round systems that scale", note: "how the lobby should hand over to a round", enabled: true, addedAt: Date.now() - 86_400_000, url: "https://devforum.roblox.com/t/round-system/1" },
          { id: id(8), kind: "text", title: "Playtest notes, Friday", note: "what testers said", enabled: true, addedAt: Date.now() - 3_600_000, bytes: 96, mediaType: "text/plain",
            text: "Nobody found the shop button.\nLightning felt unfair without the ring.\nBuilding was the best part.\n" },
        ];
      }
      this.vaults.set(key, vault);
    }
    return vault;
  }

  private index(key: string): PlanIndex {
    const vault = this.vault(key);
    const notes = [...vault.notes]
      .sort((a, b) => a.path.localeCompare(b.path, undefined, { numeric: true, sensitivity: "base" }))
      .map((note): PlanNoteInfo => ({ path: note.path, updatedAt: note.updatedAt, pinned: note.pinned, ...stats(this.text(note)) }));
    return { key, notes, sources: vault.sources.map(({ text: _text, image: _image, ...info }) => info), claims: [], ticks: [] };
  }

  private emitIndex(key: string): void {
    this.emit({ type: "plan", key, index: this.index(key) });
  }

  private find(vault: DemoVault, path: string): DemoNote | undefined {
    return vault.notes.find((note) => note.path.toLowerCase() === path.toLowerCase());
  }

  private retarget(key: string, before: { path: string }[], moves: Map<string, string>): void {
    const vault = this.vault(key);
    for (const entry of vault.notes) {
      const from = entry.path;
      const to = moves.get(from);
      if (!to || from === to) continue;
      entry.path = to;
      this.emit({ type: "plan", key, renamed: { from, to } });
    }
    for (const previous of before) {
      const entry = this.find(vault, moves.get(previous.path) ?? previous.path)!;
      let fenced = false;
      const next = this.text(entry).split("\n").map((line) => {
        if (/^ {0,3}(`{3,}|~{3,})/.test(line)) { fenced = !fenced; return line; }
        return fenced ? line : line.replace(/`[^`]*`|\[\[([^\]|#\n]+)/g, (whole, target?: string) => {
          const was = target && resolveLink(before, target);
          if (!was || !target) return whole;
          const to = moves.get(was) ?? was;
          if (!moves.has(was) && resolveLink(vault.notes, target) === was) return whole;
          const name = noteTitle(to);
          return `[[${!target.includes("/") && resolveLink(vault.notes, name) === to ? name : to}`;
        });
      }).join("\n");
      this.write(key, entry, "rename", next);
    }
  }

  private snapshot(note: DemoNote, by: PlanHistoryEntry["by"]): void {
    const text = this.text(note);
    if (note.history[0]?.text === text) return;
    const at = Date.now();
    note.history.unshift({ id: `${String(at).padStart(13, "0")}-${by}`, at, by, chars: text.length, text });
    note.history.splice(40);
  }

  /** Replace a note's text from this side, as one change, and tell every window. */
  private write(key: string, note: DemoNote, clientID: string, next: string, edit?: Omit<PlanEditInfo, "id">): PlanEditInfo | undefined {
    const before = this.text(note);
    if (before === next) return undefined;
    const limit = Math.min(before.length, next.length);
    let prefix = 0;
    while (prefix < limit && before.charCodeAt(prefix) === next.charCodeAt(prefix)) prefix += 1;
    let suffix = 0;
    while (suffix < limit - prefix && before.charCodeAt(before.length - 1 - suffix) === next.charCodeAt(next.length - 1 - suffix)) suffix += 1;
    const changes = this.state!.ChangeSet.of({ from: prefix, to: before.length - suffix, insert: next.slice(prefix, next.length - suffix) }, before.length);
    const inverse = changes.invert(note.doc);
    note.doc = changes.apply(note.doc);
    note.updates.push({ clientID, changes });
    note.updatedAt = Date.now();
    let info: PlanEditInfo | undefined;
    if (edit) {
      const inserted: Array<[number, number]> = [];
      changes.iterChangedRanges((_fromA, _toA, fromB, toB) => { inserted.push([fromB, toB]); });
      const kept = { ...edit, id: id(8), version: version(note), inverse, inserted };
      note.edits.push(kept);
      info = { id: kept.id, at: kept.at, summary: kept.summary, ...(kept.runId ? { runId: kept.runId } : {}), ...(kept.threadId ? { threadId: kept.threadId } : {}) };
    }
    this.emit({ type: "plan", key, note: { path: note.path, epoch: note.epoch, version: version(note), updates: [{ clientID, changes: changes.toJSON() }], ...(info ? { edit: info } : {}) } });
    this.emitIndex(key);
    return info;
  }

  /**
   * Wright edits a note of the sample plan while the user watches: it starts
   * an item, writes a section a line at a time, then ticks the item off.
   */
  playWrightEdits(projectId: string, threadId: string, runId: string): void {
    const project = this.projects().find((candidate) => candidate.id === projectId);
    if (!project) return;
    const key = planKeyOf(project);
    void this.ready().then(() => {
      const note = this.find(this.vault(key), "Systems/Shop");
      if (!note) return;
      const by = { runId, threadId };
      const lines = ["", "## Prices", "", "Agreed in this chat:", "", "- Raincoat: 50 coins", "- Lantern: 120 coins", "- Gold axe: 400 coins", ""];
      const steps: Array<[number, () => void]> = [
        [900, () => { this.snapshot(note, "wright"); this.write(key, note, `wright:${runId}`, this.text(note).replace("- [ ] The shop opens", "- [/] The shop opens"), { ...by, at: Date.now(), summary: "Started “The shop opens from the HUD”" }); }],
        ...lines.map((_line, position): [number, () => void] => [1_800 + position * 260, () => {
          const text = this.text(note);
          this.write(key, note, `wright:${runId}`, `${text}${text.endsWith("\n") ? "" : "\n"}${lines[position]}\n`, position === lines.length - 1 ? { ...by, at: Date.now(), summary: "Added a Prices section" } : undefined);
        }]),
        [5_200, () => { this.write(key, note, `wright:${runId}`, this.text(note).replace("- [/] The shop opens", "- [x] The shop opens"), { ...by, at: Date.now(), summary: "Ticked “The shop opens from the HUD”" }); }],
      ];
      for (const [delay, step] of steps) window.setTimeout(step, delay);
    });
  }

  /** A plan's checklist counts, note by note, as finish_plan reports them. */
  async counts(projectId: string): Promise<{ total: number; done: number; notes: Array<{ path: string; total: number; done: number }> }> {
    await this.ready();
    const project = this.projects().find((candidate) => candidate.id === projectId);
    const notes = project ? this.index(planKeyOf(project)).notes.map((note) => ({ path: note.path, total: note.total, done: note.done })) : [];
    return { total: notes.reduce((sum, note) => sum + note.total, 0), done: notes.reduce((sum, note) => sum + note.done, 0), notes };
  }

  private async ready(): Promise<void> {
    this.state ??= await import("@codemirror/state");
  }

  async handle(command: PlanCommand): Promise<Result> {
    await this.ready();
    const { ChangeSet } = this.state!;
    const project = this.projects().find((candidate) => candidate.id === command.projectId);
    if (!project) return { ok: false, error: "Unknown place." };
    const key = planKeyOf(project);
    const vault = this.vault(key);
    const missing = (path: string): Result => ({ ok: false, error: `There is no note called "${path}".` });

    switch (command.action) {
      case "open":
        return { ok: true, data: this.index(key) };
      case "note": {
        const note = this.find(vault, command.note);
        if (!note) return missing(command.note);
        return { ok: true, data: { state: { path: note.path, text: this.text(note), version: version(note), epoch: note.epoch,
          edits: note.edits.map(({ version: _version, inverse: _inverse, inserted: _inserted, ...info }) => info) } } };
      }
      case "search": {
        const wanted = command.query.trim().toLowerCase();
        const hits: Array<{ note: string; line: number; text: string }> = [];
        if (wanted) {
          for (const note of vault.notes) {
            this.text(note).split("\n").forEach((line, position) => {
              if (hits.length < 40 && line.toLowerCase().includes(wanted)) hits.push({ note: note.path, line: position + 1, text: line.trim().slice(0, 240) });
            });
          }
        }
        return { ok: true, data: { hits } };
      }
      case "push": {
        const note = this.find(vault, command.note);
        if (!note || note.epoch !== command.epoch) return { ok: false, error: "reset" };
        if (command.version !== version(note)) return { ok: false, error: "stale" };
        const before = this.text(note);
        const parsed: Array<{ clientID: string; changes: ChangeSet }> = [];
        let doc = note.doc;
        try {
          for (const update of command.updates) {
            const changes = ChangeSet.fromJSON(update.changes);
            if (changes.length !== doc.length) return { ok: false, error: "invalid" };
            doc = changes.apply(doc);
            parsed.push({ clientID: update.clientID, changes });
          }
        } catch {
          return { ok: false, error: "invalid" };
        }
        if (parsed.length === 0) return { ok: true, data: { version: version(note) } };
        if (Date.now() - note.userSnapshotAt > 10 * 60_000) {
          note.userSnapshotAt = Date.now();
          this.snapshot(note, "user");
        }
        const changedStats = JSON.stringify(stats(before));
        note.doc = doc;
        note.updates.push(...parsed);
        note.updatedAt = Date.now();
        const updates: PlanUpdate[] = parsed.map((update) => ({ clientID: update.clientID, changes: update.changes.toJSON() }));
        this.emit({ type: "plan", key, note: { path: note.path, epoch: note.epoch, version: version(note), updates } });
        const now = stats(this.text(note));
        if (JSON.stringify({ ...now, chars: 0 }) !== JSON.stringify({ ...JSON.parse(changedStats), chars: 0 })) this.emitIndex(key);
        return { ok: true, data: { version: version(note) } };
      }
      case "pull": {
        const note = this.find(vault, command.note);
        if (!note || note.epoch !== command.epoch) return { ok: false, error: "reset" };
        if (command.version < note.base || command.version > version(note)) return { ok: true, data: { data: { reset: true, version: version(note), text: this.text(note) } } };
        return { ok: true, data: { data: { reset: false, version: version(note),
          updates: note.updates.slice(command.version - note.base).map((update) => ({ clientID: update.clientID, changes: update.changes.toJSON() })) } } };
      }
      case "note_op": {
        if (command.op === "create") {
          if (vault.notes.length >= MAX_PLAN_NOTES) return { ok: false, error: `A plan can hold ${MAX_PLAN_NOTES} notes.` };
          const clean = cleanNotePath(command.note);
          if (!clean.ok) return clean;
          let path = clean.path;
          const prefix = noteFolder(path) ? `${noteFolder(path)}/` : "";
          for (let n = 2; this.find(vault, path); n++) {
            if (!command.draft) return { ok: false, error: `There is already a note called "${path}".` };
            const room = Math.min(80, MAX_PLAN_PATH - prefix.length) - ` ${n}`.length;
            if (room < 1) return { ok: false, error: "Shorten this folder path to save a separate copy." };
            path = `${prefix}${noteTitle(clean.path).slice(0, room)} ${n}`;
          }
          const before = vault.notes.map((entry) => ({ path: entry.path }));
          const created = this.makeNote(path, (command.text ?? "").replace(/\r\n?/g, "\n"), vault.notes.length === 0);
          vault.notes.push(created);
          if (resolveLink(before, noteTitle(path))) this.retarget(key, before, new Map());
          this.emitIndex(key);
          return { ok: true, data: command.draft ? { state: { path, text: "", epoch: created.epoch, version: 0, edits: [] } } : { path } };
        }
        if (command.op === "move_folder") {
          const clean = cleanNotePath(`${command.to}/x`);
          if (!clean.ok) return clean;
          const from = `${command.note}/`.toLowerCase();
          const to = `${noteFolder(clean.path)}/`;
          const before = vault.notes.map((entry) => ({ path: entry.path }));
          if (to.toLowerCase().startsWith(from) && to.toLowerCase() !== from) return { ok: false, error: "A folder cannot go inside itself." };
          if (to.toLowerCase() !== from && before.some(({ path }) => path.toLowerCase().startsWith(to.toLowerCase()))) {
            return { ok: false, error: "That destination already exists. Choose another path." };
          }
          const moves = new Map<string, string>();
          for (const { path } of before) {
            if (!path.toLowerCase().startsWith(from)) continue;
            const next = cleanNotePath(to + path.slice(from.length));
            if (!next.ok) return next;
            moves.set(path, next.path);
          }
          if (!moves.size) return missing(command.note);
          this.retarget(key, before, moves);
          this.emitIndex(key);
          return { ok: true, data: {} };
        }
        const note = this.find(vault, command.note);
        if (!note) return missing(command.note);
        if (command.op === "rename") {
          const clean = cleanNotePath(command.to);
          if (!clean.ok) return clean;
          const other = this.find(vault, clean.path);
          if (other && other !== note) return { ok: false, error: `There is already a note called "${clean.path}".` };
          const from = note.path;
          const before = vault.notes.map((entry) => ({ path: entry.path }));
          this.retarget(key, before, new Map([[from, clean.path]]));
          this.emitIndex(key);
          return { ok: true, data: { from, to: clean.path } };
        }
        if (command.op === "delete") {
          vault.notes = vault.notes.filter((entry) => entry !== note);
          this.emit({ type: "plan", key, removed: note.path });
          this.emitIndex(key);
          return { ok: true, data: { path: note.path } };
        }
        note.pinned = command.op === "pin";
        this.emitIndex(key);
        return { ok: true, data: {} };
      }
      case "asset_claim": {
        const staged = this.takeUpload(command.attachment);
        if (!staged) return { ok: false, error: "That picture is no longer waiting to be added. Paste it again." };
        const extension = staged.mediaType === "image/jpeg" ? "jpg" : staged.mediaType === "image/webp" ? "webp" : "png";
        const path = `assets/${id(12)}.${extension}`;
        vault.assets.set(path, staged);
        return { ok: true, data: { path } };
      }
      case "asset": {
        if (command.path !== undefined) {
          const image = vault.assets.get(command.path);
          return image ? { ok: true, data: image } : { ok: false, error: "That picture is no longer in the plan." };
        }
        const source = vault.sources.find((entry) => entry.id === command.source);
        if (!source) return { ok: false, error: "That source is no longer in the plan." };
        const { text, image, ...info } = source;
        return { ok: true, data: { info, ...(text !== undefined ? { text } : {}), ...(image ?? {}) } };
      }
      case "source_op": {
        if (command.op === "copy_chat") {
          const attachment = this.chatAttachment?.(command.threadId, project.id, command.mediaId);
          const image = this.uploads.get(command.mediaId);
          if (!attachment || !image) return { ok: false, error: "Picture not available in this place." };
          const source: PlanSourceInfo = { id: id(8), kind: "image", title: attachment.name, note: command.note ?? "", enabled: true, addedAt: Date.now(),
            mediaType: image.mediaType, bytes: attachment.bytes, width: attachment.width, height: attachment.height };
          vault.sources.push({ ...source, image });
          this.emitIndex(key);
          return { ok: true, data: { source } };
        }
        if (command.op === "add") {
          const input = command.source;
          const base = { id: id(8), title: input.title.trim().slice(0, 120), note: (input.note ?? "").trim().slice(0, 300), enabled: true, addedAt: Date.now() };
          if (input.kind === "link") {
            if (!/^https?:\/\/[^\s/]+\S*$/i.test(input.url.trim())) return { ok: false, error: "A link source needs a web address that starts with http:// or https://." };
            vault.sources.push({ ...base, kind: "link", url: input.url.trim() });
          } else if (input.kind === "instance") {
            vault.sources.push({ ...base, kind: "instance", path: input.path, className: input.className });
          } else {
            const staged = this.takeUpload(input.attachment);
            if (!staged) return { ok: false, error: "That file is no longer waiting to be added. Add it again." };
            const shared = { ...base, kind: input.kind, bytes: input.attachment.bytes, mediaType: input.attachment.mediaType };
            vault.sources.push(input.kind === "text" ? { ...shared, text: staged.data } : { ...shared, width: input.attachment.width, height: input.attachment.height, image: staged });
          }
          this.emitIndex(key);
          const { text: _text, image: _image, ...info } = vault.sources.at(-1)!;
          return { ok: true, data: { source: info } };
        }
        const source = vault.sources.find((entry) => entry.id === command.sourceId);
        if (!source) return { ok: false, error: "That source is no longer in the plan." };
        if (command.op === "remove") vault.sources = vault.sources.filter((entry) => entry !== source);
        else {
          if (command.title?.trim()) source.title = command.title.trim().slice(0, 120);
          if (command.note !== undefined) source.note = command.note.trim().slice(0, 300);
          if (command.enabled !== undefined) source.enabled = command.enabled;
        }
        this.emitIndex(key);
        return { ok: true, data: {} };
      }
      case "history": {
        const note = this.find(vault, command.note);
        if (!note) return missing(command.note);
        if (command.entry === undefined) return { ok: true, data: { entries: note.history.map(({ text: _text, ...entry }) => entry) } };
        const entry = note.history.find((candidate) => candidate.id === command.entry);
        return entry ? { ok: true, data: { text: entry.text } } : { ok: false, error: "That version is no longer saved." };
      }
      case "restore": {
        const note = this.find(vault, command.note);
        const entry = note?.history.find((candidate) => candidate.id === command.entry);
        if (!note || !entry) return { ok: false, error: "That version is no longer saved." };
        const text = entry.text;
        this.snapshot(note, "restore");
        this.write(key, note, "restore", text);
        return { ok: true, data: {} };
      }
      case "revert_edit": {
        const note = this.find(vault, command.note);
        const position = note?.edits.findIndex((edit) => edit.id === command.edit) ?? -1;
        const edit = note?.edits[position];
        if (!note || !edit) return { ok: false, error: "That edit can no longer be undone on its own. Open History to restore an earlier version of the note." };
        const later = note.updates.slice(edit.version - note.base);
        let inverse = edit.inverse;
        if (later.length) {
          const since = later.slice(1).reduce((all, update) => all.compose(update.changes), later[0]!.changes);
          if (edit.inserted.some(([from, to]) => since.touchesRange(from, to))) {
            return { ok: false, error: "The note was changed in the same place since, so this edit cannot be undone on its own. Open History to restore an earlier version." };
          }
          inverse = inverse.map(since);
        }
        note.edits.splice(position, 1);
        note.doc = inverse.apply(note.doc);
        note.updates.push({ clientID: `undo:${edit.id}`, changes: inverse });
        this.emit({ type: "plan", key, note: { path: note.path, epoch: note.epoch, version: version(note), updates: [{ clientID: `undo:${edit.id}`, changes: inverse.toJSON() }] } });
        this.emitIndex(key);
        return { ok: true, data: {} };
      }
      case "reveal":
        return { ok: true, data: { dir: "%APPDATA%/wright/plans (this preview keeps its plan in memory)" } };
      case "export": {
        if (!vault.notes.length) return { ok: false, error: "Write a note before exporting the plan." };
        const pictures = new Set<string>(), missing = new Set<string>();
        for (const note of vault.notes) {
          for (const match of this.text(note).matchAll(/!\[[^\]]*\]\((assets\/[a-f0-9]{24}\.(?:png|jpg|webp)|source:[a-f0-9]{16})\)/g)) {
            const path = match[1]!;
            const found = vault.assets.has(path) || vault.sources.some((s) => s.enabled && s.image && `source:${s.id}` === path);
            (found ? pictures : missing).add(path);
          }
        }
        return { ok: true, data: { notes: vault.notes.length, pictures: pictures.size, missing: [...missing] } };
      }
      case "clear": {
        const notes = vault.notes.length;
        const sources = vault.sources.length;
        const paths = vault.notes.map((entry) => entry.path);
        vault.notes = [];
        vault.sources = [];
        vault.assets.clear();
        for (const path of paths) this.emit({ type: "plan", key, removed: path });
        this.emitIndex(key);
        return { ok: true, data: { notes, sources } };
      }
      case "import": {
        const source = command.text.replace(/\r\n?/g, "\n");
        const title = command.title.replace(/\.(md|markdown|txt)$/i, "");
        const pieces: Array<{ title: string; text: string }> = [];
        if (command.split) {
          let current: { title: string; lines: string[] } = { title, lines: [] };
          let fenced = false;
          for (const line of source.split("\n")) {
            if (/^ {0,3}(`{3,}|~{3,})/.test(line)) fenced = !fenced;
            const heading = fenced ? null : /^ {0,3}##[ \t]+(.+?)\s*$/.exec(line);
            if (heading) {
              if (current.lines.join("\n").replace(/^#[^\n]*\n?/, "").trim()) pieces.push({ title: current.title, text: current.lines.join("\n") });
              current = { title: heading[1]!, lines: [] };
            } else current.lines.push(line);
          }
          pieces.push({ title: current.title, text: current.lines.join("\n") });
        } else pieces.push({ title, text: source });
        if (vault.notes.length + pieces.length > MAX_PLAN_NOTES) return { ok: false, error: `A plan can hold ${MAX_PLAN_NOTES} notes.` };
        const before = vault.notes.map(({ path }) => ({ path }));
        const created: string[] = [];
        for (const piece of pieces) {
          // eslint-disable-next-line no-control-regex
          const base = piece.title.replace(/[\\/:*?"<>|#^[\]\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").replace(/^[. ]+|[. ]+$/g, "").slice(0, 80) || "Imported";
          let name = base;
          for (let count = 2; this.find(vault, name); count += 1) name = `${base.slice(0, 74)} ${count}`;
          vault.notes.push(this.makeNote(name, piece.text.replace(/^\n+/, "").replace(/\s+$/, "") + "\n", vault.notes.length === 0));
          created.push(name);
        }
        if (created.some((name) => resolveLink(before, name))) this.retarget(key, before, new Map());
        this.emitIndex(key);
        return { ok: true, data: { notes: created } };
      }
      case "adopt": {
        const from = this.projects().find((candidate) => candidate.id === command.from);
        if (!from) return { ok: false, error: "Unknown place." };
        const other = this.vault(planKeyOf(from));
        if (planKeyOf(from) === key) return { ok: false, error: "That is the same plan." };
        if (other.notes.length === 0) return { ok: false, error: "That place has no plan to copy." };
        if (vault.notes.length > 0) return { ok: false, error: "This plan already has notes. A plan can only be copied into an empty one." };
        vault.notes = other.notes.map((note) => this.makeNote(note.path, this.text(note), note.pinned));
        vault.sources = other.sources.map((source) => ({ ...source }));
        for (const [path, image] of other.assets) vault.assets.set(path, image);
        this.emitIndex(key);
        return { ok: true, data: {} };
      }
    }
  }

  /** An upload made with stage_attachment, taken once. */
  private takeUpload(attachment: MessageAttachment): { mediaType: string; data: string } | undefined {
    const staged = this.uploads.get(attachment.id);
    if (staged) this.uploads.delete(attachment.id);
    return staged;
  }
}

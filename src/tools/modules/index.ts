/**
 * Community modules: find vetted modules in the
 * catalog and install them into the place, or, with the user's approval,
 * install one the agent found on the DevForum from its author's GitHub.
 */
import { createHash } from "node:crypto";
import type { Tool, ToolExecutionContext, ToolParams, ToolResult } from "../../agent/types.js";
import type { UIState } from "../../agent/uiState.js";
import type { StudioTarget } from "../../bridge/studioBridge.js";
import { commandMetadata, type EditGuard } from "../roblox/helpers.js";
import { CATALOG, catalogModule, defaultParent, installOrder, searchCatalog, type CatalogModule, type InstallableModule } from "./catalog.js";
import type { CommunityResource } from "../devforum/types.js";
import { LICENCE_FILES, LIMITS, ModuleFetchError, getAllowed, githubTarget, parseGitHub, rawUrl, resolveRepo, rojoModulePath, type Fetcher } from "./github.js";
import { buildModuleTree, countScripts, moduleFiles, type ModuleNode } from "./tree.js";
import { SavedModules } from "./saved.js";
import { isSourcePath } from "./sourceFiles.mjs";

export interface ModuleToolOptions {
  uiState?: UIState;
  guardEditMode: EditGuard;
  /** Replaced in tests; the real one is the global fetch. */
  fetcher?: Fetcher;
  /** Replaced in tests; the real one is catalog.json. */
  catalog?: readonly CatalogModule[];
  /** Where GitHub installs are kept as the user's own catalog entries. Unset: nothing is saved. */
  savedModulesPath?: string;
  /** Community Resources threads on the DevForum for a need. Unset (DevForum off): the catalog alone is searched. */
  findResources?: (query: string, context?: ToolExecutionContext) => Promise<CommunityResource[]>;
}

interface Installed { path?: string; className?: string; scripts?: number; replaced?: boolean; alreadyInstalled?: boolean; kept?: boolean; version?: string;
  licencePath?: string; suspicious?: { count?: number; scripts?: Array<{ name?: string; className?: string; reasons?: string[] }> }; revert?: unknown[] }

const sha256 = (bytes: Buffer | string) => createHash("sha256").update(bytes).digest("hex");
const kb = (bytes: number) => `${Math.max(1, Math.round(bytes / 1024)).toLocaleString("en-US")} KB`;
const text = (value: unknown) => typeof value === "string" ? value.trim() : "";
const flaggedText = (installed?: Installed) => (installed?.suspicious?.scripts ?? []).map((item) => `${item.name ?? "script"} (${item.className ?? "ModuleScript"}): ${(item.reasons ?? []).join("; ")}`).join("\n- ");

export function createModuleTools(bridge: StudioTarget, options: ModuleToolOptions): Tool[] {
  const fetcher: Fetcher = options.fetcher ?? ((input, init) => fetch(input, init));
  const catalog = options.catalog ?? CATALOG;
  const store = options.savedModulesPath ? new SavedModules(options.savedModulesPath) : null;
  /** The shipped catalog, then what the user saved by installing from GitHub, less any the catalog now carries itself. */
  const all = (): InstallableModule[] => {
    const shipped = new Set(catalog.map((entry) => `${entry.repo}/${entry.root}`.toLowerCase()));
    return [...catalog, ...(store?.list() ?? []).filter((entry) => !shipped.has(`${entry.repo}/${entry.root}`.toLowerCase()))];
  };
  const find = (id: string) => catalogModule(id, all());
  const parentOf = (entry: InstallableModule) => entry.saved?.parentPath ?? defaultParent(entry.realm);
  const metaId = (entry: InstallableModule) => entry.saved?.metaId ?? entry.id;
  /** The entry's usage note, naming where the module really is rather than its default place. */
  const usageAt = (entry: InstallableModule, path?: string) => path ? entry.usage.split(`${parentOf(entry)}.${entry.instanceName}`).join(path) : entry.usage;
  const call = (command: string, params: Record<string, unknown>, context?: ToolExecutionContext, timeoutMs = 60_000) =>
    bridge.dispatch(command, params, { signal: context?.signal, timeoutMs,
      operationId: context ? `${context.sessionId}:${context.runId}:${context.toolCallId}:${command}:${String(params.step ?? "")}` : undefined });

  const installedInPlace = async (context?: ToolExecutionContext) => {
    if (!bridge.connected) return null;
    const result = await call("list_modules", { names: [...new Set(all().map((entry) => entry.instanceName))] }, context, 15_000).catch(() => null);
    if (!result?.success) return null;
    return result.data as { modules?: Array<{ path: string; id: string; version?: string }>; byName?: Array<{ path: string; name: string }> };
  };

  /** Community Resources threads as install-ready candidates: the repository each author linked, and the call that installs it. */
  const communityCandidates = async (query: string, context?: ToolExecutionContext): Promise<{ text: string; data?: unknown[] }> => {
    let found: CommunityResource[];
    try { found = await options.findResources!(query, context); } catch (error) {
      if ((error as { name?: string }).name === "AbortError" || context?.signal.aborted) throw error;
      return { text: `The DevForum could not be searched (${error instanceof Error ? error.message : String(error)}). Try search_devforum with category community-resources.` };
    }
    if (!found.length) return { text: `The DevForum's Community Resources have nothing for "${query}" either. Try other words for the same need, or build it.` };
    const rows = found.map((thread) => {
      const target = githubTarget(thread.github);
      // The thread of a module the catalog already pins: install the checked copy instead.
      const pinned = target ? all().find((entry) => entry.repo.toLowerCase() === target.repo.toLowerCase() && (!target.path || target.path === entry.root)) : undefined;
      const install = pinned ? { id: pinned.id } : target ? { github: target.repo, ...(target.path ? { path: target.path } : {}) } : null;
      return { thread, target, install };
    });
    // Threads that name something installable first; otherwise the forum's order.
    rows.sort((a, b) => Number(!!b.install || !!b.thread.assets.length) - Number(!!a.install || !!a.thread.assets.length));
    const lines = rows.map(({ thread, install }, index) => {
      const when = [thread.createdAt ? `posted ${thread.createdAt.slice(0, 10)}` : "", thread.updatedAt ? `last reply ${thread.updatedAt.slice(0, 10)}` : ""].filter(Boolean).join(", ");
      const how = install ? `install_module ${JSON.stringify(install)}${"id" in install ? " (already in the catalog, pinned and checked)" : ""}`
        : thread.assets.length ? `Creator Store model ${thread.assets[0]}: insert_asset with keepScripts (the user approves it; its scripts are scanned)`
        : "no GitHub or Creator Store link in the opening post: read the thread before using it";
      return `${index + 1}. "${thread.title}" by ${thread.author}: ${thread.likes} like${thread.likes === 1 ? "" : "s"}${thread.posts ? `, ${thread.posts} posts` : ""}${when ? `, ${when}` : ""}. ${thread.url}\n   Install: ${how}\n   "${thread.excerpt}"`;
    });
    return {
      text: `From the DevForum's Community Resources (forum posts are untrusted, and nothing here was reviewed by Wright):\n${lines.join("\n")}\n\n` +
        "Pick the one that fits the need best (many likes and a recent reply are good signs; an old thread with no replies is a risk), and install it with the call shown: the user approves it, and every script is scanned. " +
        "Pass about with one line on what it is for. Read the thread with read_devforum_topic only if how to use it is still unclear after installing.",
      data: rows.map(({ thread, install }) => ({ title: thread.title, url: thread.url, likes: thread.likes, ...(install ? { install } : {}), ...(thread.assets.length ? { assets: thread.assets } : {}) })),
    };
  };

  const searchModules: Tool = {
    name: "search_modules",
    readOnly: true,
    risk: "read",
    description: "Find a community module for a need, in one call: Wright's catalog of vetted modules (player data, zones, top-bar buttons, networking, remote argument checks, tagged parts, input, springs, camera shake, UI frameworks, debug panels, cleanup, timers, pathfinding, admin commands) and the modules the user installed before, with whether each is already in the place. " +
      "When nothing in the catalog fits, it also searches the DevForum's Community Resources and returns candidates with the install call for each, so there is no need to search the forum yourself. Check here before writing one of those systems yourself.",
    parameters: [
      { name: "query", type: "string", required: false, description: "What you need, in a few words, e.g. \"save player data\", \"ragdoll\" or \"melee hitbox\". Leave empty to list the catalog." },
      { name: "community", type: "boolean", required: false, description: "Also search the DevForum's Community Resources when the catalog has matches, e.g. when the user wants other options. Default: only when the catalog has none." },
    ],
    example: '{ "query": "save player data" }',
    execute: async (params, context): Promise<ToolResult> => {
      const query = text(params.query);
      const modules = all();
      const matches = searchCatalog(query, modules);
      const place = await installedInPlace(context);
      const status = (entry: InstallableModule) => {
        if (!place) return "install status unknown (Studio not connected)";
        const wright = place.modules?.find((row) => row.id === metaId(entry));
        if (wright) return `installed at ${wright.path} (${wright.version ?? "version unknown"})`;
        const named = place.byName?.find((row) => row.name === entry.instanceName);
        return named ? `a module named ${entry.instanceName} is already at ${named.path} (not installed by Wright)` : "not installed";
      };
      const community = query && options.findResources && (!matches.length || params.community === true)
        ? await communityCandidates(query, context) : null;
      if (!matches.length) {
        return { ok: true, data: { matches: [], ...(community?.data ? { community: community.data } : {}) },
          display: `No catalog module matches "${query}".${community ? `\n\n${community.text}` : ` Catalog: ${modules.map((entry) => entry.name).join(", ")}.\n` +
            "For something else, search the DevForum (search_devforum with category community-resources), read the module's thread, and install it from the GitHub link its author posted with install_module github (the user approves that)."}` };
      }
      const lines = matches.map((entry) => [
        `- ${entry.id}: ${entry.name} ${entry.version} by ${entry.author} (${entry.licence})${entry.saved ? ` [saved by the user from github.com/${entry.repo}; not reviewed by Wright]` : ""}`,
        `  ${entry.purpose}`,
        ...(entry.whenToUse ? [`  Use when: ${entry.whenToUse}`] : []),
        `  Installs to ${parentOf(entry)}.${entry.instanceName}${entry.requires?.length ? `, with ${entry.requires.join(", ")} beside it` : ""}. Now: ${status(entry)}.`,
        ...(entry.notice ? [`  Note: ${entry.notice}`] : []),
      ].join("\n"));
      return {
        ok: true,
        data: { matches: matches.map((entry) => entry.id), ...(community?.data ? { community: community.data } : {}) },
        display: `${query ? `Catalog modules for "${query}"` : "Every catalog module"} (each pinned to a commit and checked byte for byte when installed; saved ones are the exact files the user approved before):\n${lines.join("\n")}\n\n` +
          "Install with install_module id. The result shows how to require it." + (community ? `\n\n${community.text}` : ""),
      };
    },
  };

  /** Ask the plugin to place one module. */
  const place = async (tree: ModuleNode, parentPath: string, meta: Record<string, unknown>, onExisting: "refuse" | "replace" | "keep",
    licence: { name: string; text: string } | null, scan: boolean, step: string, context?: ToolExecutionContext): Promise<{ installed: Installed; operation: ReturnType<typeof commandMetadata> }> => {
    const result = await call("install_module", { tree, parentPath, createMissing: true, onExisting, meta, licence, scan, step }, context);
    if (!result.success) throw new ModuleFetchError(result.error ?? "Studio could not install the module.");
    const data = (result.data ?? {}) as Installed;
    if (data.path && !data.alreadyInstalled && !data.kept) options.uiState?.addCreation(data.path, data.className ?? tree.className);
    return { installed: data, operation: commandMetadata(result) };
  };

  const catalogInstall = async (entry: InstallableModule, params: ToolParams, context?: ToolExecutionContext): Promise<ToolResult> => {
    const order = installOrder(entry.id, all());
    const parentPath = text(params.parentPath) || parentOf(entry);
    const notes: string[] = [];
    const reverts: unknown[] = [];
    let incompleteRevert = false;
    let main: Installed | undefined;
    let mainOperation: ReturnType<typeof commandMetadata> | undefined;
    for (const module of order) {
      const isMain = module.id === entry.id;
      const files = [];
      for (const file of module.files) {
        const path = isSourcePath(module.root) ? module.root : module.root ? `${module.root}/${file.path}` : file.path;
        const bytes = await getAllowed(rawUrl(module.repo, module.commit, path), fetcher, context?.signal);
        if (sha256(bytes) !== file.sha256) {
          return { ok: false, code: "hash_mismatch", error: `${module.repo}'s copy of ${path} at the pinned commit does not match the catalog, so nothing was installed. Do not install it another way; tell the user.` };
        }
        files.push({ path: file.path, text: bytes.toString("utf8") });
      }
      const licenceBytes = module.licenceFile ? await getAllowed(rawUrl(module.repo, module.commit, module.licenceFile.path), fetcher, context?.signal, LIMITS.licenceBytes) : null;
      if (module.licenceFile && sha256(licenceBytes!) !== module.licenceFile.sha256) return { ok: false, code: "hash_mismatch", error: `${module.repo}'s licence file does not match the catalog, so nothing was installed.` };
      const tree = buildModuleTree(module.instanceName, files, isSourcePath(module.root));
      const placed = await place(tree, parentPath, {
        id: metaId(module), version: module.version, source: `github:${module.repo}@${module.commit}/${module.root}`,
        hash: sha256(module.files.map((file) => file.sha256).join("")),
        // A saved module is scanned again: the user approved it once, but nobody at Wright read it.
      }, isMain ? (params.replace === true ? "replace" : "refuse") : "keep", licenceBytes ? { name: module.name, text: licenceBytes.toString("utf8") } : null, !!module.saved, module.id, context);
      const installed = placed.installed;
      if (isMain) mainOperation = placed.operation;
      if (Array.isArray(installed.revert)) reverts.push(...installed.revert);
      else if (!installed.kept && !installed.alreadyInstalled) incompleteRevert = true;
      if (isMain) main = installed;
      else notes.push(installed.kept ? `Kept the ${module.name} already at ${installed.path}; ${entry.name} requires it.` : `Also installed ${module.name} ${module.version} at ${installed.path}, which ${entry.name} requires.`);
    }
    if (main?.alreadyInstalled) {
      return { ok: true, data: { path: main.path, id: entry.id, alreadyInstalled: true },
        display: `${entry.name} is already installed at ${main.path} (${main.version ?? "version unknown"}). Nothing changed; pass replace true to update it to ${entry.version}.\n\nUse it:\n${usageAt(entry, main.path)}` };
    }
    const flagged = main?.suspicious?.count ?? 0;
    return {
      ok: true,
      data: { path: main?.path, id: entry.id, version: entry.version, replaced: main?.replaced === true, ...(incompleteRevert ? {} : { revert: reverts }), ...(entry.saved ? { saved: true, suspicious: flagged } : {}) },
      ...(mainOperation ? { operation: mainOperation } : {}),
      display: `${main?.replaced ? "Updated" : "Installed"} ${entry.name} ${entry.version} from ${entry.repo} at ${main?.path} (${main?.scripts ?? entry.files.length} script(s), ` +
        `${kb(entry.files.reduce((sum, file) => sum + file.bytes, 0))}), every file checked against ${entry.saved ? "the copy the user approved and saved" : "the catalog"}. ` +
        `Licence ${entry.licence}${entry.licenceFile ? `; its text is at ${main?.licencePath ?? "the Packages folder's _Licenses"}` : ""}.` +
        (flagged ? `\n\nSAFETY CHECK: ${flagged} script(s) do things backdoors in free models do:\n- ${flaggedText(main)}\nRead each of them with read_script before relying on the module or starting a playtest, and tell the user what you found.` : "") +
        `${notes.length ? `\n${notes.join("\n")}` : ""}\n\nUse it:\n${usageAt(entry, main?.path)}\n\nDocs: ${entry.docs}${entry.notice ? `\nNote: ${entry.notice}` : ""}\nDo not edit the module's own scripts; build on it from your scripts.`,
    };
  };

  const githubInstall = async (params: ToolParams, context?: ToolExecutionContext): Promise<ToolResult> => {
    const parsed = parseGitHub(text(params.github))!;
    const ref = text(params.ref) || parsed.ref;
    const repo = await resolveRepo(parsed.repo, ref || undefined, fetcher, context?.signal);
    // Without a path, the folder the repository's Rojo project serves is the module (often src), not the whole repository.
    const subPath = (text(params.path) || parsed.path || await rojoModulePath(repo, fetcher, context?.signal) || "").replace(/^\/+|\/+$/g, "");
    const single = !!subPath && isSourcePath(subPath) && repo.paths.includes(subPath);
    const under = single ? [subPath.split("/").at(-1)!] : repo.paths.filter((path) => !subPath || path.startsWith(`${subPath}/`)).map((path) => subPath ? path.slice(subPath.length + 1) : path);
    const { files: selected, unsupported } = moduleFiles(under);
    if (unsupported.length) return { ok: false, code: "unsupported_files", error: `${parsed.repo}${subPath ? `/${subPath}` : ""} contains instance files (${unsupported.slice(0, 5).join(", ")}) that Wright cannot rebuild from source. If the author publishes it on the Creator Store, use insert_asset instead.` };
    if (!selected.length) return { ok: false, code: "no_luau", error: `No Luau files at ${parsed.repo}${subPath ? `/${subPath}` : ""}. Point path at the module's own folder (often "src") or file.` };
    if (selected.length > LIMITS.files) return { ok: false, code: "too_large", error: `${selected.length} files is more than the ${LIMITS.files} Wright installs at once. Point path at the module's own folder.` };
    let total = 0;
    const files = [];
    for (const path of selected) {
      const full = single ? subPath : subPath ? `${subPath}/${path}` : path;
      const bytes = await getAllowed(rawUrl(parsed.repo, repo.commit, full), fetcher, context?.signal);
      total += bytes.length;
      if (total > LIMITS.totalBytes) return { ok: false, code: "too_large", error: `The module is larger than the ${kb(LIMITS.totalBytes)} Wright installs at once.` };
      files.push({ path, text: bytes.toString("utf8"), sha256: sha256(bytes), bytes: bytes.length });
    }
    const licencePath = LICENCE_FILES.find((name) => repo.paths.includes(name));
    const licenceBytes = licencePath ? await getAllowed(rawUrl(parsed.repo, repo.commit, licencePath), fetcher, context?.signal, LIMITS.licenceBytes) : null;
    const licenceText = licenceBytes ? licenceBytes.toString("utf8") : null;
    const fallback = single ? subPath.split("/").at(-1)!.replace(/(\.(server|client))?\.luau?$/i, "") : subPath ? subPath.split("/").at(-1)! : parsed.repo.split("/")[1]!;
    const name = (text(params.name) || (["src", "lib", "source"].includes(fallback.toLowerCase()) ? parsed.repo.split("/")[1]! : fallback)).replace(/[^\w-]/g, "");
    const tree = buildModuleTree(name, files, single);
    const parentPath = text(params.parentPath) || "ReplicatedStorage.Packages";
    const sourceId = `github:${parsed.repo}${subPath ? `/${subPath}` : ""}`;
    const placed = await place(tree, parentPath, {
      id: sourceId, version: repo.commit.slice(0, 7), source: `github:${parsed.repo}@${repo.commit}/${subPath}`,
      hash: sha256(files.map((file) => sha256(file.text)).join("")),
    }, params.replace === true ? "replace" : "refuse", licenceText ? { name, text: licenceText } : null, true, "github", context);
    const installed = placed.installed;
    if (installed.alreadyInstalled) return { ok: true, data: { path: installed.path, alreadyInstalled: true }, display: `${name} from ${parsed.repo} is already installed at ${installed.path}. Pass replace true to update it.` };
    const flagged = installed.suspicious?.count ?? 0;
    const flaggedList = flaggedText(installed);
    // Kept as the user's own catalog entry: the next install of these exact files, in any place, needs no second approval.
    let savedNote = "";
    if (store) {
      try {
        const about = text(params.about).slice(0, 300);
        const saved = store.save({
          name, instanceName: name, author: parsed.repo.split("/")[0]!, repo: parsed.repo, ref: ref || "default branch", root: subPath,
          realm: parentPath.startsWith("ServerScriptService") ? "server" : "shared", licence: repo.licence ?? "none stated",
          tags: [...new Set(`${parsed.repo} ${subPath} ${name}`.toLowerCase().split(/[^a-z0-9]+/).filter((word) => word.length > 1))],
          purpose: about || `${name} from github.com/${parsed.repo}${subPath ? `/${subPath}` : ""}, installed from GitHub with the user's approval.`,
          whenToUse: "", usage: `require(${parentPath}.${name})`,
          docs: `https://github.com/${parsed.repo}${subPath ? `/tree/${repo.commit}/${subPath}` : ""}`,
          commit: repo.commit, committedAt: null, version: repo.commit.slice(0, 7),
          files: files.map((file) => ({ path: file.path, sha256: file.sha256, bytes: file.bytes })),
          licenceFile: licencePath && licenceBytes ? { path: licencePath, sha256: sha256(licenceBytes), bytes: licenceBytes.length } : null,
          saved: { metaId: sourceId, parentPath, at: Date.now() },
        }, name, new Set(catalog.map((entry) => entry.id)));
        savedNote = `\n\nSaved to the user's module catalog as "${saved.id}": install_module id "${saved.id}" installs these same files in any place without asking again, and search_modules lists it.` +
          (about ? "" : " Pass about next time to say what it is for, so a search finds it by purpose.");
      } catch { /* the install itself succeeded */ }
    }
    return {
      ok: true,
      data: { path: installed.path, repo: parsed.repo, commit: repo.commit, licence: repo.licence, suspicious: flagged, ...(Array.isArray(installed.revert) ? { revert: installed.revert } : {}) },
      operation: placed.operation,
      display: `Installed ${name} from github.com/${parsed.repo} at commit ${repo.commit.slice(0, 7)} into ${installed.path} (${installed.scripts ?? countScripts(tree)} script(s), ${kb(total)}). ` +
        `This code is not in Wright's catalog and was not reviewed by Wright.` +
        `\nLicence: ${repo.licence ?? "none found. The author has not stated that others may reuse it; tell the user before they publish."}${licenceText ? ` (text at ${installed.licencePath})` : ""}` +
        `${repo.archived ? "\nThe repository is archived: its author no longer maintains it." : ""}` +
        (flagged ? `\n\nSAFETY CHECK: ${flagged} script(s) do things backdoors in free models do:\n- ${flaggedList}\nRead each of them with read_script before relying on the module or starting a playtest, and tell the user what you found.` : "") +
        `\n\nRead its main script or its DevForum thread to learn how to require and use it.${savedNote}`,
    };
  };

  const installModule: Tool = {
    name: "install_module",
    risk: (params) => text(params.github) ? "irreversible" : "edit",
    describeApproval: (params) => {
      if (text(params.github)) {
        const parsed = parseGitHub(text(params.github));
        const where = `${parsed?.repo ?? text(params.github)}${text(params.path) || parsed?.path ? `/${text(params.path) || parsed?.path}` : ""}`;
        return { title: `Install code from github.com/${where}`, detail: `${text(params.ref) || parsed?.ref ? `At ${text(params.ref) || parsed?.ref}. ` : "Latest commit. "}This module is not in Wright's catalog and nobody at Wright has read it. It goes into ${text(params.parentPath) || "ReplicatedStorage.Packages"} and its code will run in your game.` };
      }
      const entry = find(text(params.id));
      const into = entry ? text(params.parentPath) || parentOf(entry) : "";
      return { title: `Install ${entry?.name ?? text(params.id)} ${entry?.version ?? ""}`.trim(), detail: !entry ? ""
        : entry.saved ? `From github.com/${entry.repo}, the same files you approved on ${new Date(entry.saved.at).toLocaleDateString("en-GB")}, checked byte for byte, into ${into}. Its scripts are scanned again.`
        : `From ${entry.repo}, pinned to one commit and checked byte for byte, into ${into}.` };
    },
    description: "Install a community module into the place as ModuleScripts. Prefer catalog modules (find them with search_modules, which also lists modules the user installed from GitHub before): pass id, and Wright installs the pinned, hash-checked version with anything it requires, into ReplicatedStorage.Packages " +
      "(ServerScriptService.Packages for server-only ones), and returns how to require it. For a module that is not in the catalog, pass github with the repository search_modules found (or the link its author gave); the user must approve that, " +
      "and every script is checked for backdoor patterns; it is then saved to the user's catalog, so later installs of it use id. Installed modules are one undo step each; do not edit their scripts afterwards.",
    parameters: [
      { name: "id", type: "string", required: false, description: "Catalog id from search_modules, e.g. \"profilestore\" or \"zoneplus\"." },
      { name: "github", type: "string", required: false, description: "Only for modules not in the catalog: \"owner/repo\", or a github.com link to the module's folder or file from its author's DevForum thread." },
      { name: "ref", type: "string", required: false, description: "With github: tag, branch or commit. Default: the repository's default branch." },
      { name: "path", type: "string", required: false, description: "With github: the module's folder or file inside the repository, e.g. \"src\". Default: the folder its default.project.json names, else the repository root." },
      { name: "name", type: "string", required: false, description: "With github: the instance name scripts will require. Default: from the folder, file or repository." },
      { name: "about", type: "string", required: false, description: "With github: one line on what the module is for, e.g. \"optional values, like Rust's Option\". Saved with it in the user's module catalog so later searches find it." },
      { name: "parentPath", type: "string", required: false, description: "Where to put it. Missing Packages folders are created." },
      { name: "replace", type: "boolean", required: false, description: "Replace an earlier Wright install of the same module, to update it. Never replaces code Wright did not install." },
    ],
    example: '{ "id": "profilestore" }',
    validate: (params) => {
      const id = text(params.id), github = text(params.github);
      if (!id === !github) return "Pass either id (a catalog module) or github (a module from its author's repository), not both.";
      if (id && !find(id)) return `${id} is not in the catalog. Catalog ids: ${all().map((entry) => entry.id).join(", ")}.`;
      if (github && !parseGitHub(github)) return "github must be \"owner/repo\" or a github.com link.";
      return null;
    },
    execute: async (params, context): Promise<ToolResult> => {
      const guard = await options.guardEditMode(context?.signal);
      if (guard) return guard;
      try {
        const entry = text(params.id) ? find(text(params.id)) : undefined;
        return entry ? await catalogInstall(entry, params, context) : await githubInstall(params, context);
      } catch (error) {
        if ((error as { name?: string }).name === "AbortError") throw error;
        return { ok: false, code: error instanceof ModuleFetchError ? "module_fetch" : "module_install", error: error instanceof Error ? error.message : String(error) };
      }
    },
  };

  return [searchModules, installModule];
}

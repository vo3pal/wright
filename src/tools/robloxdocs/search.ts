import { queryTokens, type DocEntry, type DocKind, type DocsIndex } from "./indexer.js";

export const SEARCH_KINDS = ["any", "class", "member", "property", "method", "event", "enum", "datatype", "library", "guide"] as const;
export type SearchKind = typeof SEARCH_KINDS[number];

/** Common script spellings that are not the documented owner name. */
const ALIASES: Record<string, string> = { workspace: "Workspace", game: "DataModel", players: "Players", script: "LuaSourceContainer" };

/** Intent words → API vocabulary, so plain-English queries reach the right names. */
const SYNONYMS: Record<string, string[]> = {
  save: ["datastore"], load: ["datastore"], persist: ["datastore"], data: ["datastore"],
  tween: ["tweenservice"], animate: ["tween", "animation"], move: ["tween", "pivot", "cframe"],
  wait: ["task"], delay: ["task"], spawn: ["task"], sleep: ["task"],
  touch: ["touched"], collide: ["touched", "collision"], hit: ["touched", "raycast"],
  click: ["clickdetector", "activated", "mousebutton1click"], button: ["textbutton", "activated"],
  key: ["userinputservice", "contextactionservice", "keycode"], keyboard: ["userinputservice", "keycode"], input: ["userinputservice"],
  remote: ["remoteevent", "remotefunction"], network: ["remoteevent"], client: ["remoteevent", "localplayer"], server: ["remoteevent"],
  raycast: ["raycastparams", "raycastresult"], ray: ["raycast"],
  sound: ["sound", "soundservice"], music: ["sound"], gui: ["screengui", "frame"], ui: ["screengui", "guiobject"],
  join: ["playeradded"], leave: ["playerremoving"], spawned: ["characteradded"], respawn: ["characteradded", "loadcharacter"],
  damage: ["humanoid", "takedamage"], health: ["humanoid"], walk: ["humanoid", "walkspeed"], jump: ["humanoid", "jumppower"],
  camera: ["camera", "currentcamera"], light: ["lighting", "pointlight"], tag: ["collectionservice"], tags: ["collectionservice"],
  path: ["pathfindingservice"], pathfind: ["pathfindingservice"], purchase: ["marketplaceservice"], gamepass: ["marketplaceservice"],
  badge: ["badgeservice"], teleport: ["teleportservice"], chat: ["textchatservice"], frame: ["renderstepped", "heartbeat"],
  loop: ["heartbeat", "renderstepped"], physics: ["assemblylinearvelocity", "constraint"], weld: ["weldconstraint"],
  fade: ["transparency", "tweenservice"], invisible: ["transparency"], hide: ["visible", "transparency"], transparent: ["transparency"],
  animation: ["animator", "loadanimation", "animationtrack"], die: ["died"], dead: ["died"], kill: ["died", "health"],
  random: ["random"], position: ["location"], location: ["position"], mouse: ["userinputservice", "getmouselocation"], json: ["httpservice", "jsonencode"], http: ["httpservice"], clone: ["clone"], destroy: ["destroy", "debris"],
};

export interface SearchHit { entry: DocEntry; score: number }

function kindMatches(kind: DocKind, filter: SearchKind): boolean {
  switch (filter) {
    case "any": return true;
    case "member": return ["property", "method", "event", "callback", "datatype-member", "constructor", "function"].includes(kind);
    case "enum": return kind === "enum" || kind === "enumitem";
    case "datatype": return kind === "datatype" || kind === "datatype-member" || kind === "constructor";
    case "library": return kind === "library" || kind === "function" || kind === "global";
    case "method": return kind === "method" || kind === "function" || kind === "constructor" || (kind === "datatype-member");
    default: return kind === filter;
  }
}

/** Normalise "workspace:Raycast" / "tweenservice.create" / "EasingStyle.Linear" to index ids. */
function exactCandidates(index: DocsIndex, query: string): DocEntry[] {
  const q = query.trim().replace(/\(\)$/, "").replace(/^`|`$/g, "");
  if (!q || /\s/.test(q)) return [];
  const parts = q.split(/[.:]/);
  if (parts[0] && ALIASES[parts[0]]) parts[0] = ALIASES[parts[0]]!;
  const joined = parts.join(".").toLowerCase();
  const found = [
    ...(index.byLower.get(joined) ?? []),
    ...(index.byLower.get(`enum.${joined}`) ?? []),
    ...(index.byLower.get(`guide.${joined}`) ?? []),
  ];
  // A member written against a subclass (Part.Anchored) resolves to the class that declares it.
  if (!found.length && parts.length === 2 && index.classes.has(parts[0]!)) {
    let owner: string | undefined = parts[0]!;
    while (owner && owner !== "<<<ROOT>>>" && !found.length) {
      found.push(...(index.byLower.get(`${owner}.${parts[1]}`.toLowerCase()) ?? []));
      owner = index.classes.get(owner)?.Superclass;
    }
  }
  return [...new Set(found)];
}

/** APIs that everyday game scripts use; they win ties against obscure engine internals. */
const COMMON = new Set([
  "Instance", "Players", "Player", "Workspace", "WorldRoot", "DataModel", "ReplicatedStorage", "ServerStorage", "ServerScriptService", "StarterGui", "StarterPlayer",
  "UserInputService", "ContextActionService", "TweenService", "RunService", "DataStoreService", "GlobalDataStore", "DataStore", "OrderedDataStore", "MemoryStoreService",
  "MessagingService", "CollectionService", "Debris", "SoundService", "Sound", "Lighting", "Camera", "Mouse", "PlayerGui", "Backpack", "Tool",
  "Humanoid", "Animator", "AnimationTrack", "Animation", "BasePart", "Part", "MeshPart", "Model", "PVInstance", "Attachment", "Terrain",
  "RemoteEvent", "RemoteFunction", "UnreliableRemoteEvent", "BindableEvent", "BindableFunction", "ModuleScript", "Script", "LocalScript",
  "GuiObject", "GuiButton", "TextButton", "ImageButton", "TextLabel", "TextBox", "ImageLabel", "Frame", "ScrollingFrame", "ScreenGui", "BillboardGui", "SurfaceGui", "GuiService",
  "UIListLayout", "UIGridLayout", "UICorner", "UIStroke", "UIGradient", "UIPadding", "UIScale", "UIAspectRatioConstraint",
  "MarketplaceService", "BadgeService", "TeleportService", "PathfindingService", "Path", "HttpService", "TextChatService", "TextService", "PhysicsService", "Chat",
  "ProximityPrompt", "ClickDetector", "Explosion", "ParticleEmitter", "Beam", "Trail", "Highlight", "Weld", "WeldConstraint", "Motor6D", "Constraint", "LinearVelocity", "AlignPosition", "AlignOrientation",
  "Seat", "VehicleSeat", "SpawnLocation", "Accessory", "HumanoidDescription", "PointLight", "SpotLight", "ValueBase", "IntValue", "StringValue", "NumberValue", "BoolValue", "ObjectValue",
  "RaycastParams", "RaycastResult", "OverlapParams", "TweenInfo", "CFrame", "Vector3", "Vector2", "Color3", "UDim2", "UDim", "Random", "task", "math", "string", "table", "RBXScriptSignal",
]);

const BAD_SECURITY =new Set(["RobloxScriptSecurity", "RobloxSecurity", "NotAccessibleSecurity", "LocalUserSecurity", "RobloxEngineSecurity"]);

export function searchDocs(index: DocsIndex, query: string, kind: SearchKind = "any", includeDeprecated = false): SearchHit[] {
  const exact = new Set(exactCandidates(index, query));
  const tokens = queryTokens(query);
  // Each query word may be met by itself (full credit) or one of its synonyms (partial).
  const groups = tokens.map(token => [
    { token, weight: 1 },
    ...(SYNONYMS[token] ?? []).map(synonym => ({ token: synonym, weight: 0.6 })).filter(item => item.token !== token),
  ]);
  const lowerQuery = query.trim().toLowerCase().replace(/\s+/g, "");
  const hits: SearchHit[] = [];
  if (!tokens.length && !exact.size) return hits;
  const fieldScore = (entry: DocEntry, token: string): number => {
    if (entry.nameTokens[0] === token) return 60;
    if (entry.nameTokens.includes(token)) return 36;
    if (token.length >= 4 && entry.nameTokens[0]!.startsWith(token)) return 24;
    if (entry.ownerTokens.includes(token)) return 16;
    if (token.length >= 5 && entry.nameTokens.some(name => name.includes(token))) return 10;
    if (entry.textTokens.has(token)) return 9;
    return 0;
  };

  for (const entry of index.entries) {
    if (!kindMatches(entry.kind, kind)) continue;
    const deprecated = entry.tags.includes("Deprecated");
    if (deprecated && !includeDeprecated && !exact.has(entry)) continue;
    let score = 0;
    let coverage = 0;
    for (const group of groups) {
      let best = 0, credit = 0;
      for (const { token, weight } of group) {
        const value = fieldScore(entry, token) * weight;
        if (value > best) { best = value; credit = weight; }
      }
      score += best;
      coverage += credit;
    }
    if (exact.has(entry)) score += 1000;
    else if (entry.name.toLowerCase() === lowerQuery) score += 80;
    if (!score) continue;
    const primary = tokens.length ? coverage / tokens.length : 1;
    score *= 0.25 + 0.75 * primary * primary;
    if (COMMON.has(entry.kind === "class" ? entry.name : entry.owner ?? "")) score *= 1.6;
    if (entry.kind === "class" && entry.tags.includes("Service")) score *= 1.25;
    if (entry.kind === "class" || entry.kind === "datatype" || entry.kind === "library") score *= 1.15;
    if (entry.kind === "enumitem") score *= 0.55;
    if (entry.kind === "guide") score *= 0.8;
    if (deprecated) score *= 0.3;
    if (entry.tags.includes("Hidden") || entry.tags.includes("NotScriptable")) score *= 0.25;
    if (entry.tags.some(tag => BAD_SECURITY.has(tag))) score *= 0.12;
    else if (entry.tags.includes("PluginSecurity")) score *= 0.6;
    if (!entry.summary && entry.kind !== "guide") score *= 0.7;
    hits.push({ entry, score });
  }
  hits.sort((a, b) => b.score - a.score || a.entry.id.length - b.entry.id.length);
  // Drop the long tail of one-word coincidences.
  const floor = (hits[0]?.score ?? 0) * 0.12;
  return hits.filter(hit => hit.score >= floor).slice(0, 200);
}

/** Resolve one exact name for a read; falls back to the best search hit only when it is unambiguous. */
export function resolveName(index: DocsIndex, name: string): { entry?: DocEntry; suggestions: DocEntry[] } {
  const trimmed = name.trim();
  const direct = index.byId.get(trimmed) ?? index.byId.get(`guide:${trimmed.replace(/^guide:/, "").replace(/\.md$/, "")}`);
  if (direct) return { entry: direct, suggestions: [] };
  const fromUrl = /create\.roblox\.com\/docs\/(?:[a-z]{2}-[a-z]{2}\/)?(reference\/engine\/(classes|datatypes|enums|libraries|globals)\/([^#?]+)(?:#(\w+))?|([^#?]+))/.exec(trimmed);
  if (fromUrl) {
    if (fromUrl[3]) {
      const owner = fromUrl[2] === "enums" ? `Enum.${fromUrl[3]}` : fromUrl[3];
      const member = fromUrl[4];
      const hit = member ? exactCandidates(index, `${owner}.${member}`)[0] : exactCandidates(index, owner)[0];
      if (hit) return { entry: hit, suggestions: [] };
    } else if (fromUrl[5]) {
      const guide = index.byId.get(`guide:${fromUrl[5].replace(/\/$/, "")}`) ?? index.byId.get(`guide:${fromUrl[5].replace(/\/$/, "")}/index`);
      if (guide) return { entry: guide, suggestions: [] };
    }
  }
  const exact = exactCandidates(index, trimmed);
  if (exact.length === 1) return { entry: exact[0], suggestions: [] };
  const hits = searchDocs(index, trimmed, "any", true).slice(0, 6).map(hit => hit.entry);
  return { entry: exact[0], suggestions: exact.length ? exact.slice(1) : hits };
}

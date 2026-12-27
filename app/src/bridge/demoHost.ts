/**
 * Explicitly opt-in browser demo transport.
 *
 * This is deliberately a development aid, not a fallback backend: it is
 * enabled only by Vite development mode plus `?demo=1`, and never when the
 * Tauri bridge is present. It gives the UI a deterministic event fixture for
 * visual and reducer regression checks without pretending to reach Studio.
 */

import { planKeyOf } from "@/features/plan/planModel";
import { findHighlightRanges } from "@/features/shell/searchModel";
import { DemoPlan } from "./demoPlan";
import { DemoRunFixture } from "./demoRunFixture";
import { DemoAsk } from "./demoAsk";
import { demoDevForumEvidence } from "./demoDevForumFixture";
import { HOST_PROTOCOL_VERSION } from "@/protocol/messages";
import { DEMO_SKILLS } from "./demoSkills";
import { demoCommandState, demoGoal } from "./demoCommands";
import type { AgentEvent, AgentEventPayload, ToolResult } from "@/protocol/agentEvents";
import type {
  BootstrapState,
  ConnectionState,
  HostCommand,
  HostEvent,
  OpenRouterModel,
  PersistedThreadEvent,
  ProjectMeta,
  RewindItem,
  RewindPreview,
  ThreadMeta,
  ThreadProvider,
  ThreadSearchMatch,
  UsageSnapshot,
} from "@/protocol/messages";

type Dispatch = (event: HostEvent) => void;

/** Stands in for a stored tool picture in the demo. */
const DEMO_PICTURE = btoa('<svg xmlns="http://www.w3.org/2000/svg" width="640" height="360" viewBox="0 0 640 360"><rect width="640" height="360" fill="#23262d"/><rect y="250" width="640" height="110" fill="#3b4a3a"/><rect x="290" y="150" width="60" height="100" fill="#8a6a45"/><circle cx="320" cy="130" r="60" fill="#4f8a4f"/><text x="20" y="34" fill="#cfcdd6" font-family="sans-serif" font-size="16">Demo picture</text></svg>');

/** The pictures the ?image=1 preview "generates", in turn: each on a see-through background. */
const DEMO_ICON_ID = "1".repeat(24);
const demoShape = (id: string, name: string, body: string) => ({ id, name, data: btoa(`<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512">${body}</svg>`) });
const DEMO_ICONS = [
  demoShape("2".repeat(24), "gem-icon", '<path d="M256 56l168 132-168 268L88 188z" fill="#12305e"/><path d="M256 84l138 108-138 222-138-222z" fill="#38b6ff"/><path d="M256 84l60 108H196z" fill="#bdeaff"/><path d="M118 192h276l-138 222z" fill="#1f8fe6"/><path d="M196 192h120l-60 222z" fill="#56c8ff"/>'),
  demoShape("3".repeat(24), "bolt-icon", '<path d="M300 40L112 290h112l-28 182 204-268H284z" fill="#5a2c00" stroke="#5a2c00" stroke-width="34" stroke-linejoin="round"/><path d="M300 40L112 290h112l-28 182 204-268H284z" fill="#ffc21a"/><path d="M290 70L150 268h70z" fill="#ffe680"/>'),
  demoShape("4".repeat(24), "heart-icon", '<path d="M256 452C96 340 44 258 44 176 44 108 98 60 160 60c40 0 74 20 96 52 22-32 56-52 96-52 62 0 116 48 116 116 0 82-52 164-212 276z" fill="#5c0a1c"/><path d="M256 418C122 322 76 250 76 180c0-52 40-90 86-90 40 0 74 26 94 66 20-40 54-66 94-66 46 0 86 38 86 90 0 70-46 142-180 238z" fill="#ff4d6d"/><path d="M130 150c10-22 30-34 52-34" fill="none" stroke="#ffc2cf" stroke-width="20" stroke-linecap="round"/>'),
];
const DEMO_ICON = btoa('<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 512 512"><ellipse cx="256" cy="286" rx="206" ry="198" fill="#3a1d08"/><ellipse cx="256" cy="278" rx="194" ry="186" fill="#f2a516"/><ellipse cx="256" cy="246" rx="206" ry="198" fill="#3a1d08"/><ellipse cx="256" cy="246" rx="192" ry="184" fill="#ffd21f"/><ellipse cx="256" cy="246" rx="146" ry="140" fill="#fdb913" stroke="#b86a08" stroke-width="10"/><path d="M256 142l34 70 76 10-56 53 14 76-68-37-68 37 14-76-56-53 76-10z" fill="#ffe14a" stroke="#7a3a06" stroke-width="14" stroke-linejoin="round"/><path d="M150 176c22-34 60-52 96-52" fill="none" stroke="#fff6c8" stroke-width="18" stroke-linecap="round"/></svg>');

const DEMO_ICON_RULES = "One centred subject filling most of the frame, nothing else in the picture, no text, no frame or border, transparent background.";

const SESSION_ID = "wright-demo-session";
const PROJECT_ID = "wright-demo-project";
/** The second place of `?places=2`, to drag chats to. */
const SECOND_PLACE_ID = "place:7711002233";
const DEMO_THREAD_ID = "wright-demo-lobby";
const SECOND_THREAD_ID = "wright-demo-exploration";
const PLAYTEST_SESSION_ID = "wright-demo-playtest";

const MODELS: OpenRouterModel[] = [
  {
    id: "openai/gpt-6.3-astra", name: "GPT-6.3 Astra", provider: "OpenAI", createdAt: Date.now() - 4 * 86_400_000,
    contextLength: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000,
    metadata: { source: "https://developers.openai.com/api/docs/models/gpt-6.3-astra.md", fetchedAt: Date.now(), status: "verified", scope: "model" },
    inputModalities: ["text", "image", "audio", "video"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "high", reasoningMandatory: true,
    pricing: { promptPer1M: 2.5, completionPer1M: 12, cachedPromptPer1M: 0.125 }, deprecated: false,
  },
  {
    id: "openai/gpt-6.1-sol", name: "GPT-6.1 Sol", provider: "OpenAI", createdAt: 1_790_640_000_000,
    contextLength: 1_050_000, maxInputTokens: 922_000, maxOutputTokens: 128_000,
    metadata: { source: "https://developers.openai.com/api/docs/models/gpt-6.1-sol.md", fetchedAt: Date.now(), status: "verified", scope: "model" },
    inputModalities: ["text", "image"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high", "xhigh", "max"], defaultReasoningEffort: "medium", reasoningMandatory: true,
    pricing: { promptPer1M: 2, completionPer1M: 10, cachedPromptPer1M: 0.1 }, deprecated: false,
  },
  {
    id: "anthropic/claude-opus-5.5", name: "Claude Opus 5.5", provider: "Anthropic", createdAt: 1_794_000_000_000,
    contextLength: 1_000_000,
    inputModalities: ["text", "image"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["none", "low", "medium", "high", "max"], defaultReasoningEffort: "high", reasoningMandatory: false,
    pricing: { promptPer1M: 15, completionPer1M: 75, cachedPromptPer1M: 1.5 }, deprecated: false,
  },
  {
    id: "anthropic/claude-sonnet-5.5", name: "Claude Sonnet 5.5", provider: "Anthropic", createdAt: 1_793_500_000_000,
    contextLength: 1_000_000,
    inputModalities: ["text", "image"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["none", "low", "medium", "high", "max"], defaultReasoningEffort: "medium", reasoningMandatory: false,
    pricing: { promptPer1M: 3, completionPer1M: 15, cachedPromptPer1M: 0.3 }, deprecated: false,
  },
  {
    id: "anthropic/claude-fable-5.2", name: "Claude Fable 5.2", provider: "Anthropic", createdAt: 1_795_000_000_000,
    contextLength: 1_000_000,
    inputModalities: ["text", "image"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high", "max"], defaultReasoningEffort: "high", reasoningMandatory: true,
    pricing: { promptPer1M: 12, completionPer1M: 60, cachedPromptPer1M: 1.2 }, deprecated: false,
  },
  {
    id: "google/gemini-4-neon", name: "Gemini 4 Neon", provider: "Google", createdAt: 1_795_500_000_000,
    contextLength: 1_000_000,
    inputModalities: ["text", "image", "audio", "video"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["low", "medium", "high"], defaultReasoningEffort: "high", reasoningMandatory: true,
    pricing: { promptPer1M: 1.25, completionPer1M: 10, cachedPromptPer1M: 0.31 }, deprecated: false,
  },
  {
    id: "deepseek/deepseek-v4.1-flash", name: "DeepSeek V4.1 Flash", provider: "DeepSeek", createdAt: Date.now() - 5 * 86_400_000,
    contextLength: 262_144,
    inputModalities: ["text", "image"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["none", "low", "high", "max"], defaultReasoningEffort: "high", reasoningMandatory: false,
    pricing: { promptPer1M: 0.27, completionPer1M: 0.4, cachedPromptPer1M: 0.07 }, deprecated: false,
  },
  {
    id: "moonshotai/kimi-k3.1-pro", name: "Kimi K3.1 Pro", provider: "Moonshot AI", createdAt: 1_792_000_000_000,
    contextLength: 1_000_000,
    inputModalities: ["text", "image", "video"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["low", "high", "max"], defaultReasoningEffort: "max", reasoningMandatory: true,
    pricing: { promptPer1M: 0.6, completionPer1M: 2.5, cachedPromptPer1M: 0.15 }, deprecated: false,
  },
  {
    id: "z-ai/glm-5.4", name: "GLM 5.4", provider: "Z.ai", createdAt: 1_794_500_000_000,
    contextLength: 1_000_000,
    inputModalities: ["text", "image"], outputModalities: ["text"], supportsReasoning: true,
    reasoningEfforts: ["low", "high", "max"], defaultReasoningEffort: "max", reasoningMandatory: true,
    pricing: { promptPer1M: 0.5, completionPer1M: 2, cachedPromptPer1M: 0.1 }, deprecated: false,
  },
];

/** The provider profile the demo backend is "running", as the desktop app would hand it over. */
export interface DemoProvider {
  id: string;
  kind: string;
  name: string;
  model: string;
}

/** Whose models a direct provider serves, as they are named in the demo catalog. */
const DEMO_AUTHORS: Record<string, string> = {
  openai: "openai", chatgpt: "openai", anthropic: "anthropic", "claude-code": "anthropic", gemini: "google", antigravity: "google", deepseek: "deepseek", kimi: "moonshotai", zai: "z-ai",
};
const NO_PRICE = { promptPer1M: null, completionPer1M: null, cachedPromptPer1M: null };

/** OpenRouter lists everything; a direct provider lists its own models under bare ids. */
function demoCatalog(provider: DemoProvider): OpenRouterModel[] {
  if (provider.kind === "openrouter") return MODELS;
  const author = DEMO_AUTHORS[provider.kind];
  const own = author
    ? MODELS.filter((model) => model.id.startsWith(`${author}/`) && !model.id.endsWith(":free"))
        .map((model) => ({ ...model, id: model.id.slice(author.length + 1) }))
    : [];
  if (provider.kind === "chatgpt") {
    return own.map((model, index): OpenRouterModel => ({ ...model, provider: "Codex", pricing: NO_PRICE, listPricing: model.pricing,
      serviceTiers: index === 0 ? ["default", "priority", "ultrafast"] : ["default", "priority"],
      ...(index === 0 ? { reasoningEfforts: ["low", "medium", "high", "xhigh", "max", "ultra"], defaultReasoningEffort: "low" } : {}) }));
  }
  if (provider.kind === "openai") return own.map((model, index): OpenRouterModel => ({ ...model, defaultServiceTier: "auto",
    serviceTiers: index === 0 ? ["auto", "default", "flex", "priority", "ultrafast"] : ["auto", "default", "flex", "priority"] }));
  if (provider.kind === "claude-code") return own.map((model): OpenRouterModel => model.id.includes("opus")
    ? { ...model, id: "claude-opus-5-5", name: "Claude Opus 5.5", serviceTiers: ["default", "priority"], pricing: NO_PRICE }
    : model);
  if (own.length) return own;
  // A local or custom endpoint offers the one model it was set up with.
  return [{ id: provider.model, name: provider.model, provider: provider.name, createdAt: null, contextLength: null,
    inputModalities: ["text"], outputModalities: ["text"], supportsReasoning: false, reasoningEfforts: [],
    defaultReasoningEffort: null, reasoningMandatory: false, pricing: NO_PRICE, deprecated: false }];
}

const USAGE = {
  promptTokens: 684,
  completionTokens: 212,
  cachedTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 96,
  totalTokens: 992,
  costUsd: 0.0041,
};

// Kept in the fixture as the structured tool result, just like a real host
// event. The public tool parameters below stay redacted, proving the UI uses
// confirmed result data—not redacted arguments—to render source diffs.
const DEMO_SCRIPT_BEFORE = [
  'local Players = game:GetService("Players")',
  "",
  "local function welcomePlayer(player)",
  '    print("Welcome to the lobby, " .. player.Name .. "!")',
  "end",
  "",
  "Players.PlayerAdded:Connect(welcomePlayer)",
  "",
].join("\n");

const DEMO_SCRIPT_AFTER = [
  'local Players = game:GetService("Players")',
  'local StarterGui = game:GetService("StarterGui")',
  "",
  "local function welcomePlayer(player)",
  '    print("Welcome, " .. player.Name .. "! Explore the lobby.")',
  '    StarterGui:SetCore("SendNotification", {',
  '        Title = "Welcome",',
  '        Text = "Find the glowing spawn pad to begin.",',
  "    })",
  "end",
  "",
  "Players.PlayerAdded:Connect(welcomePlayer)",
  "",
].join("\n");

export interface DemoHost {
  start(dispatch: Dispatch): void;
  send(command: HostCommand): void;
}

function toolResult(display: string, data?: unknown): ToolResult {
  return data === undefined ? { ok: true, display } : { ok: true, display, data };
}

function withContext(
  runId: string,
  startedAt: number,
  payloads: AgentEventPayload[],
): AgentEvent[] {
  return payloads.map((payload, index) => ({
    ...payload,
    sessionId: SESSION_ID,
    runId,
    sequence: index + 1,
    timestamp: startedAt + index * 180,
  }));
}

function toolEvents({
  index,
  toolCallId,
  name,
  params,
  result,
  durationMs = 180,
}: {
  index: number;
  toolCallId: string;
  name: string;
  params: Record<string, unknown>;
  result: ToolResult;
  durationMs?: number;
}): AgentEventPayload[] {
  const queueId = `demo-queue-${toolCallId}`;
  return [
    {
      type: "tool_call_announced",
      turn: 1,
      attempt: 1,
      attemptId: "demo-attempt-1",
      queueId,
      index,
    },
    {
      type: "tool_call_ready",
      turn: 1,
      attempt: 1,
      attemptId: "demo-attempt-1",
      queueId,
      index,
      toolCallId,
      name,
    },
    {
      type: "tool_start",
      turn: 1,
      toolCallId,
      ordinal: index,
      name,
      params,
    },
    {
      type: "tool_end",
      turn: 1,
      toolCallId,
      ordinal: index,
      name,
      params,
      ok: result.ok,
      durationMs,
      preview: result.ok ? result.display : result.error,
      result,
    },
  ];
}

/** An opt-in, unfinished task for reviewing the pause point in real chat. */
function createPauseDemoEvents(startedAt: number): PersistedThreadEvent[] {
  const runId = "wright-demo-pause-run";
  const source = [
    "-- SecureNetworking.Constants",
    "-- Shared names only; no authorization or server logic lives here.",
    "",
    "return {",
    '    PackageName = "SecureNetworking",',
    '    RemotesName = "Remotes",',
    "    Version = 2,",
    "}",
  ].join("\n");
  const payloads: AgentEventPayload[] = [
    { type: "run_start", model: MODELS[0]!.id },
    { type: "turn_start", turn: 1, maxTurns: 8 },
    { type: "model_attempt_start", turn: 1, attempt: 1, attemptId: "demo-attempt-1" },
    { type: "model_stream_start", turn: 1 },
    {
      type: "assistant_delta", turn: 1, attempt: 1, attemptId: "demo-attempt-1",
      text: "The modular scripts are now written and individually clean. I caught one rebuild-specific omission during dependency review: the second scaffold recreated `Constants` as an empty stub, so I’m restoring that shared source before scanning the package as a whole.",
    },
    { type: "model_stream_end", turn: 1, attempt: 1, attemptId: "demo-attempt-1", durationMs: 496, usage: USAGE, finishReason: "tool_calls" },
    ...toolEvents({
      index: 0, toolCallId: "demo-restore-constants", name: "write_script",
      params: { path: "ReplicatedStorage.SecureNetworking.Constants", source: "[redacted fixture source]" },
      result: toolResult("Restored Constants.", {
        path: "ReplicatedStorage.SecureNetworking.Constants", className: "ModuleScript", previousSource: "", afterSource: source,
      }),
    }),
    ...toolEvents({
      index: 1, toolCallId: "demo-pause-scan", name: "scan_scripts",
      params: { path: "ReplicatedStorage.SecureNetworking" },
      result: toolResult("Scan finished.", { totalIssues: 0, issues: [] }),
    }),
    { type: "run_end", completed: false, reason: "iteration_limit" },
  ];
  return [
    { kind: "user", runId, text: "Restore the shared module and check the networking package.", timestamp: startedAt },
    ...withContext(runId, startedAt + 140, payloads).map((event) => ({ kind: "agent" as const, event })),
  ];
}

function createDevForumDemoEvents(startedAt: number): PersistedThreadEvent[] {
  const runId = "wright-demo-devforum-run";
  const mode = new URLSearchParams(window.location.search).get("forum");
  const search = demoDevForumEvidence("search", mode === "empty");
  if (mode === "long") search.items = search.items.map(item => item.kind === "search" ? {...item, excerpt: `${item.excerpt} This longer fixture checks that the complete excerpt can be read inline and collapsed again while keeping the source link available.`} : item);
  if (mode === "many") search.items = Array.from({length: 8}, (_, i) => ({...search.items[i % 2]!, topicId: 2006620 + i, url: `https://devforum.roblox.com/t/${2006620 + i}/5`, postNumber: 5, title: `${search.items[i % 2]!.title} (${i + 1})`}));
  const topicMode = mode === "topic" || mode === "thread";
  const postMode = mode === "post";
  const evidence = topicMode ? demoDevForumEvidence("topic") : postMode ? demoDevForumEvidence("post") : search;
  const toolPayloads: AgentEventPayload[] = [];
  if (topicMode) {
    toolPayloads.push(...toolEvents({index: 0, toolCallId: "demo-forum-topic", name: "read_devforum_topic", params: {topicId: 2006620}, result: toolResult("Thread: Raycast filtering with RaycastParams", evidence)}));
  } else if (postMode) {
    toolPayloads.push(...toolEvents({index: 0, toolCallId: "demo-forum-post", name: "read_devforum_post", params: {topicId: 2006620, postNumber: 21}, result: toolResult("DevForum post #21", evidence)}));
  } else {
    toolPayloads.push(...toolEvents({index: 0, toolCallId: "demo-forum-search", name: "search_devforum", params: {query: "raycast filtering"}, result: toolResult("DevForum sources", search)}));
    if (mode === "search" && search.items.length > 0) {
      toolPayloads.push(...toolEvents({index: 1, toolCallId: "demo-forum-topic", name: "read_devforum_topic", params: {topicId: 2006620}, result: toolResult("Thread: Raycast filtering with RaycastParams", demoDevForumEvidence("topic"))}));
    }
  }
  const prompt = topicMode ? "Open DevForum thread 2006620 and inspect its replies."
    : postMode ? "Read post 21 in DevForum thread 2006620."
      : mode === "search" ? "Find raycast discussions and open the first thread to inspect its solution."
        : "Find DevForum discussions about raycast filtering.";
  const payloads: AgentEventPayload[] = [
    {type: "run_start", model: MODELS[0]!.id, reasoningEffort: "medium"},
    {type: "turn_start", turn: 1, maxTurns: 8},
    ...toolPayloads,
    {type: "final", turn: 1, text: "Local preview. Search results and thread posts are sample UI fixtures."},
    {type: "run_end", completed: true, reason: "completed"},
  ];
  return [{kind: "user", runId, text: prompt, timestamp: startedAt},
    ...withContext(runId, startedAt + 140, payloads).map(event => ({kind: "agent" as const, event}))];
}

function createDemoEvents(startedAt: number): PersistedThreadEvent[] {
  const runId = "wright-demo-fixture-run";
  const payloads: AgentEventPayload[] = [
    { type: "run_start", model: MODELS[0]!.id, reasoningEffort: "medium" },
    { type: "turn_start", turn: 1, maxTurns: 8 },
    {
      type: "model_attempt_start",
      turn: 1,
      attempt: 1,
      attemptId: "demo-attempt-1",
    },
    { type: "model_stream_start", turn: 1 },
    {
      type: "reasoning_delta",
      turn: 1,
      attempt: 1,
      attemptId: "demo-attempt-1",
      text: "I should inspect the existing lobby before changing it, then group the spawn, HUD, and welcome behavior into one verifiable pass.\n\n**Workspace:**1. LobbySpawn (SpawnLocation)2. WelcomeBoard (Part)\n\n**StarterGui:**1.LobbyHud (ScreenGui)2. Header (Frame)\n\nThe motion model can be written as:\n$$\n\\frac{\\partial u}{\\partial t} + (u \\cdot \\nabla)u = -\\frac{1}{\\rho}\\nabla p + \\nu \\nabla^2 u + f\\,,\\qquad \\nabla \\cdot u = 0\n$$\n\nFor a quick sanity check, inline math such as \\(E = mc^2\\) should stay in the same sentence.",
    },
    {
      type: "assistant_delta",
      turn: 1,
      attempt: 1,
      attemptId: "demo-attempt-1",
      text: "I inspected the existing lobby first, then added a clear spawn point, a small HUD, and a welcome notification so new players have an obvious place to begin.",
    },
    {
      type: "model_stream_end",
      turn: 1,
      attempt: 1,
      attemptId: "demo-attempt-1",
      durationMs: 840,
      usage: USAGE,
      finishReason: "tool_calls",
    },
    ...toolEvents({
      index: 0,
      toolCallId: "demo-inspect-workspace",
      name: "get_children",
      params: { path: "Workspace" },
      result: toolResult(
        "Workspace direct children (4):\n- Baseplate (Part) — Workspace.Baseplate\n- Terrain (Terrain) — Workspace.Terrain\n- Camera (Camera) — Workspace.Camera\n- WelcomeBoard (Part) — Workspace.WelcomeBoard",
        [
          { name: "Baseplate", class: "Part", path: "Workspace.Baseplate" },
          { name: "Terrain", class: "Terrain", path: "Workspace.Terrain" },
          { name: "Camera", class: "Camera", path: "Workspace.Camera" },
          { name: "WelcomeBoard", class: "Part", path: "Workspace.WelcomeBoard" },
        ],
      ),
    }),
    ...toolEvents({
      index: 12,
      toolCallId: "demo-read-script",
      name: "read_script",
      params: { path: "StarterPlayer.StarterPlayerScripts.LobbyWelcome", startLine: 1, endLine: 80 },
      result: toolResult("Read lobby script lines 1-13.", {
        path: "StarterPlayer.StarterPlayerScripts.LobbyWelcome",
        className: "LocalScript",
        source: DEMO_SCRIPT_AFTER,
        startLine: 1,
        endLine: 13,
        totalLines: 13,
      }),
    }),
    ...toolEvents({
      index: 1,
      toolCallId: "demo-create-spawn",
      name: "create_instance",
      params: {
        parentPath: "Workspace",
        name: "LobbySpawn",
        className: "SpawnLocation",
        properties: {
          Name: "LobbySpawn",
          Neutral: true,
          Position: { __type: "Vector3", x: 0, y: 4, z: 0 },
        },
        attributes: { Purpose: "Lobby arrival point" },
      },
      result: toolResult("Created Workspace.LobbySpawn.", {
        path: "Workspace.LobbySpawn",
      }),
      durationMs: 264,
    }),
    ...toolEvents({
      index: 2,
      toolCallId: "demo-configure-spawn",
      name: "set_property",
      params: { path: "Workspace.LobbySpawn", property: "Enabled", value: true },
      result: toolResult("Enabled Workspace.LobbySpawn.", {
        path: "Workspace.LobbySpawn",
      }),
      durationMs: 108,
    }),
    ...toolEvents({
      index: 3,
      toolCallId: "demo-create-ui",
      name: "create_ui_tree",
      params: {
        parentPath: "StarterGui",
        tree: {
          class: "ScreenGui",
          props: { Name: "LobbyHud" },
          children: {
            Header: {
              class: "Frame",
              props: { Name: "Header" },
              children: {
                Title: { class: "TextLabel", props: { Name: "Title" } },
              },
            },
          },
        },
      },
      result: toolResult("Created the lobby HUD.", {
        instanceCount: 3,
        path: "StarterGui.LobbyHud",
      }),
      durationMs: 382,
    }),
    ...toolEvents({
      index: 11,
      toolCallId: "demo-luau-count",
      name: "run_luau",
      params: {
        label: "Count parts in the lobby",
        code: "local count = 0\nfor _, part in workspace.Lobby:GetDescendants() do\n\tif part:IsA(\"BasePart\") then\n\t\tcount += 1\n\tend\nend\nprint(\"Lobby parts:\", count)\nreturn count",
      },
      result: toolResult("Ran Count parts in the lobby.", { output: ["Lobby parts: 42"], returned: ["42"], truncated: false }),
      durationMs: 94,
    }),
    ...toolEvents({
      index: 12,
      toolCallId: "demo-luau-tag",
      name: "run_luau",
      params: {
        label: "Tag spawn pads",
        code: "local CollectionService = game:GetService(\"CollectionService\")\nfor _, pad in workspace.Lobby.Pads:GetChildren() do\n\tCollectionService:AddTag(pad, \"SpawnPad\")\nend\nreturn #workspace.Lobby.Pads:GetChildren()",
      },
      result: toolResult("Ran Tag spawn pads.", { output: [], returned: ["6"], truncated: false }),
      durationMs: 61,
    }),
    ...toolEvents({
      index: 13,
      toolCallId: "demo-batch-changes",
      name: "batch_ops",
      params: {
        ops: [
          { id: "spawn-color", tool: "set_property", params: { path: "Workspace.LobbySpawn", property: "Color", value: "Bright blue" } },
          { id: "title-text", tool: "set_property", params: { path: "StarterGui.LobbyHud.Header.Title", property: "Text", value: "Welcome!" } },
          { id: "move-board", tool: "reparent_instance", params: { path: "Workspace.WelcomeBoard", newParentPath: "Workspace.Lobby" } },
        ],
      },
      result: toolResult("Completed three grouped changes.", {
        successCount: 3,
        totalCount: 3,
        operations: [
          { id: "spawn-color", tool: "set_property", ok: true, path: "Workspace.LobbySpawn" },
          { id: "title-text", tool: "set_property", ok: true, path: "StarterGui.LobbyHud.Header.Title" },
          { id: "move-board", tool: "reparent_instance", ok: true, path: "Workspace.Lobby.WelcomeBoard" },
        ],
      }),
      durationMs: 246,
    }),
    ...toolEvents({
      index: 4,
      toolCallId: "demo-create-lobby-script",
      name: "create_script",
      params: {
        parentPath: "StarterPlayer.StarterPlayerScripts",
        name: "LobbyWelcome",
        scriptType: "LocalScript",
        source: "[redacted fixture source]",
      },
      result: toolResult("Created the lobby welcome script.", {
        path: "StarterPlayer.StarterPlayerScripts.LobbyWelcome",
        afterSource: DEMO_SCRIPT_BEFORE,
      }),
      durationMs: 312,
    }),
    ...toolEvents({
      index: 5,
      toolCallId: "demo-patch-lobby-script",
      name: "patch_script",
      params: {
        path: "StarterPlayer.StarterPlayerScripts.LobbyWelcome",
        patches: "[redacted fixture patches]",
      },
      result: toolResult("Added the welcome notification.", {
        path: "StarterPlayer.StarterPlayerScripts.LobbyWelcome",
        className: "LocalScript",
        previousSource: DEMO_SCRIPT_BEFORE,
        afterSource: DEMO_SCRIPT_AFTER,
      }),
      durationMs: 174,
    }),
    ...toolEvents({
      index: 6,
      toolCallId: "demo-todos-active",
      name: "update_todos",
      params: {
        todos: [
          { content: "Review the lobby", activeForm: "Reviewing the lobby", status: "completed" },
          { content: "Create spawn and HUD", activeForm: "Creating spawn and HUD", status: "in_progress" },
          { content: "Run a playtest", activeForm: "Running a playtest", status: "pending" },
        ],
      },
      result: toolResult("Updated task list.", {
        todos: [
          { content: "Review the lobby", activeForm: "Reviewing the lobby", status: "completed" },
          { content: "Create spawn and HUD", activeForm: "Creating spawn and HUD", status: "in_progress" },
          { content: "Run a playtest", activeForm: "Running a playtest", status: "pending" },
        ],
      }),
    }),
    ...toolEvents({
      index: 7,
      toolCallId: "demo-start-playtest",
      name: "start_playtest",
      params: { sessionId: PLAYTEST_SESSION_ID, mode: "run" },
      result: toolResult("Playtest started."),
      durationMs: 920,
    }),
    ...toolEvents({
      index: 8,
      toolCallId: "demo-playtest-output",
      name: "get_playtest_output",
      params: { sessionId: PLAYTEST_SESSION_ID },
      result: toolResult("Collected 2 playtest entries."),
      durationMs: 76,
    }),
    ...toolEvents({
      index: 9,
      toolCallId: "demo-stop-playtest",
      name: "stop_playtest",
      params: { sessionId: PLAYTEST_SESSION_ID },
      result: toolResult("Playtest stopped.", { errorCount: 0, warningCount: 0 }),
      durationMs: 212,
    }),
    ...toolEvents({
      index: 10,
      toolCallId: "demo-scan-scripts",
      name: "scan_scripts",
      params: { path: "Workspace" },
      result: toolResult("Scan finished.", {
        totalIssues: 1,
        issues: [{ path: "Workspace.LobbySpawn", line: 1, message: "Demo warning" }],
      }),
    }),
    ...toolEvents({
      index: 11,
      toolCallId: "demo-todos-complete",
      name: "update_todos",
      params: {
        todos: [
          { content: "Review the lobby", activeForm: "Reviewing the lobby", status: "completed" },
          { content: "Create spawn and HUD", activeForm: "Creating spawn and HUD", status: "completed" },
          { content: "Run a playtest", activeForm: "Running a playtest", status: "completed" },
        ],
      },
      result: toolResult("Completed task list.", {
        todos: [
          { content: "Review the lobby", activeForm: "Reviewing the lobby", status: "completed" },
          { content: "Create spawn and HUD", activeForm: "Creating spawn and HUD", status: "completed" },
          { content: "Run a playtest", activeForm: "Running a playtest", status: "completed" },
        ],
      }),
    }),
    { type: "turn_start", turn: 2, maxTurns: 8 },
    {
      type: "model_attempt_start",
      turn: 2,
      attempt: 1,
      attemptId: "demo-attempt-2",
    },
    { type: "model_stream_start", turn: 2 },
    {
      type: "assistant_delta",
      turn: 2,
      attempt: 1,
      attemptId: "demo-attempt-2",
      text: "The [@LobbySpawn](studio:Workspace.LobbySpawn), [@LobbyHud](studio:StarterGui.LobbyHud), and [@LobbyWelcome](studio:StarterPlayer.StarterPlayerScripts.LobbyWelcome) are in place. The playtest completed without errors; there is one non-blocking demo scan warning to review.",
    },
    {
      type: "model_stream_end",
      turn: 2,
      attempt: 1,
      attemptId: "demo-attempt-2",
      durationMs: 496,
      usage: USAGE,
      finishReason: "stop",
    },
    {
      type: "final",
      turn: 2,
      text: "The [@LobbySpawn](studio:Workspace.LobbySpawn), [@LobbyHud](studio:StarterGui.LobbyHud), and [@LobbyWelcome](studio:StarterPlayer.StarterPlayerScripts.LobbyWelcome) are in place. The playtest completed without errors; there is one non-blocking demo scan warning to review.",
    },
    { type: "run_end", completed: true, reason: "completed" },
  ];

  return [
    {
      kind: "user",
      runId,
      text: "Create a friendly lobby spawn with a simple HUD, then run a playtest.",
      timestamp: startedAt,
    },
    ...withContext(runId, startedAt + 140, payloads).map((event) => ({
      kind: "agent" as const,
      event,
    })),
  ];
}

/** Two short settled turns after the main fixture, so the rewind preview can remove onward work. */
function createRewindExtraEvents(startedAt: number): PersistedThreadEvent[] {
  const simple = (runId: string, text: string, answer: string, at: number): PersistedThreadEvent[] => [
    { kind: "user", runId, text, timestamp: at },
    ...withContext(runId, at + 100, [
      { type: "run_start", model: MODELS[0]!.id },
      { type: "turn_start", turn: 1, maxTurns: 8 },
      { type: "final", turn: 1, text: answer },
      { type: "run_end", completed: true, reason: "completed" },
    ] as AgentEventPayload[]).map((event) => ({ kind: "agent" as const, event })),
  ];
  return [
    ...simple("wright-demo-rewind-second", "Make the spawn pad bright blue.", "The spawn pad is bright blue now.", startedAt),
    ...simple("wright-demo-rewind-third", "Put a welcome sign beside it.", "The welcome sign is beside the spawn pad.", startedAt + 8_000),
  ];
}

class DemoHostImpl implements DemoHost {
  private dispatchEvent: Dispatch | null = null;
  private project: ProjectMeta;
  private threads: ThreadMeta[];
  private readonly eventsByThread = new Map<string, PersistedThreadEvent[]>();
  /** `?onboarding=1` is a pretend fresh install: no provider, no chats, no place, until they are set up in the preview. */
  private readonly freshInstall = new URLSearchParams(window.location.search).get("onboarding") === "1";
  /** `?provider=none` starts with no provider connected. */
  private providerConfigured = !this.freshInstall && new URLSearchParams(window.location.search).get("provider") !== "none";
  /** "Open Roblox Studio" has connected the pretend Studio. */
  private studioOpened = false;
  /** Claude Code in the preview: `?claude=missing|outdated|tooold|in|error`. */
  private readonly claudeParam = new URLSearchParams(window.location.search).get("claude");
  private readonly claudeInstalled = this.claudeParam !== "missing";
  private claudeSignedIn = this.claudeParam === "in";
  private claudeSigningIn = false;
  private claudeVersion = this.claudeParam === "tooold" ? "1.9.4" : this.claudeParam === "outdated" ? "2.1.259" : "2.1.358";
  private readonly claudeLatest = "2.1.358";

  /** The Antigravity CLI in the preview: `?agy=missing|outdated|tooold|in|error`. */
  private readonly agyParam = new URLSearchParams(window.location.search).get("agy");
  private readonly agyInstalled = this.agyParam !== "missing";
  private agySignedIn = this.agyParam === "in";
  private agySigningIn = false;
  private agyVersion = this.agyParam === "tooold" ? "1.4.2" : this.agyParam === "outdated" ? "1.6.1" : "1.6.4";
  private readonly agyLatest = "1.6.4";

  private agyStatus(): import("@/protocol/messages").CliProviderStatus {
    if (!this.agyInstalled) return { installed: false, loggedIn: false, signingIn: false, problem: "The Antigravity CLI is not installed on this computer." };
    const tooOld = this.agyVersion === "1.4.2";
    const updateAvailable = this.agyVersion !== this.agyLatest;
    if (tooOld) {
      return {
        installed: true, path: "C:/Users/you/AppData/Local/agy/bin/agy.exe", version: this.agyVersion, latestVersion: this.agyLatest,
        updateAvailable: true, tooOld: true, outdated: true, updateCommand: "agy update",
        loggedIn: false, signingIn: false, problem: `Antigravity CLI ${this.agyVersion} is too old for Wright. Update it with "agy update".`,
      };
    }
    const levels = ["low", "medium", "high", "xhigh"] as const;
    return {
      installed: true, path: "C:/Users/you/AppData/Local/agy/bin/agy.exe", version: this.agyVersion, latestVersion: this.agyLatest,
      updateAvailable, tooOld: false, outdated: false, updateCommand: "agy update",
      loggedIn: this.agySignedIn, signingIn: this.agySigningIn,
      ...(this.agySignedIn
        ? { email: "creator@wright.example", plan: "Google AI Pro", models: [
            { value: "gemini-4-neon", displayName: "Gemini 4 Neon", efforts: [...levels], defaultEffort: "high" as const },
            { value: "gemini-4-hydrogen", displayName: "Gemini 4 Hydrogen", efforts: [...levels], defaultEffort: "high" as const },
            { value: "claude-sonnet-5-5", displayName: "Claude Sonnet 5.5", efforts: ["low", "medium", "high"], defaultEffort: "high" as const },
          ] }
        : { problem: "The Antigravity CLI is not signed in." }),
    };
  }

  private claudeStatus(): import("@/protocol/messages").CliProviderStatus {
    if (!this.claudeInstalled) return { installed: false, loggedIn: false, signingIn: false, problem: "Claude Code is not installed on this computer." };
    const tooOld = this.claudeVersion === "1.9.4";
    const updateAvailable = this.claudeVersion !== this.claudeLatest;
    if (tooOld) {
      return {
        installed: true, path: "C:/Users/you/.local/bin/claude.exe", version: this.claudeVersion, latestVersion: this.claudeLatest,
        updateAvailable: true, tooOld: true, outdated: true, installMethod: "native", updateCommand: "claude update",
        loggedIn: false, signingIn: false, problem: `Claude Code ${this.claudeVersion} is too old. Update it with "claude update".`,
      };
    }
    return {
      installed: true, path: "C:/Users/you/.local/bin/claude.exe", version: this.claudeVersion, latestVersion: this.claudeLatest,
      updateAvailable, tooOld: false, outdated: false, installMethod: "native", updateCommand: "claude update",
      loggedIn: this.claudeSignedIn, signingIn: this.claudeSigningIn,
      ...(this.claudeSignedIn ? { authMethod: "claude.ai", email: "demo@wright.example", plan: "max" } : { authMethod: "none", problem: "Claude Code is not signed in." }),
    };
  }

  /** Integration settings changed in this preview session; nothing is saved. */
  private readonly integrations: Record<string, Record<string, unknown>> = {};

  private integrationState(): import("@/protocol/messages").IntegrationState {
    const cloud = new URLSearchParams(window.location.search).get("cloud");
    return { settings: { ...this.integrations }, secrets: [],
      roblox: cloud && cloud !== "out" ? { configured: true, name: "DemoCreator", link: "demo".repeat(10), needsReauth: cloud === "reauth" } : { configured: true } };
  }
  private provider: DemoProvider = new URLSearchParams(window.location.search).get("provider") === "chatgpt"
    ? { id: "chatgpt", kind: "chatgpt", name: "Codex", model: "gpt-6.3-astra" }
    : { id: "openrouter", kind: "openrouter", name: "OpenRouter", model: "openai/gpt-6.3-astra" };
  /** What a chat records of the provider in use, as the real host does when a chat is made or run. */
  private threadProvider(): ThreadProvider {
    return { kind: this.provider.kind, name: this.provider.name };
  }
  private models: OpenRouterModel[] = demoCatalog(this.provider);
  /** Providers whose catalog has been fetched once; a real backend keeps those on disk. */
  private readonly catalogsSeen = new Set([this.provider.id]);
  /** Until then the catalog is still "on its way", and a request for it waits. */
  private catalogReadyAt = 0;
  private model = this.models[0]!.id;
  private reasoningEffort: import("@/protocol/messages").ReasoningEffort = this.models[0]!.defaultReasoningEffort ?? "medium";
  private otherProjects: ProjectMeta[] = [];
  private nextThread = 3;
  private nextRun = 1;
  private readonly demoSequence = new Map<string, number>();
  private readonly demoUploads = new Map<string, { mediaType: string; data: string }>();
  private pendingDemoApproval: { threadId: string; runId: string; approvalId: string; toolCallId: string; params: Record<string, unknown>; image?: "ok" | "fail"; connect?: boolean } | null = null;
  private readonly rewindAttempts = new Map<string, number>();
  /** `?plan=1` starts the demo place with a sample plan; `?plan=empty` (or nothing) with none. */
  private readonly plan = new DemoPlan((event) => this.emit(event), () => [this.project, ...this.otherProjects], this.demoUploads,
    new URLSearchParams(window.location.search).get("plan") === "1" ? "uni:9876543210" : null,
    (threadId, projectId, mediaId) => {
      if (!this.threads.some((t) => t.id === threadId && t.projectId === projectId)) return;
      return this.eventsByThread.get(threadId)?.flatMap((e) => e.kind === "user" ? e.attachments ?? [] : [])
        .find((item) => item.id === mediaId && item.kind === "image");
    });
  private readonly runFixture = new DemoRunFixture((event) => this.emit(event),
    (threadId, record) => this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []), record]), PROJECT_ID, () => this.model, (threadId) => this.threads.find((thread) => thread.id !== threadId && !thread.archived)?.id);

  private readonly askDemo = new DemoAsk((event) => this.emit(event),
    (threadId, record) => this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []), record]), PROJECT_ID, () => this.model);

  constructor() {
    const now = Date.now();
    this.project = {
      id: PROJECT_ID,
      placeName: "Wright Demo Place",
      placeId: 1_234_567_890,
      universeId: 9_876_543_210,
      identitySource: "place",
      createdAt: now - 86_400_000,
      lastConnectedAt: now - 2_000,
      kept: true,
    };
    this.threads = [
      {
        id: DEMO_THREAD_ID,
        projectId: PROJECT_ID,
        title: "Build a welcoming lobby",
        createdAt: now - 48_000,
        updatedAt: now - 8_000,
        archived: false,
        provider: this.threadProvider(),
        // ?goal=active|paused|blocked|done previews the goal bar above the composer.
        ...(demoGoal(new URLSearchParams(window.location.search).get("goal"), now) ? { goal: demoGoal(new URLSearchParams(window.location.search).get("goal"), now) } : {}),
      },
      {
        id: SECOND_THREAD_ID,
        projectId: PROJECT_ID,
        title: "Explore character controls",
        createdAt: now - 72_000,
        updatedAt: now - 24_000,
        archived: false,
        provider: { kind: "antigravity", name: "Antigravity" },
      },
    ];
    // ?places=many fills the library with the mix a real user accumulates:
    // published experiences, a renamed place, and unsaved "Place1" files.
    if (new URLSearchParams(window.location.search).get("places") === "many") {
      const day = 86_400_000;
      const place = (id: string, placeName: string, ageDays: number, extra: Partial<ProjectMeta> = {}): ProjectMeta => ({
        id, placeName, placeId: 0, universeId: 0, identitySource: "place_attribute",
        createdAt: now - (ageDays + 3) * day, lastConnectedAt: now - ageDays * day, ...extra,
      });
      this.otherProjects = [
        place("place:4924922222", "Place1", 1, { placeId: 4_924_922_222, universeId: 1_686_885_941, identitySource: "place", experienceName: "Neon Obby Rush", iconUrl: "https://tr.rbxcdn.com/180DAY-59e7f600e77655f8507846254b461a8b/150/150/Image/Png/noFilter", kept: true }),
        place("place:7711002233", "Tower Tycoon", 2, { placeId: 7_711_002_233, universeId: 5_500_112_233, identitySource: "place", kept: true }),
        place("unpublished:0e3b23", "Place1", 4, { displayName: "ASMR Kitchen" }),
        place("unpublished:d1ea99", "Place3", 6),
        place("unpublished:97cbd2", "Game", 9),
        place("unpublished:976844", "Place2", 12),
        place("unpublished:542ce0", "Place2", 15),
      ];
      const chats: Array<[string, string, number, string, string]> = [
        ["place:4924922222", "Add checkpoints to stage 4", 0.05,
          "Can you add glowing checkpoint pads for stage 4 and save the player's current stage when they respawn?",
          "Added 4 checkpoint pads to Stage 4 and wired `CheckpointService` to move the player's spawn pad on touch and restore their stage on rejoin."],
        ["place:4924922222", "Fix the kill brick debounce", 1.2,
          "Players keep dying twice when they touch the lava kill bricks — what is causing the double respawn?",
          "The Touched listener fired on multiple limbs before the humanoid health reached zero. Added a per-player debounce table so each touch only triggers once."],
        ["place:4924922222", "Leaderboard with DataStore", 3,
          "What are the steps to store stage progress in DataStore without losing data on server shutdown?",
          "Wired `PlayerAdded`, `PlayerRemoving`, and `game:BindToClose` with retry backoff and session locking so player stage data saves cleanly."],
        ["place:7711002233", "Refactor server scripts into modules", 2,
          "Split the monolithic tycoon script into clean ModuleScripts under ServerScriptService.",
          "Moved dropper, conveyor, and collector logic into three ModuleScripts and kept `TycoonServer` as the single bootstrap entry point."],
        ["place:7711002233", "Build a Roblox inventory system", 2.5,
          "What is the best way to sync hotbar tools and backpack items between server and client?",
          "Created a server-authoritative inventory store with a single RemoteEvent snapshot on join and delta updates whenever tools are equipped."],
        ["place:7711002233", "Update GameServer day duration", 5,
          "Make the day-night cycle last 8 minutes instead of 2 minutes and smooth out the dusk lighting.",
          "Adjusted `DAY_LENGTH_SECONDS` to 480 in `GameServer` and interpolated `Lighting.ClockTime` with soft sunset color grading."],
        ["place:7711002233", "Count Workspace parts by class", 6,
          "Quick check: what parts in Workspace are unanchored right now?",
          "Scanned Workspace descendants: 412 Parts, 64 MeshParts, and 3 unanchored decorative crates near the spawn pad."],
        ["place:7711002233", "Rebalance dropper prices", 8,
          "The tier 3 dropper pays for itself in 10 seconds — can we rebalance the upgrade curve?",
          "Updated tier 2–5 dropper costs and cash-per-second payouts so each upgrade takes about 45–60 seconds of steady income."],
        ["unpublished:0e3b23", "Build a sprint system", 4,
          "Add a LeftShift sprint toggle with stamina drain and a subtle FOV boost while running.",
          "Added `SprintClient` in StarterPlayerScripts with smooth Camera.FieldOfView tweening and a regenerating stamina bar."],
        ["unpublished:0e3b23", "Explore game structure and systems", 4.5,
          "Walk through what scripts exist in this place and flag any unused remotes.",
          "Mapped 9 scripts across ServerScriptService and StarterGui. Found two unused RemoteEvents in ReplicatedStorage."],
        ["unpublished:d1ea99", "Build a word guessing game", 6,
          "Let's build a 5-letter word guessing UI with color-coded tile flips.",
          "Built `WordBoardGui` with keyboard input, row validation, and flip tweens for green, yellow, and grey tiles."],
        ["unpublished:97cbd2", "How can I expand the word list", 9,
          "What is a clean way to organize 2,000 target words without bloating the client script?",
          "Stored the dictionary in a dedicated `WordList` ModuleScript in ReplicatedStorage with newline-separated words indexed once on startup."],
      ];
      chats.forEach(([projectId, title, ageDays, userText, replyText], index) => {
        const id = `wright-demo-extra-${index}`;
        const ts = now - ageDays * day;
        const runId = `demo-extra-run-${index}`;
        const scratch = !this.otherProjects.find((candidate) => candidate.id === projectId)?.kept;
        // A mix of marks: subscriptions, a key, a custom connection, and an older chat whose provider is not known.
        const provider = ([{ kind: "claude-code", name: "Claude Code" }, { kind: "antigravity", name: "Antigravity" }, { kind: "chatgpt", name: "Codex" },
          { kind: "openrouter", name: "OpenRouter" }, { kind: "compatible", name: "Ollama" }, undefined] as const)[index % 6];
        this.threads.push({ id, projectId, title, createdAt: ts - 60_000, updatedAt: ts, archived: false,
          ...(provider ? { provider } : {}), ...(scratch ? { expiresAt: now + ((index % 5) + 1) * day } : {}) });
        this.eventsByThread.set(id, [
          { kind: "user", runId, text: userText, timestamp: ts - 30_000 },
          ...withContext(runId, ts - 28_000, [
            { type: "run_start", model: MODELS[0]!.id },
            { type: "turn_start", turn: 1, maxTurns: 8 },
            { type: "final", turn: 1, text: replyText },
            { type: "run_end", completed: true, reason: "completed" },
          ]).map((event) => ({ kind: "agent" as const, event })),
        ]);
      });
    }
    const pausedPreview = new URLSearchParams(window.location.search).get("pause") === "1";
    const forumPreview = new URLSearchParams(window.location.search).has("forum");
    const mainEvents = forumPreview ? createDevForumDemoEvents(now - 42_000) : pausedPreview ? createPauseDemoEvents(now - 42_000) : createDemoEvents(now - 42_000);
    if (!forumPreview && !pausedPreview && new URLSearchParams(window.location.search).has("rewind")) mainEvents.push(...createRewindExtraEvents(now - 20_000));
    this.eventsByThread.set(DEMO_THREAD_ID, mainEvents);
    this.eventsByThread.set(SECOND_THREAD_ID, []);
    // ?places=2: a second, published place with a chat of its own, to drag chats between places.
    if (new URLSearchParams(window.location.search).get("places") === "2" && !this.otherProjects.some((project) => project.id === SECOND_PLACE_ID)) {
      this.otherProjects.push({ id: SECOND_PLACE_ID, placeName: "Tower Tycoon", placeId: 7_711_002_233, universeId: 5_500_112_233,
        identitySource: "place", kept: true, createdAt: now - 3 * 86_400_000, lastConnectedAt: now - 60_000 });
      this.threads.push({ id: "wright-demo-tycoon", projectId: SECOND_PLACE_ID, title: "Rebalance dropper prices", createdAt: now - 7_200_000, updatedAt: now - 3_600_000, archived: false,
        provider: { kind: "claude-code", name: "Claude Code" } });
      this.eventsByThread.set("wright-demo-tycoon", []);
    }
    if (this.freshInstall) {
      this.threads = [];
      this.otherProjects = [];
    }
  }

  /** The demo's Studio window: its own place, playing with ?studio=playtest, absent with ?studio=disconnected. */
  private connection(): ConnectionState {
    const params = new URLSearchParams(window.location.search);
    if ((params.get("studio") === "disconnected" || (this.freshInstall && params.get("studio") !== "connected")) && !this.studioOpened) return { status: "disconnected", info: null };
    const project = this.project;
    return {
      status: "connected",
      info: {
        projectId: project.id, projectKey: project.id, placeId: project.placeId, universeId: project.universeId, placeName: project.placeName,
        pluginVersion: "demo", pluginInstanceId: `demo-plugin:${project.id}`, dataModelId: `demo-data-model:${project.id}`,
        connectionEpoch: "wright-demo-epoch", protocolVersion: HOST_PROTOCOL_VERSION, projectIdentitySource: "place",
        // ?studio=playtest shows the notice a playtest in Studio puts above the composer.
        mode: params.get("studio") === "playtest" ? "run" : "edit", targetVerified: true,
      },
    };
  }

  start(dispatch: Dispatch): void {
    this.dispatchEvent = dispatch;
    this.emit({ type: "ready", protocolVersion: HOST_PROTOCOL_VERSION, sessionId: SESSION_ID });
  }

  send(command: HostCommand): void {
    if (new URLSearchParams(window.location.search).get("stream") === "1" && this.runFixture.handle(command)) return;
    // ?ask=1 previews Wright asking a question: the run waits on it above the message box.
    if (new URLSearchParams(window.location.search).get("ask") === "1" && this.askDemo.handle(command)) return;
    switch (command.type) {
      case "get_bootstrap": {
        const loading = new URLSearchParams(window.location.search).get("loading");
        if (loading === "1") {
          // ?demo=1&loading=1 holds the startup splash screen for visual checks.
          return;
        }
        const delayMs = loading ? Number(loading) : 0;
        const finish = () => {
          this.emit({ type: "bootstrap", state: this.bootstrap() });
          this.ack(command.id, true);
        };
        if (Number.isFinite(delayMs) && delayMs > 1) window.setTimeout(finish, delayMs);
        else finish();
        return;
      }

      case "get_models": {
        const answer = () => {
          this.emit({ type: "models", models: this.models, fetchedAt: Date.now() });
          this.ack(command.id, true);
        };
        const wait = this.catalogReadyAt - Date.now();
        if (wait > 0) window.setTimeout(answer, wait);
        else answer();
        return;
      }

      case "get_studio_references": {
        const query = command.query.trim().toLowerCase();
        const fixtures = [
          ["Workspace", "Workspace", "game"],
          ["ServerScriptService", "ServerScriptService", "game"],
          ["ReplicatedStorage", "ReplicatedStorage", "game"],
          ["StarterGui", "StarterGui", "game"],
          ["LobbyController", "ModuleScript", "ReplicatedStorage.Controllers"],
          ["SpawnLocation", "SpawnLocation", "Workspace"],
        ] as const;
        const items = fixtures
          .filter(([name, className, parentPath]) =>
            !query || `${name} ${className} ${parentPath}`.toLowerCase().includes(query),
          )
          .slice(0, command.limit ?? 30)
          .map(([name, className, parentPath]) => ({
            id: `demo-data-model:${command.projectId}:${parentPath}.${name}`,
            projectId: command.projectId,
            dataModelId: `demo-data-model:${command.projectId}`,
            path: parentPath === "game" ? name : `${parentPath}.${name}`,
            name,
            className,
            parentPath,
          }));
        this.ack(command.id, true, undefined, { items, indexed: fixtures.length });
        return;
      }

      case "replay_thread":
        this.replay(command.id, command.threadId);
        return;

      case "search_threads":
        this.ack(command.id, true, undefined, this.searchThreadsDemo(command.query, command.limit));
        return;

      case "new_thread":
        this.newThread(command.id, command.projectId, command.speed);
        return;

      case "move_thread": {
        const thread = this.threads.find((candidate) => candidate.id === command.threadId);
        const projects = [this.project, ...this.otherProjects];
        const target = projects.find((project) => project.id === command.projectId);
        if (!thread || !target || thread.projectId === target.id) {
          this.ack(command.id, false, !target ? "Unknown place." : "This chat is already in that place.");
          return;
        }
        const from = projects.find((project) => project.id === thread.projectId);
        const events = this.eventsByThread.get(thread.id) ?? [];
        const change = { kind: "place" as const, reason: "moved" as const, from: thread.projectId, to: target.id, placeName: target.placeName,
          fromName: from?.displayName || from?.placeName || "Untitled place", timestamp: Date.now(),
          afterRunId: [...events].reverse().find((record) => record.kind === "user")?.runId ?? null };
        const moved = { ...thread, projectId: target.id, placeMoved: { from: change.from, fromName: change.fromName } };
        this.threads = this.threads.map((candidate) => candidate.id === moved.id ? moved : candidate);
        this.eventsByThread.set(thread.id, [...events, change]);
        this.emit({ type: "thread", thread: moved });
        this.emit({ type: "place_note", threadId: thread.id, change });
        this.ack(command.id, true, undefined, { thread: moved });
        return;
      }

      case "keep_project":
        this.keepProject(command);
        return;

      case "keep_thread": {
        const thread = this.threads.find((candidate) => candidate.id === command.threadId);
        if (!thread) {
          this.ack(command.id, false, "That chat could not be updated.");
          return;
        }
        const updated = { ...thread };
        delete updated.expiresAt;
        this.threads = this.threads.map((candidate) => candidate.id === updated.id ? updated : candidate);
        this.emit({ type: "thread", thread: updated });
        this.ack(command.id, true, undefined, { demo: true, readOnly: true });
        return;
      }

      case "rename_project":
        this.renameProject(command);
        return;

      case "delete_project": {
        if (!this.otherProjects.some((project) => project.id === command.projectId)) {
          this.ack(command.id, false, "This place is open in Studio. Close it there before removing it.");
          return;
        }
        this.otherProjects = this.otherProjects.filter((project) => project.id !== command.projectId);
        this.threads = this.threads.filter((thread) => thread.projectId !== command.projectId);
        this.emit({ type: "project_removed", projectId: command.projectId });
        this.ack(command.id, true, undefined, { demo: true, readOnly: true });
        return;
      }

      case "run":
        // A run records the provider it starts on, so a chat run after a switch changes its mark.
        this.threads = this.threads.map((thread) => thread.id === command.threadId ? { ...thread, provider: this.threadProvider() } : thread);
        this.runPreviewTurn(command);
        // With the sample plan open, a message that mentions the plan shows Wright writing in it.
        if (!command.cloud && !command.command && command.access !== "plan" && new URLSearchParams(window.location.search).get("plan") === "1" && /\bplan\b/i.test(command.text)) {
          const thread = this.threads.find((candidate) => candidate.id === command.threadId);
          if (thread) this.plan.playWrightEdits(thread.projectId, thread.id, `wright-demo-plan-${Date.now()}`);
        }
        return;

      case "plan":
        void this.plan.handle(command).then(
          (result) => { if (result.ok) this.ack(command.id, true, undefined, result.data); else this.ack(command.id, false, result.error); },
          (error: unknown) => this.ack(command.id, false, error instanceof Error ? error.message : "The preview could not do that."),
        );
        return;

      case "rewind_preview":
        this.rewindPreviewDemo(command);
        return;

      case "rewind":
        this.rewindDemo(command);
        return;

      case "stop":
      case "stop_playtest":
      case "cancel_queued":
      case "send_queued_now":
      case "revert_change":
      case "set_project_rules":
      case "select_instance":
      case "open_skills_folder":
      case "open_commands_folder":
      case "open_uploads_folder":
      case "shutdown":
        this.ack(command.id, true, undefined, { demo: true, readOnly: true });
        return;

      case "check_provider":
        window.setTimeout(() => this.ack(command.id, true), 900);
        return;

      case "cloud_check": {
        const game = [this.project, ...this.otherProjects].find(p => p.id === command.projectId);
        const denied = new URLSearchParams(window.location.search).get("cloud") === "denied";
        if (denied || !game) this.ack(command.id, false, "Sign in again and allow access to this game on Roblox.");
        else {
          if (command.target === "open") {
            (this.integrations.opencloud ??= {})[`game:${game.universeId}`] = this.integrationState().roblox?.link;
            this.emit({ type: "integrations", state: this.integrationState() });
          }
          this.ack(command.id, true, undefined, { game: game.experienceName ?? game.placeName, owner: "Workshop Games (group)", universeId: game.universeId });
        }
        return;
      }
      case "cloud_preview":
        this.ack(command.id, false, "Demo files are not available.");
        return;
      case "get_integrations":
        this.ack(command.id, true, undefined, this.integrationState());
        return;

      case "set_integration":
        this.integrations[command.name] = command.settings;
        this.emit({ type: "integrations", state: this.integrationState() });
        this.ack(command.id, true, undefined, { demo: true });
        return;

      case "cli_provider_status": {
        const fail = (command.provider === "antigravity" && this.agyParam === "error")
          || (command.provider === "claude-code" && this.claudeParam === "error");
        window.setTimeout(() => {
          if (fail) this.ack(command.id, false, `${command.provider === "antigravity" ? "Antigravity CLI" : "Claude Code"} timed out while checking status.`);
          else this.ack(command.id, true, undefined, command.provider === "antigravity" ? this.agyStatus() : this.claudeStatus());
        }, 450);
        return;
      }

      case "cli_provider_login":
        if (command.provider === "antigravity") {
          // The desktop app has the Antigravity CLI open Google's sign-in in the browser; the preview pretends it finished.
          this.agySigningIn = true;
          this.ack(command.id, true, undefined, this.agyStatus());
          window.setTimeout(() => {
            if (!this.agySigningIn) return;
            this.agySigningIn = false;
            this.agySignedIn = true;
            this.emit({ type: "cli_provider", provider: "antigravity", status: this.agyStatus() });
          }, 2_600);
          return;
        }
        // The desktop app opens Claude Code's own sign-in window; the preview pretends it finished.
        this.claudeSigningIn = true;
        this.ack(command.id, true, undefined, this.claudeStatus());
        window.setTimeout(() => {
          if (!this.claudeSigningIn) return;
          this.claudeSigningIn = false;
          this.claudeSignedIn = true;
          this.emit({ type: "cli_provider", provider: "claude-code", status: this.claudeStatus() });
        }, 2_600);
        return;

      case "cli_provider_cancel_login":
        if (command.provider === "antigravity") {
          this.agySigningIn = false;
          const status = this.agyStatus();
          this.emit({ type: "cli_provider", provider: "antigravity", status });
          this.ack(command.id, true, undefined, status);
          return;
        }
        this.claudeSigningIn = false;
        {
          const status = this.claudeStatus();
          this.emit({ type: "cli_provider", provider: "claude-code", status });
          this.ack(command.id, true, undefined, status);
        }
        return;

      case "cli_provider_update":
        window.setTimeout(() => {
          if (command.provider === "antigravity") {
            const prev = this.agyVersion;
            this.agyVersion = this.agyLatest;
            const status = this.agyStatus();
            this.emit({ type: "cli_provider", provider: "antigravity", status });
            this.ack(command.id, true, undefined, { status, message: `Updated Antigravity CLI from v${prev} to v${this.agyLatest}.`, manualCommand: "agy update" });
            return;
          }
          const prev = this.claudeVersion;
          this.claudeVersion = this.claudeLatest;
          const status = this.claudeStatus();
          this.emit({ type: "cli_provider", provider: "claude-code", status });
          this.ack(command.id, true, undefined, { status, message: `Updated Claude Code from v${prev} to v${this.claudeLatest}.`, manualCommand: "claude update" });
        }, 1_400);
        return;

      case "cli_provider_logout":
        if (command.provider === "antigravity") {
          this.agySignedIn = false;
          window.setTimeout(() => this.ack(command.id, true, undefined, this.agyStatus()), 400);
          return;
        }
        this.claudeSignedIn = false;
        window.setTimeout(() => this.ack(command.id, true, undefined, this.claudeStatus()), 400);
        return;

      case "get_usage": {
        const snapshot = { ...this.usage(), ...(command.refresh ? { fetchedAt: Date.now() } : {}) };
        window.setTimeout(() => {
          this.emit({ type: "usage", snapshot });
          this.ack(command.id, true, undefined, snapshot);
        }, command.refresh ? 700 : 150);
        return;
      }

      case "get_commands": {
        const off = this.integrations.skills?.disabled;
        this.ack(command.id, true, undefined, demoCommandState(new Set(Array.isArray(off) ? off as string[] : []), new URLSearchParams(window.location.search).has("skillproblem")));
        return;
      }

      case "compact_thread":
        this.compactDemo(command);
        return;

      case "goal":
        this.goalDemo(command);
        return;

      case "get_upload_files":
        this.ack(command.id, true, undefined, { dir: "%APPDATA%/wright/uploads", files: [{ name: "shop-logo.png", bytes: 48_212 }, { name: "coin.fbx", bytes: 310_400 }] });
        return;

      case "studio_mcp_status": {
        // Studio's MCP server in the preview: `?studiomcp=off` (also `other`, `setup`) shows it not connected; a check takes a moment as the real one does.
        const flag = new URLSearchParams(window.location.search).get("studiomcp");
        const status: import("@/protocol/messages").StudioMcpStatus = flag === "off"
          ? { state: "off", detail: "Studio's MCP server is switched off, or no place is open in Studio.", studios: [] }
          : flag === "setup" ? { state: "not_set_up", detail: "Studio has not set up its MCP server on this computer yet.", studios: [] }
          : flag === "other" ? { state: "other_place", detail: `Studio's MCP server reaches Obby (9000), but not ${this.project.placeName}, the place Wright is working in.`, studios: ["Obby (9000)"] }
          : { state: "connected", detail: `Meshes, materials and animations can be generated in ${this.project.placeName}.`, studios: [this.project.placeName] };
        window.setTimeout(() => this.ack(command.id, true, undefined, status), flag ? 1_800 : 500);
        return;
      }

      case "get_skills": {
        const saved = this.integrations.skills?.disabled;
        const disabled = new Set(Array.isArray(saved) ? saved : []);
        this.ack(command.id, true, undefined, {
          skills: DEMO_SKILLS.map((skill) => ({ ...skill, enabled: !disabled.has(skill.name) })),
          problems: new URLSearchParams(window.location.search).has("skillproblem")
            ? ['Your skill "notes" was skipped: SKILL.md needs a "description" line in its front matter saying when to use it.'] : [],
          userDir: "%APPDATA%/wright/skills",
        });
        return;
      }

      case "get_media": {
        const staged = this.demoUploads.get(command.mediaId);
        this.ack(command.id, true, undefined, staged
          ? staged.mediaType === "text/plain" ? { mediaType: "text/plain", text: staged.data } : staged
          : { mediaType: "image/svg+xml", data: command.mediaId === DEMO_ICON_ID ? DEMO_ICON : DEMO_ICONS.find((icon) => icon.id === command.mediaId)?.data ?? DEMO_PICTURE });
        return;
      }

      case "stage_attachment": {
        // Kept in memory for the session; nothing leaves the browser.
        const id = Array.from(crypto.getRandomValues(new Uint8Array(12)), (byte) => byte.toString(16).padStart(2, "0")).join("");
        this.demoUploads.set(id, { mediaType: command.mediaType, data: command.data });
        const text = command.mediaType === "text/plain";
        this.ack(command.id, true, undefined, {
          id, name: command.name, kind: text ? "text" : "image", mediaType: command.mediaType,
          bytes: text ? new TextEncoder().encode(command.data).length : Math.floor(command.data.length * 3 / 4),
          ...(text ? { lines: command.data.replace(/\n$/, "").split("\n").length } : { width: command.width, height: command.height }),
        });
        return;
      }

      case "resolve_approval":
        this.resolveDemoApproval(command);
        return;

      case "resync_studio":
        this.ack(command.id, true, undefined, { mode: "edit", targetVerified: true });
        return;

      case "get_diagnostics":
        this.ack(command.id, true, undefined, {
          bridge: { connected: true, mode: "edit", targetVerified: true, playtestPossiblyActive: false, projectIdentitySource: "place", placeName: "Wright Demo Place", pluginVersion: "1.0.0", pendingCommands: 0, lastMessageAgoMs: 120, port: 48271 },
          events: [{ at: Date.now() - 60_000, event: "connected", detail: "Wright Demo Place (edit, plugin 1.0.0)" }, { at: Date.now() - 20_000, event: "resync" }],
          logFile: "%APPDATA%/wright/logs/host.log",
          hostPid: 0,
          host: {
            appVersion: "0.1.2",
            hostProtocolVersion: HOST_PROTOCOL_VERSION,
            studioProtocolVersion: 6,
            minimumPluginVersion: "1.0.0",
            nodeVersion: "v22.14.0",
            platform: "win32",
            arch: "x64",
            pid: 5120,
            startedAt: Date.now() - 3_600_000,
            uptimeMs: 3_600_000,
            dataDir: "%APPDATA%/wright",
          },
          ...(typeof command.logTailBytes === "number" ? {
            logTail: [
              "2026-12-23T08:00:00.000Z [host] started pid=5120 node=v22.14.0",
              "2026-12-23T08:00:00.100Z [host] versions wright=0.1.2 host-protocol=29 studio-protocol=7 min-plugin=1.0.0 node=v22.14.0 win32/x64 data=%APPDATA%/wright",
              "2026-12-23T08:00:01.000Z [bridge] connected: Wright Demo Place (edit, plugin 1.0.0)",
              "2026-12-19T08:04:00.000Z [run] start thread=demo-thread run=demo-run model=gemini-4-neon access=auto",
              "2026-12-19T08:04:32.000Z [run] end thread=demo-thread run=demo-run reason=completed ms=32000 tools=4 iterations=3",
              "",
            ].join("\n"),
            logTailTruncatedBytes: 0,
          } : {}),
        });
        return;

      case "open_logs_folder":
        this.ack(command.id, true, undefined, { dir: "%APPDATA%/wright/logs" });
        return;

      case "set_model":
        this.setModel(command);
        return;

      case "set_speed": {
        const thread = this.threads.find((entry) => entry.id === command.threadId);
        const model = this.models.find((entry) => entry.id === thread?.model) ?? this.models.find((entry) => entry.id === this.model);
        if (!thread || !model?.serviceTiers?.includes(command.speed.tier) || model.id !== command.speed.model) {
          this.ack(command.id, false, "That speed is not available.");
          return;
        }
        this.updateThreadModel(thread.id, { model: model.id, speed: command.speed });
        this.ack(command.id, true);
        return;
      }
      case "set_reasoning_effort": {
        const own = this.threads.find((entry) => entry.id === command.threadId)?.model;
        const selected = this.models.find((entry) => entry.id === own) ?? this.models.find((entry) => entry.id === this.model);
        if (!selected?.reasoningEfforts?.includes(command.reasoningEffort)) {
          this.ack(command.id, false, "That effort is not supported by this model.");
          return;
        }
        if (selected.id === this.model) {
          this.reasoningEffort = command.reasoningEffort;
          this.emit({ type: "reasoning_effort", reasoningEffort: this.reasoningEffort });
        }
        this.updateThreadModel(command.threadId, { model: selected.id, reasoningEffort: command.reasoningEffort });
        this.runFixture.switchModel(command.threadId, { type: "model_switch", model: selected.id, reasoningEffort: command.reasoningEffort });
        this.ack(command.id, true, undefined, { reasoningEffort: command.reasoningEffort });
        return;
      }

      case "rename_thread":
        this.renameThread(command);
        return;

      case "archive_thread":
        this.archiveThread(command);
        return;

      case "delete_thread":
        this.deleteThread(command);
        return;

      case "delete_turn":
        this.deleteTurn(command);
        return;
    }
  }

  private bootstrap(): BootstrapState {
    const disconnected = this.connection().status !== "connected";
    return {
      protocolVersion: HOST_PROTOCOL_VERSION,
      sessionId: SESSION_ID,
      model: this.model,
      reasoningEffort: this.reasoningEffort,
      provider: this.provider.name,
      providerId: this.provider.id,
      providerKind: this.provider.kind,
      providerAuth: this.providerConfigured ? { configured: true, source: "vault" } : { configured: false, source: "missing" },
      connection: this.connection(),
      projects: this.freshInstall && !this.studioOpened && new URLSearchParams(window.location.search).get("studio") !== "connected" ? [] : [this.project, ...this.otherProjects],
      threads: this.threads,
      queue: [],
      hasConnectedOnce: !disconnected || new URLSearchParams(window.location.search).get("returning") === "1",
      activeThreadIds: [],
      integrations: this.integrationState(),
      usage: this.usage(),
    };
  }

  /**
   * Pretend plan limits or spend. `?usage=chatgpt|claude|gemini|spend|limit|none`
   * picks one; without it the snapshot follows the active demo provider.
   */
  private usage(): UsageSnapshot {
    const flag = new URLSearchParams(window.location.search).get("usage");
    const now = Date.now();
    const hour = 3_600_000;
    const identity = { providerId: this.provider.id, providerKind: this.provider.kind, providerName: this.provider.name };
    const scenario = flag ?? (this.provider.kind === "chatgpt" ? "chatgpt" : this.provider.kind === "claude-code" ? "claude" : this.provider.kind === "antigravity" ? "gemini" : "spend");
    switch (scenario) {
      case "gemini":
        return { ...identity, kind: "subscription", plan: "Google AI Pro", source: "live", fetchedAt: now - 20_000, windows: [
          { id: "five_hour", label: "5-hour", usedPercent: 12, resetsAt: now + 3.6 * hour, status: "allowed" },
          { id: "weekly", label: "Weekly", usedPercent: 4, resetsAt: now + 166 * hour, status: "allowed" },
          { id: "extra1:five_hour", label: "Claude and GPT · 5-hour", usedPercent: 31, resetsAt: now + 2.1 * hour, status: "allowed" },
        ] };
      case "none":
        return { ...identity, kind: "subscription", windows: [], source: "none", fetchedAt: 0 };
      case "claude":
        return { ...identity, kind: "subscription", plan: "Max", source: "run", fetchedAt: now - 4 * 60_000, windows: [
          { id: "five_hour", label: "5-hour", usedPercent: null, resetsAt: now + 3.2 * hour, status: "allowed" },
          { id: "weekly", label: "Weekly", usedPercent: 86, resetsAt: now + 52 * hour, status: "warning" },
        ], note: "Claude Code sends the percentage from version 2.1.283 on; this version reports only status and reset times." };
      case "limit":
        return { ...identity, kind: "subscription", plan: "Plus", source: "live", fetchedAt: now - 30_000, windows: [
          { id: "five_hour", label: "5-hour", usedPercent: 100, resetsAt: now + 0.6 * hour, status: "rejected" },
          { id: "weekly", label: "Weekly", usedPercent: 71, resetsAt: now + 90 * hour, status: "allowed" },
        ] };
      case "spend":
        return { ...identity, kind: "spend", source: "live", fetchedAt: now - 90_000, windows: [],
          spend: { todayUsd: 1.24, monthUsd: 18.6, estimated: false, limitUsd: 50, remainingUsd: 31.4, limitReset: "monthly", resetsAt: now + 10 * 24 * hour } };
      default:
        return { ...identity, kind: "subscription", plan: "Plus", source: "live", fetchedAt: now - 2 * 60_000, windows: [
          { id: "five_hour", label: "5-hour", usedPercent: 34, resetsAt: now + 2.2 * hour, status: "allowed" },
          { id: "weekly", label: "Weekly", usedPercent: 58, resetsAt: now + 96 * hour, status: "allowed" },
        ], credits: { balance: "4.20" } };
    }
  }

  private searchThreadsDemo(query: string, limit = 50): ThreadSearchMatch[] {
    const normalizedQuery = query.trim().replace(/\s+/g, " ").toLowerCase();
    if (!normalizedQuery) return [];
    const terms = [...new Set(normalizedQuery.split(" ").filter(Boolean))];
    if (terms.length === 0) return [];
    const projectsById = new Map([this.project, ...this.otherProjects].map((p) => [p.id, p]));
    const ranked: Array<{ tier: number; updatedAt: number; match: ThreadSearchMatch }> = [];

    for (const thread of this.threads) {
      const events = this.eventsByThread.get(thread.id) ?? [];
      if (events.length === 0) continue;
      const project = projectsById.get(thread.projectId);
      const headerLower = [thread.title, project?.displayName, project?.experienceName, project?.placeName]
        .filter(Boolean)
        .join(" ")
        .toLowerCase();
      const missingFromHeader = terms.filter((term) => !headerLower.includes(term));

      const normalize = (raw: string) =>
        raw.replace(/\[([^\]]+)\]\((?:studio|plan|cloud|media):[^)]+\)/g, "$1").replace(/\s+/g, " ").trim();
      const entries: Array<{ runId: string; role: "user" | "assistant"; text: string; timestamp?: number }> = [];
      for (const record of events) {
        if (record.kind === "user" && record.origin !== "goal" && record.text.trim()) {
          entries.push({ runId: record.runId, role: "user", text: normalize(record.text), timestamp: record.timestamp });
        } else if (record.kind === "agent" && (record.event.type === "assistant_delta" || record.event.type === "final") && record.event.text.trim()) {
          const text = normalize(record.event.text);
          const prev = entries.at(-1);
          if (record.event.type === "final" && prev && prev.role === "assistant" && prev.runId === record.event.runId) {
            prev.text = text;
          } else {
            entries.push({ runId: record.event.runId, role: "assistant", text, timestamp: record.event.timestamp });
          }
        }
      }

      let best: (typeof entries)[number] | null = null;
      let bestTier = Number.POSITIVE_INFINITY;
      let matchCount = 0;
      const seen = new Set(terms.filter((term) => headerLower.includes(term)));

      for (let i = entries.length - 1; i >= 0; i -= 1) {
        const entry = entries[i]!;
        const lower = entry.text.toLowerCase();
        const hasPhrase = lower.includes(normalizedQuery);
        let hits = 0;
        for (const term of terms) {
          if (lower.includes(term)) { hits += 1; seen.add(term); }
        }
        if (hits === 0) continue;
        const tier = hasPhrase ? 0 : hits === terms.length ? 1 : (missingFromHeader.length > 0 && missingFromHeader.every((t) => lower.includes(t))) ? 2 : 3;
        if (tier <= 2 || missingFromHeader.length === 0) matchCount += 1;
        if (tier < bestTier) { bestTier = tier; best = entry; }
      }

      if (!best || seen.size < terms.length) continue;

      const lower = best.text.toLowerCase();
      let anchor = lower.indexOf(normalizedQuery);
      if (anchor < 0) {
        for (const term of terms) {
          const idx = lower.indexOf(term);
          if (idx >= 0 && (anchor < 0 || idx < anchor)) anchor = idx;
        }
      }
      if (anchor < 0) anchor = 0;
      let start = 0;
      let prefix = "";
      if (anchor > 40) {
        let candidate = anchor - 32;
        const space = best.text.indexOf(" ", candidate);
        if (space >= 0 && space + 1 <= anchor && space - candidate <= 14) candidate = space + 1;
        start = candidate;
        prefix = "… ";
      }
      const budget = 150 - prefix.length;
      const end = best.text.length - start > budget ? start + budget : best.text.length;
      const suffix = end < best.text.length ? "…" : "";
      const body = best.text.slice(start, end).trimEnd();
      const snippet = `${prefix}${body}${suffix}`;
      const rawHighlights = findHighlightRanges(body, query);
      const highlights: Array<[number, number]> = rawHighlights.map(([s, e]) => [s + prefix.length, e + prefix.length]);

      ranked.push({
        tier: bestTier,
        updatedAt: thread.updatedAt,
        match: {
          threadId: thread.id,
          runId: best.runId,
          role: best.role,
          snippet,
          highlights,
          matchCount: Math.max(1, matchCount),
          ...(best.timestamp !== undefined ? { timestamp: best.timestamp } : {}),
        },
      });
    }

    ranked.sort((a, b) => a.tier - b.tier || b.updatedAt - a.updatedAt || a.match.threadId.localeCompare(b.match.threadId));
    return ranked.slice(0, Math.max(1, limit)).map((item) => item.match);
  }

  private replay(id: string, threadId: string): void {
    if (!this.threads.some((thread) => thread.id === threadId)) {
      this.ack(id, false, "Unknown demo chat.");
      return;
    }
    this.emit({
      type: "replay",
      threadId,
      events: this.eventsByThread.get(threadId) ?? [],
    });
    if (threadId === DEMO_THREAD_ID) {
      this.emit({
        type: "studio",
        event: {
          type: "log_push",
          sessionId: PLAYTEST_SESSION_ID,
          entries: [
            {
              sessionId: PLAYTEST_SESSION_ID,
              sequence: 1,
              timestamp: 0.4,
              messageType: "MessageOutput",
              message: "Lobby HUD mounted successfully.",
            },
            {
              sessionId: PLAYTEST_SESSION_ID,
              sequence: 2,
              timestamp: 1.2,
              messageType: "MessageWarning",
              message: "Demo warning: review the placeholder title copy.",
            },
            {
              // A client warning that repeats: one row with its count and stack.
              sessionId: PLAYTEST_SESSION_ID,
              sequence: 1,
              source: "client",
              timestamp: 1.6,
              lastTimestamp: 9.8,
              count: 12,
              revision: 12,
              messageType: "MessageWarning",
              message: "Infinite yield possible on 'ReplicatedStorage:WaitForChild(\"HudConfig\")'",
              trace: "Script 'Players.Player1.PlayerScripts.LobbyHud', Line 12 - function mount\nScript 'Players.Player1.PlayerScripts.LobbyHud', Line 40",
            },
          ],
        },
      });
    }
    this.ack(id, true);
  }

  private newThread(id: string, projectId: string, speed?: ThreadMeta["speed"]): void {
    if (projectId !== PROJECT_ID && !this.otherProjects.some(p => p.id === projectId)) {
      this.ack(id, false, "Unknown demo project.");
      return;
    }
    const now = Date.now();
    const thread: ThreadMeta = {
      id: `wright-demo-thread-${this.nextThread++}`,
      model: this.model, reasoningEffort: this.reasoningEffort, speed,
      projectId,
      title: "",
      createdAt: now,
      updatedAt: now,
      archived: false,
      provider: this.threadProvider(),
    };
    this.threads = [...this.threads, thread];
    this.eventsByThread.set(thread.id, []);
    this.emit({ type: "thread", thread });
    this.ack(id, true, undefined, { thread });
  }

  private keepProject(command: Extract<HostCommand, { type: "keep_project" }>): void {
    const target = command.projectId === PROJECT_ID ? this.project
      : this.otherProjects.find((project) => project.id === command.projectId);
    if (!target) {
      this.ack(command.id, false, "Unknown demo project.");
      return;
    }
    const updated = { ...target, kept: true };
    if (target === this.project) this.project = updated;
    else this.otherProjects = this.otherProjects.map((project) => project === target ? updated : project);
    this.emit({ type: "project", project: updated });
    for (const thread of this.threads.filter((candidate) => candidate.projectId === target.id && candidate.expiresAt !== undefined)) {
      const kept = { ...thread };
      delete kept.expiresAt;
      this.threads = this.threads.map((candidate) => candidate.id === kept.id ? kept : candidate);
      this.emit({ type: "thread", thread: kept });
    }
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
  }

  private renameProject(command: Extract<HostCommand, { type: "rename_project" }>): void {
    const displayName = command.name.trim().slice(0, 80);
    const other = this.otherProjects.find((project) => project.id === command.projectId);
    if (other) {
      const renamed = { ...other, displayName: displayName || undefined };
      this.otherProjects = this.otherProjects.map((project) => (project === other ? renamed : project));
      this.emit({ type: "project", project: renamed });
      this.ack(command.id, true, undefined, { demo: true, readOnly: true });
      return;
    }
    if (command.projectId !== PROJECT_ID) {
      this.ack(command.id, false, "Unknown demo project.");
      return;
    }
    this.project = {
      ...this.project,
      ...(displayName ? { displayName } : { displayName: undefined }),
    };
    this.emit({ type: "project", project: this.project });
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
  }

  private renameThread(command: Extract<HostCommand, { type: "rename_thread" }>): void {
    const title = command.title.trim();
    const thread = this.threads.find((candidate) => candidate.id === command.threadId);
    if (!thread || !title) {
      this.ack(command.id, false, "That chat could not be renamed.");
      return;
    }
    const updated = { ...thread, title: title.slice(0, 80), updatedAt: Date.now() };
    this.threads = this.threads.map((candidate) =>
      candidate.id === updated.id ? updated : candidate,
    );
    this.emit({ type: "thread", thread: updated });
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
  }

  private archiveThread(command: Extract<HostCommand, { type: "archive_thread" }>): void {
    const thread = this.threads.find((candidate) => candidate.id === command.threadId);
    if (!thread) {
      this.ack(command.id, false, "That chat could not be archived.");
      return;
    }
    const updated = { ...thread, archived: command.archived, updatedAt: Date.now() };
    this.threads = this.threads.map((candidate) =>
      candidate.id === updated.id ? updated : candidate,
    );
    this.emit({ type: "thread", thread: updated });
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
  }

  private deleteThread(command: Extract<HostCommand, { type: "delete_thread" }>): void {
    if (!this.threads.some((candidate) => candidate.id === command.threadId)) {
      this.ack(command.id, false, "That chat could not be deleted.");
      return;
    }
    this.threads = this.threads.filter((candidate) => candidate.id !== command.threadId);
    this.eventsByThread.delete(command.threadId);
    this.emit({ type: "thread_removed", threadId: command.threadId });
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
  }

  private rewindRunIds(threadId: string, runId: string, scope: "onward" | "turn"): string[] | null {
    const events = this.eventsByThread.get(threadId) ?? [];
    const users = events.filter((record): record is Extract<PersistedThreadEvent, { kind: "user" }> => record.kind === "user");
    const index = users.findIndex((record) => record.runId === runId);
    if (index < 0) return null;
    return scope === "turn" ? [runId] : users.slice(index).map((record) => record.runId);
  }

  private rewindFixture(command: { threadId: string; runId: string; scope: "onward" | "turn" }): RewindPreview | null {
    const runIds = this.rewindRunIds(command.threadId, command.runId, command.scope);
    if (!runIds) return null;
    const scenario = new URLSearchParams(window.location.search).get("rewind") ?? "ready";
    const state = scenario === "closed" ? "closed" : scenario === "playtest" ? "playtest" : scenario === "busy" ? "busy" : "ready";
    const undoRows: RewindItem[] = [
      { id: "demo-rw-create", state: "undo", action: "created", path: "Workspace.LobbySpawn", className: "SpawnLocation" },
      { id: "demo-rw-script", state: "undo", action: "edited", path: "StarterPlayer.StarterPlayerScripts.LobbyWelcome", className: "LocalScript", count: 3 },
      { id: "demo-rw-property", state: "undo", action: "changed", path: "Workspace.LobbySpawn", className: "SpawnLocation", detail: "Enabled" },
      { id: "demo-rw-renamed", state: "undo", action: "renamed", path: "Workspace.WelcomeBoard", className: "Part" },
      { id: "demo-rw-deleted", state: "undo", action: "deleted", path: "Workspace.OldSign", className: "Part" },
    ];
    const doneRows: RewindItem[] = [
      { id: "demo-rw-done-1", state: "done", action: "created", path: "StarterGui.LobbyHud", className: "ScreenGui" },
      { id: "demo-rw-done-2", state: "done", action: "edited", path: "ReplicatedStorage.LobbyConfig", className: "ModuleScript" },
    ];
    const stayRows: RewindItem[] = [
      { id: "demo-rw-changed", state: "changed", action: "changed", path: "Workspace.LobbySpawn", className: "SpawnLocation", detail: "Color", reason: "Another chat changed it after this turn, so Wright cannot restore its color." },
      { id: "demo-rw-gone", state: "gone", action: "edited", path: "StarterGui.LobbyHud.Header", className: "Frame", reason: "It is no longer in Studio." },
      { id: "demo-rw-unsupported", state: "unsupported", action: "other", detail: "run_luau", count: 3, reason: "Luau snippets cannot be undone." },
    ];
    let items = scenario === "empty" ? [] : [...undoRows, ...doneRows, ...stayRows];
    if (state !== "ready") {
      // Studio cannot report rows already undone when it cannot inspect them at all.
      items = items
        .filter((item) => item.state !== "done")
        .map((item) => item.state === "unsupported" ? item : { ...item, state: "unknown" as const, reason: "Not checked" });
    }
    const note = state === "closed" ? "This chat's place is not open in Studio."
      : state === "playtest" ? "Studio is running a playtest."
      : state === "busy" ? "Another chat is working in this place."
      : undefined;
    const token = `${scenario}:${state}:${runIds.join(",")}:${items.map((item) => `${item.id}:${item.state}`).join("|")}`;
    return {
      threadId: command.threadId,
      runId: command.runId,
      scope: command.scope,
      runIds,
      studio: state,
      ...(note ? { studioNote: note } : {}),
      items,
      token,
    };
  }

  private rewindPreviewDemo(command: Extract<HostCommand, { type: "rewind_preview" }>): void {
    const preview = this.rewindFixture(command);
    if (!preview) this.ack(command.id, false, "That message is no longer part of this chat.");
    else window.setTimeout(() => this.ack(command.id, true, undefined, preview), 450);
  }

  private rewindDemo(command: Extract<HostCommand, { type: "rewind" }>): void {
    const preview = this.rewindFixture(command);
    if (!preview) {
      this.ack(command.id, false, "That message is no longer part of this chat.");
      return;
    }
    const scenario = new URLSearchParams(window.location.search).get("rewind") ?? "ready";
    const key = `${command.threadId}:${command.runId}:${command.scope}`;
    const attempt = (this.rewindAttempts.get(key) ?? 0) + 1;
    this.rewindAttempts.set(key, attempt);
    if (scenario === "fail" && attempt === 1) {
      this.ack(command.id, false, "Studio is busy with another change (its Assistant may be working). Try again in a moment.", { preview });
      return;
    }
    if (scenario === "stale" && attempt === 1) {
      const fresh = {
        ...preview,
        token: `${preview.token}:fresh`,
        items: preview.items.map((item) => item.id === "demo-rw-changed" ? { ...item, state: "undo" as const, reason: undefined } : item),
      };
      this.ack(command.id, false, "Studio changed since this was shown. Check the list again.", { preview: fresh });
      return;
    }
    const removed = command.removeChat ? preview.runIds : [];
    if (removed.length) {
      const dropping = new Set(removed);
      const events = this.eventsByThread.get(command.threadId) ?? [];
      this.eventsByThread.set(command.threadId, events.filter((record) =>
        record.kind === "agent" ? !dropping.has(record.event.runId ?? "") : record.kind === "place" || !dropping.has(record.runId ?? ""),
      ));
      for (const runId of removed) this.emit({ type: "turn_removed", threadId: command.threadId, runId });
    }
    const undone = command.studio ? preview.items.reduce((sum, item) => sum + (item.state === "undo" ? item.count ?? 1 : 0), 0) : 0;
    window.setTimeout(() => this.ack(command.id, true, undefined, { undone, removed }), 550);
  }

  private deleteTurn(command: Extract<HostCommand, { type: "delete_turn" }>): void {
    const events = this.eventsByThread.get(command.threadId);
    const remaining = events?.filter((record) =>
      record.kind === "agent" ? record.event.runId !== command.runId : record.kind === "place" || record.runId !== command.runId,
    );
    if (!events || !remaining || remaining.length === events.length) {
      this.ack(command.id, false, "That message is no longer part of this chat.");
      return;
    }
    this.eventsByThread.set(command.threadId, remaining);
    this.emit({ type: "turn_removed", threadId: command.threadId, runId: command.runId });
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
  }

  /**
   * What the desktop app does when another provider is chosen: the backend
   * restarts on it, reports in, then sends its catalog. A catalog seen before
   * comes at once, as a saved one would; a first one takes a network's while.
   */
  switchProvider(next: DemoProvider): void {
    // A provider connected for the first time reports in even when it is the one already selected.
    if (next.id === this.provider.id && this.providerConfigured) return;
    this.providerConfigured = true;
    this.provider = next;
    this.models = demoCatalog(next);
    const selected = this.models.find((model) => model.id === next.model) ?? this.models[0]!;
    this.model = selected.id;
    this.reasoningEffort = selected.defaultReasoningEffort ?? selected.reasoningEfforts?.[0] ?? "none";
    const restart = 700;
    const fetch = this.catalogsSeen.has(next.id) ? 0 : 1_400;
    this.catalogsSeen.add(next.id);
    this.catalogReadyAt = Date.now() + restart + fetch;
    window.setTimeout(() => {
      this.emit({ type: "bootstrap", state: this.bootstrap() });
      window.setTimeout(() => this.emit({ type: "models", models: this.models, fetchedAt: Date.now() }), fetch);
    }, restart);
  }

  /** "Open Roblox Studio" in the preview: Studio starts, and its place connects a moment later. */
  openStudio(): void {
    if (this.connection().status === "connected") return;
    window.setTimeout(() => {
      this.studioOpened = true;
      this.emit({ type: "project", project: this.project });
      this.emit({ type: "connection", connection: this.connection() });
    }, 2_200);
  }

  private updateThreadModel(id: string | undefined, selection: Pick<ThreadMeta, "model" | "reasoningEffort" | "speed">): void {
    const current = this.threads.find((entry) => entry.id === id);
    if (!current) return;
    const thread = { ...current, ...selection, provider: this.threadProvider() };
    this.threads = this.threads.map((entry) => entry.id === id ? thread : entry);
    this.emit({ type: "thread", thread });
  }

  private setModel(command: Extract<HostCommand, { type: "set_model" }>): void {
    if (!this.models.some((model) => model.id === command.model)) {
      this.ack(command.id, false, "That model is not in the demo catalog.");
      return;
    }
    this.model = command.model;
    const selected = this.models.find((model) => model.id === this.model)!;
    const selectedEfforts = selected.reasoningEfforts ?? [];
    if (!selectedEfforts.includes(this.reasoningEffort)) {
      this.reasoningEffort = selected.defaultReasoningEffort ?? selectedEfforts[0] ?? "none";
      this.emit({ type: "reasoning_effort", reasoningEffort: this.reasoningEffort });
    }
    this.updateThreadModel(command.threadId, { model: this.model, reasoningEffort: this.reasoningEffort, speed: undefined });
    this.emit({ type: "model", model: this.model });
    this.runFixture.switchModel(command.threadId, { type: "model_switch", model: this.model, reasoningEffort: this.reasoningEffort, label: selected.name });
    this.ack(command.id, true, undefined, {
      demo: true,
      historyRetained: command.startWithHistory !== false,
      threadId: command.threadId,
    });
  }

  /**
   * A local-only reply makes composer regression testing possible while
   * explicitly stating that no Studio action was performed.
   */
  private runPreviewTurn(command: Extract<HostCommand, { type: "run" }>): void {
    const thread = this.threads.find((candidate) => candidate.id === command.threadId);
    const text = command.text.trim();
    if (!thread || (!text && !command.attachments?.length && !command.command)) {
      this.ack(command.id, false, "Unknown demo chat or empty message.");
      return;
    }
    if (thread.archived) {
      this.ack(command.id, false, "Restore this archived chat before starting a new task.");
      return;
    }

    if (command.cloud) {
      if (thread.projectId !== command.cloud.projectId) {
        this.ack(command.id, false, "This chat belongs to a different game.");
        return;
      }
      this.runSelfTestDemo(command, thread, text);
      return;
    }
    // ?plan=1: a message saying the plan is "ready" (or "looks good") shows Wright handing the finished plan over.
    if (command.command === "plan-deep" || (!command.command && (command.access === "plan" ||
      (new URLSearchParams(window.location.search).get("plan") === "1" && /\b(ready|looks good|finali[sz]e)\b/i.test(text))))) {
      void this.runPlanDemo(command, thread, text);
      return;
    }

    // ?selftest=1 previews how looking at and playing the game appears in a chat.
    if (new URLSearchParams(window.location.search).get("cloud") === "chart" || new URLSearchParams(window.location.search).get("selftest") === "1") {
      this.runSelfTestDemo(command, thread, text);
      return;
    }

    // ?image=1 previews image generation: the approval, the tile while it is made, the picture.
    if (["1", "connect"].includes(new URLSearchParams(window.location.search).get("image") ?? "")) {
      this.runImageDemo(command, thread, text);
      return;
    }

    // Ask first (or ?approval=1) shows a real pause: the run waits on a card.
    if (command.access === "ask_first" || new URLSearchParams(window.location.search).get("approval") === "1" || new URLSearchParams(window.location.search).get("cloud") === "shop") {
      this.runApprovalDemo(command, thread, text);
      return;
    }

    const runId = `wright-demo-preview-run-${this.nextRun++}`;
    const now = Date.now();
    const payloads: AgentEventPayload[] = [
      { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
      { type: "turn_start", turn: 1, maxTurns: 1 },
      {
        type: "model_attempt_start",
        turn: 1,
        attempt: 1,
        attemptId: `${runId}-attempt`,
      },
      { type: "model_stream_start", turn: 1 },
      {
        type: "reasoning_delta",
        turn: 1,
        attempt: 1,
        attemptId: `${runId}-attempt`,
        text: "I’ll acknowledge this preview without implying that Studio or a provider ran.",
      },
      {
        type: "assistant_delta",
        turn: 1,
        attempt: 1,
        attemptId: `${runId}-attempt`,
        text: "Demo preview received this message. It was not sent to Studio or an AI provider.",
      },
      {
        type: "model_stream_end",
        turn: 1,
        attempt: 1,
        attemptId: `${runId}-attempt`,
        durationMs: 0,
        usage: { ...USAGE, totalTokens: 0, costUsd: 0 },
        finishReason: "stop",
      },
      {
        type: "final",
        turn: 1,
        text: "Demo preview received this message. It was not sent to Studio or an AI provider.",
      },
      { type: "run_end", completed: true, reason: "completed" },
    ];
    const events = withContext(runId, now + 1, payloads);
    const persisted: PersistedThreadEvent[] = [
      { kind: "user", runId, text, references: command.references, attachments: command.attachments, timestamp: now, ...(command.command ? { command: command.command } : {}) },
      ...events.map((event) => ({ kind: "agent" as const, event })),
    ];
    this.eventsByThread.set(command.threadId, [
      ...(this.eventsByThread.get(command.threadId) ?? []),
      ...persisted,
    ]);

    const updated = { ...thread, title: thread.title || text.slice(0, 60), updatedAt: now };
    this.threads = this.threads.map((candidate) =>
      candidate.id === updated.id ? updated : candidate,
    );
    this.ack(command.id, true, undefined, { demo: true, readOnly: true });
    this.emit({ type: "thread", thread: updated });
    this.emit({ type: "user_message", threadId: command.threadId, runId, text, references: command.references, attachments: command.attachments, timestamp: now, ...(command.command ? { command: command.command } : {}) });
    this.emit({ type: "run_state", runs: [{ threadId: command.threadId, status: "running", runId }] });
    for (const event of events) this.emit({ type: "agent", threadId: command.threadId, event });
    this.emit({
      type: "run_summary",
      threadId: command.threadId,
      runId,
      reason: "completed",
      iterations: 1,
    });
    this.emit({ type: "run_state", runs: [] });
  }

  /** /compact in the preview: the compaction row runs for a moment and reports a smaller context. Nothing is summarised. */
  private compactDemo(command: Extract<HostCommand, { type: "compact_thread" }>): void {
    const threadId = command.threadId;
    if (!this.threads.some((candidate) => candidate.id === threadId)) {
      this.ack(command.id, false, "Unknown demo chat.");
      return;
    }
    const runId = `wright-demo-compact-run-${this.nextRun++}`;
    const now = Date.now();
    const text = (command.instructions ?? "").trim();
    this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []), { kind: "user", runId, text, timestamp: now, command: "compact" }]);
    this.ack(command.id, true, undefined, { demo: true });
    this.emit({ type: "user_message", threadId, runId, text, command: "compact", timestamp: now });
    this.emit({ type: "run_state", runs: [{ threadId, status: "running", runId }] });
    this.emitAgent(threadId, runId, [
      { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
      { type: "context_compaction", phase: "start" },
    ]);
    window.setTimeout(() => {
      this.emitAgent(threadId, runId, [
        { type: "context_compaction", phase: "end", outcome: "completed", strategy: "summary", calls: 1 },
        { type: "context_budget", inputTokens: 18_400, maxInputTokens: 900_000, maxOutputTokens: 32_000, contextLength: 1_050_000, source: "demo",
          estimated: true, compacted: true, model: this.model, turn: 1, compactionStrategy: "summary" },
        { type: "run_end", completed: true, reason: "completed" },
      ]);
      this.emit({ type: "run_state", runs: [] });
    }, 1_600);
  }

  /** /goal in the preview: the goal is kept with the chat and its bar reacts, but no run is ever started by itself. */
  private goalDemo(command: Extract<HostCommand, { type: "goal" }>): void {
    const thread = this.threads.find((candidate) => candidate.id === command.threadId);
    if (!thread) {
      this.ack(command.id, false, "Unknown demo chat.");
      return;
    }
    const now = Date.now();
    const { goal: current, ...rest } = thread;
    if (command.action !== "set" && !current) {
      this.ack(command.id, false, "This chat has no goal.");
      return;
    }
    if (command.action === "edit" && current!.status === "complete") {
      this.ack(command.id, false, "This goal is complete. Set a new one with /goal and what you want done.");
      return;
    }
    const goal: ThreadMeta["goal"] = command.action === "clear" ? undefined
      : command.action === "edit" ? { ...current!, objective: (command.objective ?? "").trim(), updatedAt: now }
      : command.action === "set" ? { objective: (command.objective ?? "").trim(), status: "active", setAt: now, updatedAt: now, runs: 1, autoRuns: 0, tokens: 0 }
      : command.action === "pause" ? { ...current!, status: "paused", note: "Paused by you.", updatedAt: now }
      : { objective: current!.objective, setAt: current!.setAt, runs: current!.runs, tokens: current!.tokens, status: "active", autoRuns: 0, updatedAt: now };
    const updated: ThreadMeta = goal ? { ...rest, goal } : rest;
    this.threads = this.threads.map((candidate) => candidate.id === updated.id ? updated : candidate);
    this.emit({ type: "thread", thread: updated });
    // Setting a goal sends its objective as the chat's next message.
    if (command.action === "set") this.runPreviewTurn({ id: command.id, type: "run", threadId: command.threadId, text: goal!.objective, command: "goal" });
    else this.ack(command.id, true, undefined, { demo: true });
  }

  /** Emit and persist agent events for one demo run, in sequence. */
  private emitAgent(threadId: string, runId: string, payloads: AgentEventPayload[]): void {
    for (const payload of payloads) {
      const sequence = (this.demoSequence.get(runId) ?? 0) + 1;
      this.demoSequence.set(runId, sequence);
      const event = { ...payload, sessionId: SESSION_ID, runId, sequence, timestamp: Date.now() } as AgentEvent;
      this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []), { kind: "agent", event }]);
      this.emit({ type: "agent", threadId, event });
    }
  }

  /** The sample plan is ready after a revision or an answer to the lightning cue question. */
  private async runPlanDemo(command: Extract<HostCommand, { type: "run" }>, thread: ThreadMeta, text: string): Promise<void> {
    const project = [this.project, ...this.otherProjects].find((p) => p.id === thread.projectId);
    if (!project) {
      this.ack(command.id, false, "This place is no longer available.");
      return;
    }
    const scope = { projectId: project.id, planKey: planKeyOf(project) };
    const runId = `wright-demo-plan-ready-run-${this.nextRun++}`;
    const now = Date.now();
    const threadId = command.threadId;
    const attemptId = `${runId}-attempt-1`;
    const updated = { ...thread, title: thread.title || text.slice(0, 60), updatedAt: now };
    this.threads = this.threads.map((candidate) => candidate.id === updated.id ? updated : candidate);
    this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []),
      { kind: "user", runId, text, references: command.references, attachments: command.attachments, timestamp: now }]);
    this.ack(command.id, true, undefined, { demo: true });
    this.emit({ type: "thread", thread: updated });
    this.emit({ type: "user_message", threadId, runId, text, references: command.references, attachments: command.attachments, timestamp: now });
    this.emit({ type: "run_state", runs: [{ threadId, status: "running", runId }] });
    const counts = await this.plan.counts(thread.projectId);
    const summary = "A round-based survival game on one island: gather, build a shelter, outlast the storm. The core loop is built first, then storms, then the shop and saving.";
    const deep = command.command === "plan-deep" || /\b(storms?|lightning|warning|phone cues)\b/i.test(text);
    const ready = !command.command && counts.total > counts.done && !/\?|(?:\bnot\b|don't|do not|isn't|isn’t)/i.test(text)
      && /\b(add|update|revise|change|flash|ready|looks good|looks right|finali[sz]e)\b/i.test(text);
    const reviewed = /without images|source:|style I want|review/i.test(text);
    const visuals = !reviewed && /style|pictures|references|screenshots/i.test(text);
    const calls: Array<{ name: string; params: Record<string, unknown>; display: string; data?: unknown }> = [
      { name: "read_plan", params: {}, display: `Notes:\n${counts.notes.map((note) => `- ${note.path} (${note.done}/${note.total} done)`).join("\n")}` },
    ];
    if (ready) calls.push({ name: "finish_plan", params: { summary }, display: "The plan is ready for review.", data: { summary, ...counts, ...scope } });
    const answer = ready ? "The plan is ready. You can start a build or tell me what to change."
      : deep && counts.notes.some((entry) => entry.path === "Systems/Storms/Lightning/Warning/Phone cues")
        ? "The [warning](plan:Systems/Storms/Lightning/Warning/Overview) lasts two seconds, and the ring stays where the strike will land. The [phone cues](plan:Systems/Storms/Lightning/Warning/Phone%20cues) cover muted players. Should the screen edge flash when the ring is behind the camera?"
      : deep ? "Which player decision matters most in this system? I'd start with what happens if the player changes their mind halfway through."
      : visuals ? "What should the shop icons look like? Show me what to borrow or avoid, or describe it in words."
      : reviewed ? "I'd check the icons at phone size and keep prices visible. Is that right, or should we change something?"
      : "For the shop, I suggest a two-column layout on phones with prices beside each item. Next we can decide how it should look.";
    this.emitAgent(threadId, runId, [
      { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
      { type: "turn_start", turn: 1, maxTurns: 2 },
      { type: "model_attempt_start", turn: 1, attempt: 1, attemptId },
      ...calls.flatMap((call, index) => [
        { type: "tool_call_announced" as const, turn: 1, attempt: 1, attemptId, queueId: `${runId}-queue-${index}`, index },
        { type: "tool_call_ready" as const, turn: 1, attempt: 1, attemptId, queueId: `${runId}-queue-${index}`, index, toolCallId: `${runId}-call-${index}`, name: call.name },
      ]),
      { type: "model_stream_end", turn: 1, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "tool_calls" },
      ...calls.flatMap((call, index) => [
        { type: "tool_start" as const, turn: 1, toolCallId: `${runId}-call-${index}`, ordinal: index + 1, name: call.name, params: call.params },
        { type: "tool_end" as const, turn: 1, toolCallId: `${runId}-call-${index}`, ordinal: index + 1, name: call.name, params: call.params, ok: true, durationMs: 120,
          preview: call.display.split("\n")[0]!, result: { ok: true as const, display: call.display, ...(call.data ? { data: call.data } : {}) } },
      ]),
      { type: "turn_start", turn: 2, maxTurns: 2 },
      { type: "model_attempt_start", turn: 2, attempt: 1, attemptId: `${runId}-attempt-2` },
      { type: "assistant_delta", turn: 2, attempt: 1, attemptId: `${runId}-attempt-2`, text: answer },
      { type: "model_stream_end", turn: 2, attempt: 1, attemptId: `${runId}-attempt-2`, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "stop" },
      { type: "final", turn: 2, text: answer },
      { type: "run_end", completed: true, reason: "completed" },
    ]);
    this.emit({ type: "run_summary", threadId, runId, reason: "completed", iterations: 2 });
    this.emit({ type: "run_state", runs: [] });
  }

  private runSelfTestDemo(command: Extract<HostCommand, { type: "run" }>, thread: ThreadMeta, text: string): void {
    const runId = `wright-demo-selftest-run-${this.nextRun++}`;
    const now = Date.now();
    const threadId = command.threadId;
    const attemptId = `${runId}-attempt-1`;
    const updated = { ...thread, title: thread.title || text.slice(0, 60), updatedAt: now };
    this.threads = this.threads.map((candidate) => candidate.id === updated.id ? updated : candidate);
    this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []),
      { kind: "user", runId, text, cloud: command.cloud, references: command.references, attachments: command.attachments, timestamp: now }]);
    this.ack(command.id, true, undefined, { demo: true });
    this.emit({ type: "thread", thread: updated });
    this.emit({ type: "user_message", threadId, runId, text, cloud: command.cloud, references: command.references, attachments: command.attachments, timestamp: now });
    this.emit({ type: "run_state", runs: [{ threadId, status: "running", runId }] });
    if (command.cloud || new URLSearchParams(window.location.search).get("cloud") === "chart") {
      const game = [this.project, ...this.otherProjects].find(p => p.id === thread.projectId) ?? this.project;
      const data = { version: 1, ref: "demo-result", runId, kind: "line", title: "Daily active users (sample)", unit: "users",
        game: game.experienceName || game.placeName, universeId: game.universeId, period: "Dec 8 to Dec 14, 2026", asOf: "2026-12-15T12:00:00Z",
        labels: ["Dec 8","Dec 9","Dec 10","Dec 11","Dec 12","Dec 13","Dec 14"],
        previousDates: ["Dec 1","Dec 2","Dec 3","Dec 4","Dec 5","Dec 6","Dec 7"],
        series: [{ name: "Dec 8-14", values: [208, 249, 263, 219, 280, 380, 412] }, { name: "Dec 1-7", values: [202, 182, 209, 168, 200, 242, 308] }] };
      const answer = 'Daily active users peaked at **412** on December 14, up from 308 a week earlier.\n\n```wright-v1\n{"view":"line","ref":"demo-result"}\n```\n\nSample data only. No requests were sent to Roblox.';
      const tool = { toolCallId: `${runId}-read`, turn: 1, name: "read_analytics", ordinal: 1, params: { metric: "DailyActiveUsers" } };
      this.emitAgent(threadId, runId, [
        { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
        { type: "turn_start", turn: 1, maxTurns: 2 },
        { type: "model_attempt_start", turn: 1, attempt: 1, attemptId },
        { type: "tool_call_announced", turn: 1, attempt: 1, attemptId, queueId: runId, index: 0 },
        { type: "tool_call_ready", turn: 1, attempt: 1, attemptId, queueId: runId, index: 0, toolCallId: tool.toolCallId, name: tool.name },
        { type: "tool_start", ...tool },
        { type: "tool_end", ...tool, ok: true, durationMs: 200, preview: data.title, result: { ok: true, display: data.title, data } },
        { type: "turn_start", turn: 2, maxTurns: 2 },
        { type: "model_attempt_start", turn: 2, attempt: 1, attemptId: `${runId}-reply` },
        { type: "assistant_delta", turn: 2, attempt: 1, attemptId: `${runId}-reply`, text: answer },
        { type: "model_stream_end", turn: 2, attempt: 1, attemptId: `${runId}-reply`, durationMs: 0, usage: USAGE, finishReason: "stop" },
        { type: "final", turn: 2, text: answer }, { type: "run_end", completed: true, reason: "completed" },
      ]);
      this.emit({ type: "run_state", runs: [] });
      return;
    }
    const picture = (label: string) => [{ id: "0".repeat(24), mediaType: "image/png" as const, bytes: DEMO_PICTURE.length, width: 640, height: 360, label }];
    // With ?studiomcp=off (or other) the run first asks Roblox for a mesh, which fails because Studio's MCP server is not connected; "mesh" in the message shows one that worked.
    const mcp = new URLSearchParams(window.location.search).get("studiomcp");
    const meshParams = { prompt: "[redacted 44 characters]", size: [4, 3, 3] };
    const calls: Array<{ name: string; params: Record<string, unknown>; display: string; data?: unknown; media?: ReturnType<typeof picture>; fail?: { code: string; error: string } }> = [
      ...(mcp === "off" ? [{ name: "generate_mesh", params: meshParams, display: "", fail: { code: "studio_mcp_off", error: "Studio's MCP server sees no open Studio, so nothing was generated. In Studio, open Assistant, click \"…\", choose Manage MCP Servers and turn on \"Enable Studio as MCP server\", then leave the place open. Tell the user; do not retry until they have." } }]
        : mcp === "other" ? [{ name: "generate_mesh", params: meshParams, display: "", fail: { code: "studio_mcp_other_place", error: `Studio's MCP server can reach Obby (9000), but not "${this.project.placeName}", the place Wright is working in. In Studio, open Assistant, click "…", choose Manage MCP Servers and turn on "Enable Studio as MCP server", then leave the place open.` } }]
        : /mesh/i.test(text) ? [{ name: "generate_mesh", params: meshParams, display: "Generated a mesh in 76 s. It is at Workspace.Treasure chest (Model).", data: { path: "Workspace.Treasure chest", seconds: 76 } }] : []),
      { name: "screenshot", params: { lookAt: "Workspace.Lobby" }, display: "Studio viewport framed on Workspace.Lobby, 640x360 pixels (edit mode). The picture is attached.", media: picture("Studio viewport framed on Workspace.Lobby") },
      { name: "ui_snapshot", params: {}, display: 'PlayerGui: 2 visible elements.\n- [button] "Play" PlayerGui.Menu.PlayButton at (40, 40), 120x40\n- [label] "Clicks: 0" PlayerGui.Menu.Clicks at (40, 100), 200x24' },
      { name: "ui_click", params: { text: "Play" }, display: 'Clicked "Play" PlayerGui.Menu.PlayButton at (100, 60).' },
      { name: "send_input", params: { type: "key", key: "W", hold: 2 }, display: "Pressed W for 2.0s." },
      { name: "run_luau", params: { target: "server", label: "Read the player's coins", code: 'return game.Players:GetPlayers()[1].leaderstats.Coins.Value' }, display: "Ran Read the player's coins on the playtest server.\nReturned: 25", data: { output: [], returned: ["25"], target: "server" } },
      { name: "screenshot", params: {}, display: "Player's screen in the playtest, 640x360 pixels (play mode). The picture is attached.", media: picture("Player's screen in the playtest") },
    ];
    const answer = "Demo preview: this is how looking at the place and playing it appear in a chat. Nothing was sent to Studio or an AI provider.";
    this.emitAgent(threadId, runId, [
      { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
      { type: "turn_start", turn: 1, maxTurns: 2 },
      { type: "model_attempt_start", turn: 1, attempt: 1, attemptId },
      { type: "assistant_delta", turn: 1, attempt: 1, attemptId, text: "I’ll look at the lobby, then play it to check the button and the coin counter." },
      ...calls.flatMap((call, index) => [
        { type: "tool_call_announced" as const, turn: 1, attempt: 1, attemptId, queueId: `${runId}-queue-${index}`, index },
        { type: "tool_call_ready" as const, turn: 1, attempt: 1, attemptId, queueId: `${runId}-queue-${index}`, index, toolCallId: `${runId}-call-${index}`, name: call.name },
      ]),
      { type: "model_stream_end", turn: 1, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "tool_calls" },
      ...calls.flatMap((call, index) => [
        { type: "tool_start" as const, turn: 1, toolCallId: `${runId}-call-${index}`, ordinal: index + 1, name: call.name, params: call.params },
        { type: "tool_end" as const, turn: 1, toolCallId: `${runId}-call-${index}`, ordinal: index + 1, name: call.name, params: call.params, ok: !call.fail, durationMs: 180,
          preview: (call.fail?.error ?? call.display).split("\n")[0]!,
          result: call.fail ? { ok: false as const, ...call.fail }
            : { ok: true as const, display: call.display, ...(call.data ? { data: call.data } : {}), ...(call.media ? { media: call.media } : {}) } },
      ]),
      { type: "turn_start", turn: 2, maxTurns: 2 },
      { type: "model_attempt_start", turn: 2, attempt: 1, attemptId: `${runId}-attempt-2` },
      { type: "assistant_delta", turn: 2, attempt: 1, attemptId: `${runId}-attempt-2`, text: answer },
      { type: "model_stream_end", turn: 2, attempt: 1, attemptId: `${runId}-attempt-2`, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "stop" },
      { type: "run_report", report: demoRunReport(text) },
      { type: "final", turn: 2, text: answer },
      { type: "run_end", completed: true, reason: "completed" },
    ]);
    this.emit({ type: "run_summary", threadId, runId, reason: "completed", iterations: 2 });
    this.emit({ type: "run_state", runs: [] });
  }

  private runApprovalDemo(command: Extract<HostCommand, { type: "run" }>, thread: ThreadMeta, text: string): void {
    const shop = new URLSearchParams(window.location.search).get("cloud") === "shop";
    const name = shop ? "change_shop_item" : "run_luau";
    const runId = `wright-demo-approval-run-${this.nextRun++}`;
    const now = Date.now();
    const threadId = command.threadId;
    const attemptId = `${runId}-attempt-1`;
    const toolCallId = `${runId}-call`;
    const queueId = `${runId}-queue`;
    const approvalId = `${runId}-approval`;
    const params = { label: "Make a Trees folder", code: 'local folder = Instance.new("Folder")\nfolder.Name = "Trees"\nfolder.Parent = workspace\nreturn #workspace:GetChildren()' };
    const updated = { ...thread, title: thread.title || text.slice(0, 60), updatedAt: now };
    this.threads = this.threads.map((candidate) => candidate.id === updated.id ? updated : candidate);
    this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []),
      { kind: "user", runId, text, references: command.references, attachments: command.attachments, timestamp: now }]);
    this.ack(command.id, true, undefined, { demo: true });
    this.emit({ type: "thread", thread: updated });
    this.emit({ type: "user_message", threadId, runId, text, references: command.references, attachments: command.attachments, timestamp: now });
    this.emit({ type: "run_state", runs: [{ threadId, status: "running", runId }] });
    this.emitAgent(threadId, runId, [
      { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
      { type: "turn_start", turn: 1, maxTurns: 2 },
      { type: "model_attempt_start", turn: 1, attempt: 1, attemptId },
      { type: "assistant_delta", turn: 1, attempt: 1, attemptId, text: shop ? "The sample VIP pass will stay off sale until the perk is live." : "I’ll add a Trees folder with a short Luau snippet." },
      { type: "tool_call_announced", turn: 1, attempt: 1, attemptId, queueId, index: 0 },
      { type: "tool_call_ready", turn: 1, attempt: 1, attemptId, queueId, index: 0, toolCallId, name },
      { type: "model_stream_end", turn: 1, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "tool_calls" },
      { type: "approval_requested", turn: 1, toolCallId, approvalId, name, risk: shop ? "irreversible" : "edit",
        summary: shop ? { title: "Create game pass \"VIP\"", detail: "Wright Demo Place by Workshop Games (group). 99 Robux. Off sale.",
          preview: { language: "text", text: "Double XP for every round.\nNo custom icon." } }
          : { title: params.label, detail: "Runs with plugin permissions as one undo step.", preview: { language: "lua", text: params.code } } },
    ]);
    this.pendingDemoApproval = { threadId, runId, approvalId, toolCallId, params: shop ? { kind: "pass", name: "VIP", price: 99 } : params };
  }

  /**
   * How generating a picture looks. "picture" in the message asks for a wide
   * one, "fail" ends in ChatGPT's refusal, and "slow" takes half a minute like
   * the real thing instead of six seconds. Nothing reaches ChatGPT.
   */
  private runImageDemo(command: Extract<HostCommand, { type: "run" }>, thread: ThreadMeta, text: string): void {
    const runId = `wright-demo-image-run-${this.nextRun++}`;
    const now = Date.now();
    const threadId = command.threadId;
    const attemptId = `${runId}-attempt-1`;
    const toolCallId = `${runId}-call`;
    const queueId = `${runId}-queue`;
    const approvalId = `${runId}-approval`;
    const lower = text.toLowerCase();
    const picture = lower.includes("picture");
    // "set" asks for several icons in one call, matched to the coin.
    const set = !picture && lower.includes("set");
    // Each icon after the first is a different one, so the viewer has a set to show.
    const made = set ? 1 : this.demoIconsMade++;
    const later = picture || made === 0 ? null : DEMO_ICONS[(made - 1) % DEMO_ICONS.length]!;
    const iconPrompt = (name: string) => `a ${name.replace("-icon", "")}, cartoon game icon, thick dark outline, glossy highlight`;
    const params: Record<string, unknown> = set
      ? { images: DEMO_ICONS.map((icon) => ({ name: icon.name, prompt: iconPrompt(icon.name) })), reference: "coin-icon.png" }
      : picture
      ? { prompt: "a night sky over low hills, soft cartoon style, for a menu background", name: "menu-sky", kind: "picture", shape: "wide" }
      : later
        ? { prompt: `a ${later.name.replace("-icon", "")}, cartoon game icon, thick dark outline, glossy highlight`, name: later.name, reference: "coin-icon.png" }
        : { prompt: "a gold coin with a star, cartoon game icon, thick dark outline, glossy highlight", name: "coin-icon" };
    if (picture) this.demoIconsMade--;
    // ?image=connect: no ChatGPT subscription is connected yet, so the card offers to connect one instead of asking for a yes.
    const connect = new URLSearchParams(window.location.search).get("image") === "connect" && !this.demoChatGptConnected;
    const files = set ? DEMO_ICONS.map((icon) => `${icon.name}.png`).join(", ") : `${String(params.name)}.png`;
    const cardFor = <T extends { title: string; detail: string }>(summary: T): T => connect ? { ...summary,
      title: `Connect ChatGPT to generate ${set ? `${DEMO_ICONS.length} icons` : picture ? "a picture" : "an icon"}`,
      detail: `No ChatGPT subscription is connected. Sign in to make ${set ? "them" : "it"} on your plan's daily image allowance; this chat keeps its model. Saved as ${files} in Wright's uploads folder; nothing is uploaded to Roblox.` } : summary;
    const updated = { ...thread, title: thread.title || text.slice(0, 60), updatedAt: now };
    this.threads = this.threads.map((candidate) => candidate.id === updated.id ? updated : candidate);
    this.eventsByThread.set(threadId, [...(this.eventsByThread.get(threadId) ?? []),
      { kind: "user", runId, text, references: command.references, attachments: command.attachments, timestamp: now }]);
    this.ack(command.id, true, undefined, { demo: true });
    this.emit({ type: "thread", thread: updated });
    this.emit({ type: "user_message", threadId, runId, text, references: command.references, attachments: command.attachments, timestamp: now });
    this.emit({ type: "run_state", runs: [{ threadId, status: "running", runId }] });
    this.emitAgent(threadId, runId, [
      { type: "run_start", model: this.model, reasoningEffort: this.reasoningEffort },
      { type: "turn_start", turn: 1, maxTurns: 2 },
      { type: "model_attempt_start", turn: 1, attempt: 1, attemptId },
      { type: "assistant_delta", turn: 1, attempt: 1, attemptId, text: set ? `I’ll make the other ${DEMO_ICONS.length} shop icons in one go, matched to the coin.` : picture ? "I’ll make a wide night sky for the menu background." : later ? `I’ll make a ${later.name.replace("-icon", "")} icon in the same style as the coin.` : "I’ll make a coin icon to replace the emoji on the currency pill." },
      { type: "tool_call_announced", turn: 1, attempt: 1, attemptId, queueId, index: 0 },
      { type: "tool_call_ready", turn: 1, attempt: 1, attemptId, queueId, index: 0, toolCallId, name: "generate_image" },
      { type: "model_stream_end", turn: 1, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "tool_calls" },
      { type: "approval_requested", turn: 1, toolCallId, approvalId, name: "generate_image", risk: "irreversible",
        ...(connect ? { connect: "chatgpt" as const } : {}),
        summary: cardFor(set
          ? { title: `Generate ${DEMO_ICONS.length} icons with ChatGPT`,
              detail: `Uses your ChatGPT plan's daily image allowance for each one, 3 at a time. Saved as ${DEMO_ICONS.map((icon) => `${icon.name}.png`).join(", ")} in Wright's uploads folder; nothing is uploaded to Roblox. Each is asked to match the style of coin-icon.png.`,
              preview: { language: "text", text: DEMO_ICONS.map((icon) => `${icon.name}.png\n${iconPrompt(icon.name)}. ${DEMO_ICON_RULES}`).join("\n\n") } }
          : { title: `Generate ${picture ? "a picture" : "an icon"} with ChatGPT`,
              detail: `Uses your ChatGPT plan's daily image allowance. The picture is saved as ${String(params.name)}.png in Wright's uploads folder; nothing is uploaded to Roblox.`,
              preview: { language: "text", text: `${String(params.prompt)}${picture ? "" : `. ${DEMO_ICON_RULES}`}` } }) },
    ]);
    this.pendingDemoApproval = { threadId, runId, approvalId, toolCallId, params, image: lower.includes("fail") ? "fail" : "ok", ...(connect ? { connect: true } : {}) };
    this.demoImageDelayMs = lower.includes("slow") ? 32_000 : 6_000;
  }

  private demoImageDelayMs = 6_000;
  private demoIconsMade = 0;
  /** In the ?image=connect preview: whether the pretend ChatGPT subscription has been connected yet. */
  private demoChatGptConnected = false;

  private finishImageDemo(threadId: string, runId: string, toolCallId: string, params: Record<string, unknown>, outcome: "ok" | "fail", durationMs: number): void {
    const attemptId = `${runId}-attempt-2`;
    const file = `${String(params.name)}.png`;
    const picture = params.kind === "picture";
    const ok = outcome === "ok";
    if (Array.isArray(params.images)) {
      // A set: in "fail", the second icon is refused and the rest arrive.
      const items = params.images as Array<{ name: string; prompt: string }>;
      const rows = items.map((item, index) => ok || index !== 1
        ? { name: item.name, ok: true, file: `${item.name}.png`, width: 512, height: 512 }
        : { name: item.name, ok: false, code: "image_generation", error: "ChatGPT did not make the picture: Your request was rejected by the safety system." });
      const good = rows.filter((row) => row.ok);
      const links = good.map((row) => `[${row.file}](chat:${DEMO_ICONS.find((icon) => `${icon.name}.png` === row.file)?.id ?? DEMO_ICON_ID})`);
      const setAnswer = `Demo preview: this is how a set of ${items.length} icons made in one call appears${ok ? "" : ", with one refused"}. Nothing was sent to ChatGPT.\n\n${links.join(" · ")}`;
      this.emitAgent(threadId, runId, [
        { type: "tool_end", turn: 1, toolCallId, ordinal: 1, name: "generate_image", params, ok: true, durationMs,
          preview: `${good.length} of ${items.length} pictures ready`,
          result: { ok: true, display: `${good.length} of ${items.length} pictures ready (${good.length} generated, 0 reused).`,
            data: { files: good.map((row) => row.file), results: rows },
            media: good.map((row) => ({ id: DEMO_ICONS.find((icon) => `${icon.name}.png` === row.file)?.id ?? DEMO_ICON_ID, mediaType: "image/png", bytes: DEMO_ICON.length, width: 512, height: 512, label: row.file })) } },
        { type: "turn_start", turn: 2, maxTurns: 2 },
        { type: "model_attempt_start", turn: 2, attempt: 1, attemptId },
        { type: "assistant_delta", turn: 2, attempt: 1, attemptId, text: setAnswer },
        { type: "model_stream_end", turn: 2, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "stop" },
        { type: "final", turn: 2, text: setAnswer },
        { type: "run_end", completed: true, reason: "completed" },
      ]);
      this.emit({ type: "run_summary", threadId, runId, reason: "completed", iterations: 2 });
      this.emit({ type: "run_state", runs: [] });
      return;
    }
    const mediaId = picture ? "0".repeat(24) : DEMO_ICONS.find((icon) => icon.name === params.name)?.id ?? DEMO_ICON_ID;
    const answer = ok
      ? `Demo preview: this is how a generated ${picture ? "picture" : "icon"} appears. Nothing was sent to ChatGPT.\n\n![${file}](chat:${mediaId})`
      : "Demo preview: this is how a refused picture appears. Nothing was sent to ChatGPT.";
    this.emitAgent(threadId, runId, [
      { type: "tool_end", turn: 1, toolCallId, ordinal: 1, name: "generate_image", params, ok, durationMs,
        preview: ok ? `Generated ${file}` : "ChatGPT did not make the picture.",
        result: ok
          ? { ok: true, display: `Generated ${file} (${picture ? "1024x683" : "512x512, transparent background, trimmed to its subject"}). The picture is attached; look at it before using it.\nChatGPT's daily image allowance: 4% used.`,
              data: { file, kind: picture ? "picture" : "icon" },
              media: [picture
                ? { id: mediaId, mediaType: "image/png", bytes: DEMO_PICTURE.length, width: 640, height: 360, label: file }
                : { id: mediaId, mediaType: "image/png", bytes: DEMO_ICON.length, width: 512, height: 512, label: file }] }
          : { ok: false, code: "image_generation", error: "ChatGPT did not make the picture: Your request was rejected by the safety system." } },
      { type: "turn_start", turn: 2, maxTurns: 2 },
      { type: "model_attempt_start", turn: 2, attempt: 1, attemptId },
      { type: "assistant_delta", turn: 2, attempt: 1, attemptId, text: answer },
      { type: "model_stream_end", turn: 2, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "stop" },
      { type: "final", turn: 2, text: answer },
      { type: "run_end", completed: true, reason: "completed" },
    ]);
    this.emit({ type: "run_summary", threadId, runId, reason: "completed", iterations: 2 });
    this.emit({ type: "run_state", runs: [] });
  }

  private resolveDemoApproval(command: Extract<HostCommand, { type: "resolve_approval" }>): void {
    const pending = this.pendingDemoApproval;
    if (!pending || pending.approvalId !== command.approvalId || pending.threadId !== command.threadId) {
      this.ack(command.id, false, "That request is no longer waiting for an answer.");
      return;
    }
    this.pendingDemoApproval = null;
    this.ack(command.id, true);
    const { threadId, runId, approvalId, toolCallId, params } = pending;
    const approved = command.decision !== "deny";
    if (pending.connect && approved) this.demoChatGptConnected = true;
    if (pending.image && approved) {
      const delay = this.demoImageDelayMs;
      this.emitAgent(threadId, runId, [
        { type: "approval_resolved", turn: 1, toolCallId, approvalId, outcome: "approved" },
        { type: "tool_start", turn: 1, toolCallId, ordinal: 1, name: "generate_image", params },
      ]);
      window.setTimeout(() => this.finishImageDemo(threadId, runId, toolCallId, params, pending.image!, delay), delay);
      return;
    }
    const attemptId = `${runId}-attempt-2`;
    const shop = params.kind === "pass";
    const name = shop ? "change_shop_item" : pending.image ? "generate_image" : "run_luau";
    const answer = shop ? "Demo only. No listing was created and no purchases were made." : approved
      ? "Demo preview: the snippet was approved. Nothing was sent to Studio."
      : pending.connect
        ? "Understood, no picture then. I kept the emoji on the currency pill. Connect ChatGPT whenever you want real icons."
        : "Understood, I left the place as it is. Tell me how you would like to proceed.";
    this.emitAgent(threadId, runId, [
      { type: "approval_resolved", turn: 1, toolCallId, approvalId,
        outcome: command.decision === "deny" ? "denied" : command.decision === "approve_run" ? "approved_run" : "approved" },
      ...(approved ? [{ type: "tool_start" as const, turn: 1, toolCallId, ordinal: 1, name, params }] : []),
      { type: "tool_end", turn: 1, toolCallId, ordinal: 1, name, params, ok: approved, durationMs: approved ? 140 : 0,
        preview: approved ? shop ? answer : "Ran Make a Trees folder." : "The user declined this action.",
        result: approved && shop ? { ok: true, display: answer } : approved
          ? { ok: true, display: "Ran Make a Trees folder.\nReturned: 12", data: { output: [], returned: ["12"] },
              media: [{ id: "0".repeat(24), mediaType: "image/png", bytes: DEMO_PICTURE.length, width: 640, height: 360, label: "Demo picture" }] }
          : { ok: false, code: "permission_denied", error: "The user declined this action, so it did not run." } },
      { type: "turn_start", turn: 2, maxTurns: 2 },
      { type: "model_attempt_start", turn: 2, attempt: 1, attemptId },
      { type: "assistant_delta", turn: 2, attempt: 1, attemptId, text: answer },
      { type: "model_stream_end", turn: 2, attempt: 1, attemptId, durationMs: 0, usage: { ...USAGE, totalTokens: 0, costUsd: 0 }, finishReason: "stop" },
      { type: "final", turn: 2, text: answer },
      { type: "run_end", completed: true, reason: "completed" },
    ]);
    this.emit({ type: "run_summary", threadId, runId, reason: "completed", iterations: 2 });
    this.emit({ type: "run_state", runs: [] });
  }

  private ack(id: string, ok: boolean, error?: string, data?: unknown): void {
    this.emit({ type: "ack", id, ok, error, data });
  }

  private emit(event: HostEvent): void {
    this.dispatchEvent?.(event);
  }
}

let demoHost: DemoHostImpl | null = null;

export function createDemoHost(): DemoHost {
  return (demoHost = new DemoHostImpl());
}

/** Restart the demo backend on another provider, as choosing one in the desktop app does. */
export function switchDemoProvider(provider: DemoProvider): void {
  demoHost?.switchProvider(provider);
}

/** Start the demo's pretend Studio, as "Open Roblox Studio" does in the desktop app. */
export function openDemoStudio(): void {
  demoHost?.openStudio();
}

/** The run report in the ?selftest=1 demo: "unverified" or "failed check" in the message picks the other two endings. */
function demoRunReport(text: string): import("@/protocol/agentEvents").RunReport {
  const lower = text.toLowerCase();
  const scripts = lower.includes("failed check")
    ? { kind: "scripts" as const, status: "failed" as const, changes: 2, check: "playtest output · 1 error", errors: 1, firstError: "ServerScriptService.Coins:14: attempt to index nil with 'Value'", reason: "The playtest after the last script change logged 1 error." }
    : lower.includes("unverified")
      ? { kind: "scripts" as const, status: "unchecked" as const, changes: 2, reason: "Nothing ran the scripts after the last script change." }
      : { kind: "scripts" as const, status: "proven" as const, changes: 2, check: "server snippet", reason: "After the last script change: server snippet." };
  const kinds = [scripts,
    { kind: "ui" as const, status: "proven" as const, changes: 3, check: "playtest screenshot", reason: "After the last UI change: playtest screenshot." },
    { kind: "build" as const, status: "proven" as const, changes: 1, check: "playtest screenshot", reason: "After the last change to the place: playtest screenshot." }];
  return { verdict: scripts.status === "failed" ? "failed" : scripts.status === "proven" ? "verified" : "not_verified", kinds,
    checks: ["screenshot", "screen read in playtest", "UI clicked in playtest", "server snippet", "playtest screenshot"],
    undo: lower.includes("unverified") ? { changes: 6, steps: 3 } : { changes: 6, steps: 1 } };
}

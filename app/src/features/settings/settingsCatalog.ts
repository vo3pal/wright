import { Bell, Blocks, BookOpen, Gamepad2, Palette, SlidersHorizontal, Sparkles, Wrench, type LucideIcon } from "lucide-react";
import { normalizeSettingsSection, type SettingsSection } from "@/state/uiStore";

export type VisibleSettingsSection = Exclude<SettingsSection, "mcp">;

export interface SettingsCategory {
  id: VisibleSettingsSection;
  label: string;
  icon: LucideIcon;
  description: string;
  keywords: string[];
}

export interface SettingsCategoryGroup {
  label: string;
  categories: SettingsCategory[];
}

export const SETTINGS_GROUPS: SettingsCategoryGroup[] = [
  {
    label: "General",
    categories: [
      {
        id: "appearance",
        label: "Appearance",
        icon: Palette,
        description: "Theme, layout, and how the chat and composer look and behave.",
        keywords: ["dark", "light", "mocha", "latte", "theme", "compact", "comfortable", "width", "layout", "chat", "enter", "draft", "scroll", "thoughts", "reasoning", "context", "cost", "meter", "composer", "voice", "microphone", "dictation", "speech"],
      },
      {
        id: "notifications",
        label: "Notifications",
        icon: Bell,
        description: "Choose when background tasks alert you.",
        keywords: ["task", "complete", "attention", "duration", "unfocused", "alert"],
      },
    ],
  },
  {
    label: "Agent",
    categories: [
      {
        id: "providers",
        label: "Providers",
        icon: Sparkles,
        description: "Provider profiles, ChatGPT sign-in, API keys, and custom endpoints.",
        keywords: ["chatgpt", "codex", "openrouter", "openai", "anthropic", "claude", "gemini", "antigravity", "deepseek", "kimi", "zai", "ollama", "lm studio", "local", "api", "key", "sign in", "model"],
      },
      {
        id: "agent",
        label: "Behavior",
        icon: SlidersHorizontal,
        description: "Default access mode, reasoning effort, context switching, checking its work, questions, images, and project rules.",
        keywords: ["agent", "reasoning", "effort", "context", "history", "model", "access", "auto", "read only", "ask first", "rules", "style", "conventions", "verify", "verification", "report", "evidence", "goal", "goals", "question", "questions", "ask", "image", "images", "picture", "icon", "GPT Image", "Nano Banana", "generator"],
      },
      {
        id: "skills",
        label: "Skills",
        icon: BookOpen,
        description: "Guides the agent loads on demand, and your own skills and commands.",
        keywords: ["skills", "guides", "knowledge", "roblox-brain", "ui", "building", "playtest", "debugging", "research", "custom", "folder", "commands", "slash"],
      },
      {
        id: "studio",
        label: "Studio",
        icon: Gamepad2,
        description: "Live bridge status, plugin installation, and setup walkthrough.",
        keywords: ["plugin", "connection", "place", "bridge", "protocol", "host", "roblox", "universe", "install", "mcp", "generators", "mesh", "material", "animation"],
      },
      {
        id: "integrations",
        label: "Extensions",
        icon: Blocks,
        description: "Roblox Cloud, game analytics, shop access and uploads.",
        keywords: ["integrations", "open cloud", "upload", "assets", "key", "vault", "credentials"],
      },
    ],
  },
  {
    label: "System",
    categories: [
      {
        id: "advanced",
        label: "Advanced",
        icon: Wrench,
        description: "Versions, Agent host recovery, Studio bridge diagnostics, and resetting preferences.",
        keywords: ["restart", "backend", "host", "diagnostic", "debug", "resync", "re-sync", "log", "telemetry", "export", "reset", "defaults", "version", "versions", "protocol", "node", "uptime", "about", "bundle", "logs"],
      },
    ],
  },
];

export const SETTINGS_CATEGORIES = SETTINGS_GROUPS.flatMap((group) => group.categories);

export function settingsCategory(section: SettingsSection): SettingsCategory {
  const normalized = normalizeSettingsSection(section) ?? "appearance";
  return SETTINGS_CATEGORIES.find((category) => category.id === normalized) ?? SETTINGS_CATEGORIES[0]!;
}

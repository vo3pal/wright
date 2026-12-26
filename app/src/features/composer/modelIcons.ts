type ModelIdentity = { id: string; provider: string; name: string };

export type BrandAsset = { src: string; monochrome: boolean };
export type BrandRegistry = Map<string, BrandAsset>;

const normalize = (value: string) => value.toLowerCase().replace(/[^a-z0-9]/g, "");

/** Discover the entire installed icon catalog instead of maintaining imports
 * for an allowlist of brands. Prefer square color marks over monochrome marks. */
export function createBrandRegistry(assets: Record<string, string>): BrandRegistry {
  const registry: BrandRegistry = new Map();
  for (const [path, src] of Object.entries(assets)) {
    const filename = path.split("/").at(-1)?.replace(/\.svg$/, "") ?? "";
    if (!filename || /-(?:text|brand)(?:-|$)/.test(filename)) continue;
    const color = filename.endsWith("-color");
    const key = normalize(filename.replace(/-color$/, ""));
    if (color || !registry.has(key)) registry.set(key, { src, monochrome: !color });
  }
  return registry;
}

// Namespace aliases only: every matching catalog slug works without an entry
// here. These bridge OpenRouter author IDs and the icon library's brand names.
// The Claude Code and Codex programs serve one lab's models, so their product
// marks in the library would hide whose model each one is.
const authorAliases: Record<string, string> = {
  anthropic: "claude",
  claudesubscription: "claude",
  claudecode: "claude",
  codex: "openai",
  chatgpt: "openai",
  moonshotai: "kimi",
  bytedanceseed: "bytedance",
  metallama: "meta",
  xai: "grok",
  xiaomi: "xiaomimimo",
  allenai: "ai2",
  arceeai: "arcee",
  cognitivecomputations: "dolphin",
  ibmgranite: "ibm",
  amazon: "aws",
  a21labs: "ai21",
  ai21labs: "ai21",
  liquidai: "liquid",
  inflectionai: "inflection",
  inceptionai: "inception",
  thudm: "zhipu",
  "01ai": "yi",
};

const modelFamilyAliases: Record<string, string> = {
  gpt: "openai", o1: "openai", o3: "openai", o4: "openai",
  glm: "zai", nemotron: "nvidia", llama: "meta",
  codestral: "mistral", devstral: "mistral", mixtral: "mistral",
};

// Providers that serve other companies' models under bare ids: their own mark
// would hide whose model each one is, so the model's family decides first.
const harnessProviders = new Set(["antigravity"]);

function familyBrand(text: string, registry: BrandRegistry): BrandAsset | null {
  // Match whole, leading model tokens only. Broad substring matching gives
  // unrelated models the wrong logo (e.g. "meta" inside another name).
  const tokens = text.toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (let length = tokens.length; length > 0; length--) {
    const token = tokens.slice(0, length).join("");
    const brand = registry.get(modelFamilyAliases[token] ?? token);
    if (brand) return brand;
  }
  return null;
}

export function resolveModelBrand(model: ModelIdentity, registry: BrandRegistry): BrandAsset | null {
  const author = normalize(model.id.includes("/") ? model.id.split("/")[0]! : model.provider);
  const slug = model.id.split("/").at(-1)?.split(":")[0] ?? "";
  if (!model.id.includes("/") && harnessProviders.has(author)) {
    const family = familyBrand(slug, registry) ?? familyBrand(model.name, registry);
    if (family) return family;
  }
  // Keep product marks for these authors without mistaking a third-party
  // fine-tune (e.g. Nous Research's Llama) for its original model author.
  if (author === "google" || author === "gemini") {
    const family = /^gemma(?:-|\d)/i.test(slug) ? "gemma" : "gemini";
    const brand = registry.get(family);
    if (brand) return brand;
  }
  const knownAuthor = registry.get(authorAliases[author] ?? author);
  if (knownAuthor) return knownAuthor;
  // Some catalog names add an organization suffix, such as "Mistral AI".
  const provider = normalize(model.provider);
  const providerBrand = registry.get(authorAliases[provider] ?? provider)
    ?? registry.get(provider.replace(/ai$/, ""));
  return providerBrand ?? familyBrand(slug, registry);
}

export function modelBrandInitials(model: ModelIdentity): string {
  const author = model.id.includes("/") ? model.id.split("/")[0]! : model.provider || model.name;
  const words = author.split(/[^a-z0-9]+/i).filter(Boolean);
  return (words.length > 1 ? `${words[0]![0]}${words[1]![0]}` : author.slice(0, 2)).toUpperCase() || "AI";
}

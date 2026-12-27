import { Fragment, memo, useEffect, useMemo, useState, type ReactNode } from "react";
import type PrismType from "prismjs";

let prismInstance: typeof PrismType | null = null;
let prismPromise: Promise<typeof PrismType> | null = null;

function loadPrism(): Promise<typeof PrismType> {
  if (prismInstance) return Promise.resolve(prismInstance);
  if (!prismPromise) {
    prismPromise = import("./prismRuntime").then((mod) => {
      prismInstance = mod.default;
      return mod.default;
    });
  }
  return prismPromise;
}

const LANGUAGE_ALIASES: Record<string, string> = {
  csharp: "csharp",
  cs: "csharp",
  html: "markup",
  js: "javascript",
  json5: "json",
  jsonc: "json",
  jsx: "jsx",
  lua: "lua",
  luau: "lua",
  md: "markdown",
  plaintext: "plain",
  ps1: "powershell",
  rbxlua: "lua",
  roblox: "lua",
  sh: "bash",
  shell: "bash",
  text: "plain",
  ts: "typescript",
  tsx: "tsx",
  xml: "markup",
  yml: "yaml",
};

function normalizeLanguage(language?: string): string | undefined {
  if (!language) return undefined;
  const normalized = language.toLowerCase().replace(/^language-/, "").trim();
  return LANGUAGE_ALIASES[normalized] ?? normalized;
}

function inferLanguage(code: string): string | undefined {
  const trimmed = code.trim();
  if (!trimmed) return undefined;
  if (/^[{[]/.test(trimmed)) {
    try {
      JSON.parse(trimmed);
      return "json";
    } catch {
      // Streaming JSON is often incomplete. Its opening token is still a
      // better signal than treating tool arguments as plain text.
      if (/^\s*["}\]]|^\s*[{[]\s*["}\]]?/.test(trimmed)) return "json";
    }
  }
  if (/^<\??[A-Za-z!]/.test(trimmed)) return "markup";
  if (/\b(?:game|workspace)\s*[:.]|\bInstance\.new\s*\(|\b(?:local|then|elseif)\b[\s\S]*\bend\b/.test(trimmed)) {
    return "lua";
  }
  if (/\b(?:interface|type)\s+[A-Za-z_$]|\b(?:const|let|function|import|export)\b/.test(trimmed)) {
    return "typescript";
  }
  if (/^(?:def|from|import)\s+\w+|\b(?:None|True|False)\b/.test(trimmed)) return "python";
  if (/^(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER)\b/i.test(trimmed)) return "sql";
  if (/^\s*(?:\$\s+|#!.*\b(?:sh|bash)\b)/.test(trimmed)) return "bash";
  return undefined;
}

function renderTokens(stream: PrismType.TokenStream, keyPrefix: string): ReactNode {
  if (typeof stream === "string") return stream;
  if (Array.isArray(stream)) {
    return stream.map((token, index) => (
      <Fragment key={`${keyPrefix}-${index}`}>{renderTokens(token, `${keyPrefix}-${index}`)}</Fragment>
    ));
  }

  const aliases = (Array.isArray(stream.alias) ? stream.alias : [stream.alias]).filter(
    (alias): alias is string => typeof alias === "string" && /^[a-z0-9_-]+$/i.test(alias),
  );
  return (
    <span className={["token", stream.type, ...aliases].join(" ")}>
      {renderTokens(stream.content, `${keyPrefix}-content`)}
    </span>
  );
}

export const HighlightedCode = memo(function HighlightedCode({
  code,
  language,
  className = "",
}: {
  code: string;
  language?: string;
  className?: string;
}) {
  const resolvedLanguage = normalizeLanguage(language) ?? inferLanguage(code);
  const needsGrammar = Boolean(resolvedLanguage && resolvedLanguage !== "plain");
  const [prism, setPrism] = useState<typeof PrismType | null>(() => prismInstance);

  useEffect(() => {
    if (!needsGrammar || prism) return;
    let cancelled = false;
    void loadPrism().then((loaded) => {
      if (!cancelled) setPrism(loaded);
    });
    return () => { cancelled = true; };
  }, [needsGrammar, prism]);

  const tokens = useMemo(() => {
    if (!prism || !needsGrammar || !resolvedLanguage) return code;
    const grammar = prism.languages[resolvedLanguage];
    return grammar ? prism.tokenize(code, grammar) : code;
  }, [code, needsGrammar, prism, resolvedLanguage]);

  return (
    <code
      className={`syntax-code ${className}`.trim()}
      data-language={resolvedLanguage ?? "plain"}
    >
      {renderTokens(tokens, "syntax")}
    </code>
  );
});

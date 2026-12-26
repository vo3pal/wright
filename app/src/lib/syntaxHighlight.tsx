import { Fragment, memo, useMemo, type ReactNode } from "react";
import Prism from "prismjs";
import "prismjs/components/prism-bash";
import "prismjs/components/prism-c";
import "prismjs/components/prism-cpp";
import "prismjs/components/prism-csharp";
import "prismjs/components/prism-diff";
import "prismjs/components/prism-go";
import "prismjs/components/prism-java";
import "prismjs/components/prism-json";
import "prismjs/components/prism-jsx";
import "prismjs/components/prism-lua";
import "prismjs/components/prism-markdown";
import "prismjs/components/prism-powershell";
import "prismjs/components/prism-python";
import "prismjs/components/prism-rust";
import "prismjs/components/prism-sql";
import "prismjs/components/prism-typescript";
import "prismjs/components/prism-tsx";
import "prismjs/components/prism-yaml";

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

function renderTokens(stream: Prism.TokenStream, keyPrefix: string): ReactNode {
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
  const tokens = useMemo(() => {
    const grammar = resolvedLanguage ? Prism.languages[resolvedLanguage] : undefined;
    return grammar ? Prism.tokenize(code, grammar) : code;
  }, [code, resolvedLanguage]);

  return (
    <code
      className={`syntax-code ${className}`.trim()}
      data-language={resolvedLanguage ?? "plain"}
    >
      {renderTokens(tokens, "syntax")}
    </code>
  );
});

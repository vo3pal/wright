import { Fragment, isValidElement, memo, useEffect, useLayoutEffect, useMemo, useState, type JSX, type ReactNode } from "react";
import { jsx, jsxs } from "react/jsx-runtime";
import { toJsxRuntime, type ExtraProps } from "hast-util-to-jsx-runtime";
import type { RootContent } from "hast";
import "katex/dist/katex.min.css";
import { hostClient } from "@/bridge/client";
import { useThreadsStore } from "@/state/threadsStore";
import { useChatThreadId } from "@/features/chat/ChatContext";
import { ChatFileReference } from "@/features/chat/components/ChatFileReference";
import type { StudioReference } from "@/protocol/messages";
import { ClassIcon } from "./classIcon";
import { HighlightedCode } from "./syntaxHighlight";
import { studioReferencePath } from "./studioReference";
import { chatReferenceId, planHref, safeExternalHref } from "./markdownUrl";
import { openPlanLink } from "@/features/plan/planLinks";
import { useParsedMarkdown } from "./useParsedMarkdown";
import { RichBlock } from "./RichBlock";
import type { Snapshot } from "./richReply";

type Components = {
  [Tag in keyof JSX.IntrinsicElements]?: (props: JSX.IntrinsicElements[Tag] & ExtraProps) => ReactNode;
};

function textContent(children: ReactNode): string {
  if (typeof children === "string" || typeof children === "number") return String(children);
  if (Array.isArray(children)) return children.map(textContent).join("");
  if (isValidElement<{ children?: ReactNode }>(children)) return textContent(children.props.children);
  return "";
}

const proseCell = (children: ReactNode): string => textContent(children).length > 30 ? "min-w-[14em]" : "whitespace-nowrap";

const resolvedClassCache = new Map<string, { className: string; at: number }>();
const classLookupPending = new Map<string, Promise<string>>();

function StudioLink({ path, label, knownClass, selected }: {
  path: string;
  label: string;
  knownClass: string;
  selected?: StudioReference;
}) {
  // The link belongs to the chat it is rendered in, not whichever is focused.
  const ownThreadId = useChatThreadId();
  const projectId = useThreadsStore((state) => {
    const threadId = ownThreadId ?? state.selectedThreadId;
    return state.threads.find((thread) => thread.id === threadId)?.projectId;
  });
  const cacheKey = projectId ? `${projectId}\u0000${path}` : "";
  const [resolvedClass, setResolvedClass] = useState("");

  useEffect(() => {
    if (!cacheKey || (knownClass && knownClass !== "Instance") || !projectId) return;
    const cached = resolvedClassCache.get(cacheKey);
    if (cached && Date.now() - cached.at < 30_000) {
      setResolvedClass(cached.className);
      return;
    }
    let pending = classLookupPending.get(cacheKey);
    if (!pending) {
      pending = hostClient.request({ type: "get_studio_references", projectId, query: path, limit: 30 })
        .then((ack) => {
          if (!ack.ok || !ack.data || typeof ack.data !== "object") return "";
          const items = (ack.data as { items?: StudioReference[] }).items;
          const match = Array.isArray(items) ? items.find((item) => item.path === path) : undefined;
          const className = typeof match?.className === "string" ? match.className : "";
          if (className) resolvedClassCache.set(cacheKey, { className, at: Date.now() });
          return className;
        })
        .catch(() => "")
        .finally(() => classLookupPending.delete(cacheKey));
      classLookupPending.set(cacheKey, pending);
    }
    let mounted = true;
    void pending.then((className) => { if (mounted) setResolvedClass(className); });
    return () => { mounted = false; };
  }, [cacheKey, knownClass, path, projectId]);

  const className = knownClass && knownClass !== "Instance" ? knownClass : resolvedClass;
  return (
    <button
      type="button"
      className="reference-pill reference-pill--assistant reference-pill--actionable transition-colors hover:border-accent/50 hover:bg-accent-tint-strong"
      data-studio-path={path}
      aria-label={`Select ${label.replace(/^@/, "")} in Studio`}
      onClick={() => void hostClient.request({ type: "select_instance", path, dataModelId: selected?.dataModelId, debugId: selected?.debugId, ...(projectId ? { projectId } : {}) })}
    >
      <ClassIcon className={className} size={13} />
      <span className="truncate">@{label.replace(/^@/, "")}</span>
    </button>
  );
}

function markdownComponents(
  studioReferenceClasses: ReadonlyMap<string, string> | undefined,
  studioReferences: readonly StudioReference[] | undefined,
  streaming: boolean,
  reports?: ReadonlyMap<string, Snapshot>,
): Components {
  return {
    img({ src, alt }) {
      const url = typeof src === "string" ? src : "";
      const id = chatReferenceId(url);
      if (id) return <ChatFileReference id={id} label={alt || "Picture"} embed />;
      const external = safeExternalHref(url);
      return external ? <img src={external} alt={alt ?? ""} loading="lazy" className="max-w-full" /> : <span>{alt ?? ""}</span>;
    },
    a({ href, children }) {
      const id = href && chatReferenceId(href);
      if (id) return <ChatFileReference id={id} label={textContent(children)} />;
      const studioPath = href ? studioReferencePath(href) : null;
      if (studioPath) {
        const label = textContent(children).trim() || studioPath.split(".").at(-1) || studioPath;
        const selected = studioReferences?.find((reference) => reference.path === studioPath);
        const className = studioReferenceClasses?.get(studioPath) ?? selected?.className ?? "";
        return <StudioLink key={studioPath} path={studioPath} label={label} knownClass={className} selected={selected} />;
      }
      if (href && planHref(href)) {
        return <button type="button" className="plan-chip" data-tooltip="Open in the plan" onClick={() => openPlanLink(href)}>{children}</button>;
      }
      const safeHref = href ? safeExternalHref(href) : "";
      return safeHref ? (
        <a
          href={safeHref}
          target="_blank"
          rel="noreferrer noopener"
          className="text-accent underline decoration-accent/40 underline-offset-2 hover:decoration-accent"
        >
          {children}
        </a>
      ) : (
        <span>{children}</span>
      );
    },
    blockquote({ children }) {
      return <blockquote className="border-l-2 border-accent/60 pl-3 italic text-muted">{children}</blockquote>;
    },
    code({ className, children }) {
      const value = textContent(children);
      const language = /(?:^|\s)language-([^\s]+)/.exec(className ?? "")?.[1];
      if (language || value.endsWith("\n")) {
        if (streaming) {
          return <code className="syntax-code" data-language={language ?? "plain"}>{value.replace(/\n$/, "")}</code>;
        }
        return <HighlightedCode code={value.replace(/\n$/, "")} language={language} />;
      }
      return (
        <code className="rounded bg-surface px-1 py-0.5 font-mono text-[0.86em] text-secondary">
          {children}
        </code>
      );
    },
    del({ children }) {
      return <del className="text-muted line-through decoration-muted/70">{children}</del>;
    },
    h1({ children }) {
      return <h1 className="pt-1 text-[19px] font-semibold text-primary/85">{children}</h1>;
    },
    h2({ children }) {
      return <h2 className="pt-1 text-[17px] font-semibold text-primary/85">{children}</h2>;
    },
    h3({ children }) {
      return <h3 className="pt-1 text-[15px] font-semibold text-primary/85">{children}</h3>;
    },
    h4({ children }) {
      return <h4 className="pt-1 text-[15px] font-semibold text-primary/85">{children}</h4>;
    },
    h5({ children }) {
      return <h5 className="pt-1 text-[15px] font-semibold text-primary/85">{children}</h5>;
    },
    h6({ children }) {
      return <h6 className="pt-1 text-[15px] font-semibold text-primary/85">{children}</h6>;
    },
    hr() {
      return <hr className="my-3 border-0 border-t border-border-strong/70" />;
    },
    ol({ children }) {
      return <ol className="list-decimal space-y-0.5 pl-5">{children}</ol>;
    },
    strong({ children }) {
      return <strong className="font-semibold text-secondary/90">{children}</strong>;
    },
    pre({ children, node }) {
      const code = node?.children[0];
      if (reports && code?.type === "element" && code.tagName === "code" && Array.isArray(code.properties.className) &&
          code.properties.className.includes("language-wright-v1")) {
        return <RichBlock text={textContent(children)} reports={reports} streaming={streaming} />;
      }
      return (
        <pre className="overflow-x-clip whitespace-pre-wrap wrap-anywhere rounded-lg bg-app p-3 font-mono text-[13px] leading-5 text-primary">
          {children}
        </pre>
      );
    },
    table({ children }) {
      return (
        <div className="overflow-x-auto rounded-lg border border-border-strong/60">
          <table className="markdown-table w-full table-auto border-collapse wrap-break-word text-[13px] leading-5">
            {children}
          </table>
        </div>
      );
    },
    td({ align, children }) {
      return (
        <td
          className={`${proseCell(children)} wrap-break-word border-b border-border-strong/35 px-3 py-2 align-top last:border-b-0`}
          style={{ textAlign: align === "char" ? undefined : align ?? undefined }}
        >
          {children}
        </td>
      );
    },
    th({ align, children }) {
      return (
        <th
          scope="col"
          className={`${proseCell(children)} wrap-break-word border-b border-border-strong/70 px-3 py-2 font-semibold`}
          style={{ textAlign: align === "char" ? undefined : align ?? undefined }}
        >
          {children}
        </th>
      );
    },
    thead({ children }) {
      return <thead className="bg-surface/70 text-primary">{children}</thead>;
    },
    tr({ children }) {
      return <tr className="odd:bg-surface/20">{children}</tr>;
    },
    ul({ children }) {
      return <ul className="list-disc space-y-0.5 pl-5">{children}</ul>;
    },
  };
}

const ParsedBlock = memo(function ParsedBlock({ node, components }: { node: RootContent; components: Components }) {
  return toJsxRuntime({ type: "root", children: [node] }, {
    Fragment, jsx, jsxs, components, ignoreInvalidStyle: true, passKeys: true, passNode: true,
  });
});

export const Markdown = memo(function Markdown({
  text,
  reports,
  className = "",
  streaming = false,
  wordFadeFrom,
  studioReferenceClasses,
  studioReferences,
  reasoning = false,
  onRendered,
}: {
  text: string;
  reports?: ReadonlyMap<string, Snapshot>;
  className?: string;
  /** Avoid reparsing code with Prism until the provider output settles. */
  streaming?: boolean;
  wordFadeFrom?: number;
  /** Verified class metadata for assistant-authored `studio:` links. */
  studioReferenceClasses?: ReadonlyMap<string, string>;
  /** Selected instances that can be linked from plain assistant mentions. */
  studioReferences?: readonly StudioReference[];
  reasoning?: boolean;
  onRendered?: () => void;
}) {
  const { blocks, plainText } = useParsedMarkdown({ text, reasoning, fadeFrom: wordFadeFrom, references: studioReferences });
  useLayoutEffect(() => { onRendered?.(); }, [blocks, plainText, onRendered]);
  const components = useMemo(
    () => markdownComponents(studioReferenceClasses, studioReferences, streaming, reports),
    [streaming, studioReferenceClasses, studioReferences, reports],
  );
  return (
    <div className={`selectable space-y-2 text-[15px] leading-[23px] text-secondary ${className}`.trim()}>
      {plainText ? <p className="whitespace-pre-wrap">{text}</p> : blocks?.map((node, index) =>
        <ParsedBlock key={index} node={node} components={components} />)}
    </div>
  );
});

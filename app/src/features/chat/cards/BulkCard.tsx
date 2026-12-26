/**
 * Bulk change cards:
 * - execute_dop: live in-progress count ("Building… 60/144") →
 *   concise completion summary with Select in Studio.
 * - batch_ops: grouped summary expandable into per-op rows.
 * - create_ui_tree: the real nested hierarchy (16px indents, class icon +
 *   name, row click selects in Studio), with the shared "+N more" sentinel.
 */
import { Fragment, useMemo, useState } from "react";
import {
  Check,
  Circle,
  Code2,
  Crosshair,
  LoaderCircle,
  MoveRight,
  Pencil,
  Plus,
  RotateCcw,
  Trash2,
  X,
} from "lucide-react";
import { hostClient } from "@/bridge/client";
import { useChatProjectId } from "../ChatContext";
import { ClassIcon } from "@/lib/classIcon";
import { usePreferencesStore } from "@/state/preferencesStore";
import { useChatUiStore } from "@/state/chatUiStore";
import { Badge } from "@/ui/Badge";
import { IconButton } from "@/ui/IconButton";
import { OP_DETAIL_SEPARATOR } from "@/state/turnReducer";
import type { BulkCard as BulkCardState, BulkOperation, UiTreeNode } from "@/state/turnReducer";
import { ArtifactFrame } from "../components/ArtifactFrame";
import { StudioLink } from "../components/StudioLink";
import { ToolErrorNotice } from "../components/ToolErrorNotice";

const MAX_TREE_ROWS = 120;

function OperationLabel({ operation }: { operation: BulkOperation }) {
  const path = operation.path;
  const name = path?.split(".").at(-1);
  const at = name ? operation.label.lastIndexOf(name) : -1;
  if (!path || !name || at < 0) return <>{operation.label}</>;
  const disabled = operation.tool === "delete_instance" || operation.rolledBack || operation.ok !== true;
  return <>{operation.label.slice(0, at)}<StudioLink path={path} disabled={disabled}>{name}</StudioLink>{operation.label.slice(at + name.length)}</>;
}

function OperationDetail({ operation }: { operation: BulkOperation }) {
  const disabled = operation.tool === "delete_instance" || operation.rolledBack || operation.ok !== true;
  return <>{operation.detail?.split(OP_DETAIL_SEPARATOR).map((part, index) => {
    const parent = /^(in|to) (.+)$/.exec(part);
    const path = parent?.[2] ?? (operation.path && part.includes(operation.path) ? operation.path : undefined);
    const at = path ? part.indexOf(path) : -1;
    return <Fragment key={index}>
      {index > 0 && ", "}
      {path && at >= 0 ? <>{part.slice(0, at)}<StudioLink path={path} disabled={!parent && disabled}>{path}</StudioLink>{part.slice(at + path.length)}</> : part}
    </Fragment>;
  })}</>;
}

function OperationIcon({ operation }: { operation: BulkOperation }) {
  if (operation.className) return <ClassIcon className={operation.className} size={14} />;
  const Icon = operation.tool === "create_instance" || operation.tool === "create_script" || operation.tool === "create_ui_tree"
    ? Plus
    : operation.tool === "delete_instance"
      ? Trash2
      : operation.tool === "reparent_instance"
        ? MoveRight
        : operation.tool === "patch_script" || operation.tool === "write_script"
          ? Code2
          : Pencil;
  return <Icon size={14} strokeWidth={1.65} className="shrink-0 text-muted" aria-hidden="true" />;
}

interface FlatTreeRow {
  node: UiTreeNode;
  depth: number;
  path: string;
}

function flattenTree(node: UiTreeNode, rootPath: string): FlatTreeRow[] {
  const rows: FlatTreeRow[] = [];
  const visit = (current: UiTreeNode, depth: number, path: string) => {
    rows.push({ node: current, depth, path });
    for (const child of current.children) {
      visit(child, depth + 1, `${path}.${child.name}`);
    }
  };
  // Before Studio confirms creation, `card.path` is the requested parent;
  // afterwards it is the created root's full path. Handle both states, and
  // never duplicate the root name (`StarterGui.Hud.Hud`).
  const rootName = rootPath.split(".").at(-1);
  const resolvedRootPath =
    !rootPath ? node.name : rootName === node.name ? rootPath : `${rootPath}.${node.name}`;
  visit(node, 0, resolvedRootPath);
  return rows;
}

function TreeRow({
  node,
  depth,
  path,
  disabled,
  onSelect,
}: {
  node: UiTreeNode;
  depth: number;
  path: string;
  disabled: boolean;
  onSelect: (path: string) => void;
}) {
  return (
    <button
      type="button"
      disabled={disabled}
      aria-label={`Select ${path} in Studio`}
      onClick={() => onSelect(path)}
      className="flex w-full cursor-pointer items-center gap-1.5 rounded px-1 py-0.5 text-left text-[12.5px] text-secondary hover:bg-surface-hover/50 hover:text-primary disabled:cursor-not-allowed disabled:opacity-50"
      style={{ paddingLeft: `${depth * 16 + 8}px` }}
    >
      <ClassIcon className={node.className} />
      <span className="min-w-0 flex-1 truncate">{node.name}</span>
      <span className="shrink-0 text-[10.5px] text-muted/70">{node.className}</span>
    </button>
  );
}

export function BulkCardView({ card }: { card: BulkCardState }) {
  const projectId = useChatProjectId();
  const defaultView = usePreferencesStore((state) => state.bulkCardDefault);
  const saved = useChatUiStore((state) => state.activities[card.key]);
  const updateActivity = useChatUiStore((state) => state.updateActivity);
  const open = saved?.open ?? (card.status !== "failed" && (card.tool === "batch_ops" ? false : defaultView === "expanded"));
  const [showAllTreeRows, setShowAllTreeRows] = useState(false);
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [selectionInProgress, setSelectionInProgress] = useState<string | null>(null);
  const treeRows = useMemo(
    () => (open && card.tree ? flattenTree(card.tree, card.path ?? "") : []),
    [card.path, card.tree, open],
  );
  const visibleTreeRows = showAllTreeRows ? treeRows : treeRows.slice(0, MAX_TREE_ROWS);
  const hiddenTreeRows = treeRows.length - visibleTreeRows.length;
  const namedTarget = card.path && card.label.includes(card.path) ? card.path : card.path?.split(".").at(-1);
  const targetIndex = namedTarget ? card.label.indexOf(namedTarget) : -1;

  const selectInStudio = (path: string) => {
    if (selectionInProgress) return;
    setSelectionInProgress(path);
    setSelectionError(null);
    void hostClient
      .request({ type: "select_instance", path, ...(projectId ? { projectId } : {}) })
      .then((ack) => {
        if (!ack.ok) setSelectionError(ack.error ?? "Studio could not select this item.");
      })
      .catch((error) => {
        setSelectionError(
          error instanceof Error ? error.message : "Studio could not select this item.",
        );
      })
      .finally(() => setSelectionInProgress(null));
  };

  return (
    <ArtifactFrame
      glyph={card.tool === "create_ui_tree" ? "ui" : "bulk"}
      leadingIcon={card.tool === "create_ui_tree" && card.tree?.className && card.tree.className !== "Instance"
        ? <ClassIcon className={card.tree.className} size={14} />
        : undefined}
      title={card.tool === "create_ui_tree" ? "UI hierarchy" : card.tool === "batch_ops" ? `${card.ops.length || "Grouped"} changes` : "Build"}
      meta={card.path && namedTarget && targetIndex >= 0
        ? <>{card.label.slice(0, targetIndex)}<StudioLink path={card.path} disabled={card.status !== "done"}>{namedTarget}</StudioLink>{card.label.slice(targetIndex + namedTarget.length)}</>
        : card.label}
      interactiveTitle={!!card.path && targetIndex >= 0}
      status={card.status === "running" ? <span className="shimmer-text">Working…</span> : card.status === "failed" ? <span className="text-fail">Failed</span> : undefined}
      open={open}
      onToggle={() => updateActivity(card.key, { open: !open })}
      actions={<>
          {card.instanceCount !== undefined && (
            <Badge>{card.instanceCount} instance{card.instanceCount === 1 ? "" : "s"}</Badge>
          )}
          {card.rolledBack && <Badge tone="fail">rolled back</Badge>}
          {card.indeterminate && <Badge tone="warn">unconfirmed</Badge>}
          {card.status === "done" && card.path && (
            <IconButton
              label={selectionInProgress ? "Selecting in Studio" : "Select in Studio"}
              size="sm"
              disabled={selectionInProgress !== null}
              aria-busy={selectionInProgress !== null}
              onClick={() => selectInStudio(card.path!)}
            >
              {selectionInProgress ? (
                <LoaderCircle size={13} strokeWidth={1.75} className="animate-spin" />
              ) : (
                <Crosshair size={13} strokeWidth={1.75} />
              )}
            </IconButton>
          )}
        </>}
    >

      {card.status === "running" && card.progress?.total !== undefined && (
        <div className="border-t border-surface/40 px-3 py-2">
          <div className="h-1 overflow-hidden rounded-full bg-surface-hover/60">
            <div
              className="h-full bg-accent transition-all"
              style={{
                width: `${Math.min(100, (card.progress.completed / card.progress.total) * 100)}%`,
                transitionDuration: "var(--duration-fast)",
              }}
            />
          </div>
          <div className="pt-1 text-[11px] tabular-nums text-muted">
            {card.progress.completed}/{card.progress.total}
          </div>
        </div>
      )}

      {open && card.tree && (
        <div className="max-h-96 overflow-x-clip overflow-y-auto py-1">
          {visibleTreeRows.map((row) => (
            <TreeRow
              key={row.path}
              node={row.node}
              depth={row.depth}
              path={row.path}
              disabled={selectionInProgress !== null}
              onSelect={selectInStudio}
            />
          ))}
          {hiddenTreeRows > 0 && (
            <button
              type="button"
              onClick={() => setShowAllTreeRows(true)}
              className="w-full cursor-pointer px-3 py-1 text-left text-[11px] text-muted hover:bg-surface/60 hover:text-primary"
            >
              +{hiddenTreeRows} more
            </button>
          )}
          {showAllTreeRows && treeRows.length > MAX_TREE_ROWS && (
            <button
              type="button"
              onClick={() => setShowAllTreeRows(false)}
              className="w-full cursor-pointer px-3 py-1 text-left text-[11px] text-muted hover:bg-surface/60 hover:text-primary"
            >
              Show less
            </button>
          )}
        </div>
      )}

      {open && card.ops.length > 0 && (
        <div className="divide-y divide-[var(--chat-hairline)] py-0.5">
          {card.ops.map((op) => (
            <div
              key={op.id}
              className="flex min-w-0 items-start gap-2.5 px-3 py-2 text-[12.5px] text-secondary"
            >
              <span className="mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center">
                <OperationIcon operation={op} />
              </span>
              <span className="min-w-0 flex-1">
                <span className="block truncate text-primary/90"><OperationLabel operation={op} /></span>
                {op.detail && <span className="block truncate text-[11.5px] text-muted"><OperationDetail operation={op} /></span>}
              </span>
              <span
                className={op.rolledBack ? "mt-0.5 flex items-center gap-1 text-[11px] text-warn" : op.ok === false ? "mt-0.5 text-fail" : op.ok ? "mt-0.5 text-pass" : "mt-0.5 text-muted"}
              >
                {op.rolledBack ? <><RotateCcw size={12} /><span>rolled back</span></> : op.ok === false ? <X size={13} /> : op.ok ? <Check size={13} /> : <Circle size={11} />}
              </span>
            </div>
          ))}
        </div>
      )}

      {card.status === "failed" && card.error && (
        <ToolErrorNotice error={card.error} />
      )}
      {selectionError && (
        <div role="alert" className="border-t border-surface/40 px-3 py-1.5 text-[12px] text-fail">
          {selectionError}
        </div>
      )}
    </ArtifactFrame>
  );
}

import { FileDiff, ListTodo, NotebookText, Target, type LucideIcon } from "lucide-react";
import type { SidePanelKind } from "./layoutModel";

/** Each side panel's icon, on its tab and in a New tab's list. */
export const SIDE_PANEL_ICONS: Record<SidePanelKind, LucideIcon> = { changes: FileDiff, plan: NotebookText, tasks: ListTodo, goal: Target };

/** The app shortcut that shows or hides a side panel (App.tsx), where it has one. */
export const SIDE_PANEL_SHORTCUTS: Partial<Record<SidePanelKind, string>> = { changes: "Ctrl+Shift+G", plan: "Ctrl+Shift+P" };

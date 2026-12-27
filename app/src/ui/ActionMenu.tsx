import { useState, type ReactNode, type RefObject } from "react";
import { MoreHorizontal } from "lucide-react";
import { IconButton } from "./IconButton";
import { Menu, type MenuEntry, type useContextMenu } from "./Menu";

/**
 * The ellipsis button and the row's context menu share one Menu.
 */
export function ActionMenu({
  label,
  tip,
  menuLabel,
  items,
  note,
  error,
  icon,
  emphasized = false,
  triggerClassName = "",
  width = 180,
  side = "below",
  open,
  onOpenChange,
  triggerRef,
  context,
}: {
  label: string;
  /** Tooltip text for the trigger; pass "" to suppress tooltips. */
  tip?: string;
  /** Accessible name of the opened menu. */
  menuLabel: string;
  items: MenuEntry[];
  /** Quiet constraint explainer shown under the items. */
  note?: string | null;
  error?: string | null;
  /** Trigger icon; defaults to the horizontal ellipsis used by list rows. */
  icon?: ReactNode;
  /** Keeps the trigger visible without hover (e.g. the selected row). */
  emphasized?: boolean;
  triggerClassName?: string;
  width?: number;
  side?: "below" | "right";
  open: boolean;
  onOpenChange: (open: boolean) => void;
  triggerRef: RefObject<HTMLButtonElement | null>;
  /** Right-clicking the owning row offers the very same actions. */
  context?: ReturnType<typeof useContextMenu>;
}) {
  const [fromKeyboard, setFromKeyboard] = useState(false);
  return (
    <>
      <IconButton
        ref={triggerRef}
        label={label}
        tip={tip}
        size="sm"
        aria-haspopup="menu"
        aria-expanded={open}
        onClick={(event) => {
          // detail is 0 for Enter/Space activation: highlight the first item then.
          setFromKeyboard(event.detail === 0);
          onOpenChange(!open);
        }}
        className={
          "shrink-0 transition-[opacity,background-color,color] " +
          (emphasized || open ? "opacity-100 " : "opacity-0 group-hover:opacity-100 ") +
          (open ? "text-primary " : "") +
          triggerClassName
        }
      >
        {icon ?? <MoreHorizontal size={15} strokeWidth={1.75} />}
      </IconButton>
      <Menu
        open={open || !!context?.open}
        onClose={() => { context?.close(); onOpenChange(false); }}
        anchor={context?.point ?? triggerRef.current}
        items={items}
        label={menuLabel}
        align="end"
        side={side}
        minWidth={width}
        focusFirst={!context?.open && fromKeyboard}
        note={note}
        error={error}
      />
    </>
  );
}

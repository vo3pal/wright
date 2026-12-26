/**
 * The list that opens above the composer while a message starts with "/":
 * commands by name, or the fixed answers of the command already typed. What
 * the highlighted row does is shown in a tip beside it.
 */
import { useLayoutEffect, useRef, useState } from "react";
import { BookOpen, CornerDownRight, FileText, MessageSquareText, SquareTerminal, type LucideIcon } from "lucide-react";
import type { SlashItem, SlashSource } from "./slashModel";

const SOURCE_TAGS: Partial<Record<SlashSource, string>> = { prompt: "Prompt", custom: "Yours", skill: "Skill" };
const SOURCE_ICONS: Record<SlashSource, LucideIcon> = { app: SquareTerminal, session: SquareTerminal, prompt: MessageSquareText, custom: FileText, skill: BookOpen };
/** Room the tip needs beside the list; without it the description goes in the row. */
const TIP_ROOM = 220;

export function SlashMenu({
  id,
  heading,
  items,
  selectedIndex,
  below,
  onHover,
  onChoose,
}: {
  id: string;
  heading: string;
  items: readonly SlashItem[];
  selectedIndex: number | null;
  /** Open under the composer: there is no room above it. */
  below: boolean;
  onHover: (index: number) => void;
  onChoose: (item: SlashItem) => void;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const list = useRef<HTMLDivElement>(null);
  const [tipTop, setTipTop] = useState<number | null>(null);
  const [inlineDetail, setInlineDetail] = useState(false);

  const placeTip = () => {
    const row = selectedIndex === null ? null : list.current?.querySelector<HTMLElement>(`[data-slash-index="${selectedIndex}"]`);
    const scroller = list.current;
    if (!row || !scroller) { setTipTop(null); return; }
    const top = row.offsetTop - scroller.scrollTop;
    // A row scrolled out of sight has no tip.
    setTipTop(top < -4 || top > scroller.clientHeight - row.offsetHeight + 4 ? null : scroller.offsetTop + top);
  };

  useLayoutEffect(() => {
    const pane = menu.current?.closest<HTMLElement>("[data-chat-pane]") ?? document.body;
    const measure = () => {
      const rect = menu.current?.getBoundingClientRect();
      if (rect) setInlineDetail(pane.getBoundingClientRect().right - rect.right < TIP_ROOM);
    };
    measure();
    window.addEventListener("resize", measure);
    return () => window.removeEventListener("resize", measure);
  }, []);

  useLayoutEffect(() => {
    if (selectedIndex !== null) list.current?.querySelector<HTMLElement>(`[data-slash-index="${selectedIndex}"]`)?.scrollIntoView({ block: "nearest" });
    placeTip();
  }, [items, selectedIndex]);

  const selected = selectedIndex === null ? undefined : items[selectedIndex];
  const tip = selected?.disabled ?? selected?.description;

  return (
    <div ref={menu} id={id} className={`reference-menu slash-menu ${below ? "is-below" : ""}`} role="listbox" aria-label="Commands">
      <div className="composer-menu-heading" aria-hidden="true">{heading}</div>
      <div ref={list} className="slash-list" onScroll={placeTip}>
        {items.map((item, index) => {
          const tag = SOURCE_TAGS[item.source];
          const Icon = item.label.startsWith("/") ? SOURCE_ICONS[item.source] : CornerDownRight;
          return (
            <button
              key={item.key}
              type="button"
              role="option"
              id={`${id}-${index}`}
              data-slash-index={index}
              aria-selected={index === selectedIndex}
              aria-disabled={item.disabled ? true : undefined}
              aria-description={item.disabled ?? item.description}
              onMouseEnter={() => onHover(index)}
              // The editor keeps the keyboard while the list is used.
              onMouseDown={(event) => event.preventDefault()}
              onClick={() => onChoose(item)}
              className={`slash-option ${index === selectedIndex ? "is-active" : ""} ${item.disabled ? "is-unavailable" : ""}`}
            >
              <Icon size={14} strokeWidth={1.7} className="slash-option-icon" aria-hidden="true" />
              <span className="slash-option-name">
                {item.label}
                {item.hint && <span className="slash-option-hint">{item.hint}</span>}
              </span>
              {inlineDetail && <span className="slash-option-detail">{item.disabled ?? item.description}</span>}
              {tag && <span className="slash-option-tag">{tag}</span>}
            </button>
          );
        })}
      </div>
      {!inlineDetail && tip && tipTop !== null && (
        <div className={`slash-tip ${selected?.disabled ? "is-unavailable" : ""}`} style={{ top: tipTop }} aria-hidden="true">{tip}</div>
      )}
    </div>
  );
}

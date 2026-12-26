/**
 * One of the app's own slash commands in the chat: what was typed, as a user
 * message with the command coloured, and the answer under it. It sits between
 * turns and never belongs to one, so a task running above it carries on.
 */
import { memo } from "react";
import { CircleAlert, LoaderCircle } from "lucide-react";
import { CommandList, StatusList } from "@/features/shell/CommandDialogs";
import type { CommandEntry } from "@/state/commandLogStore";

export const CommandExchange = memo(function CommandExchange({ entry }: { entry: CommandEntry }) {
  const gap = entry.text.search(/\s/);
  const name = gap < 0 ? entry.text : entry.text.slice(0, gap);
  const rest = gap < 0 ? "" : entry.text.slice(gap);
  const { result } = entry;

  return (
    <div className="command-exchange chat-turn flex min-w-0 flex-col" data-command-entry={entry.id}>
      <div className="selectable rounded-lg bg-surface px-3.5 py-2.5 text-[15px] leading-[23px] whitespace-pre-wrap text-primary">
        <span className="turn-command">{name}</span>{rest}
      </div>
      <div className="px-3.5">
        {result.kind === "text" ? (
          <div className={`command-answer-line selectable ${result.failed ? "is-failed" : ""}`} role={result.failed ? "alert" : "status"}>
            {result.failed && <CircleAlert size={14} className="mt-[3px] shrink-0" aria-hidden="true" />}
            <span>{result.text}</span>
          </div>
        ) : (
          <div className="command-answer-card">
            {result.kind === "status" ? <>
              <StatusList rows={result.rows} />
              {result.refreshing && <div className="command-answer-refreshing"><LoaderCircle size={11} className="animate-spin" aria-hidden="true" /> Checking plan usage</div>}
            </> : <CommandList />}
          </div>
        )}
      </div>
    </div>
  );
});

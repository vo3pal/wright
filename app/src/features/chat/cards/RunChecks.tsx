/**
 * What a run's evidence supports, shown on request:
 * the turn's "…" menu opens it as "Verification details". A compact table of
 * each kind of work and the check that settled it.
 */
import { Check, CircleDashed, X } from "lucide-react";
import type { RunReport, RunReportKind } from "@/protocol/agentEvents";

const KIND_NAMES: Record<RunReportKind["kind"], string> = { scripts: "Scripts", ui: "UI", build: "Building" };
const KIND_UNITS: Record<RunReportKind["kind"], [string, string]> = { scripts: ["script edit", "script edits"], ui: ["UI edit", "UI edits"], build: ["build edit", "build edits"] };

export function reportTitle(report: RunReport): string {
  return report.verdict === "verified" ? "Verified" : report.verdict === "failed" ? "Check failed" : "Unverified";
}

export function reportTone(report: RunReport): "pass" | "warn" | "fail" {
  return report.verdict === "verified" ? "pass" : report.verdict === "failed" ? "fail" : "warn";
}

/** How many Ctrl+Z presses in Studio take the run back. */
export function undoText(steps: number): string {
  return steps === 1 ? "Ctrl+Z once" : `Ctrl+Z ${steps} times`;
}

const upper = (text: string) => text ? text[0]!.toUpperCase() + text.slice(1) : text;

function value(kind: RunReportKind): string {
  if (kind.status === "proven") return upper(kind.check ?? "Checked");
  if (kind.status === "failed") return upper(kind.check ?? `${kind.errors ?? "Some"} errors`);
  return kind.blocked ? "Blocked" : "Not checked";
}

export function RunChecksPanel({ report }: { report: RunReport }) {
  const tone = reportTone(report);
  const failure = report.kinds.find((kind) => kind.status === "failed" && kind.firstError);
  const blocked = report.kinds.find((kind) => kind.blocked);
  const changes = report.kinds.map((kind) => `${kind.changes} ${KIND_UNITS[kind.kind][kind.changes === 1 ? 0 : 1]}`).join(", ");
  return (
    <div className="run-checks selectable">
      <div className="run-checks-section is-first"><span>Checks</span><span className={`run-checks-verdict is-${tone}`}>{reportTitle(report)}</span></div>
      <dl className="m-0">
        {report.kinds.map((kind) => (
          <div key={kind.kind} className={`run-checks-row is-${kind.status}`} title={kind.reason}>
            <dt>{KIND_NAMES[kind.kind]}</dt>
            <dd>
              <span>{value(kind)}</span>
              {kind.status === "proven" ? <Check size={12} strokeWidth={2} className="run-checks-mark" aria-hidden="true" />
                : kind.status === "failed" ? <X size={12} strokeWidth={2} className="run-checks-mark" aria-hidden="true" />
                : <CircleDashed size={12} strokeWidth={1.8} className="run-checks-mark" aria-hidden="true" />}
            </dd>
          </div>
        ))}
      </dl>
      <div className="run-checks-section"><span>Run</span><span>This turn</span></div>
      <dl className="m-0">
        <div className="run-checks-row"><dt>Changes</dt><dd><span>{changes}</span></dd></div>
        <div className="run-checks-row"><dt>Checks run</dt><dd><span>{report.checks.length}</span></dd></div>
        {report.checks.length > 0 && <div className="run-checks-row"><dt>Last check</dt><dd><span>{upper(report.checks.at(-1)!)}</span></dd></div>}
        {report.undo && report.undo.steps > 0 && (
          <div className="run-checks-row" title="How many times to press Ctrl+Z in Studio to take back everything this run changed.">
            <dt>Undo in Studio</dt><dd><span>{undoText(report.undo.steps)}</span></dd>
          </div>
        )}
      </dl>
      {failure && <p className="run-checks-error">{failure.firstError}</p>}
      {blocked && <p className="run-checks-note">A playtest could not start: {blocked.blocked}</p>}
      <p className="run-checks-note">Only checks made after the last change of each kind count.</p>
    </div>
  );
}

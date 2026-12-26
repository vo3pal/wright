import type { ApprovalSummary, ConnectService, ToolRisk } from "../agent/types.js";

/** `approve_run` also allows this run's later edits; never irreversible ones. */
export type ApprovalAnswer = "approve" | "approve_run" | "deny";

export interface ApprovalRequest {
  approvalId: string;
  runId: string;
  toolCallId: string;
  name: string;
  risk: ToolRisk;
  summary: ApprovalSummary;
  /** The call waits for this sign-in rather than a yes; "approve" means the user connected it. */
  connect?: ConnectService;
}

interface Pending {
  request: ApprovalRequest;
  settle: (answer: ApprovalAnswer) => void;
}

function abortError(reason: unknown): Error {
  const error = new Error(typeof reason === "string" && reason ? reason : "Operation cancelled.");
  error.name = "AbortError";
  return error;
}

/**
 * Holds tool calls that wait for the user. A request settles exactly once: by
 * an answer, or by its run stopping. Nothing here times out into an approval.
 */
export class ApprovalBroker {
  private readonly pending = new Map<string, Pending>();

  request(request: ApprovalRequest, signal: AbortSignal): Promise<ApprovalAnswer> {
    return new Promise((resolve, reject) => {
      if (signal.aborted) { reject(abortError(signal.reason)); return; }
      const onAbort = () => {
        this.pending.delete(request.approvalId);
        reject(abortError(signal.reason));
      };
      signal.addEventListener("abort", onAbort, { once: true });
      this.pending.set(request.approvalId, {
        request,
        settle: (answer) => {
          signal.removeEventListener("abort", onAbort);
          resolve(answer);
        },
      });
    });
  }

  /** False when the request is unknown, already answered, or not this run's. */
  resolve(approvalId: string, runId: string, answer: ApprovalAnswer): boolean {
    const entry = this.pending.get(approvalId);
    if (!entry || entry.request.runId !== runId) return false;
    if (answer === "approve_run" && (entry.request.name === "upload_asset" || entry.request.name === "change_shop_item")) return false;
    // "Allow edits for this run" on an irreversible action approves that one only.
    this.pending.delete(approvalId);
    entry.settle(answer === "approve_run" && entry.request.risk === "irreversible" ? "approve" : answer);
    return true;
  }

  pendingFor(runId: string): ApprovalRequest[] {
    return [...this.pending.values()].filter((entry) => entry.request.runId === runId).map((entry) => entry.request);
  }
}

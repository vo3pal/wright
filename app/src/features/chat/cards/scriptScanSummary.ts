import type { ToolCallState } from "@/state/turnReducer";

export function scriptScanSummary(calls: readonly ToolCallState[]): { label: string; hasIssues: boolean } {
  const singular = calls.length === 1 && calls[0]?.name === "scan_script";
  if (calls.some((call) => call.status === "running" || call.status === "ready")) {
    return { label: singular ? "Scanning script" : "Scanning scripts", hasIssues: false };
  }
  const issueCount = calls.reduce((total, call) => {
    if (call.status !== "done" || !call.result?.ok) return total;
    const data = call.result.data;
    if (!data || typeof data !== "object") return total;
    const count = "totalIssues" in data && typeof data.totalIssues === "number" && Number.isFinite(data.totalIssues)
      ? Math.max(0, data.totalIssues)
      : "issues" in data && Array.isArray(data.issues) ? data.issues.length : 0;
    return total + count;
  }, 0);
  if (issueCount > 0) {
    return { label: `Found ${issueCount} issue${issueCount === 1 ? "" : "s"}`, hasIssues: true };
  }
  if (calls.some((call) => call.status === "failed")) {
    return { label: "Scan could not complete", hasIssues: false };
  }
  return { label: singular ? "Scanned script" : "Scanned scripts", hasIssues: false };
}

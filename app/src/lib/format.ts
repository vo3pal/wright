/** Small shared formatting helpers. */

export function relativeTime(timestamp: number): string {
  const seconds = Math.max(0, Math.floor((Date.now() - timestamp) / 1000));
  if (seconds < 60) return "just now";
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return `${minutes}m ago`;
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return `${hours}h ago`;
  const days = Math.floor(hours / 24);
  if (days < 30) return `${days}d ago`;
  const months = Math.floor(days / 30);
  return `${months}mo ago`;
}

export function relativeTimeLong(timestamp: number, now = Date.now()): string {
  const seconds = Math.max(0, Math.floor((now - timestamp) / 1000));
  if (seconds < 60) return "just now";
  const unit = (value: number, name: string) => `${value} ${name}${value === 1 ? "" : "s"} ago`;
  const minutes = Math.floor(seconds / 60);
  if (minutes < 60) return unit(minutes, "minute");
  const hours = Math.floor(minutes / 60);
  if (hours < 24) return unit(hours, "hour");
  const days = Math.floor(hours / 24);
  if (days < 30) return unit(days, "day");
  return unit(Math.floor(days / 30), "month");
}

export function formatCost(per1M: number | null): string {
  if (per1M === null) return "—";
  if (per1M === 0) return "free";
  if (per1M < 0.01) return `$${per1M.toFixed(4)}`;
  return `$${per1M.toFixed(2)}`;
}

export function formatContextLength(length: number | null): string {
  if (length === null) return "—";
  if (length >= 1_000_000) {
    const millions = length / 1_000_000;
    return `${millions >= 10 ? Math.round(millions) : +millions.toFixed(2)}M`;
  }
  if (length < 1000) return length.toLocaleString();
  return `${Math.round(length / 1000)}k`;
}

/** Compact token count for dense chrome: 512 · 4.2k · 94k · 1.2M. */
export function formatTokens(count: number): string {
  if (count < 1_000) return String(count);
  if (count < 10_000) return `${(count / 1_000).toFixed(1)}k`;
  if (count < 1_000_000) return `${Math.round(count / 1_000)}k`;
  return `${(count / 1_000_000).toFixed(count < 10_000_000 ? 1 : 0)}M`;
}

/** Human-readable duration for a completed provider reasoning trace. */
export function formatReasoningDuration(durationMs: number | undefined): string {
  if (durationMs === undefined) return "Thoughts";
  return `Thought for ${Math.max(1, Math.round(durationMs / 1_000))}s`;
}

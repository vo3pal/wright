import type { ReactNode } from "react";

/** Quiet inline facts (`+8 −1`, `new`, `1 warning`), never button-like pills. */
export function Badge({
  tone = "neutral",
  children,
}: {
  tone?: "neutral" | "accent" | "pass" | "fail" | "warn";
  children: ReactNode;
}) {
  const tones: Record<string, string> = {
    neutral: "text-muted",
    accent: "text-accent",
    pass: "text-pass",
    fail: "text-fail",
    warn: "text-warn",
  };
  return (
    <span
      className={`inline-flex items-center gap-1 px-1 text-[12px] font-normal whitespace-nowrap ${tones[tone]}`}
    >
      {children}
    </span>
  );
}

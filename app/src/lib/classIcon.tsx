/**
 * Roblox class icons from the Vanilla 3 Studio icon pack (200% scale, dark
 * variant; light theme inverts via CSS in base.css). Unknown or future
 * classes intentionally render without a placeholder glyph.
 */
import { useEffect, useState, type ReactNode } from "react";

export function ClassIcon({
  className,
  size = 14,
  fallback = null,
  decorative = false,
}: {
  className: string;
  size?: number;
  fallback?: ReactNode;
  decorative?: boolean;
}) {
  const [missing, setMissing] = useState(false);
  useEffect(() => setMissing(false), [className]);
  if (!className || className === "Instance" || missing) return <>{fallback}</>;
  return (
    <img
      src={`/class-icons/${encodeURIComponent(className)}.png`}
      width={size}
      height={size}
      alt={decorative ? "" : className}
      draggable={false}
      onError={() => setMissing(true)}
      className="class-icon shrink-0"
    />
  );
}

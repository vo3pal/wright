const RADIUS = 6.5;
const CIRCUMFERENCE = 2 * Math.PI * RADIUS;

/** A small ring that fills with a percentage; empty track when the value is unknown. */
export function UsageRing({ percent, tone = "normal", label }: { percent: number | null; tone?: "normal" | "high" | "full"; label?: string }) {
  const fill = percent === null ? 0 : Math.min(100, Math.max(0, percent)) / 100;
  return (
    <span className={`usage-ring is-${tone}`} role={label ? "img" : undefined} aria-label={label} aria-hidden={label ? undefined : true}>
      <svg width="16" height="16" viewBox="0 0 16 16">
        <circle className="usage-ring-track" cx="8" cy="8" r={RADIUS} />
        {percent !== null && (
          <circle className="usage-ring-fill" cx="8" cy="8" r={RADIUS}
            strokeDasharray={CIRCUMFERENCE} strokeDashoffset={CIRCUMFERENCE * (1 - fill)} />
        )}
      </svg>
    </span>
  );
}

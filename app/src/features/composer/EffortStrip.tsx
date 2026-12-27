/**
 * Reasoning effort as one row of choices with a thumb that slides to the
 * current one. Behaves as a radio group: arrow keys move and choose.
 */
import { useState, type CSSProperties, type KeyboardEvent } from "react";
import { Brain, Zap } from "lucide-react";
import type { ReasoningEffort, ServiceTier } from "@/protocol/messages";
import { REASONING_EFFORT_LABELS, REASONING_EFFORT_SHORT_LABELS } from "@/lib/reasoningEffort";

/** Up to this many efforts have room for their full names. */
const FULL_LABEL_LIMIT = 5;

export const SPEED_LABELS: Record<ServiceTier, string> = {
  auto: "Auto", default: "Standard", flex: "Flex", priority: "Fast", ultrafast: "Ultrafast",
};

export function EffortStrip({ value, efforts, disabled, onChange }: {
  value: ReasoningEffort;
  efforts: ReasoningEffort[];
  disabled: boolean;
  onChange: (effort: ReasoningEffort) => void;
}) {
  const compact = efforts.length > FULL_LABEL_LIMIT;
  const label = (effort: ReasoningEffort) =>
    compact || effort === "xhigh" ? REASONING_EFFORT_SHORT_LABELS[effort] : REASONING_EFFORT_LABELS[effort];
  return <ChoiceStrip name="Reasoning effort" value={value} choices={efforts} disabled={disabled} onChange={onChange}
    label={label} description={(effort) => REASONING_EFFORT_LABELS[effort]} />;
}

export function SpeedStrip({ value, tiers, disabled, onChange, unavailable, claude }: {
  value: ServiceTier;
  tiers: ServiceTier[];
  disabled: boolean;
  onChange: (tier: ServiceTier) => void;
  unavailable?: string;
  claude: boolean;
}) {
  const details = {
    auto: "Use the OpenAI project's speed and pricing",
    default: "Normal speed and usage",
    flex: "Lower cost, longer waits. Capacity may be limited.",
    priority: unavailable ?? (claude ? "Uses paid credits even when you have plan usage left. Switching speeds can re-bill chat history."
      : "Faster generation at a higher usage rate"),
    ultrafast: "Fastest generation. Uses substantially more than Fast.",
  };
  return <ChoiceStrip name="Speed" value={value} choices={tiers} disabled={disabled} onChange={onChange}
    blocked={unavailable ? "priority" : undefined} label={(tier) => SPEED_LABELS[tier]}
    description={(tier) => `${SPEED_LABELS[tier]}: ${details[tier]}`} />;
}

function ChoiceStrip<T extends string>({ name, choices, value, disabled, blocked, onChange, label, description }: {
  name: "Reasoning effort" | "Speed";
  choices: T[];
  value: T;
  disabled: boolean;
  blocked?: T;
  onChange: (value: T) => void;
  label: (value: T) => string;
  description: (value: T) => string;
}) {
  const speed = name === "Speed";
  const Icon = speed ? Zap : Brain;
  const index = choices.indexOf(value);
  const ultra = value === "ultra" || value === "ultrafast";
  const [interacted, setInteracted] = useState(false);
  const choose = (next: T) => {
    if (disabled || next === blocked || next === value) return;
    setInteracted(true);
    onChange(next);
  };

  const onKeyDown = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowRight" || event.key === "ArrowDown" ? 1
      : event.key === "ArrowLeft" || event.key === "ArrowUp" ? -1 : 0;
    const available = choices.filter((choice) => choice !== blocked);
    const target = step ? Math.max(0, available.indexOf(value)) + step : event.key === "Home" ? 0 : event.key === "End" ? available.length - 1 : null;
    if (target === null || disabled) return;
    event.preventDefault();
    const next = available[Math.max(0, Math.min(available.length - 1, target))]!;
    choose(next);
    event.currentTarget.querySelector<HTMLElement>(`[role="radio"]:nth-of-type(${choices.indexOf(next) + 1})`)?.focus();
  };

  return (
    <div className={`mp-effort ${ultra ? "is-ultra" : ""} ${interacted ? "was-changed" : ""}`}>
      <Icon size={14} strokeWidth={1.65} className="mp-effort-icon" aria-hidden="true"
        fill={speed && (ultra || value === "priority") ? "currentColor" : "none"} />
      <div role="radiogroup" aria-label={name} aria-disabled={disabled || undefined}
        className={`mp-effort-strip ${choices.length > FULL_LABEL_LIMIT || (speed && choices.length === 5) ? "is-compact" : ""}`}
        style={{ "--count": choices.length, "--index": Math.max(0, index) } as CSSProperties} onKeyDown={onKeyDown}>
        {index >= 0 && <span className="mp-effort-thumb" aria-hidden="true" />}
        {choices.map((choice, position) => (
          <button key={choice} type="button" role="radio" data-effort={speed ? undefined : choice} data-speed={speed ? choice : undefined}
            aria-checked={choice === value} aria-label={speed ? label(choice) : description(choice)}
            aria-description={speed ? description(choice) : undefined} title={speed || label(choice) !== description(choice) ? description(choice) : undefined}
            tabIndex={position === Math.max(0, index) ? 0 : -1} aria-disabled={disabled || choice === blocked || undefined}
            onClick={() => choose(choice)}>
            {label(choice)}
          </button>
        ))}
      </div>
    </div>
  );
}

import {
  createContext,
  isValidElement,
  useContext,
  useRef,
  useState,
  type ButtonHTMLAttributes,
  type ReactNode,
} from "react";
import { ChevronDown } from "lucide-react";
import { Menu } from "@/ui/Menu";
import "./settings.css";

const SettingsSearchContext = createContext("");
const SettingsMatchContext = createContext(false);

function searchableText(value: unknown): string {
  if (typeof value === "string" || typeof value === "number") return String(value);
  if (Array.isArray(value)) return value.map(searchableText).join(" ");
  if (isValidElement(value)) {
    const props = value.props as {
      children?: ReactNode;
      description?: unknown;
      detail?: unknown;
      hint?: unknown;
      keywords?: unknown;
      label?: unknown;
      options?: unknown;
      title?: unknown;
    };
    return [
      props.title,
      props.description,
      props.detail,
      props.label,
      props.hint,
      props.keywords,
      props.options,
      props.children,
    ]
      .map(searchableText)
      .join(" ");
  }
  if (value && typeof value === "object") {
    const option = value as { label?: unknown; detail?: unknown; value?: unknown };
    return [option.label, option.detail, option.value].map(searchableText).join(" ");
  }
  return "";
}

function matchesSearch(query: string, ...values: unknown[]): boolean {
  return values.map(searchableText).join(" ").toLowerCase().includes(query);
}

export function SettingsSearchProvider({ query, children }: { query: string; children: ReactNode }) {
  return (
    <SettingsSearchContext.Provider value={query.trim().toLowerCase()}>
      {children}
    </SettingsSearchContext.Provider>
  );
}

export function SettingsPage({
  title,
  keywords,
  headerAction,
  children,
}: {
  title: string;
  keywords?: string[];
  headerAction?: ReactNode;
  children: ReactNode;
}) {
  const query = useContext(SettingsSearchContext);
  const pageMatches = !!query && matchesSearch(query, title, keywords);
  if (query && !pageMatches && !matchesSearch(query, children)) return null;

  return (
    <div className="settings-page">
      <header className="settings-page-header">
        <div className="settings-page-header-copy">
          <h1 className="settings-page-title">{title}</h1>
        </div>
        {headerAction && <div className="shrink-0">{headerAction}</div>}
      </header>
      <SettingsMatchContext.Provider value={pageMatches}>
        <div className="settings-page-body">{children}</div>
      </SettingsMatchContext.Provider>
    </div>
  );
}

export function SettingsGroup({
  title,
  action,
  flush = false,
  keywords,
  children,
}: {
  title: string;
  action?: ReactNode;
  /** Omit the default row-card container for custom grids or specialized cards. */
  flush?: boolean;
  keywords?: string[];
  children: ReactNode;
}) {
  const query = useContext(SettingsSearchContext);
  const parentMatches = useContext(SettingsMatchContext);
  const groupMatches = parentMatches || (!!query && matchesSearch(query, title, keywords));
  if (query && !groupMatches && !matchesSearch(query, children)) return null;

  return (
    <SettingsMatchContext.Provider value={groupMatches}>
      <section>
        <div className="settings-group-head">
          <div>
            <h2 className="settings-group-title">{title}</h2>
          </div>
          {action && <div className="shrink-0">{action}</div>}
        </div>
        {flush ? children : <div className="settings-card settings-card-rows">{children}</div>}
      </section>
    </SettingsMatchContext.Provider>
  );
}

export function SettingsRow({
  label,
  hint,
  keywords,
  icon,
  disabled = false,
  align = "center",
  footer,
  children,
}: {
  label: string;
  hint?: ReactNode;
  keywords?: string[];
  icon?: ReactNode;
  disabled?: boolean;
  align?: "center" | "start";
  /** Shown across the full width under the label and control, e.g. an inline editor. */
  footer?: ReactNode;
  children?: ReactNode;
}) {
  const query = useContext(SettingsSearchContext);
  const parentMatches = useContext(SettingsMatchContext);
  if (query && !parentMatches && !matchesSearch(query, label, hint, keywords, children, footer)) return null;

  return (
    <div className={`settings-row ${align === "start" ? "is-start" : "is-center"} ${disabled ? "is-disabled" : ""} ${footer ? "has-footer" : ""}`}>
      <div className="settings-row-lead">
        {icon && <span className="settings-row-icon" aria-hidden="true">{icon}</span>}
        <div className="settings-row-copy">
          <div className="settings-row-label">{label}</div>
          {hint && <div className="settings-row-hint">{hint}</div>}
        </div>
      </div>
      {children ? <div className="settings-row-control">{children}</div> : null}
      {footer ? <div className="settings-row-footer">{footer}</div> : null}
    </div>
  );
}

export function Toggle({
  checked,
  onChange,
  label,
  disabled = false,
}: {
  checked: boolean;
  onChange: (checked: boolean) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-label={label}
      aria-checked={checked}
      disabled={disabled}
      onClick={() => onChange(!checked)}
      className="settings-toggle"
    >
      <span aria-hidden="true" className="settings-toggle-track">
        <span className="settings-toggle-thumb" />
      </span>
    </button>
  );
}

export function SegmentedControl<T extends string>({
  value,
  options,
  onChange,
  label,
  disabled = false,
}: {
  value: T;
  options: Array<{ value: T; label: string; icon?: ReactNode }>;
  onChange: (value: T) => void;
  label: string;
  disabled?: boolean;
}) {
  return (
    <div role="group" aria-label={label} className="settings-segmented">
      {options.map((option) => (
        <button
          key={option.value}
          type="button"
          disabled={disabled}
          aria-pressed={value === option.value}
          onClick={() => onChange(option.value)}
          className="settings-segmented-item"
        >
          {option.icon}
          <span>{option.label}</span>
        </button>
      ))}
    </div>
  );
}

export interface SelectOption<T extends string | number> {
  value: T;
  label: string;
  detail?: string;
}

export function SettingsSelect<T extends string | number>({
  value,
  options,
  onChange,
  label,
  disabled = false,
  minWidth,
  className = "",
}: {
  value: T;
  options: Array<SelectOption<T>>;
  onChange: (value: T) => void;
  label: string;
  disabled?: boolean;
  minWidth?: number;
  className?: string;
}) {
  const [open, setOpen] = useState(false);
  const [fromKeyboard, setFromKeyboard] = useState(false);
  const anchor = useRef<HTMLButtonElement>(null);
  const selected = options.find((option) => option.value === value) ?? options[0];

  return (
    <>
      <button
        ref={anchor}
        type="button"
        aria-label={label}
        aria-haspopup="menu"
        aria-expanded={open}
        disabled={disabled}
        onClick={(event) => {
          setFromKeyboard(event.detail === 0);
          setOpen((current) => !current);
        }}
        className={`settings-select-trigger ${open ? "is-open" : ""} ${className}`}
      >
        <span className="settings-select-trigger-label">{selected?.label ?? String(value)}</span>
        <ChevronDown size={14} strokeWidth={1.75} className="settings-select-chevron" aria-hidden="true" />
      </button>
      <Menu
        open={open}
        onClose={() => setOpen(false)}
        anchor={anchor.current}
        label={label}
        align="end"
        minWidth={minWidth ?? 176}
        focusFirst={fromKeyboard}
        items={options.map((option) => ({
          key: String(option.value),
          label: option.label,
          tooltip: option.detail,
          checked: option.value === value,
          onSelect: (close) => {
            close();
            if (option.value !== value) onChange(option.value);
          },
        }))}
      />
    </>
  );
}

export interface SettingsButtonProps extends ButtonHTMLAttributes<HTMLButtonElement> {
  variant?: "secondary" | "primary" | "ghost" | "danger";
  size?: "md" | "sm";
}

export function SettingsButton({
  variant = "secondary",
  size = "md",
  className = "",
  type = "button",
  ...rest
}: SettingsButtonProps) {
  const variantClass = variant === "secondary" ? "" : `is-${variant}`;
  const sizeClass = size === "sm" ? "is-sm" : "";
  return (
    <button
      type={type}
      className={`settings-btn ${variantClass} ${sizeClass} ${className}`}
      {...rest}
    />
  );
}

export function StatusBadge({
  tone = "muted",
  dot = false,
  children,
}: {
  tone?: "pass" | "warn" | "fail" | "accent" | "muted";
  dot?: boolean;
  children: ReactNode;
}) {
  return (
    <span className={`settings-badge is-${tone}`}>
      {dot && <span className="settings-badge-dot" aria-hidden="true" />}
      {children}
    </span>
  );
}

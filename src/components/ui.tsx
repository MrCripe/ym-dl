import { useEffect, useId, useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from "react";
import { createPortal } from "react-dom";

import { ICON_FALLBACK, ICON_NAMES } from "../lib/icons";

const FILLED: CSSProperties = {
  fontVariationSettings: '"FILL" 1, "wght" 500, "GRAD" 0, "opsz" 24',
};

export function Icon({
  name,
  filled = false,
  className = "",
  size,
}: {
  name: string;
  filled?: boolean;
  className?: string;
  size?: number;
}) {
  // A name the bundled subset cannot draw used to print as its own letters.
  // A fallback glyph keeps the layout and says the icon is missing.
  const glyph = ICON_NAMES.has(name) ? name : ICON_FALLBACK;
  return (
    <span
      aria-hidden
      className={`material-symbols-rounded ${className}`.trim()}
      style={{ ...(filled ? FILLED : undefined), ...(size ? { fontSize: size } : undefined) }}
    >
      {glyph}
    </span>
  );
}

/** Material 3 ripple: the visual answer to every click. */
export function useRipple() {
  return (event: React.MouseEvent<HTMLElement>) => {
    const host = event.currentTarget;
    const rect = host.getBoundingClientRect();
    const diameter = Math.max(rect.width, rect.height) * 1.6;
    const ripple = document.createElement("span");
    ripple.className = "ripple";
    ripple.style.width = `${diameter}px`;
    ripple.style.height = `${diameter}px`;
    ripple.style.left = `${event.clientX - rect.left - diameter / 2}px`;
    ripple.style.top = `${event.clientY - rect.top - diameter / 2}px`;
    host.appendChild(ripple);
    window.setTimeout(() => ripple.remove(), 560);
  };
}

type ButtonProps = {
  children?: ReactNode;
  icon?: string;
  variant?: "filled" | "tonal" | "outlined" | "text" | "elevated" | "danger" | "danger-tonal";
  size?: "compact" | "default" | "large";
  block?: boolean;
  disabled?: boolean;
  onClick?: () => void;
  type?: "button" | "submit";
  className?: string;
};

export function Button({
  children,
  icon,
  variant = "filled",
  size = "default",
  block,
  disabled,
  onClick,
  type = "button",
  className = "",
}: ButtonProps) {
  const ripple = useRipple();
  return (
    <button
      type={type}
      className={`btn ${variant} ${size === "default" ? "" : size} ${block ? "block" : ""} ${className}`.trim()}
      disabled={disabled}
      onClick={(event) => {
        ripple(event);
        onClick?.();
      }}
    >
      {icon ? <Icon name={icon} /> : null}
      {children}
    </button>
  );
}

export function IconButton({
  icon,
  label,
  variant = "standard",
  size = "default",
  filled = false,
  disabled,
  onClick,
  className = "",
}: {
  icon: string;
  label: string;
  variant?: "standard" | "filled" | "tonal" | "outlined";
  size?: "default" | "small";
  filled?: boolean;
  disabled?: boolean;
  /// Receives the click, so a caller can anchor a menu at the button.
  onClick?: (event: React.MouseEvent<HTMLButtonElement>) => void;
  className?: string;
}) {
  const ripple = useRipple();
  return (
    <button
      type="button"
      title={label}
      aria-label={label}
      disabled={disabled}
      className={`icon-btn ${variant === "standard" ? "" : variant} ${size === "small" ? "small" : ""} ${className}`.trim()}
      onClick={(event) => {
        ripple(event);
        onClick?.(event);
      }}
    >
      <Icon name={icon} filled={filled} />
    </button>
  );
}

export function TextField({
  label,
  value,
  placeholder,
  onChange,
  type = "text",
  icon,
  trailing,
  hint,
  error,
  autoFocus,
  onEnter,
  disabled,
  quiet = false,
}: {
  label?: string;
  value: string;
  placeholder?: string;
  onChange: (value: string) => void;
  type?: "text" | "password";
  icon?: string;
  trailing?: ReactNode;
  hint?: string;
  error?: string;
  autoFocus?: boolean;
  onEnter?: () => void;
  disabled?: boolean;
  /** Flat variant: a thin ring instead of the filled block, for a field that sits
   *  inside a card and should not read as the loudest thing on the screen. */
  quiet?: boolean;
}) {
  const [focused, setFocused] = useState(false);
  const id = useId();
  return (
    <div
      className={`field ${quiet ? "quiet" : ""} ${focused ? "focused" : ""} ${
        error ? "error" : ""
      }`}
    >
      {label ? <label htmlFor={id}>{label}</label> : null}
      <div className="control">
        {icon ? (
          <span className="leading">
            <Icon name={icon} />
          </span>
        ) : null}
        <input
          id={id}
          // A field with no label still needs a name for a screen reader; the
          // placeholder is not one.
          aria-label={label ?? placeholder}
          type={type}
          value={value}
          placeholder={placeholder}
          disabled={disabled}
          autoFocus={autoFocus}
          spellCheck={false}
          onFocus={() => setFocused(true)}
          onBlur={() => setFocused(false)}
          onChange={(event) => onChange(event.target.value)}
          onKeyDown={(event) => {
            if (event.key === "Enter") onEnter?.();
          }}
        />
        {trailing ? <span className="trailing">{trailing}</span> : null}
      </div>
      {error || hint ? <span className="hint">{error || hint}</span> : null}
    </div>
  );
}

export function Switch({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="switch"
      aria-checked={checked}
      aria-label={label}
      className="switch"
      disabled={disabled}
      onClick={() => onChange(!checked)}
    >
      <span className="track" />
      <span className="thumb" />
    </button>
  );
}

export function Checkbox({
  checked,
  onChange,
  disabled,
  label,
}: {
  checked: boolean;
  onChange: (value: boolean) => void;
  disabled?: boolean;
  label: string;
}) {
  return (
    <button
      type="button"
      role="checkbox"
      aria-checked={checked}
      aria-label={label}
      className="checkbox"
      disabled={disabled}
      onClick={(event) => {
        event.stopPropagation();
        onChange(!checked);
      }}
    >
      <Icon name="check" />
    </button>
  );
}

export function Slider({
  value,
  min,
  max,
  step = 1,
  onChange,
  disabled,
  label,
}: {
  value: number;
  min: number;
  max: number;
  step?: number;
  onChange: (value: number) => void;
  disabled?: boolean;
  label: string;
}) {
  const fill = ((value - min) / Math.max(1, max - min)) * 100;
  return (
    <div className="slider" style={{ ["--fill" as string]: `${fill}%` }}>
      <input
        type="range"
        aria-label={label}
        value={value}
        min={min}
        max={max}
        step={step}
        disabled={disabled}
        onChange={(event) => onChange(Number(event.target.value))}
      />
    </div>
  );
}

/**
 * Segmented control with a sliding indicator.
 *
 * The pill moves between options instead of blinking from one to the next: the
 * position is measured from the selected button, so the transition follows the
 * real width of each label rather than a guess.
 */
export function Segmented<T extends string | number>({
  options,
  value,
  onChange,
}: {
  options: { value: T; label: string }[];
  value: T;
  onChange: (value: T) => void;
}) {
  const group = useRef<HTMLDivElement | null>(null);
  const [pill, setPill] = useState({ left: 0, width: 0, ready: false });

  useLayoutEffect(() => {
    const container = group.current;
    if (!container) return;
    const index = options.findIndex((option) => option.value === value);
    const button = container.querySelectorAll("button")[index];
    if (!button) return;
    // `options` is an inline literal at every call site, so this effect runs on
    // each parent render. Reading offsetLeft forces a layout; keeping the old
    // object when nothing moved stops that from turning into a render loop.
    setPill((previous) =>
      previous.ready && previous.left === button.offsetLeft && previous.width === button.offsetWidth
        ? previous
        : { left: button.offsetLeft, width: button.offsetWidth, ready: true },
    );
  }, [value, options]);

  return (
    <div className="segmented" role="group" ref={group}>
      <span
        className={`segmented-pill${pill.ready ? " ready" : ""}`}
        style={{ transform: `translateX(${pill.left}px)`, width: pill.width }}
        aria-hidden
      />
      {options.map((option) => (
        <button
          key={String(option.value)}
          type="button"
          aria-pressed={option.value === value}
          onClick={() => onChange(option.value)}
        >
          {option.label}
        </button>
      ))}
    </div>
  );
}

export function Badge({
  children,
  tone = "neutral",
  icon,
}: {
  children: ReactNode;
  tone?: "primary" | "secondary" | "error" | "success" | "warning" | "neutral";
  icon?: string;
}) {
  return (
    <span className={`badge ${tone}`}>
      {icon ? <Icon name={icon} filled /> : null}
      {children}
    </span>
  );
}


/**
 * Puts focus inside the dialog on open and back where it was on close.
 *
 * Without it the scrim's Escape handler never fires: it only hears keys while
 * the focus is inside the dialog. Every sheet in the app shares this, so the
 * behaviour is one implementation instead of one per sheet.
 */
export function useModalFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => previous?.focus();
  }, []);

  return ref;
}

/**
 * The dialog shell: a scrim, a focused card, Escape to close.
 *
 * `children` is the card content; the caller keeps its own head and foot so a
 * sheet can lay its actions out the way its content needs.
 */
/// How many sheets are open right now. A sheet that opens another one (the
/// library's menu opens the tag editor) must not clear the marker when the
/// first one unmounts.
let openSheets = 0;

export function Modal({
  label,
  onClose,
  children,
  wide,
}: {
  label: string;
  onClose: () => void;
  children: ReactNode;
  /** A table or a long list needs more room than a form does. */
  wide?: boolean;
}) {
  const card = useModalFocus<HTMLDivElement>();
  // The player bar rises above the scrim while a sheet is open: the sheet is
  // often what started the playback, and a bar buried under the dimming layer
  // cannot be paused. Full-screen pages keep their own higher layer.
  useEffect(() => {
    openSheets += 1;
    document.body.dataset.sheet = "1";
    return () => {
      openSheets -= 1;
      if (openSheets === 0) delete document.body.dataset.sheet;
    };
  }, []);
  return createPortal(
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={label}
      onKeyDown={(event) => event.key === "Escape" && onClose()}
    >
      <div className={"modal-card" + (wide ? " wide" : "")} ref={card} tabIndex={-1}>
        {children}
      </div>
    </div>,
    document.body,
  );
}
export function Progress({ value, indeterminate }: { value: number; indeterminate?: boolean }) {
  return (
    <div className={`progress ${indeterminate ? "indeterminate" : ""}`}>
      <div className="bar" style={{ width: `${Math.min(100, Math.max(0, value))}%` }} />
    </div>
  );
}

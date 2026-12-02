import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { Icon } from "./ui";

/// One row of the menu a click on a track opens.
export type MenuAction = {
  id: string;
  label: string;
  icon: string;
  /// A separator before this row, so related actions stay grouped.
  separated?: boolean;
  disabled?: boolean;
  danger?: boolean;
  onSelect: () => void;
};

/// Where a click landed, in viewport coordinates.
export type MenuAnchor = { x: number; y: number };

/**
 * The menu a click on a library row opens.
 *
 * It is rendered into the body and positioned at the click, because the row
 * lives inside a scroll container: an absolutely positioned menu would be
 * clipped by it. Escape, an outside click or a choice all close it, and the
 * arrow keys walk the enabled rows — a menu that only answers the mouse is the
 * one thing a keyboard user cannot reach.
 */
export default function TrackMenu({
  anchor,
  actions,
  onClose,
  note,
}: {
  anchor: MenuAnchor;
  actions: MenuAction[];
  onClose: () => void;
  /// A sentence above the rows, for a menu that also explains itself.
  note?: string;
}) {
  const ref = useRef<HTMLDivElement>(null);
  const [active, setActive] = useState(() => actions.findIndex((action) => !action.disabled));

  // Placed once, after the first paint: the size is only known then, and a menu
  // opened near the bottom edge has to be flipped instead of running off-screen.
  // The element that had the focus before the menu opened, restored on close: a
  // keyboard user would otherwise be dropped back at the top of the document.
  const previous = useRef<HTMLElement | null>(null);

  useLayoutEffect(() => {
    const element = ref.current;
    previous.current = document.activeElement as HTMLElement | null;
    if (!element) return;
    const rect = element.getBoundingClientRect();
    const left = Math.min(anchor.x, window.innerWidth - rect.width - 8);
    const top = Math.min(anchor.y, window.innerHeight - rect.height - 8);
    element.style.left = String(Math.max(8, left)) + "px";
    element.style.top = String(Math.max(8, top)) + "px";
    element.focus();
  }, [anchor.x, anchor.y]);

  useEffect(() => () => previous.current?.focus?.(), []);

  useEffect(() => {
    const close = (event: MouseEvent) => {
      if (!ref.current?.contains(event.target as Node)) onClose();
    };
    // Captured, so a row click that would open the editor never sees the menu
    // still open underneath it.
    window.addEventListener("mousedown", close, true);
    return () => window.removeEventListener("mousedown", close, true);
  }, [onClose]);

  // Escape is heard on the window, not on the menu: Tab moves the focus to a row,
  // and a handler bound to the container stops hearing anything after that.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") {
        event.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const move = (step: number) => {
    if (!actions.length) return;
    let next = active;
    for (let hop = 0; hop < actions.length; hop += 1) {
      next = (next + step + actions.length) % actions.length;
      if (!actions[next].disabled) {
        setActive(next);
        return;
      }
    }
  };

  const run = (action: MenuAction) => {
    if (action.disabled) return;
    onClose();
    action.onSelect();
  };

  return createPortal(
    <div
      className="track-menu"
      role="menu"
      tabIndex={-1}
      ref={ref}
      style={{ left: anchor.x, top: anchor.y }}
      onKeyDown={(event) => {
        // Escape is handled on the window; the arrows stop here so the player
        // does not also treat them as a seek or a volume change.
        if (event.key === "ArrowDown") {
          event.preventDefault();
          event.stopPropagation();
          move(1);
        } else if (event.key === "ArrowUp") {
          event.preventDefault();
          event.stopPropagation();
          move(-1);
        } else if (event.key === "Enter" || event.key === " ") {
          event.preventDefault();
          const action = actions[active];
          if (action) run(action);
        }
      }}
    >
      {note ? <p className="track-menu-note">{note}</p> : null}
      {actions.map((action, index) => (
        <div key={action.id}>
          {action.separated ? <div className="track-menu-separator" role="separator" /> : null}
          <button
            type="button"
            role="menuitem"
            className={
              "track-menu-item" +
              (index === active ? " active" : "") +
              (action.danger ? " danger" : "")
            }
            disabled={action.disabled}
            onMouseEnter={() => setActive(index)}
            // The keyboard follows the same highlight the mouse does: Enter must
            // run the row the user tabbed to, not the one the arrows left behind.
            onFocus={() => setActive(index)}
            onClick={() => run(action)}
          >
            <Icon name={action.icon} size={18} />
            <span>{action.label}</span>
          </button>
        </div>
      ))}
    </div>,
    document.body,
  );
}

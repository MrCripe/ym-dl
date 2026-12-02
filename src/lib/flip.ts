/// Where the cover was on screen when the player was opened.
///
/// The full-screen player animates its own cover from that rectangle, so the
/// picture looks like it grows out of the small player instead of appearing in
/// place. A module variable is enough: it is written on the click that opens the
/// player and read once, on the next paint.
export type CoverOrigin = { x: number; y: number; width: number; height: number };

let origin: CoverOrigin | null = null;

/// Remembers the rectangle a cover occupied.
function remember(rect: DOMRect | null): void {
  origin = rect
    ? { x: rect.x, y: rect.y, width: rect.width, height: rect.height }
    : null;
}

/// Takes the remembered rectangle, clearing it: the animation runs once.
export function takeCover(): CoverOrigin | null {
  const value = origin;
  origin = null;
  return value;
}

/// Grows `element` out of a rectangle it occupied elsewhere.
///
/// One implementation for every cover that travels: the player bar, the
/// full-screen player and the track page all animate the same way, so the
/// motion reads as one gesture rather than three different ones.
export function growFrom(element: Element | null, from: CoverOrigin | null, duration = 420): void {
  if (!element || !from) return;
  if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
  const to = element.getBoundingClientRect();
  if (!to.width || !from.width) return;
  const scale = from.width / to.width;
  const dx = from.x + from.width / 2 - (to.x + to.width / 2);
  const dy = from.y + from.height / 2 - (to.y + to.height / 2);
  element.animate(
    [
      { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0.5 },
      { transform: "none", opacity: 1 },
    ],
    { duration, easing: "cubic-bezier(0.2, 0, 0, 1)" },
  );
}

/// Remembers where a cover sits right now, straight from the element that was
/// clicked: the click handler is the only place that knows which picture the
/// user pointed at.
export function rememberCoverFrom(element: Element | null): void {
  remember(element?.getBoundingClientRect() ?? null);
}

import { useRef } from "react";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Progress } from "./ui";

/**
 * The position line: click to jump, drag to scrub.
 *
 * A player you can only seek by aiming at a point is a player that makes the
 * user wait out the quiet part. Dragging captures the pointer, so the playhead
 * follows the cursor even when it leaves the bar, and releases it on lift.
 * The clock lives in the store, so the bar and the full-screen player share one
 * slider instead of two that drift apart.
 */
export default function SeekBar({ className = "" }: { className?: string }) {
  const t = useT();
  const time = useApp((state) => state.playTime);
  const length = useApp((state) => state.playLength);
  const seekTo = useApp((state) => state.seekTo);
  const bar = useRef<HTMLDivElement>(null);
  const dragging = useRef(false);
  // A stream that ended, or a file whose length is still unknown, reports a
  // NaN length: the bar then has to draw an empty line, not vanish.
  const safeLength = Number.isFinite(length) && length > 0 ? length : 0;
  const safeTime = Number.isFinite(time) && time > 0 ? Math.min(time, safeLength || time) : 0;
  const percent = safeLength > 0 ? (safeTime / safeLength) * 100 : 0;

  /// Where the cursor sits, as seconds. Clamped: a drag that leaves the bar
  /// must stop at the ends instead of jumping past them.
  const secondsAt = (clientX: number): number | null => {
    const box = bar.current?.getBoundingClientRect();
    if (!box || box.width === 0 || !safeLength) return null;
    const ratio = Math.min(Math.max((clientX - box.left) / box.width, 0), 1);
    return ratio * safeLength;
  };

  const apply = (clientX: number) => {
    const seconds = secondsAt(clientX);
    if (seconds !== null) seekTo(seconds);
  };

  return (
    <div
      ref={bar}
      className={"player-seek " + className}
      role="slider"
      tabIndex={0}
      aria-label={t("lib.seek")}
      aria-valuemin={0}
      aria-valuemax={Math.round(safeLength)}
      aria-valuenow={Math.round(safeTime)}
      onPointerDown={(event) => {
        dragging.current = true;
        // The capture is what keeps the drag alive over the rest of the window;
        // without it a fast drag leaves the bar and the playhead freezes.
        event.currentTarget.setPointerCapture(event.pointerId);
        apply(event.clientX);
      }}
      onPointerMove={(event) => {
        if (dragging.current) apply(event.clientX);
      }}
      onPointerUp={(event) => {
        dragging.current = false;
        if (event.currentTarget.hasPointerCapture(event.pointerId)) {
          event.currentTarget.releasePointerCapture(event.pointerId);
        }
      }}
      onPointerCancel={() => {
        dragging.current = false;
      }}
      onKeyDown={(event) => {
        if (event.key !== "ArrowRight" && event.key !== "ArrowLeft") return;
        event.preventDefault();
        event.stopPropagation();
        const step = event.key === "ArrowRight" ? 5 : -5;
        seekTo(Math.min(Math.max(safeTime + step, 0), safeLength));
      }}
    >
      <Progress value={percent} />
    </div>
  );
}

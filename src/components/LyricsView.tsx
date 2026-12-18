import { useEffect, useMemo, useRef } from "react";
import { useT } from "../lib/i18n";

/// One line of a timed text, with the moment it starts.
export type LyricLine = { at: number; text: string };

/// Reads LRC timings, or returns null when the text carries none.
///
/// A plain text is not an error: many files have words without timings, and the
/// pane then shows them all without a highlight instead of pretending to sync.
export function parseLyrics(text: string): LyricLine[] | null {
  const lines: LyricLine[] = [];
  const pattern = /\[(\d{1,2}):(\d{1,2})(?:[.:](\d{1,3}))?\]/g;
  for (const raw of text.split(/\r?\n/)) {
    pattern.lastIndex = 0;
    const stamps: number[] = [];
    let match = pattern.exec(raw);
    while (match) {
      const minutes = Number(match[1]);
      const seconds = Number(match[2]);
      const fraction = match[3] ? Number(match[3].padEnd(3, "0")) / 1000 : 0;
      stamps.push(minutes * 60 + seconds + fraction);
      match = pattern.exec(raw);
    }
    if (!stamps.length) continue;
    const body = raw.replace(pattern, "").trim();
    for (const at of stamps) lines.push({ at, text: body });
  }
  if (!lines.length) return null;
  return lines.sort((left, right) => left.at - right.at);
}

/**
 * The words of the song.
 *
 * Typography does the work: large type, generous leading, and only the current
 * line at full strength — the rest fade back so the eye has one place to rest.
 * With timings the pane follows the playback; without them the words are simply
 * readable. `compact` is the same pane inside a card, where the scroll belongs to
 * the card rather than to a fixed height.
 */
export default function LyricsView({
  text,
  time,
  offset,
  onOffset,
  compact = false,
}: {
  text: string;
  /// Playback position in seconds.
  time: number;
  /// Seconds added to every timing, so a shifted text can be corrected.
  offset: number;
  onOffset: (offset: number) => void;
  /// Inside a card: no shift controls, no fixed height.
  compact?: boolean;
}) {
  const t = useT();
  const listRef = useRef<HTMLDivElement>(null);
  const lines = useMemo(() => parseLyrics(text), [text]);

  const active = useMemo(() => {
    if (!lines) return -1;
    let index = -1;
    for (let position = 0; position < lines.length; position += 1) {
      if (lines[position].at <= time + offset) index = position;
      else break;
    }
    return index;
  }, [lines, time, offset]);

  // Keep the current line in the middle of the pane. The pane is scrolled, not
  // the element: `scrollIntoView` walks up the ancestors and took the whole track
  // screen with it, which pushed the close button out of the window.
  useEffect(() => {
    if (active < 0) return;
    const pane = listRef.current;
    const element = pane?.querySelector<HTMLElement>("[data-active=true]");
    if (!pane || !element) return;
    const offset =
      element.getBoundingClientRect().top - pane.getBoundingClientRect().top + pane.scrollTop;
    pane.scrollTo({
      top: offset - pane.clientHeight / 2 + element.clientHeight / 2,
      behavior: "smooth",
    });
  }, [active]);

  // Nothing to show, and nothing to say about it: the caller owns the layout,
  // and a note about a missing file in the middle of a screen reads as an error.
  if (!text.trim()) return null;

  return (
    <div className={"lyrics-pane" + (compact ? " compact" : "")}>
      {lines && !compact ? (
        <div className="lyrics-shift">
          <button type="button" onClick={() => onOffset(offset - 0.5)} aria-label={t("player.lyricsEarlier")}>
            −0.5 s
          </button>
          <span className="muted md-body-sm">
            {offset === 0 ? t("player.lyricsSynced") : (offset > 0 ? "+" : "") + offset.toFixed(1) + " s"}
          </span>
          <button type="button" onClick={() => onOffset(offset + 0.5)} aria-label={t("player.lyricsLater")}>
            +0.5 s
          </button>
        </div>
      ) : null}
      <div className="lyrics-lines" ref={listRef}>
        {lines ? (
          lines.map((line, index) => (
            <p
              key={String(index)}
              data-active={index === active}
              className={
                "lyrics-line" +
                (index === active ? " active" : "") +
                (index < active ? " past" : "")
              }
            >
              {line.text || "♪"}
            </p>
          ))
        ) : (
          <p className="lyrics-line plain">{text}</p>
        )}
      </div>
    </div>
  );
}

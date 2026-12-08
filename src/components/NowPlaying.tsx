import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { api } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { levels, sample } from "../lib/beat";
import { rememberCoverFrom, takeCover } from "../lib/flip";
import { Icon, IconButton } from "./ui";
import LyricsView from "./LyricsView";
import SeekBar from "./SeekBar";

/// Whether the user asked the system for less movement.
function reducedMotion(): boolean {
  return window.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
}

/**
 * The now-playing view, opened by a click on the title or the cover of the track
 * that is playing.
 *
 * Rendered into the body, like the dialogs: inside the shell it would be clipped
 * by the shell's own stacking context, and a close button that cannot be clicked
 * is worse than none. The cover grows out of the small player's cover, and the
 * words take the right half only when the track has them - a file without lyrics
 * gets one centred column instead of an empty half.
 */
/// Seconds as m:ss, for the position line.
function clock(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds <= 0) return "0:00";
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

export default function NowPlaying() {
  const t = useT();
  const open = useApp((state) => state.nowPlaying);
  const playing = useApp((state) => state.playing);
  const paused = useApp((state) => state.paused);
  const setPaused = useApp((state) => state.setPaused);
  const playNext = useApp((state) => state.playNext);
  const playPrev = useApp((state) => state.playPrev);
  const shuffle = useApp((state) => state.shuffle);
  const toggleShuffle = useApp((state) => state.toggleShuffle);
  const repeat = useApp((state) => state.repeat);
  const toggleRepeat = useApp((state) => state.toggleRepeat);
  const volume = useApp((state) => state.volume);
  const setVolume = useApp((state) => state.setVolume);
  const setNowPlaying = useApp((state) => state.setNowPlaying);
  // Which way the track changed, so the screen slides the way the music went.
  const step = useApp((state) => state.playStep);
  const progress = useApp((state) => state.playTime);
  const length = useApp((state) => state.playLength);
  // The element reports no duration until the file is parsed, and a stream that
  // ended reports NaN: the tag already knows how long the track is, so the clock
  // shows that instead of 0:00.
  const total = length > 0 ? length : (playing?.durationMs ?? 0) / 1000;
  const canPrev = useApp((state) => state.canPrev());
  const canNext = useApp((state) => state.canNext());
  const [cover, setCover] = useState<string | null>(null);
  const [lyrics, setLyrics] = useState("");
  const [shift, setShift] = useState(0);
  const coverBox = useRef<HTMLDivElement>(null);

  useEffect(() => {
    if (!playing) return;
    let alive = true;
    setCover(null);
    setLyrics("");
    setShift(0);
    // A catalogue row has no file: its picture came with the search response,
    // and there are no words on disk to read.
    if (playing.cover) setCover(playing.cover);
    if (playing.id > 0) {
      api
        .libraryCover(playing.id)
        .then((value) => alive && setCover(value))
        .catch(() => undefined);
      api
        .libraryLyrics(playing.id)
        .then((text) => alive && setLyrics(text))
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [playing?.id]);

  // The cover grows from the small player into its place here. The animation is
  // skipped when the system asks for less movement, and when there is no source
  // rectangle (the player was opened by a keyboard shortcut, not a click).
  useLayoutEffect(() => {
    if (!open) return;
    const element = coverBox.current;
    const from = takeCover();
    if (!element || !from || reducedMotion()) return;
    const to = element.getBoundingClientRect();
    if (!to.width || !from.width) return;
    const scale = from.width / to.width;
    const dx = from.x + from.width / 2 - (to.x + to.width / 2);
    const dy = from.y + from.height / 2 - (to.y + to.height / 2);
    element.animate(
      [
        { transform: `translate(${dx}px, ${dy}px) scale(${scale})`, opacity: 0.35 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 420, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
  }, [open]);

  // The backdrop is driven from the analyser in an animation frame and written
  // straight into CSS variables: a state update per frame would re-render the
  // lyrics sixty times a second.
  useEffect(() => {
    if (!open) return;
    let frame = 0;
    const tick = () => {
      sample();
      const root = document.documentElement;
      root.style.setProperty("--beat-bass", levels.bass.toFixed(3));
      root.style.setProperty("--beat-mid", levels.mid.toFixed(3));
      root.style.setProperty("--beat-high", levels.high.toFixed(3));
      root.style.setProperty("--beat-kick", levels.kick.toFixed(3));
      frame = requestAnimationFrame(tick);
    };
    frame = requestAnimationFrame(tick);
    return () => {
      cancelAnimationFrame(frame);
      // The variables belong to the page while it is open; leaving them set would
      // keep the rest of the app tinted by the last track.
      for (const name of ["--beat-bass", "--beat-mid", "--beat-high", "--beat-kick"]) {
        document.documentElement.style.removeProperty(name);
      }
    };
  }, [open]);

  // Escape closes it, like any other overlay.
  useEffect(() => {
    if (!open) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      setNowPlaying(false);
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [open, setNowPlaying]);

  if (!open || !playing) return null;

  // No words: one centred column. An empty right half next to a cover reads as a
  // broken screen, which is exactly what it was.
  const hasLyrics = lyrics.trim().length > 0;

  return createPortal(
    <div
      className={"now-playing" + (hasLyrics ? "" : " centered")}
      role="dialog"
      aria-modal="true"
      aria-label={t("player.nowPlaying")}
    >
      <div className="now-playing-glow" aria-hidden />
      {cover ? <img className="now-playing-bg" src={cover} alt="" aria-hidden /> : null}
      <div className="now-playing-top">
        <button
          type="button"
          className="now-playing-close"
          onClick={() => {
            // Leave the cover's rectangle behind, so the small player can grow
            // its own picture out of it: closing is the opening animation run
            // backwards.
            rememberCoverFrom(coverBox.current);
            setNowPlaying(false);
          }}
          aria-label={t("player.closeNowPlaying")}
          title={t("player.closeNowPlaying")}
        >
          <Icon name="close" />
        </button>
        {/* The level belongs to the screen, the way every desktop player puts it
            in a corner: the bar's copy is hidden behind this overlay. */}
        <div className="now-playing-volume">
          <Icon name="volume_up" size={20} />
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(volume * 100)}
            aria-label={t("player.volume")}
            onChange={(event) => setVolume(Number(event.target.value) / 100)}
          />
        </div>
      </div>

      {/* Keyed by the track: a new one remounts the column, which is what
          replays the slide. */}
      <div
        key={playing.id}
        className={
          "now-playing-body" +
          (step > 0 ? " slide-next" : step < 0 ? " slide-prev" : "")
        }
      >
        <div className="now-playing-left">
          <div className="now-playing-cover" ref={coverBox}>
            {cover ? <img src={cover} alt="" decoding="async" /> : <Icon name="album" size={72} />}
          </div>
          <h1 className="now-playing-title">{playing.title}</h1>
          <p className="now-playing-meta">
            {[playing.artist, playing.album].filter(Boolean).join(" · ")}
          </p>
        </div>

        {hasLyrics ? (
          <div className="now-playing-right">
            <LyricsView text={lyrics} time={progress} offset={shift} onOffset={setShift} />
          </div>
        ) : null}
      </div>

      {/* The transport is its own row across the whole window: it has to be in
          the same place whether the track has words or not, and a control that
          jumps sideways on every other track is a control you chase. */}
      <div className="now-playing-footer">
        <div className="now-playing-progress">
          <span className="lib-duration">{clock(progress)}</span>
          <SeekBar />
          <span className="lib-duration">{clock(total)}</span>
        </div>
        <div className="now-playing-controls">
          {/* Solid glyph and a tinted button when the order is shuffled: the
              outline icon alone was the same in both states, which is what made
              the mode unreadable. */}
          <IconButton
            icon="shuffle"
            filled={shuffle}
            label={shuffle ? t("player.shuffleOff") : t("player.shuffleOn")}
            variant={shuffle ? "tonal" : "standard"}
            onClick={toggleShuffle}
          />
          <IconButton icon="skip_previous" label={t("lib.prev")} disabled={!canPrev} onClick={playPrev} />
          <IconButton
            icon={paused ? "play_arrow" : "pause"}
            label={paused ? t("lib.play") : t("lib.pause")}
            variant="filled"
            onClick={() => setPaused(!paused)}
          />
          <IconButton
            icon="skip_next"
            label={t("lib.next")}
            disabled={!canNext && !repeat}
            onClick={playNext}
          />
          {/* A repeat glyph, not a refresh one: the arrow-in-a-circle read as
              "reload the page" and said nothing about the playback order. */}
          <IconButton
            icon="repeat"
            filled={repeat}
            label={repeat ? t("player.repeatOff") : t("player.repeatOn")}
            variant={repeat ? "tonal" : "standard"}
            onClick={toggleRepeat}
          />
        </div>
      </div>

    </div>,
    document.body,
  );
}

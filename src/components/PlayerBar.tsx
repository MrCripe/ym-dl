import { useEffect, useLayoutEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { api } from "../lib/api";
import { onSeek, useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Icon, IconButton } from "./ui";
import LyricsView from "./LyricsView";
import SeekBar from "./SeekBar";
import { attach } from "../lib/beat";
import { growFrom, rememberCoverFrom, takeCover } from "../lib/flip";

/** Seconds as m:ss, for the player bar. */
function clock(ms: number): string {
  if (!ms) return "0:00";
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/// What kind of audio a path holds, for the blob the player hands the webview.
function audioMime(path: string): string {
  const lower = path.toLowerCase();
  if (lower.endsWith(".flac")) return "audio/flac";
  if (lower.endsWith(".m4a") || lower.endsWith(".mp4")) return "audio/mp4";
  if (lower.endsWith(".ogg") || lower.endsWith(".opus")) return "audio/ogg";
  return "audio/mpeg";
}

/**
 * Playback bar.
 *
 * The file is served through Tauri's asset protocol rather than a blob: a FLAC
 * track is tens of megabytes, and `convertFileSrc` lets the webview stream it
 * with range requests instead of reading the whole thing into memory.
 */
export default function PlayerBar() {
  const t = useT();
  const playing = useApp((state) => state.playing);
  const setPlaying = useApp((state) => state.setPlaying);
  const audio = useRef<HTMLAudioElement | null>(null);
  // The picture the full-screen player grows from.
  const coverRef = useRef<HTMLButtonElement | null>(null);
  // The clock lives in the store: the full-screen player and the lyrics read the
  // same numbers the bar shows.
  const progress = useApp((state) => state.playTime);
  const duration = useApp((state) => state.playLength);
  const setProgress = useApp((state) => state.setPlayTime);
  const setDuration = useApp((state) => state.setPlayLength);
  const shuffleOrder = useApp((state) => state.shuffleOrder);
  const [cover, setCover] = useState<string | null>(null);
  const [queueOpen, setQueueOpen] = useState(false);
  const [lyricsShift, setLyricsShift] = useState(0);
  // The list leaves the text out, so the player asks for the words of the track
  // it is about to show.
  const [lyrics, setLyrics] = useState("");
  // Paused lives in the store: the bar is mounted once in the shell, but the
  // user's choice must not reset when they switch screens.
  const paused = useApp((state) => state.paused);
  const setPaused = useApp((state) => state.setPaused);
  // The level is remembered across launches, so the next track starts at the
  // volume the user left the app on.
  const volume = useApp((state) => state.volume);
  const setVolume = useApp((state) => state.setVolume);
  const lyricsOpen = useApp((state) => state.lyricsOpen);
  const toggleLyrics = useApp((state) => state.toggleLyrics);
  const shuffle = useApp((state) => state.shuffle);
  const toggleShuffle = useApp((state) => state.toggleShuffle);
  const setNowPlaying = useApp((state) => state.setNowPlaying);
  const nowPlaying = useApp((state) => state.nowPlaying);
  const repeat = useApp((state) => state.repeat);
  const playStep = useApp((state) => state.playStep);
  // The names slide sideways on a track change, the way the list does.
  const namesRef = useRef<HTMLButtonElement | null>(null);
  const playlist = useApp((state) => state.playlist);
  const playQueue = useApp((state) => state.playQueue);
  const playIndex = useApp((state) => state.playIndex);
  // A second click on the same row has to restart the track, and `playing` alone
  // cannot tell that click apart from a re-render.
  const playNonce = useApp((state) => state.playNonce);
  const playNext = useApp((state) => state.playNext);
  const playPrev = useApp((state) => state.playPrev);
  // Both selectors live in the store, so the bar and the full-screen player
  // cannot disagree about what the arrows can do.
  const canPrev = useApp((state) => state.canPrev());
  const canNext = useApp((state) => state.canNext());
  const [error, setError] = useState(false);

  useEffect(() => {
    const element = audio.current;
    if (!element || !playing) return;
    let alive = true;
    let blobUrl = "";
    setError(false);
    setProgress(0);
    // The duration belongs to the previous track until the new one loads.
    setDuration(0);
    const start = async () => {
      // A library row carries its file; a catalogue row (a search result, an
      // album, an artist page) has no file yet, and the preview copy is fetched
      // on the first play. Same bar either way, which is the point.
      let file = playing.path;
      if (!file) {
        try {
          file = await api.previewAudio(playing.trackId);
        } catch (error) {
          if (alive) {
            setError(true);
            setPaused(true);
          }
          return;
        }
      }
      if (!alive) return;
      // The file, not its asset URL: streaming it stalled a few seconds in - the
      // webview's own source stopped asking for the rest of the track - so the
      // sound died halfway through. One read per track costs a few dozen
      // megabytes and plays to the end, with seeking that works.
      let source = convertFileSrc(file);
      try {
        const bytes = await api.trackAudio(file);
        if (!alive) return;
        blobUrl = URL.createObjectURL(new Blob([bytes], { type: audioMime(file) }));
        source = blobUrl;
      } catch {
        // Unreadable through the command: the asset protocol still gets a chance,
        // and the bar reports a failure if that does not work either.
      }
      element.src = source;
      // Starting a track is an explicit click on its row, so it plays; a pause
      // the user asked for is kept. Read live: the fetch above may have taken a
      // moment, and a pause pressed meanwhile must win.
      if (useApp.getState().paused) return;
      element.play().then(
        () => undefined,
        () => {
          // Autoplay and unreadable files both land here; the bar says so instead
          // of looking like a click that did nothing.
          if (alive) {
            setError(true);
            setPaused(true);
          }
        },
      );
    };
    void start();
    return () => {
      alive = false;
      element.pause();
      element.removeAttribute("src");
      // The blob is the only reference to that track's bytes: without this the
      // memory of every played file stays alive until the window closes.
      if (blobUrl) URL.revokeObjectURL(blobUrl);
    };
    // `paused` is read above but must not restart the track when it changes, so
    // it is deliberately left out: a pause is handled by the audio element.
  }, [playing, playNonce]);

  // The analyser sits on the same element the sound comes out of, so the
  // backdrop moves with the real audio and not with a guess from the clock.
  // The element only exists while something is playing: the bar renders nothing
  // otherwise. Attaching on the track change is what wires the new element, and
  // `attach` remembers the pairing so a re-render does not try to wire it twice.
  useEffect(() => {
    const audioElement = audio.current;
    if (!audioElement) return;
    return attach(audioElement);
  }, [playing]);

  // The track changed by stepping: the names come in from the side it came
  // from, so "next" and "previous" read as directions.
  useEffect(() => {
    if (!playStep) return;
    const element = namesRef.current;
    if (!element) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const shift = playStep > 0 ? 32 : -32;
    element.animate(
      [
        { transform: "translateX(" + shift + "px)", opacity: 0 },
        { transform: "none", opacity: 1 },
      ],
      { duration: 220, easing: "cubic-bezier(0.2, 0, 0, 1)" },
    );
    // `playNonce` is what tells two clicks on the same row apart.
  }, [playNonce, playStep]);

  // Closing the full-screen player shrinks its cover back into this bar: the
  // overlay leaves its rectangle behind and the picture here grows out of it,
  // so closing is the opening animation run backwards.
  useLayoutEffect(() => {
    if (nowPlaying) return;
    growFrom(coverRef.current, takeCover(), 380);
  }, [nowPlaying]);

  // A seek asked for anywhere else lands on the element here, which owns it.
  useEffect(() => onSeek((seconds) => {
    const element = audio.current;
    if (!element) return;
    element.currentTime = seconds;
    setProgress(seconds);
  }), [setProgress]);

  // The element follows the stored level, including after a track change: a new
  // source resets `volume` to the element default.
  useEffect(() => {
    if (audio.current) audio.current.volume = volume;
  }, [volume, playing, playNonce]);

  // The cover is read from the file once per track. The picture is embedded in
  // the tag block, so there is nothing to fetch over the network.
  useEffect(() => {
    setCover(null);
    setLyricsShift(0);
    setLyrics("");
    if (!playing) return;
    let alive = true;
    // A catalogue row has no file to read: its picture came with the search
    // response, and its words are not on disk either.
    if (playing.cover) {
      setCover(playing.cover);
    } else if (playing.id > 0) {
      api
        .libraryCover(playing.id)
        .then((value) => {
          if (alive) setCover(value);
        })
        .catch(() => undefined);
    }
    if (playing.id > 0) {
      api
        .libraryLyrics(playing.id)
        .then((text) => {
          if (alive) setLyrics(text);
        })
        .catch(() => undefined);
    }
    return () => {
      alive = false;
    };
  }, [playing]);

  // Pause is a store flag, and this is the one place that turns it into sound.
  // Without it a pause asked for anywhere else - the row, the track page, the
  // full-screen player - only changed the icon while the audio kept playing.
  useEffect(() => {
    const element = audio.current;
    if (!element || !playing) return;
    if (paused) {
      element.pause();
    } else if (element.paused) {
      void element.play().catch(() => setError(true));
    }
  }, [paused, playing, playNonce]);

  const toggle = () => setPaused(!paused);

  /** Moves the playhead, keeping it inside the track. */
  const nudge = (seconds: number) => {
    const element = audio.current;
    if (!element) return;
    const limit = element.duration || 0;
    element.currentTime = Math.min(Math.max(element.currentTime + seconds, 0), limit);
    setProgress(element.currentTime);
  };

  // Keyboard control, the way every desktop player has it. The handler ignores
  // typing in a field and combinations the system already owns, so a search box
  // and a browser shortcut keep working.
  useEffect(() => {
    if (!playing) return;
    const onKey = (event: KeyboardEvent) => {
      if (event.metaKey || event.ctrlKey || event.altKey) return;
      const target = event.target as HTMLElement | null;
      if (target) {
        const tag = target.tagName;
        if (tag === "INPUT" || tag === "TEXTAREA" || tag === "SELECT" || target.isContentEditable) {
          return;
        }
        // A dialog or the row menu owns the keyboard while it is open: the
        // arrows move its selection and Space activates its row. Playing a
        // track on the same keystroke would be a second action nobody asked for.
        if (target.closest('[role="dialog"], [role="menu"]')) {
          return;
        }
        // A click on plain text inside a dialog leaves the focus on the body, so
        // the check above cannot see it: an open dialog owns the keyboard
        // regardless of where the focus went.
        // The full-screen player is a dialog too, and it is where these keys are
        // most wanted: it is excluded, every other overlay still owns them.
        if (document.querySelector('[role="dialog"]:not(.now-playing)')) {
          return;
        }
        // A focused button already answers Space and Enter itself.
        if (tag === "BUTTON" || tag === "A") {
          return;
        }
      }
      switch (event.key) {
        case " ":
          event.preventDefault();
          // Read at the keystroke, not from the closure: a pause made with the
          // mouse would otherwise leave this handler toggling the old value, and
          // Space could never resume.
          setPaused(!useApp.getState().paused);
          break;
        case "ArrowRight":
          event.preventDefault();
          nudge(5);
          break;
        case "ArrowLeft":
          event.preventDefault();
          nudge(-5);
          break;
        case "ArrowUp":
          event.preventDefault();
          setVolume(volume + 0.05);
          break;
        case "ArrowDown":
          event.preventDefault();
          setVolume(volume - 0.05);
          break;
        case "n":
        case "N":
          playNext();
          break;
        case "p":
        case "P":
          playPrev();
          break;
        case "l":
        case "L":
          toggleLyrics();
          break;
        default:
          break;
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [playing, volume, setVolume, playNext, playPrev, toggleLyrics, setPaused]);

  if (!playing) return null;

  return (
    <>
      <div className="player-panels">
      {queueOpen ? (
        <div className="player-queue animate-in">
          <div className="player-queue-head">
            <span className="md-body-sm muted">
              {t("player.queue", {
                count:
                  playQueue.length +
                  (shuffle ? shuffleOrder.length : Math.max(0, playlist.length - playIndex - 1)),
              })}
            </span>
            <IconButton
              icon="close"
              label={t("player.closeQueue")}
              size="small"
              onClick={() => setQueueOpen(false)}
            />
          </div>
          <div className="player-queue-list">
            {/* What actually plays next: the explicit queue first, then the rest
                of the list the current track came from. */}
            {(shuffle ? [...playQueue, ...shuffleOrder] : [...playQueue, ...playlist.slice(playIndex + 1)]).map((entry, index) => (
              <button
                key={`${entry.id}-${index}`}
                type="button"
                className="player-queue-row"
                onClick={() => {
                  // The queued row is not part of the list the current track came
                  // from, so it has to be handed over with its own neighbours:
                  // otherwise "next" walks a list that does not contain it.
                  const rest = [...playQueue, ...playlist.slice(playIndex + 1)];
                  // The new list starts with the clicked track: `setPlaying` looks
                  // the row up in it, and a list without it leaves the player with
                  // no next and no previous.
                  useApp.setState({
                    playQueue: rest.filter((queued) => queued.id !== entry.id),
                  });
                  setPlaying(entry, [entry, ...rest.filter((queued) => queued.id !== entry.id)]);
                }}
              >
                <span className="player-queue-index">{index + 1}</span>
                <span className="lib-names">
                  <span className="lib-title">{entry.title || t("lib.untitled")}</span>
                  <span className="lib-meta">
                    {[entry.artist, entry.album].filter(Boolean).join(" · ")}
                  </span>
                </span>
                <span className="lib-duration">{clock(entry.durationMs)}</span>
              </button>
            ))}
          </div>
        </div>
      ) : null}

      {lyricsOpen ? (
        <div className="player-lyrics animate-in">
          <div className="player-lyrics-head">
            <span className="md-body-sm muted">{t("player.lyrics")}</span>
            <IconButton
              icon="close"
              label={t("player.closeLyrics")}
              size="small"
              onClick={toggleLyrics}
            />
          </div>
          <LyricsView
            text={lyrics}
            time={progress}
            offset={lyricsShift}
            onOffset={setLyricsShift}
          />
        </div>
      ) : null}
      </div>

      <div className="player-bar animate-in">
        {/* A cross-origin media element feeds the analyser silence, and the
            asset protocol already answers with the app's origin in
            Access-Control-Allow-Origin, so asking for a CORS load is what makes
            the beat backdrop hear the track. */}
        <audio
          crossOrigin="anonymous"
          ref={audio}
          onTimeUpdate={(event) => setProgress(event.currentTarget.currentTime)}
          onLoadedMetadata={(event) => setDuration(event.currentTarget.duration || 0)}
          // The next track starts on its own; at the end of the list the player
          // just stops, which is what a plain player does.
          onEnded={() => {
            // Repeat keeps the list going from its first track; without it the
            // player stops, which is what a plain player does.
            if (canNext || repeat) {
              playNext();
            } else {
              setPaused(true);
            }
          }}
          onError={() => setError(true)}
        />
        <button
          ref={coverRef}
          type="button"
          className="player-cover"
          onClick={() => {
            rememberCoverFrom(coverRef.current);
            setNowPlaying(true);
          }}
          aria-label={t("player.showNowPlaying")}
        >
          {cover ? (
            <img src={cover} alt="" decoding="async" />
          ) : (
            <Icon name="music_note" size={18} />
          )}
        </button>
        {/* The glyph changes with the mode, not just its colour: a button that
            looks the same in both states is a button nobody can read. */}
        <IconButton
          icon="shuffle"
          label={shuffle ? t("player.shuffleOff") : t("player.shuffleOn")}
          size="small"
          filled={shuffle}
          variant={shuffle ? "tonal" : "standard"}
          onClick={toggleShuffle}
        />
        <IconButton icon="skip_previous" label={t("lib.prev")} size="small" disabled={!canPrev} onClick={playPrev} />
        <IconButton
          icon={paused ? "play_arrow" : "pause"}
          label={paused ? t("lib.play") : t("lib.pause")}
          variant="filled"
          onClick={toggle}
        />
        <IconButton
          icon="skip_next"
          label={t("lib.next")}
          size="small"
          // Repeat wraps the list, so there is always a next track then.
          disabled={!canNext && !repeat}
          onClick={playNext}
        />
        <button
          ref={namesRef}
          type="button"
          className="player-names"
          onClick={() => {
            // The cover grows from where it is, even when the click was on the
            // name: both open the same view.
            rememberCoverFrom(coverRef.current);
            setNowPlaying(true);
          }}
        >
          <span className="lib-title">{playing.title}</span>
          <span className="lib-meta">
            {error ? t("lib.playFailed") : [playing.artist, playing.album].filter(Boolean).join(" · ")}
          </span>
        </button>
        <div className="player-progress">
          <SeekBar />
          <span className="lib-duration">
            {clock(progress * 1000)} / {clock(duration * 1000)}
          </span>
        </div>
        {/* A file without words has nothing to open: the button used to lead
            to a panel saying there is no text. */}
        {lyrics.trim() ? (
          <IconButton
            icon="subtitles"
            label={t("player.lyrics")}
            size="small"
            variant={lyricsOpen ? "tonal" : "standard"}
            onClick={toggleLyrics}
          />
        ) : null}
        <div className="player-volume">
          <input
            type="range"
            min={0}
            max={100}
            value={Math.round(volume * 100)}
            aria-label={t("player.volume")}
            onChange={(event) => setVolume(Number(event.target.value) / 100)}
          />
        </div>
        <IconButton
          icon="close"
          label={t("lib.stopPlayback")}
          size="small"
          onClick={() => setPlaying(null)}
        />
      </div>
    </>
  );
}

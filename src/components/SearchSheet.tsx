import { useCallback, useEffect, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type SearchTrack } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, Icon, IconButton, Modal, Slider } from "./ui";

/** Seconds as m:ss. */
function clock(seconds: number): string {
  if (!seconds) return "0:00";
  const total = Math.round(seconds);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * The sheet a search result opens.
 *
 * A row in the results is a track, and the question behind the click is "what is
 * this, and do I want it". So the sheet shows the cover, the credits and the
 * length, and plays the track before anything is downloaded — the same thing the
 * reference client does, and the only way to tell a good match from a namesake.
 *
 * The audio is fetched on the first press of play, not when the sheet opens: a
 * look at the credits should not cost a download.
 */
export default function SearchSheet({
  track,
  onClose,
  onDownload,
  onQueue,
}: {
  track: SearchTrack;
  onClose: () => void;
  onDownload: (track: SearchTrack) => void;
  onQueue: (track: SearchTrack) => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [path, setPath] = useState<string | null>(null);
  const [preparing, setPreparing] = useState(false);
  const [playing, setPlaying] = useState(false);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  const [failed, setFailed] = useState("");

  /// Fetches the file the first time and reuses it afterwards: the second press
  /// of pause and play must not download the track again.
  const prepare = useCallback(async () => {
    if (path) return path;
    setPreparing(true);
    setFailed("");
    try {
      const file = await api.previewAudio(track.id);
      setPath(file);
      return file;
    } catch (error) {
      setFailed(String((error as Error).message));
      return null;
    } finally {
      setPreparing(false);
    }
  }, [path, track.id]);

  const toggle = async () => {
    const element = audio.current;
    if (!element) return;
    if (playing) {
      element.pause();
      setPlaying(false);
      return;
    }
    const file = await prepare();
    if (!file) return;
    element.src = convertFileSrc(file);
    try {
      await element.play();
      setPlaying(true);
    } catch (error) {
      setFailed(String((error as Error).message));
    }
  };

  // The sheet owns its own element: the player bar plays the library, and a
  // preview must not take the track that is playing out of it.
  useEffect(() => {
    const element = audio.current;
    return () => {
      element?.pause();
    };
  }, []);

  return (
    <Modal label={track.title} onClose={onClose}>
      <div className="modal-head">
        <span className="md-title truncate">{track.title}</span>
        <IconButton icon="close" label={t("lib.cancel")} size="small" onClick={onClose} />
      </div>
      <div className="modal-body">
        <div className="sheet-track">
          {track.cover ? (
            <img className="sheet-cover" src={track.cover} alt="" />
          ) : (
            <span className="sheet-cover placeholder">
              <Icon name="music_note" size={30} />
            </span>
          )}
          <div className="sheet-text">
            <span className="sheet-title">{track.title}</span>
            <span className="sheet-artist">{track.artist}</span>
            <span className="lib-meta">
              {[track.album, track.durationMs ? clock(track.durationMs / 1000) : ""]
                .filter(Boolean)
                .join(" · ")}
            </span>
          </div>
        </div>

        {/* The preview: one button, a scrubber and the two times. */}
        <div className="sheet-player">
          <IconButton
            icon={playing ? "pause" : "play_arrow"}
            label={playing ? t("lib.pause") : t("lib.play")}
            variant="filled"
            disabled={preparing}
            onClick={() => void toggle()}
          />
          <div className="sheet-progress">
            <Slider
              value={time}
              min={0}
              max={length || 1}
              step={0.5}
              label={t("sheet.preview")}
              disabled={!path}
              onChange={(value) => {
                const element = audio.current;
                if (!element) return;
                element.currentTime = value;
                setTime(value);
              }}
            />
            <span className="lib-duration">
              {clock(time)} / {clock(length)}
            </span>
          </div>
          <audio
            ref={audio}
            onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
            onLoadedMetadata={(event) => setLength(event.currentTarget.duration || 0)}
            onEnded={() => setPlaying(false)}
            onError={() => {
              setFailed(t("sheet.previewFailed"));
              setPlaying(false);
            }}
          />
        </div>
        <p className={`lib-hint${failed ? " error" : ""}`}>
          {failed || (preparing ? t("sheet.previewLoading") : t("sheet.previewHint"))}
        </p>

        <div className="sheet-actions">
          <Button
            icon="download"
            onClick={() => {
              onDownload(track);
              onClose();
            }}
          >
            {t("sheet.download")}
          </Button>
          <Button
            variant="tonal"
            icon="queue_music"
            onClick={() => {
              onQueue(track);
              onClose();
            }}
          >
            {t("sheet.toQueue")}
          </Button>
          <Button
            variant="text"
            icon="open_in_new"
            onClick={() => {
              void openUrl(track.link).catch((error) => toast(String(error), "error"));
            }}
          >
            {t("sheet.openSite")}
          </Button>
        </div>
      </div>
    </Modal>
  );
}

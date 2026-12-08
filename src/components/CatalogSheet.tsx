import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { convertFileSrc } from "@tauri-apps/api/core";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type CatalogPage, type SearchTrack } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Badge, Button, Icon, IconButton, Modal, Progress } from "./ui";

/** m:ss for a row. */
function clock(ms: number): string {
  if (!ms) return "";
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/** The kind and the id out of a catalogue address. */
export function pageOf(link: string): { kind: string; id: string } | null {
  const album = link.match(/\/album\/(\d+)/);
  if (album) return { kind: "album", id: album[1] };
  const artist = link.match(/\/artist\/(\d+)/);
  if (artist) return { kind: "artist", id: artist[1] };
  const track = link.match(/\/track\/(\d+)/);
  if (track) return { kind: "track", id: track[1] };
  return null;
}

/**
 * A catalogue page opened from a search result.
 *
 * The reference client answers a click on a track, an album or an artist with
 * the same kind of page: the picture, what it is, the actions, and the tracks
 * underneath. One component for all three keeps that shape consistent, and the
 * row list is the same list a download starts from.
 */
export default function CatalogSheet({
  kind,
  id,
  onClose,
  onDownload,
  onQueue,
}: {
  kind: string;
  id: string;
  onClose: () => void;
  /// Downloads what the page holds: the album, the artist's tracks, one track.
  onDownload: (link: string) => void;
  onQueue: (link: string) => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const audio = useRef<HTMLAudioElement | null>(null);
  const [page, setPage] = useState<CatalogPage | null>(null);
  const [failed, setFailed] = useState("");
  // The track being previewed, and its playback state.
  const [preview, setPreview] = useState<string | null>(null);
  const [playing, setPlaying] = useState(false);
  const [preparing, setPreparing] = useState<string | null>(null);
  const [time, setTime] = useState(0);
  const [length, setLength] = useState(0);
  // Pages open on top of each other: an artist leads to an album, and closing
  // that one has to come back to the artist, not to the search results.
  const [stack, setStack] = useState<{ kind: string; id: string }[]>([]);
  const current = stack.length ? stack[stack.length - 1] : { kind, id };

  useEffect(() => {
    let alive = true;
    setPage(null);
    setFailed("");
    api
      .catalogPage(current.kind, current.id)
      .then((found) => {
        if (alive) setPage(found);
      })
      .catch((error) => {
        if (alive) setFailed(String((error as Error).message));
      });
    return () => {
      alive = false;
    };
  }, [current.kind, current.id]);

  // A preview belongs to the page it was started from.
  useEffect(() => {
    audio.current?.pause();
    setPlaying(false);
    setPreview(null);
    setTime(0);
    setLength(0);
  }, [current.kind, current.id]);

  const stop = useCallback(() => {
    audio.current?.pause();
    setPlaying(false);
  }, []);

  /// Plays one row: the first press fetches the file, later presses reuse it.
  const play = async (track: SearchTrack) => {
    const element = audio.current;
    if (!element) return;
    if (preview === track.id && playing) {
      element.pause();
      setPlaying(false);
      return;
    }
    if (preview === track.id && element.src) {
      await element.play().catch(() => setPlaying(false));
      setPlaying(true);
      return;
    }
    setPreparing(track.id);
    try {
      const file = await api.previewAudio(track.id);
      element.src = convertFileSrc(file);
      element.currentTime = 0;
      setPreview(track.id);
      await element.play();
      setPlaying(true);
    } catch (error) {
      toast(String((error as Error).message), "error");
      setPlaying(false);
    } finally {
      setPreparing(null);
    }
  };

  const rows = page?.tracks ?? [];
  const link = useMemo(() => page?.link ?? "", [page]);

  return (
    <Modal label={page?.title ?? t("sheet.loading")} onClose={onClose} wide>
      <div className="modal-head">
        <span className="md-body-sm muted">{page?.label ?? ""}</span>
        <span className="grow" />
        {stack.length ? (
          <Button
            variant="text"
            size="compact"
            icon="arrow_back"
            onClick={() => setStack((rest) => rest.slice(0, -1))}
          >
            {t("sheet.back")}
          </Button>
        ) : null}
        <IconButton icon="close" label={t("lib.cancel")} size="small" onClick={onClose} />
      </div>

      <div className="modal-body">
        {failed ? <p className="lib-hint error">{failed}</p> : null}
        {!page && !failed ? (
          <div className="sheet-loading">
            <Progress value={0} indeterminate />
            <span className="md-body-sm muted">{t("sheet.loading")}</span>
          </div>
        ) : null}

        {page ? (
          <>
            <div className="page-head">
              {page.cover ? (
                <img
                  className={`page-cover${page.kind === "artist" ? " round" : ""}`}
                  src={page.cover}
                  alt=""
                />
              ) : (
                <span className={`page-cover placeholder${page.kind === "artist" ? " round" : ""}`}>
                  <Icon name={page.kind === "artist" ? "person" : "album"} size={40} />
                </span>
              )}
              <div className="page-text">
                <span className="page-kind">{page.label}</span>
                <h2 className="page-title">{page.title}</h2>
                <span className="page-sub">
                  {[page.subtitle, page.year ? String(page.year) : ""].filter(Boolean).join(" · ")}
                </span>
                <div className="page-actions">
                  <Button
                    icon="play_arrow"
                    disabled={!rows.length}
                    onClick={() => rows.length && void play(rows[0])}
                  >
                    {playing ? t("lib.pause") : t("sheet.listen")}
                  </Button>
                  <Button
                    variant="tonal"
                    icon="download"
                    onClick={() => {
                      onDownload(link);
                      onClose();
                    }}
                  >
                    {t("sheet.download")}
                  </Button>
                  <Button
                    variant="tonal"
                    icon="queue_music"
                    onClick={() => {
                      onQueue(link);
                      onClose();
                    }}
                  >
                    {t("sheet.toQueue")}
                  </Button>
                  <IconButton
                    icon="open_in_new"
                    label={t("sheet.openSite")}
                    variant="tonal"
                    onClick={() => {
                      void openUrl(link).catch((error) => toast(String(error), "error"));
                    }}
                  />
                </div>
              </div>
            </div>

            {rows.length ? (
              <div className="page-tracks">
                <div className="page-section-head">
                  <span className="md-title">{t("sheet.tracks")}</span>
                  <Badge tone="neutral">{rows.length}</Badge>
                </div>
                {rows.map((track, index) => (
                  <div
                    className={`page-track${preview === track.id ? " active" : ""}`}
                    key={`${track.id}-${index}`}
                    onDoubleClick={() => void play(track)}
                  >
                    <button
                      type="button"
                      className="page-track-play"
                      aria-label={t("sheet.preview")}
                      onClick={() => void play(track)}
                    >
                      {preparing === track.id ? (
                        <Icon name="downloading" className="spin" />
                      ) : (
                        <Icon
                          name={preview === track.id && playing ? "pause" : "play_arrow"}
                          filled={preview === track.id}
                        />
                      )}
                    </button>
                    <span className="page-track-index">{index + 1}</span>
                    {track.cover ? (
                      <img className="page-track-cover" src={track.cover} alt="" />
                    ) : (
                      <span className="page-track-cover placeholder">
                        <Icon name="music_note" size={14} />
                      </span>
                    )}
                    <div className="grow stack" style={{ minWidth: 0 }}>
                      <span className="truncate md-body">{track.title}</span>
                      <span className="truncate md-body-sm muted">{track.artist}</span>
                    </div>
                    <span className="lib-duration">{clock(track.durationMs)}</span>
                    <IconButton
                      icon="queue_music"
                      size="small"
                      label={t("sheet.toQueue")}
                      onClick={() => onQueue(track.link)}
                    />
                  </div>
                ))}
              </div>
            ) : null}

            {page.albums.length ? (
              <div className="page-albums">
                <div className="page-section-head">
                  <span className="md-title">{t("sheet.releases")}</span>
                </div>
                <div className="search-shelf">
                  {page.albums.map((album) => (
                    <button
                      type="button"
                      className="shelf-card"
                      key={album.link}
                      onClick={() => {
                        const next = pageOf(album.link);
                        if (next) setStack((rest) => [...rest, next]);
                      }}
                    >
                      <span className="shelf-cover placeholder">
                        <Icon name="album" size={26} />
                      </span>
                      <span className="lib-title">{album.title}</span>
                      <span className="lib-meta">{album.subtitle}</span>
                    </button>
                  ))}
                </div>
              </div>
            ) : null}
          </>
        ) : null}
      </div>

      <audio
        ref={audio}
        onTimeUpdate={(event) => setTime(event.currentTarget.currentTime)}
        onLoadedMetadata={(event) => setLength(event.currentTarget.duration || 0)}
        onEnded={() => setPlaying(false)}
        onError={() => {
          setPlaying(false);
          toast(t("sheet.previewFailed"), "error");
        }}
      />
      {preview ? (
        <div className="sheet-now">
          <span className="md-body-sm muted">
            {clock(time * 1000)} / {clock(length * 1000)}
          </span>
          <span className="grow" />
          <Button variant="text" size="compact" icon="stop_circle" onClick={stop}>
            {t("lib.pause")}
          </Button>
        </div>
      ) : null}
    </Modal>
  );
}

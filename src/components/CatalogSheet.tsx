import { useEffect, useMemo, useState } from "react";
import { openUrl } from "@tauri-apps/plugin-opener";
import { api, type CatalogPage } from "../lib/api";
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
 * underneath. One component for all three keeps that shape consistent.
 *
 * Playing here is not a private player: it hands the page to the bar at the
 * bottom of the window, the same one the library uses, so the queue, the next
 * button and the full-screen view all work on what was just found.
 */
export default function CatalogSheet({
  kind,
  id,
  onClose,
  onDownload,
  onQueue,
  onSelect,
}: {
  kind: string;
  id: string;
  onClose: () => void;
  /// Downloads what the page holds: the album, the artist's tracks, one track.
  onDownload: (link: string) => void;
  onQueue: (link: string) => void;
  /// Opens the page as the selectable list: the albums and the artist pages
  /// hold more tracks than anyone downloads in one go.
  onSelect: (link: string) => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const playCatalog = useApp((state) => state.playCatalog);
  const playingId = useApp((state) => state.playing?.trackId ?? "");
  const paused = useApp((state) => state.paused);
  const setPaused = useApp((state) => state.setPaused);

  /// One row's button: a new track starts, the track already playing pauses
  /// and resumes. Without the second half the only way to stop a preview was
  /// the bar at the bottom of the window.
  const press = (index: number) => {
    const row = rows[index];
    if (row && row.id === playingId) {
      setPaused(!paused);
      return;
    }
    playCatalog(rows, index);
  };
  const [page, setPage] = useState<CatalogPage | null>(null);
  const [failed, setFailed] = useState("");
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
                    onClick={() => press(0)}
                  >
                    {t("sheet.listen")}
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
                  <Button
                    variant="tonal"
                    icon="task_alt"
                    disabled={!rows.length}
                    onClick={() => onSelect(link)}
                  >
                    {t("sheet.pick")}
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
                    className={`page-track${playingId === track.id ? " active" : ""}`}
                    key={`${track.id}-${index}`}
                    onDoubleClick={() => press(index)}
                  >
                    <button
                      type="button"
                      className="page-track-play"
                      aria-label={t("sheet.preview")}
                      onClick={() => press(index)}
                    >
                      <Icon
                        name={
                          playingId === track.id
                            ? paused
                              ? "play_arrow"
                              : "pause"
                            : "play_arrow"
                        }
                        filled={playingId === track.id && !paused}
                      />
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
                      icon="download"
                      size="small"
                      label={t("sheet.downloadTrack")}
                      onClick={() => onDownload(track.link)}
                    />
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
                      {album.cover ? (
                        <img className="shelf-cover" src={album.cover} alt="" />
                      ) : (
                        <span className="shelf-cover placeholder">
                          <Icon name="album" size={26} />
                        </span>
                      )}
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
    </Modal>
  );
}

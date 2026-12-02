import { useCallback, useEffect, useLayoutEffect, useRef, useState } from "react";
import { api, type LibraryTrack, type QualityReport } from "../lib/api";
import { useApp } from "../lib/store";
import { useLang, useT } from "../lib/i18n";
import { growFrom, rememberCoverFrom, takeCover } from "../lib/flip";
import { Badge, Button, Icon, IconButton } from "./ui";
import LyricsView from "./LyricsView";

/// Field label keys, in the order the card lists them.
const FIELDS: { key: keyof LibraryTrack; label: string }[] = [
  { key: "title", label: "meta.fieldTitle" },
  { key: "artist", label: "meta.fieldArtist" },
  { key: "album", label: "meta.fieldAlbum" },
  { key: "trackNumber", label: "meta.fieldTrack" },
  { key: "discNumber", label: "meta.fieldDisc" },
  { key: "genre", label: "meta.fieldGenre" },
  { key: "composer", label: "meta.fieldComposer" },
  { key: "comment", label: "meta.fieldComment" },
];

/// Whether a lyric text carries `[mm:ss]` timings.
function timed(text: string): boolean {
  return /\[\d{1,2}:\d{2}/.test(text);
}

/**
 * The page a click on a library row opens.
 *
 * It is the whole track, not a list of verbs: the cover and the names first,
 * then the tags as they sit in the file, then the words, then the quality
 * measurement. The measurement runs as soon as the page opens - a verdict
 * behind a button is a verdict nobody reads - and a file that did not come from
 * the catalogue gets the offer to look itself up there.
 */
export default function TrackDetails({
  track,
  onClose,
  onPlay,
  onEdit,
  onMetadata,
  onMatch,
  onMenu,
  onChanged,
}: {
  track: LibraryTrack;
  onClose: () => void;
  onPlay: (track: LibraryTrack) => void;
  onEdit: (track: LibraryTrack) => void;
  onMetadata: (track: LibraryTrack) => void;
  /// Opens the catalogue picker for a file that has no track behind it.
  onMatch: (track: LibraryTrack) => void;
  onMenu: (track: LibraryTrack, anchor: { x: number; y: number }) => void;
  /// Called after the file's own data changed, so the list reloads.
  onChanged: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const toast = useApp((state) => state.toast);
  const playing = useApp((state) => state.playing);
  const paused = useApp((state) => state.paused);
  const setPaused = useApp((state) => state.setPaused);
  const [cover, setCover] = useState<string | null>(null);
  const [lyrics, setLyrics] = useState("");
  const [lyricsBusy, setLyricsBusy] = useState(false);
  const [report, setReport] = useState<QualityReport | null>(null);
  const [measureError, setMeasureError] = useState("");
  const [measuring, setMeasuring] = useState(false);
  const [enriching, setEnriching] = useState(false);
  const coverBox = useRef<HTMLDivElement>(null);

  // The picture grows out of the row it was clicked in, the same gesture the
  // full-screen player makes, so opening a track reads as zooming in on it.
  useLayoutEffect(() => {
    growFrom(coverBox.current, takeCover(), 360);
  }, []);

  // Going back leaves its rectangle behind, and the row picks it up.
  const back = useCallback(() => {
    rememberCoverFrom(coverBox.current);
    onClose();
  }, [onClose]);

  // Escape closes the page, the way every other overlay in the app does.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key === "Escape") back();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [back]);

  useEffect(() => {
    let alive = true;
    setCover(null);
    setLyrics("");
    api
      .libraryCover(track.id)
      .then((value) => alive && setCover(value))
      .catch(() => undefined);
    api
      .libraryLyrics(track.id)
      .then((text) => alive && setLyrics(text))
      .catch(() => undefined);
    return () => {
      alive = false;
    };
  }, [track.id]);

  const measure = useCallback(
    async (refresh: boolean) => {
      setMeasuring(true);
      setMeasureError("");
      try {
        setReport(await api.libraryQuality(track.id, refresh));
      } catch (failure) {
        setMeasureError(String((failure as Error).message));
      } finally {
        setMeasuring(false);
      }
    },
    [track.id],
  );

  // Measured on open: the numbers are the reason the page exists, and the
  // answer is cached against the file's size and time, so this costs nothing on
  // a second visit.
  useEffect(() => {
    void measure(false);
  }, [measure]);

  /// Asks the catalogues for the words and writes them into the file.
  const findLyrics = async () => {
    setLyricsBusy(true);
    try {
      const found = await api.lookupLyrics(track.artist, track.title, track.album, track.durationMs);
      if (!found) {
        toast(t("lib.lyricsNothing"), "info");
        return;
      }
      // A plain text never replaces a timed one: the file would lose the sync
      // the player reads. The lookup asks for the timed version first.
      if (timed(lyrics) && !timed(found)) {
        toast(t("lib.lyricsKeepTimed"), "info");
        return;
      }
      await api.libraryUpdate(track.id, { lyrics: found });
      setLyrics(found);
      toast(t("lib.lyricsFound"), "success");
      onChanged();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setLyricsBusy(false);
    }
  };

  /// Fills the empty fields from MusicBrainz, Deezer and iTunes, and writes
  /// them: the lookup lives here now, not in the tag editor.
  const enrich = async () => {
    setEnriching(true);
    try {
      const found = await api.suggestTags(track.artist, track.title);
      // Only what is empty: a value the user typed is never replaced behind
      // their back.
      const pick = (was: string, next: string | null) => (was.trim() ? was : next ?? was);
      const pickNumber = (was: number | null, next: number | null) =>
        was !== null || next === null ? was : next;
      const patch = {
        artist: pick(track.artist, found.artist),
        album: pick(track.album, found.album),
        albumArtist: pick(track.albumArtist, found.albumArtist),
        genre: pick(track.genre, found.genre),
        label: pick(track.label, found.label),
        composer: pick(track.composer, found.composer),
        isrc: pick(track.isrc, found.isrc),
        year: pickNumber(track.year, found.year),
        trackNumber: pickNumber(track.trackNumber, found.trackNumber),
        discNumber: pickNumber(track.discNumber, found.discNumber),
      };
      const changed = Object.keys(patch).filter(
        (key) => patch[key as keyof typeof patch] !== track[key as keyof LibraryTrack],
      ).length;
      if (changed === 0) {
        toast(t("lib.enrichNothing"), "info");
        return;
      }
      await api.libraryUpdate(track.id, patch);
      toast(t("lib.enrichDone", { count: changed, sources: found.sources.join(", ") || "—" }), "success");
      onChanged();
      onClose();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setEnriching(false);
    }
  };

  const isPlaying = playing?.id === track.id;
  const toggle = () => {
    if (!isPlaying) {
      onPlay(track);
      return;
    }
    setPaused(!paused);
  };

  const format = [
    track.codec ? track.codec.toUpperCase() : "",
    track.bitrate ? `${track.bitrate} kbps` : "",
  ]
    .filter(Boolean)
    .join(" · ");

  // A file with no catalogue id is one that was not downloaded here, and its
  // quality is a guess until it is compared with the catalogue copy.
  const unmatched = !track.trackId && !track.yandexMissing;

  return (
    <div className="details-page animate-in" role="dialog" aria-modal="true" aria-label={track.title}>
      <div className="details-head">
        <IconButton icon="arrow_forward" label={t("details.back")} variant="tonal" onClick={back} />
        <IconButton
          icon="more_vert"
          label={t("details.more")}
          variant="tonal"
          onClick={(event) => {
            const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
            onMenu(track, { x: box.left, y: box.bottom + 6 });
          }}
        />
      </div>

      <div className="details-hero">
        <div className="details-cover" ref={coverBox}>
          {cover ? (
            <img src={cover} alt="" decoding="async" />
          ) : (
            <Icon name="album" size={48} />
          )}
        </div>
        <div className="details-hero-text">
          <h1 className="details-title">{track.title || t("lib.untitled")}</h1>
          <p className="details-artist">{track.artist}</p>
          <p className="details-album">
            {[track.album, track.year ? String(track.year) : ""].filter(Boolean).join(" · ")}
            {track.explicit ? <Badge tone="neutral">{t("details.explicit")}</Badge> : null}
          </p>
          <p className="details-facts">
            {[
              track.durationMs ? clock(track.durationMs) : "",
              format,
              formatSize(track.sizeBytes, lang),
            ]
              .filter(Boolean)
              .join(" · ")}
          </p>
          <div className="details-actions">
            <Button variant="filled" icon={isPlaying && !paused ? "pause" : "play_arrow"} onClick={toggle}>
              {isPlaying && !paused ? t("lib.pause") : t("details.play")}
            </Button>
            <IconButton icon="edit" label={t("menu.metadata")} variant="tonal" onClick={() => onEdit(track)} />
            <IconButton
              icon="auto_fix_high"
              label={t("menu.metadataOnline")}
              variant="tonal"
              onClick={() => onMetadata(track)}
            />
            <IconButton
              icon="subtitles"
              label={t("details.findLyrics")}
              variant="tonal"
              disabled={lyricsBusy}
              onClick={() => void findLyrics()}
            />
            <IconButton
              icon="cloud_download"
              label={t("lib.enrich")}
              variant="tonal"
              disabled={enriching}
              onClick={() => void enrich()}
            />
          </div>
        </div>
      </div>

      {/* A track without words gets one card, centred: an empty second column
          next to it reads as a broken page rather than as a file with no lyrics. */}
      <div className={"details-grid" + (lyrics.trim() ? "" : " single")}>
        <section className="details-card">
          <h2>{t("details.tags")}</h2>
          <dl className="details-fields">
            {FIELDS.map((field) => {
              const value = track[field.key];
              if (value === null || value === undefined || value === "") return null;
              return (
                <div className="details-field" key={String(field.key)}>
                  <dt>{t(field.label)}</dt>
                  <dd title={String(value)}>{String(value)}</dd>
                </div>
              );
            })}
          </dl>
        </section>

        {lyrics.trim() ? (
          <section className="details-card details-lyrics">
            <h2>{t("player.lyrics")}</h2>
            <LyricsView text={lyrics} time={0} offset={0} onOffset={() => undefined} compact />
          </section>
        ) : null}
      </div>

      <section className="details-card details-quality-card">
        <div className="details-quality-head">
          <h2>{t("details.quality")}</h2>
          <IconButton
            icon="refresh"
            label={t("quality.refresh")}
            size="small"
            disabled={measuring}
            onClick={() => void measure(true)}
          />
        </div>
        {measureError ? <p className="lib-hint danger">{measureError}</p> : null}
        {!report && measuring ? <p className="lib-hint">{t("quality.checking")}</p> : null}
        {report ? (
          <>
            <div className="quality-verdict">
              <Badge
                tone={
                  report.verdict === "ok" ? "success" : report.verdict === "broken" ? "error" : "warning"
                }
              >
                {t("quality." + report.verdict)}
              </Badge>
              <span className="md-body-sm muted">
                {report.codec.toUpperCase()} · {Math.round(report.sampleRate / 1000)} kHz · {report.channels} ch
              </span>
            </div>
            {report.reasons.length ? (
              <ul className="quality-reasons">
                {report.reasons.map((reason) => (
                  <li key={reason}>
                    <Icon name="error" size={16} />
                    <span>{reason}</span>
                  </li>
                ))}
              </ul>
            ) : (
              <p className="lib-hint">{t("quality.clean")}</p>
            )}
            <dl className="quality-grid">
              <Cell label={t("quality.bits")} value={String(report.bitsPerSample)} />
              <Cell
                label={t("quality.effective")}
                value={String(report.effectiveBits)}
                warn={report.effectiveBits < report.bitsPerSample}
              />
              <Cell label={t("quality.rate")} value={Math.round(report.sampleRate / 1000) + " kHz"} />
              <Cell
                label={t("quality.dr")}
                value={report.dynamicRangeDb.toFixed(1) + " dB"}
                // A file too short to measure reports zero, which is not a
                // finding: only a measured low range is worth a warning.
                warn={report.dynamicRangeDb > 0 && report.dynamicRangeDb < 6}
              />
              <Cell
                label={t("quality.cutoff")}
                value={
                  report.spectralCutoffHz
                    ? (report.spectralCutoffHz / 1000).toFixed(1) + " kHz"
                    : t("quality.cutoffNone")
                }
                warn={Boolean(report.spectralCutoffHz && report.spectralCutoffHz < report.sampleRate * 0.36)}
              />
              <Cell
                label={t("quality.md5")}
                value={
                  report.md5Ok === null
                    ? t("quality.md5None")
                    : report.md5Ok
                      ? t("quality.md5Match")
                      : t("quality.md5Mismatch")
                }
                warn={report.md5Ok === false}
              />
            </dl>
          </>
        ) : null}
      </section>

      {unmatched ? (
        <button type="button" className="details-match" onClick={() => onMatch(track)}>
          <span className="details-quality-icon">
            <Icon name="search" />
          </span>
          <span className="details-quality-texts">
            <span className="details-quality-title">{t("details.match")}</span>
            <span className="details-quality-desc">{t("details.matchDesc")}</span>
          </span>
          <Icon name="arrow_forward" size={18} />
        </button>
      ) : null}
    </div>
  );
}

function Cell({ label, value, warn }: { label: string; value: string; warn?: boolean }) {
  return (
    <div className={"quality-cell" + (warn ? " warn" : "")}>
      <dt>{label}</dt>
      <dd>{value}</dd>
    </div>
  );
}

/// Milliseconds as m:ss.
function clock(ms: number): string {
  if (!ms) return "";
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/// Bytes as a person reads them.
function formatSize(bytes: number, lang: string): string {
  if (!bytes) return "";
  const units = lang === "en" ? ["B", "KB", "MB", "GB"] : ["Б", "КБ", "МБ", "ГБ"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

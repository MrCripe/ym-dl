import { useCallback, useEffect, useMemo, useState } from "react";
import { api, type LibraryTrack, type MetadataProposal } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, IconButton, Modal } from "./ui";
import CoverField from "./CoverField";

/// The fields the lookup can fill, in the order the chips are laid out.
///
/// Only what the tag writer can actually store: a chip for a value this app has
/// no column for would be a switch that does nothing.
const FIELDS: { key: string; label: string }[] = [
  { key: "title", label: "meta.fieldTitle" },
  { key: "artist", label: "meta.fieldArtist" },
  { key: "album", label: "meta.fieldAlbum" },
  { key: "albumArtist", label: "meta.fieldAlbumArtist" },
  { key: "year", label: "meta.fieldYear" },
  { key: "trackNumber", label: "meta.fieldTrack" },
  { key: "discNumber", label: "meta.fieldDisc" },
  { key: "genre", label: "meta.fieldGenre" },
  { key: "isrc", label: "meta.fieldIsrc" },
  { key: "label", label: "meta.fieldLabel" },
  { key: "composer", label: "meta.fieldComposer" },
  { key: "comment", label: "meta.fieldComment" },
  { key: "explicit", label: "meta.fieldExplicit" },
];

/// The catalogues the lookup can ask, by the id the backend knows.
///
/// Only the ones that answer without an account: a dropdown of sources that
/// cannot reply would make the app look broken rather than honest.
const SOURCES: { id: string; label: string }[] = [
  { id: "", label: "meta.sourceAuto" },
  { id: "musicbrainz", label: "MusicBrainz" },
  { id: "deezer", label: "Deezer" },
  { id: "apple", label: "Apple Music" },
];

/**
 * Filling a track's tags from the free catalogues.
 *
 * The shape follows the reference client: choose the source, choose the fields,
 * press the button. Nothing is written until the confirmation at the end — the
 * list of differences is the point of the screen.
 */
export default function MetadataSheet({
  track,
  onClose,
  onApplied,
}: {
  track: LibraryTrack;
  onClose: () => void;
  onApplied: () => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [source, setSource] = useState("");
  // Every field that could be filled starts picked: the common case is "fill
  // whatever you can find".
  const [picked, setPicked] = useState<Set<string>>(() => new Set(FIELDS.map((f) => f.key)));
  const [proposal, setProposal] = useState<MetadataProposal | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);

  // What the file already carries, so "only empty" knows what to skip.
  const filled = useMemo(() => {
    const set = new Set<string>();
    const values: Record<string, unknown> = {
      title: track.title,
      artist: track.artist,
      album: track.album,
      albumArtist: track.albumArtist,
      year: track.year,
      trackNumber: track.trackNumber,
      discNumber: track.discNumber,
      genre: track.genre,
      isrc: track.isrc,
      label: track.label,
      composer: track.composer,
      comment: track.comment,
      explicit: track.explicit,
    };
    for (const [key, value] of Object.entries(values)) {
      if (value !== null && value !== undefined && value !== "" && value !== false) set.add(key);
    }
    return set;
  }, [track]);

  const run = useCallback(
    async (chosenSource: string) => {
      setBusy(true);
      setError("");
      try {
        setProposal(await api.trackMetadataPreview(track.id, chosenSource));
      } catch (failure) {
        setError(String((failure as Error).message));
        setProposal(null);
      } finally {
        setBusy(false);
      }
    },
    [track.id],
  );

  // The first lookup runs on open: a sheet that opens on an empty list makes the
  // user press a button before it says anything.
  useEffect(() => {
    void run("");
  }, [run]);

  /// Only the rows the user kept ticked are offered for writing.
  const visible = useMemo(
    () => (proposal?.diffs ?? []).filter((diff) => picked.has(diff.field)),
    [proposal, picked],
  );

  const apply = async () => {
    if (!visible.length) return;
    setBusy(true);
    try {
      const patch: Record<string, unknown> = {};
      for (const diff of visible) {
        // The values come from the same proposal the backend built, so the
        // patch keeps their types (a year is a number, explicit is a boolean).
        patch[diff.field] = (proposal!.patch as Record<string, unknown>)[diff.field];
      }
      await api.libraryUpdate(track.id, patch);
      toast(t("meta.saved", { count: visible.length }), "success");
      onApplied();
      onClose();
    } catch (failure) {
      toast(String((failure as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  const toggle = (key: string) =>
    setPicked((current) => {
      const next = new Set(current);
      if (next.has(key)) next.delete(key);
      else next.add(key);
      return next;
    });

  return (
    <Modal label={t("meta.title")} onClose={onClose} wide>
      <div className="modal-head">
        <span className="md-title">{t("meta.title")}</span>
        <IconButton icon="close" label={t("meta.close")} size="small" onClick={onClose} />
      </div>
      <div className="modal-body">
        <p className="lib-hint">{[track.title, track.artist].filter(Boolean).join(" · ")}</p>

        <div className="meta-source">
          <label className="format-label" htmlFor="meta-source">
            {t("meta.sourceLabel")}
          </label>
          <select
            id="meta-source"
            className="meta-select"
            value={source}
            disabled={busy}
            onChange={(event) => {
              const next = event.target.value;
              setSource(next);
              // The list belongs to the source that produced it: keeping the old
              // rows under a new source name would be a lie.
              void run(next);
            }}
          >
            {SOURCES.map((item) => (
              <option key={item.id} value={item.id}>
                {t(item.label)}
              </option>
            ))}
          </select>
        </div>

        <div className="meta-quick">
          <Button
            variant="text"
            size="compact"
            onClick={() => setPicked(new Set(FIELDS.map((field) => field.key)))}
          >
            {t("meta.all")}
          </Button>
          <Button
            variant="text"
            size="compact"
            onClick={() => setPicked(new Set(FIELDS.map((f) => f.key).filter((k) => !filled.has(k))))}
          >
            {t("meta.onlyEmpty")}
          </Button>
          <Button variant="text" size="compact" onClick={() => setPicked(new Set())}>
            {t("meta.none")}
          </Button>
        </div>

        <div className="meta-chips">
          {FIELDS.map((field) => (
            <button
              key={field.key}
              type="button"
              className={"meta-chip" + (picked.has(field.key) ? " active" : "")}
              aria-pressed={picked.has(field.key)}
              onClick={() => toggle(field.key)}
            >
              {t(field.label)}
            </button>
          ))}
        </div>

        <CoverField track={track} onChanged={() => onApplied()} />

        {error ? <p className="lib-hint danger">{error}</p> : null}
        {busy && !proposal ? <p className="lib-hint">{t("meta.searching")}</p> : null}
        {proposal && proposal.diffs.length === 0 ? (
          <p className="lib-hint">{proposal.note || t("meta.nothing")}</p>
        ) : null}
        {proposal && proposal.diffs.length > 0 && visible.length === 0 ? (
          <p className="lib-hint">{t("meta.noFieldsPicked")}</p>
        ) : null}
        {visible.length ? (
          <table className="meta-diff">
            <thead>
              <tr>
                <th>{t("meta.field")}</th>
                <th>{t("meta.before")}</th>
                <th>{t("meta.after")}</th>
              </tr>
            </thead>
            <tbody>
              {visible.map((diff) => (
                <tr key={diff.field}>
                  <td>
                    {FIELDS.find((field) => field.key === diff.field)
                      ? t(FIELDS.find((field) => field.key === diff.field)!.label)
                      : diff.field}
                  </td>
                  <td className="muted">{diff.before || "—"}</td>
                  <td className="meta-after">{diff.after}</td>
                </tr>
              ))}
            </tbody>
          </table>
        ) : null}
        {proposal?.sources.length ? (
          <p className="lib-hint">{t("meta.sources", { list: proposal.sources.join(", ") })}</p>
        ) : null}
      </div>
      <div className="modal-foot">
        <Button variant="text" onClick={onClose}>
          {t("meta.close")}
        </Button>
        <Button
          variant="tonal"
          icon="search"
          disabled={busy}
          onClick={() => void run(source)}
        >
          {t("meta.find")}
        </Button>
        <Button
          variant="filled"
          icon="check"
          disabled={busy || visible.length === 0}
          onClick={() => void apply()}
        >
          {t("meta.apply")}
        </Button>
      </div>
    </Modal>
  );
}

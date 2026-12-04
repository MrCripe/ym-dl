import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { api, type LibraryTrack, type MetadataProposal } from "../lib/api";
import { useApp } from "../lib/store";
import { useT } from "../lib/i18n";
import { Button, Icon, IconButton, Modal } from "./ui";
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
  // No "comment" chip: no catalogue fills that field, so a switch for it would
  // do nothing. The tag editor still edits it by hand.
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
  /// Whether the source list is open.
  const [openSource, setOpenSource] = useState(false);
  const dropdown = useRef<HTMLDivElement>(null);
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

  // Only the newest lookup may paint: switching the source while one is still
  // running would otherwise let the older answer land on top of the newer one.
  const sequence = useRef(0);
  const run = useCallback(
    async (chosenSource: string) => {
      const mine = ++sequence.current;
      setBusy(true);
      setError("");
      try {
        const answer = await api.trackMetadataPreview(track.id, chosenSource);
        if (mine === sequence.current) setProposal(answer);
      } catch (failure) {
        if (mine === sequence.current) {
          setError(String((failure as Error).message));
          setProposal(null);
        }
      } finally {
        if (mine === sequence.current) setBusy(false);
      }
    },
    [track.id],
  );

  // The first lookup runs on open: a sheet that opens on an empty list makes the
  // user press a button before it says anything.
  useEffect(() => {
    void run("");
  }, [run]);

  // The source list closes on a click outside it and on Escape, like every
  // other menu in the app: a list that only closes by picking an item or by
  // reopening the same button is a trap. Escape is handled here, before the
  // sheet's own handler, so it closes the list rather than the whole sheet.
  useEffect(() => {
    if (!openSource) return;
    const onDown = (event: MouseEvent) => {
      if (!dropdown.current?.contains(event.target as Node)) setOpenSource(false);
    };
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      event.preventDefault();
      event.stopPropagation();
      setOpenSource(false);
    };
    window.addEventListener("mousedown", onDown, true);
    window.addEventListener("keydown", onKey, true);
    return () => {
      window.removeEventListener("mousedown", onDown, true);
      window.removeEventListener("keydown", onKey, true);
    };
  }, [openSource]);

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
          <span className="format-label">{t("meta.sourceLabel")}</span>
          {/* A list drawn by the app, not a native <select>: the webview's own
              popup ignores the sheet's styling and, in this window, opened
              behind it. This one is a button and a list, like every other menu
              in the app. */}
          <div className="meta-dropdown" ref={dropdown}>
            <button
              type="button"
              className="meta-select"
              aria-haspopup="listbox"
              aria-expanded={openSource}
              onClick={() => setOpenSource((open) => !open)}
            >
              <span className="grow truncate">
                {t(SOURCES.find((item) => item.id === source)?.label ?? SOURCES[0].label)}
              </span>
              <Icon name={openSource ? "arrow_upward" : "arrow_downward"} size={18} />
            </button>
            {openSource ? (
              <div className="meta-menu" role="listbox">
                {SOURCES.map((item) => (
                  <button
                    key={item.id || "auto"}
                    type="button"
                    role="option"
                    aria-selected={item.id === source}
                    className={"meta-menu-item" + (item.id === source ? " active" : "")}
                    onClick={() => {
                      setOpenSource(false);
                      if (item.id === source) return;
                      setSource(item.id);
                      // The list belongs to the source that produced it: keeping
                      // the old rows under a new source name would be a lie.
                      void run(item.id);
                    }}
                  >
                    <span className="grow truncate">{t(item.label)}</span>
                    {item.id === source ? <Icon name="check" size={18} /> : null}
                  </button>
                ))}
              </div>
            ) : null}
          </div>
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

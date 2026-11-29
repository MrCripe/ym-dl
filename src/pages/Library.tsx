import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { createPortal } from "react-dom";
import {
  api,
  type LibrarySort,
  type LibraryTrack,
  type SearchTrack,
  type TagPatch,
  type UpgradeOutcome,
} from "../lib/api";
import { useApp } from "../lib/store";
import { useLang, useT } from "../lib/i18n";
import { Badge, Button, Icon, IconButton, Progress, Segmented, Switch, TextField } from "../components/ui";

/**
 * Covers are read from the file on demand and kept for the session: a list of a
 * few hundred rows would otherwise re-read the same tag block on every scroll.
 */
const coverCache = new Map<number, string | null>();

/** Formats a duration for the list. */
function clock(ms: number): string {
  if (!ms) return "—";
  const total = Math.round(ms / 1000);
  return `${Math.floor(total / 60)}:${String(total % 60).padStart(2, "0")}`;
}

/**
 * The library: everything already on disk, with the actions that used to need a
 * file manager and a separate tag editor.
 */
export default function Library() {
  const t = useT();
  const lang = useLang();
  const toast = useApp((state) => state.toast);

  const [tracks, setTracks] = useState<LibraryTrack[]>([]);
  // The view choice lives in the store: the shell remounts a page on every
  // switch to replay its entrance, and a sort or a search word that resets on
  // every visit is the same as not having one.
  const sort = useApp((state) => state.librarySort);
  const descending = useApp((state) => state.libraryDescending);
  const filter = useApp((state) => state.libraryFilter);
  const setSort = useApp((state) => state.setLibrarySort);
  const setDescending = useApp((state) => state.setLibraryDescending);
  const setFilter = useApp((state) => state.setLibraryFilter);
  const [loading, setLoading] = useState(true);
  const upgradeJob = useApp((state) => state.upgrade);
  const startUpgradeAll = useApp((state) => state.upgradeAll);
  const stop = useApp((state) => state.stop);
  const [editing, setEditing] = useState<LibraryTrack | null>(null);
  // A file with no catalogue id: the quality pass cannot check it, so the user
  // picks the matching track once and the row stops being a special case.
  const [matching, setMatching] = useState<LibraryTrack | null>(null);
  // Files the background pass could not name. They arrive as a queue, so a
  // library of hand-added files asks once per file instead of once per run.
  const matchQueue = useApp((state) => state.matchQueue);
  const dropMatch = useApp((state) => state.dropMatch);
  const queuedMatch = matchQueue[0] ?? null;
  const [busyId, setBusyId] = useState<number | null>(null);
  // Only the newest answer may touch the list: two queries in flight (a fast
  // one for "ba", a slow one for "ban") would otherwise finish out of order and
  // leave the rows of the older filter under the newer word.
  const sequence = useRef(0);

  const load = useCallback(async () => {
    const mine = ++sequence.current;
    setLoading(true);
    try {
      const list = await api.libraryList(sort, descending, filter);
      if (mine === sequence.current) setTracks(list);
    } catch (error) {
      if (mine === sequence.current) toast(String((error as Error).message), "error");
    } finally {
      if (mine === sequence.current) setLoading(false);
    }
  }, [sort, descending, filter, toast]);

  // A short delay so typing in the search box does not query on every keystroke.
  useEffect(() => {
    const timer = window.setTimeout(() => void load(), 180);
    return () => window.clearTimeout(timer);
  }, [load]);

  const totalBytes = useMemo(
    () => tracks.reduce((sum, track) => sum + track.sizeBytes, 0),
    [tracks],
  );

  // The upgrade changed codecs and bitrates on disk, so the list is read again
  // once the job is over. Only when something was actually processed: a refused
  // start leaves the counters at zero and must not trigger a reload loop.
  const finished = upgradeJob && !upgradeJob.running && upgradeJob.done > 0;
  useEffect(() => {
    if (finished) void load();
  }, [finished, load]);

  const scan = async () => {
    try {
      const report = await api.libraryScan();
      // A scan can give a new file the id of one it dropped, and a rewritten file
      // can carry a new picture: a kept cover would then be another track's.
      coverCache.clear();
      toast(
        t("lib.scanned", {
          scanned: report.scanned,
          added: report.added,
          updated: report.updated,
          removed: report.removed,
        }),
        report.skipped ? "info" : "success",
      );
      await load();
    } catch (error) {
      toast(String((error as Error).message), "error");
    }
  };

  const remove = async (track: LibraryTrack) => {
    try {
      await api.libraryDelete(track.id);
      coverCache.delete(track.id);
      toast(t("lib.deleted", { title: track.title }), "success");
      setTracks((current) => current.filter((entry) => entry.id !== track.id));
    } catch (error) {
      toast(String((error as Error).message), "error");
    }
  };

  const upgrade = async (track: LibraryTrack) => {
    // No id and no explicit "not on Yandex" mark: ask which track this is.
    const settings = useApp.getState().settings;
    if (!track.trackId && !track.yandexMissing && settings?.searchMissing) {
      setMatching(track);
      return;
    }
    setBusyId(track.id);
    try {
      const outcome: UpgradeOutcome = await api.libraryUpgrade(track.id);
      if (outcome.status === "upgraded") {
        // Re-downloaded at a better quality: the embedded picture may be a new one.
        coverCache.delete(track.id);
        toast(t("lib.upgraded", { title: track.title, detail: outcome.detail }), "success");
      } else {
        toast(t("lib.alreadyBest", { detail: outcome.detail }), "info");
      }
      await load();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="page">
      <div className="page-narrow">
        <div className="page-header">
          <div>
            <h1>{t("lib.title")}</h1>
            <p>
              {tracks.length
                ? t("lib.subtitle", {
                    count: tracks.length,
                    size: formatSize(totalBytes, lang),
                  })
                : t("lib.subtitleEmpty")}
            </p>
          </div>
          <div className="row">
            <Button
              variant="tonal"
              size="compact"
              icon="system_update"
              disabled={Boolean(upgradeJob?.running) || !tracks.length}
              onClick={() => void startUpgradeAll()}
            >
              {t("lib.upgradeAll")}
            </Button>
            <Button variant="tonal" size="compact" icon="search" onClick={() => void scan()}>
              {t("lib.scan")}
            </Button>
          </div>
        </div>

        {upgradeJob?.running ? (
          <div className="lib-upgrade animate-in">
            <Progress
              value={upgradeJob.total ? (upgradeJob.done / upgradeJob.total) * 100 : 0}
              indeterminate={!upgradeJob.total}
            />
            <span className="md-body-sm muted grow truncate">
              {upgradeJob.total
                ? `${upgradeJob.done} / ${upgradeJob.total}${upgradeJob.title ? ` · ${upgradeJob.title}` : ""}`
                : t("lib.upgradeAllStarting")}
            </span>
            <Button
              variant="text"
              size="compact"
              icon="stop_circle"
              onClick={() => void stop()}
            >
              {t("lib.upgradeAllStop")}
            </Button>
          </div>
        ) : null}

        <div className="library-toolbar">
          <TextField
            value={filter}
            icon="search"
            placeholder={t("lib.filterPlaceholder")}
            onChange={setFilter}
            quiet
          />
          <Segmented
            value={sort}
            onChange={(value) => setSort(value as LibrarySort)}
            options={[
              { value: "added", label: t("lib.sortAdded") },
              { value: "artist", label: t("lib.sortArtist") },
              { value: "album", label: t("lib.sortAlbum") },
              { value: "year", label: t("lib.sortYear") },
              { value: "title", label: t("lib.sortTitle") },
            ]}
          />
          <IconButton
            icon={descending ? "arrow_downward" : "arrow_upward"}
            label={descending ? t("lib.desc") : t("lib.asc")}
            variant="tonal"
            onClick={() => setDescending(!descending)}
          />
        </div>

        {loading && !tracks.length ? (
          <p className="lib-hint">{t("lib.loading")}</p>
        ) : tracks.length === 0 ? (
          <div className="empty-state">
            <Icon name="library_music" size={30} />
            <div className="md-title">{t("lib.emptyTitle")}</div>
            <p className="md-body-sm muted">{t("lib.emptyBody")}</p>
            <Button variant="tonal" size="compact" icon="search" onClick={() => void scan()}>
              {t("lib.scan")}
            </Button>
          </div>
        ) : (
          <div className="library-list">
            {tracks.map((track) => (
              <LibraryRow
                key={track.id}
                track={track}
                busy={busyId === track.id || Boolean(upgradeJob?.running)}
                onPlay={() => useApp.getState().setPlaying(track, tracks)}
                onEdit={() => setEditing(track)}
                onUpgrade={() => void upgrade(track)}
                onDelete={() => void remove(track)}
              />
            ))}
          </div>
        )}
      </div>

      {matching ?? queuedMatch ? (
        <TrackMatcher
          key={(matching ?? queuedMatch)!.id}
          track={(matching ?? queuedMatch)!}
          onClose={() => {
            if (matching) setMatching(null);
            else if (queuedMatch) dropMatch(queuedMatch.id);
          }}
          onDone={async () => {
            if (matching) setMatching(null);
            else if (queuedMatch) dropMatch(queuedMatch.id);
            await load();
          }}
        />
      ) : null}

      {editing ? (
        <TagEditor
          track={editing}
          onClose={() => setEditing(null)}
          onSaved={async () => {
            setEditing(null);
            await load();
          }}
        />
      ) : null}

    </div>
  );
}

/** The track's cover; clicking it replaces the picture in the file. */
function CoverButton({ track }: { track: LibraryTrack }) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [cover, setCover] = useState<string | null | undefined>(coverCache.get(track.id));
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    // The row object is new after every reload, and a scan or a re-download drops
    // the cached picture: re-read it then instead of keeping the old one alive.
    const cached = coverCache.get(track.id);
    if (cached !== undefined) {
      setCover(cached);
      return;
    }
    let alive = true;
    api
      .libraryCover(track.id)
      .then((value) => {
        coverCache.set(track.id, value);
        if (alive) setCover(value);
      })
      .catch(() => {
        // Not cached: a failed read is not "this file has no cover". Caching it
        // made one timeout hide the picture until the app restarted.
        if (alive) setCover(null);
      });
    return () => {
      alive = false;
    };
  }, [track]);

  const pick = async () => {
    setBusy(true);
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: t("lib.coverImage"), extensions: ["jpg", "jpeg", "png", "webp"] }],
      });
      // The dialog returns a string, an array or null depending on the build;
      // only a plain path is something to open.
      if (typeof picked !== "string") return;
      await api.librarySetCover(track.id, picked);
      const fresh = await api.libraryCover(track.id);
      coverCache.set(track.id, fresh);
      setCover(fresh);
      toast(t("lib.coverSaved"), "success");
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  return (
    <button
      type="button"
      className="lib-cover"
      onClick={() => void pick()}
      disabled={busy}
      aria-label={t("lib.changeCover")}
      title={t("lib.changeCover")}
    >
      {cover ? (
        // A 400px cover in a 44px slot: decoding off the main thread and skipping
        // off-screen rows is what keeps a long list from stuttering while it
        // scrolls.
        <img
          src={cover}
          alt=""
          decoding="async"
          loading="lazy"
          // A data URL can still fail to decode (a truncated picture, a file
          // rewritten under us). Falling back to the icon beats an empty box.
          onError={() => {
            coverCache.delete(track.id);
            setCover(null);
          }}
        />
      ) : (
        <Icon name="album" size={18} />
      )}
      <span className="lib-cover-edit">
        <Icon name="edit" size={14} />
      </span>
    </button>
  );
}

const LibraryRow = memo(function LibraryRow({
  track,
  busy,
  onPlay,
  onEdit,
  onUpgrade,
  onDelete,
}: {
  track: LibraryTrack;
  busy: boolean;
  onPlay: () => void;
  onEdit: () => void;
  onUpgrade: () => void;
  onDelete: () => void;
}) {
  const t = useT();
  const lang = useLang();
  const [confirming, setConfirming] = useState(false);

  return (
    <div className="library-row">
      <button type="button" className="lib-play" onClick={onPlay} aria-label={t("lib.play")}>
        <Icon name="play_arrow" filled />
      </button>
      <CoverButton track={track} />

      <div className="lib-names">
        <span className="lib-title">{track.title || t("lib.untitled")}</span>
        <span className="lib-meta">
          {[track.artist, track.album, track.year ? String(track.year) : ""]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </div>

      <Badge tone="neutral">
        {/* A tag block without a codec would leave a bare pill. */}
        {[track.codec, track.bitrate ? String(track.bitrate) : ""].filter(Boolean).join(" ") || "—"}
      </Badge>
      <span className="lib-duration">{clock(track.durationMs)}</span>
      <span className="lib-size">{formatSize(track.sizeBytes, lang)}</span>

      <div className="lib-actions">
        <IconButton
          icon="system_update"
          label={t("lib.upgrade")}
          size="small"
          disabled={busy}
          onClick={onUpgrade}
        />
        <IconButton icon="edit" label={t("lib.edit")} size="small" onClick={onEdit} />
        {confirming ? (
          <>
            <Button variant="danger-tonal" size="compact" onClick={onDelete}>
              {t("lib.deleteConfirm")}
            </Button>
            <Button variant="text" size="compact" onClick={() => setConfirming(false)}>
              {t("lib.cancel")}
            </Button>
          </>
        ) : (
          <IconButton
            icon="delete"
            label={t("lib.delete")}
            size="small"
            onClick={() => setConfirming(true)}
          />
        )}
      </div>
    </div>
  );
});

/**
 * Puts focus inside the dialog on open and back where it was on close. Without
 * it the scrim's Escape handler never fires: it only hears keys while the focus
 * is inside the dialog.
 *
 * ponytail: no focus trap — Tab can still leave the dialog; add `inert` on the
 * background if the dialog pattern grows past these two.
 */
function useModalFocus<T extends HTMLElement>() {
  const ref = useRef<T>(null);

  useLayoutEffect(() => {
    const previous = document.activeElement as HTMLElement | null;
    ref.current?.focus();
    return () => previous?.focus();
  }, []);

  return ref;
}

/** Edits tags in the file and in the index, then closes. */
function TagEditor({
  track,
  onClose,
  onSaved,
}: {
  track: LibraryTrack;
  onClose: () => void;
  onSaved: () => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const card = useModalFocus<HTMLDivElement>();
  const [saving, setSaving] = useState(false);
  const [lyricsBusy, setLyricsBusy] = useState(false);
  const [enriching, setEnriching] = useState(false);

  const [draft, setDraft] = useState({
    title: track.title,
    artist: track.artist,
    albumArtist: track.albumArtist,
    album: track.album,
    genre: track.genre,
    year: track.year ? String(track.year) : "",
    trackNumber: track.trackNumber ? String(track.trackNumber) : "",
    discNumber: track.discNumber ? String(track.discNumber) : "",
    isrc: track.isrc,
    label: track.label,
    composer: track.composer,
    comment: track.comment,
    lyrics: track.lyrics,
    explicit: track.explicit === true,
  });
  // The draft as of the latest keystroke, for handlers that wait on the network.
  const draftRef = useRef(draft);
  draftRef.current = draft;

  const save = async () => {
    setSaving(true);
    const patch: TagPatch = {
      title: draft.title,
      artist: draft.artist,
      albumArtist: draft.albumArtist,
      album: draft.album,
      genre: draft.genre,
      isrc: draft.isrc,
      label: draft.label,
      composer: draft.composer,
      comment: draft.comment,
      lyrics: draft.lyrics,
      explicit: draft.explicit,
    };
    // A cleared number has to clear the tag: sending nothing means "keep what
    // is in the file", and the user just asked for the opposite.
    const number = (text: string) => {
      const value = Number.parseInt(text, 10);
      return Number.isFinite(value) ? value : null;
    };
    patch.year = number(draft.year);
    patch.trackNumber = number(draft.trackNumber);
    patch.discNumber = number(draft.discNumber);
    try {
      await api.libraryUpdate(track.id, patch);
      toast(t("lib.saved"), "success");
      onSaved();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setSaving(false);
    }
  };

  /** Fills the empty fields from MusicBrainz, Deezer and iTunes. */
  const enrich = async () => {
    setEnriching(true);
    try {
      const found = await api.suggestTags(draft.artist, draft.title);
      // Only what is empty: a value the user typed is never replaced behind
      // their back. The merge runs on the draft as it is NOW, not on the one
      // captured when the button was pressed: the lookup takes seconds, and
      // anything typed meanwhile would otherwise be silently undone.
      const current = draftRef.current;
      const pick = (was: string, next: string | null) => (was.trim() ? was : next ?? was);
      const pickNumber = (was: string, next: number | null) =>
        was.trim() !== "" || next === null ? was : String(next);
      const next = {
        ...current,
        artist: pick(current.artist, found.artist),
        album: pick(current.album, found.album),
        albumArtist: pick(current.albumArtist, found.albumArtist),
        genre: pick(current.genre, found.genre),
        label: pick(current.label, found.label),
        composer: pick(current.composer, found.composer),
        isrc: pick(current.isrc, found.isrc),
        year: pickNumber(current.year, found.year),
        trackNumber: pickNumber(current.trackNumber, found.trackNumber),
        discNumber: pickNumber(current.discNumber, found.discNumber),
        explicit: current.explicit || found.explicit === true,
      };
      const changed = Object.keys(next).filter(
        (key) => next[key as keyof typeof next] !== current[key as keyof typeof current],
      ).length;
      if (changed === 0) {
        toast(t("lib.enrichNothing"), "info");
        return;
      }
      setDraft(next);
      toast(
        t("lib.enrichDone", {
          count: changed,
          sources: found.sources.join(", ") || "—",
        }),
        "success",
      );
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setEnriching(false);
    }
  };

  /** Asks lrclib for the best text matching the tags in the editor. */
  const findLyrics = async () => {
    setLyricsBusy(true);
    try {
      const found = await api.lookupLyrics(
        draft.artist,
        draft.title,
        draft.album,
        track.durationMs,
      );
      if (!found) {
        toast(t("lib.lyricsNothing"), "info");
        return;
      }
      // Shown, not saved: the user reads it and can fix a line before saving.
      setDraft((current) => ({ ...current, lyrics: found }));
      toast(t("lib.lyricsFound"), "success");
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setLyricsBusy(false);
    }
  };

  /** Loads a .lrc file into the editor, timings included. */
  const importLrc = async () => {
    try {
      const picked = await openDialog({
        multiple: false,
        filters: [{ name: t("lib.lyricsFile"), extensions: ["lrc", "txt"] }],
      });
      if (typeof picked !== "string") return;
      const text = await api.readLrcFile(picked);
      setDraft((current) => ({ ...current, lyrics: text }));
      toast(t("lib.lyricsImported"), "success");
    } catch (error) {
      toast(String((error as Error).message), "error");
    }
  };

  // Rendered into `body`: a fixed overlay inside the animated page gets the
  // page as its containing block, so it is clipped instead of scrolling.
  return createPortal(
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={t("lib.edit")}
      // Escape closes: a dialog that only closes by aiming at a small cross is
      // the reason people keep two windows open.
      onKeyDown={(event) => event.key === "Escape" && onClose()}
    >
      <div className="modal-card" ref={card} tabIndex={-1}>
        <div className="modal-head">
          <span className="md-title">{t("lib.edit")}</span>
          <IconButton icon="close" label={t("lib.cancel")} size="small" onClick={onClose} />
        </div>

        <div className="modal-body">
          <TextField
            label={t("lib.fieldTitle")}
            value={draft.title}
            onChange={(value) => setDraft({ ...draft, title: value })}
          />
          <TextField
            label={t("lib.fieldArtist")}
            value={draft.artist}
            onChange={(value) => setDraft({ ...draft, artist: value })}
          />
          <TextField
            label={t("lib.fieldAlbumArtist")}
            value={draft.albumArtist}
            onChange={(value) => setDraft({ ...draft, albumArtist: value })}
          />
          <TextField
            label={t("lib.fieldAlbum")}
            value={draft.album}
            onChange={(value) => setDraft({ ...draft, album: value })}
          />
          <TextField
            label={t("lib.fieldGenre")}
            value={draft.genre}
            onChange={(value) => setDraft({ ...draft, genre: value })}
          />
          <div className="modal-grid">
            <TextField
              label={t("lib.fieldYear")}
              value={draft.year}
              onChange={(value) => setDraft({ ...draft, year: value })}
            />
            <TextField
              label={t("lib.fieldNumber")}
              value={draft.trackNumber}
              onChange={(value) => setDraft({ ...draft, trackNumber: value })}
            />
          </div>
          <div className="modal-grid">
            <TextField
              label={t("lib.fieldDisc")}
              value={draft.discNumber}
              onChange={(value) => setDraft({ ...draft, discNumber: value })}
            />
            <TextField
              label={t("lib.fieldIsrc")}
              value={draft.isrc}
              onChange={(value) => setDraft({ ...draft, isrc: value })}
            />
          </div>
          <TextField
            label={t("lib.fieldLabel")}
            value={draft.label}
            onChange={(value) => setDraft({ ...draft, label: value })}
          />
          <TextField
            label={t("lib.fieldComposer")}
            value={draft.composer}
            onChange={(value) => setDraft({ ...draft, composer: value })}
          />
          <TextField
            label={t("lib.fieldComment")}
            value={draft.comment}
            onChange={(value) => setDraft({ ...draft, comment: value })}
          />
          <div className="row">
            <Button
              variant="tonal"
              size="compact"
              icon="auto_fix_high"
              disabled={enriching}
              onClick={() => void enrich()}
            >
              {enriching ? t("lib.enriching") : t("lib.enrich")}
            </Button>
            <Button
              variant="tonal"
              size="compact"
              icon="cloud_download"
              disabled={lyricsBusy}
              onClick={() => void findLyrics()}
            >
              {lyricsBusy ? t("lib.lyricsSearching") : t("lib.lyricsFind")}
            </Button>
            <Button
              variant="text"
              size="compact"
              icon="upload_file"
              onClick={() => void importLrc()}
            >
              {t("lib.lyricsImport")}
            </Button>
          </div>
          <label className="lib-lyrics-field">
            <span className="md-body-sm">{t("lib.fieldLyrics")}</span>
            <textarea
              value={draft.lyrics}
              rows={8}
              spellCheck={false}
              placeholder={t("lib.lyricsPlaceholder")}
              onChange={(event) => setDraft({ ...draft, lyrics: event.target.value })}
            />
          </label>
          {/* Switch draws only the pill, so the text lives outside it: Switch has
              no visible label slot, and its aria-label alone leaves a bare pill. */}
          <label className="row lib-switch-row">
            <Switch
              label={t("lib.fieldExplicit")}
              checked={draft.explicit}
              onChange={(value) => setDraft({ ...draft, explicit: value })}
            />
            <span className="md-body">{t("lib.fieldExplicit")}</span>
          </label>
          <p className="lib-hint">{t("lib.editNote")}</p>
        </div>

        <div className="modal-foot">
          <Button variant="text" onClick={onClose}>
            {t("lib.cancel")}
          </Button>
          <Button variant="filled" disabled={saving} onClick={() => void save()}>
            {saving ? t("lib.saving") : t("lib.save")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/**
 * Asks which catalogue track a hand-added file is.
 *
 * The quality pass can only compare files it can name, and a file someone
 * dropped into the folder has no id. One pick fixes that for good; "моего трека
 * нет" records the answer so the question never comes back.
 */
function TrackMatcher({
  track,
  onClose,
  onDone,
}: {
  track: LibraryTrack;
  onClose: () => void;
  onDone: () => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const card = useModalFocus<HTMLDivElement>();
  const [candidates, setCandidates] = useState<SearchTrack[] | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    let alive = true;
    api
      .libraryCandidates(track.id)
      .then((found) => alive && setCandidates(found))
      .catch((error) => {
        if (alive) {
          setCandidates([]);
          toast(String((error as Error).message), "error");
        }
      });
    return () => {
      alive = false;
    };
  }, [track.id, toast]);

  const link = async (candidate: SearchTrack) => {
    setBusy(true);
    try {
      await api.libraryLink(track.id, candidate.id);
      toast(t("lib.matchLinked", { title: candidate.title }), "success");
      onDone();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  const none = async () => {
    setBusy(true);
    try {
      await api.libraryMarkMissing(track.id);
      toast(t("lib.matchSkipped"), "info");
      onDone();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setBusy(false);
    }
  };

  return createPortal(
    <div
      className="modal-scrim"
      role="dialog"
      aria-modal="true"
      aria-label={t("lib.matchTitle")}
      onKeyDown={(event) => event.key === "Escape" && onClose()}
    >
      <div className="modal-card" ref={card} tabIndex={-1}>
        <div className="modal-head">
          <span className="md-title">{t("lib.matchTitle")}</span>
          <IconButton icon="close" label={t("lib.cancel")} size="small" onClick={onClose} />
        </div>
        <div className="modal-body">
          <p className="lib-hint">
            {t("lib.matchBody", { title: track.title, artist: track.artist })}
          </p>
          {candidates === null ? <p className="lib-hint">{t("home.searching")}</p> : null}
          {candidates?.length === 0 ? (
            <p className="lib-hint">{t("lib.matchNothing")}</p>
          ) : null}
          <div className="match-list">
            {(candidates ?? []).map((candidate) => (
              <button
                key={candidate.id}
                type="button"
                className="match-row"
                disabled={busy}
                onClick={() => void link(candidate)}
              >
                {candidate.cover ? (
                  <img className="match-cover" src={candidate.cover} alt="" decoding="async" />
                ) : (
                  <span className="match-cover placeholder">
                    <Icon name="music_note" size={16} />
                  </span>
                )}
                <span className="lib-names">
                  <span className="lib-title">{candidate.title}</span>
                  <span className="lib-meta">
                    {[candidate.artist, candidate.album].filter(Boolean).join(" · ")}
                  </span>
                </span>
              </button>
            ))}
          </div>
        </div>
        <div className="modal-foot">
          <Button variant="text" onClick={onClose}>
            {t("lib.matchLater")}
          </Button>
          <Button variant="danger-tonal" disabled={busy} onClick={() => void none()}>
            {t("lib.matchNone")}
          </Button>
        </div>
      </div>
    </div>,
    document.body,
  );
}

/** Bytes as a person reads them. */
function formatSize(bytes: number, lang: string): string {
  if (!bytes) return "0";
  const units = lang === "en" ? ["B", "KB", "MB", "GB"] : ["Б", "КБ", "МБ", "ГБ"];
  let value = bytes;
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit += 1;
  }
  return `${value.toFixed(unit === 0 ? 0 : 1)} ${units[unit]}`;
}

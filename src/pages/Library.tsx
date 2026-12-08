import { memo, useCallback, useEffect, useMemo, useRef, useState } from "react";
import { open as openDialog } from "@tauri-apps/plugin-dialog";
import { revealItemInDir } from "@tauri-apps/plugin-opener";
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
import {
  Badge,
  Button,
  Checkbox,
  Icon,
  IconButton,
  Modal,
  Progress,
  Segmented,
  Switch,
  TextField,
  useModalFocus,
} from "../components/ui";
import TrackMenu, { type MenuAction } from "../components/TrackMenu";
import QualitySheet from "../components/QualitySheet";
import MetadataSheet from "../components/MetadataSheet";
import LyricsPicker from "../components/LyricsPicker";
import CoverField from "../components/CoverField";
import TrackDetails from "../components/TrackDetails";
import { growFrom, rememberCoverFrom, takeCover } from "../lib/flip";

/// Pictures already fetched for the list, kept across visits to the screen: a
/// list of a few hundred rows would otherwise re-read the same tag block on
/// every scroll.
const coversCache: Record<number, string> = {};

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

  // The last list lives in the store: the screen paints its rows from there at
  // once, and the fresh answer replaces them when it arrives. Waiting for the
  // round trip showed an empty library for a moment on every visit.
  const tracks = useApp((state) => state.libraryTracks);
  const setLibraryTracks = useApp((state) => state.setLibraryTracks);
  // Covers arrive in one call for the whole list, and survive a remount of the
  // screen: a revisit paints the pictures at once instead of refetching the
  // batch and showing empty boxes for a moment.
  const [covers, setCovers] = useState<Record<number, string>>(() => ({ ...coversCache }));
  const setCoverOf = useCallback((id: number, cover: string) => {
    coversCache[id] = cover;
    setCovers((current) => ({ ...current, [id]: cover }));
  }, []);
  // The view choice lives in the store: the shell remounts a page on every
  // switch to replay its entrance, and a sort or a search word that resets on
  // every visit is the same as not having one.
  const sort = useApp((state) => state.librarySort);
  const descending = useApp((state) => state.libraryDescending);
  const filter = useApp((state) => state.libraryFilter);
  const setSort = useApp((state) => state.setLibrarySort);
  const setDescending = useApp((state) => state.setLibraryDescending);
  const setFilter = useApp((state) => state.setLibraryFilter);
  const [loading, setLoading] = useState(false);
  const upgradeJob = useApp((state) => state.upgrade);
  const startUpgradeAll = useApp((state) => state.upgradeAll);
  const stop = useApp((state) => state.stop);
  const [editing, setEditing] = useState<LibraryTrack | null>(null);
  // A file with no catalogue id: the quality pass cannot check it, so the user
  // picks the matching track once and the row stops being a special case.
  const [matching, setMatching] = useState<LibraryTrack | null>(null);
  const [busyId, setBusyId] = useState<number | null>(null);
  // The row whose menu is open, and where it was opened.
  const [menu, setMenu] = useState<{ track: LibraryTrack; x: number; y: number } | null>(null);
  const [qualityOf, setQualityOf] = useState<LibraryTrack | null>(null);
  // A bulk delete asks once for the whole selection, not once per file.
  const [deletingMany, setDeletingMany] = useState(false);
  // The explanation a file that was not downloaded here shows.
  const [notice, setNotice] = useState<{ track: LibraryTrack; x: number; y: number } | null>(null);
  const [deleting, setDeleting] = useState<LibraryTrack | null>(null);
  const [details, setDetails] = useState<LibraryTrack | null>(null);
  // Playback is read here so the list can mark the row that is playing: one
  // source for the list, the bar and the queue.
  const playingId = useApp((state) => state.playing?.id ?? null);
  const playbackPaused = useApp((state) => state.paused);
  const setPaused = useApp((state) => state.setPaused);
  const [metadataOf, setMetadataOf] = useState<LibraryTrack | null>(null);
  /// The lyrics picker: which file it is choosing for.
  const [lyricsOf, setLyricsOf] = useState<LibraryTrack | null>(null);
  // Rows ticked with the checkbox. Kept in the store so a reload of the list
  // does not silently drop the selection.
  const picked = useApp((state) => state.picked);
  const togglePicked = useApp((state) => state.togglePicked);
  const setPicked = useApp((state) => state.setPicked);
  const clearPicked = useApp((state) => state.clearPicked);
  /// Every row on screen is ticked, so the select-all button offers the
  /// opposite: a second click on it means "take them all back".
  const allPicked = tracks.length > 0 && tracks.every((track) => picked.has(track.id));
  /// A drag across the list sets one value on every row it touches. The value
  /// is decided by the first row: pressing an empty box selects, pressing a
  /// filled one clears the whole run.
  const drag = useRef<boolean | null>(null);
  /// The press that just set a row. The click that follows it belongs to the
  /// same gesture, so it must not toggle the row back.
  const press = useRef<{ id: number; at: number } | null>(null);
  /// True once the pointer crossed into another row. That click lands on the row
  /// the gesture ended over, and it is not a decision about that row.
  const dragged = useRef(false);

  /// The bulk pass in flight: which one, and how far it got.
  const [bulk, setBulk] = useState<{ kind: "meta" | "lyrics"; done: number; total: number } | null>(
    null,
  );
  // Only the newest answer may touch the list: two queries in flight (a fast
  // one for "ba", a slow one for "ban") would otherwise finish out of order and
  // leave the rows of the older filter under the newer word.
  const sequence = useRef(0);
  // The startup scan finishes after the list was read; this counter is what
  // makes the open screen read it again.
  const revision = useApp((state) => state.libraryRevision);

  const load = useCallback(async () => {
    const mine = ++sequence.current;
    setLoading(true);
    try {
      const list = await api.libraryList(sort, descending, filter);
      if (mine === sequence.current) setLibraryTracks(list);
    } catch (error) {
      if (mine === sequence.current) toast(String((error as Error).message), "error");
    } finally {
      if (mine === sequence.current) setLoading(false);
    }
  }, [sort, descending, filter, toast, setLibraryTracks, revision]);

  // Covers arrive in small batches. One call for the whole list sent every
  // picture in a single response: a few hundred FLAC rows turned that into tens
  // of megabytes over the IPC bridge, the reply stalled, and the list ended up
  // with no pictures at all. A bounded batch keeps each answer small and the
  // rows fill in as they arrive.
  useEffect(() => {
    // The cache, not the state, decides what is missing: it is written the moment
    // a batch lands, so this runs once per list instead of once per batch.
    const missing = tracks
      .filter((track) => coversCache[track.id] === undefined)
      .map((track) => track.id);
    if (!missing.length) return;
    let alive = true;
    void (async () => {
      for (let start = 0; start < missing.length; start += 8) {
        const group = missing.slice(start, start + 8);
        // A batch that fails falls back to one call per row: that path always
        // worked, and losing the whole list to one bad answer is worse than a
        // few extra calls.
        const found = await api
          .libraryCovers(group)
          .catch(async () => {
            const single: Record<string, string> = {};
            for (const id of group) {
              const picture = await api.libraryCover(id).catch(() => null);
              if (picture) single[String(id)] = picture;
            }
            return single;
          });
        if (!alive) return;
        const next: Record<number, string> = {};
        // A file with no picture is simply absent from the answer: the row shows
        // its placeholder, and the empty string says so to the cache.
        for (const id of group) next[id] = found[String(id)] ?? "";
        setCovers((current) => {
          const merged = { ...current, ...next };
          Object.assign(coversCache, merged);
          return merged;
        });
      }
    })();
    return () => {
      alive = false;
    };
  }, [tracks]);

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
      for (const id of Object.keys(coversCache)) delete coversCache[Number(id)];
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

  /// Shows the file in the system file manager, selected.
  const reveal = async (track: LibraryTrack) => {
    try {
      await revealItemInDir(track.path);
    } catch (error) {
      // The plugin rejects with a string, not an Error: `error.message` would
      // put "undefined" in the toast.
      toast(String(error), "error");
    }
  };

  const remove = async (track: LibraryTrack) => {
    try {
      await api.libraryDelete(track.id);
      delete coversCache[track.id];
      // A deleted row must not stay in the selection: the bar would keep
      // counting a file that is no longer there.
      if (picked.has(track.id)) togglePicked(track.id);
      toast(t("lib.deleted", { title: track.title }), "success");
      setLibraryTracks(tracks.filter((entry) => entry.id !== track.id));
    } catch (error) {
      toast(String((error as Error).message), "error");
    }
  };

  /// Deletes every picked file, one call each, then drops them from the list.
  const removePicked = async () => {
    const victims = tracks.filter((track) => picked.has(track.id));
    setDeletingMany(false);
    let gone = 0;
    for (const track of victims) {
      try {
        await api.libraryDelete(track.id);
        delete coversCache[track.id];
        gone += 1;
      } catch (error) {
        toast(String((error as Error).message), "error");
      }
    }
    clearPicked();
    if (gone) toast(t("lib.deleted", { title: String(gone) }), "success");
    await loadRef.current();
  };

  // `load` is recreated whenever the filter changes, and a row handler that
  // follows it would re-render the whole list on every keystroke. The ref keeps
  // the handler stable while still calling the newest load.
  const loadRef = useRef(load);
  loadRef.current = load;

  const upgrade = useCallback(async (track: LibraryTrack) => {
    // No id means the pass cannot compare anything: ask which track this is.
    // That holds even after "my track is not there" - the user may have picked
    // the wrong answer, and without this the row would have no way back.
    if (!track.trackId) {
      setMatching(track);
      return;
    }
    setBusyId(track.id);
    try {
      const outcome: UpgradeOutcome = await api.libraryUpgrade(track.id);
      if (outcome.status === "upgraded") {
        // Re-downloaded at a better quality: the embedded picture may be a new one.
        delete coversCache[track.id];
        setCovers((current) => {
          const next = { ...current };
          delete next[track.id];
          return next;
        });
        toast(t("lib.upgraded", { title: track.title, detail: outcome.detail }), "success");
      } else {
        toast(t("lib.alreadyBest", { detail: outcome.detail }), "info");
      }
      await loadRef.current();
    } catch (error) {
      toast(String((error as Error).message), "error");
    } finally {
      setBusyId(null);
    }
  }, [t, toast]);

  // One handler per action, stable across renders: `LibraryRow` is memoised and
  // a fresh closure per row would re-render the whole list on every keystroke.
  const play = useCallback(
    (track: LibraryTrack) => useApp.getState().setPlaying(track, tracks),
    [tracks],
  );
  /// A click on the checkbox: the keyboard's way in, and the mouse's when the
  /// press already set this row.
  const pick = useCallback(
    (track: LibraryTrack) => {
      // A drag ended here: that click belongs to the gesture, not to this row.
      if (dragged.current) return;
      const recent = press.current;
      // The click of the press that just set this row: applying it again would
      // undo the gesture. The window is a safety net for a press whose click
      // never arrives (a release outside the window).
      if (recent && recent.id === track.id && Date.now() - recent.at < 700) {
        press.current = null;
        return;
      }
      togglePicked(track.id);
    },
    [togglePicked],
  );

  /// Pressing the selection strip sets that row at once and arms a run.
  ///
  /// Setting it here rather than on the click is what makes the row under the
  /// cursor follow the gesture: a press that turns into a drag would otherwise
  /// leave the first row untouched until the button came back up.
  const pickStart = useCallback(
    (track: LibraryTrack) => {
      const value = !useApp.getState().picked.has(track.id);
      drag.current = value;
      dragged.current = false;
      press.current = { id: track.id, at: Date.now() };
      setPicked(track.id, value);
    },
    [setPicked],
  );
  const pickEnter = useCallback(
    (track: LibraryTrack) => {
      const value = drag.current;
      if (value === null) return;
      dragged.current = true;
      // The value the run started with, every time: passing back over a row keeps
      // it as it is instead of flipping it back and forth.
      setPicked(track.id, value);
    },
    [setPicked],
  );

  // A run ends wherever the button is released, including outside the list.
  useEffect(() => {
    const release = () => {
      drag.current = null;
      // The click of this gesture lands before any timer, so the flag is still
      // set while the handlers look at it and cleared right after.
      window.setTimeout(() => {
        dragged.current = false;
      }, 0);
    };
    // A button released over another window never sends this one a pointerup:
    // the run would stay armed and every later hover would keep changing the
    // selection with nothing held. A move without a pressed button ends it.
    const onMove = (event: PointerEvent) => {
      if (event.buttons === 0) release();
    };
    window.addEventListener("pointerup", release);
    window.addEventListener("pointercancel", release);
    window.addEventListener("pointermove", onMove);
    return () => {
      window.removeEventListener("pointerup", release);
      window.removeEventListener("pointercancel", release);
      window.removeEventListener("pointermove", onMove);
    };
  }, []);

  // Escape is the way out of a selection: the same key closes the sheets, and a
  // list of ticked rows with no obvious way to untick them is a trap.
  useEffect(() => {
    const onKey = (event: KeyboardEvent) => {
      if (event.key !== "Escape") return;
      // A sheet on top closes itself on the same key; clearing the selection
      // underneath it as well would be a second, invisible action.
      if (document.querySelector('[role="dialog"]')) return;
      if (useApp.getState().picked.size === 0) return;
      clearPicked();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [clearPicked]);
  const openMenu = useCallback(
    (track: LibraryTrack, anchor: { x: number; y: number }) =>
      setMenu({ track, x: anchor.x, y: anchor.y }),
    [],
  );
  const runUpgrade = useCallback(
    (track: LibraryTrack) => void upgrade(track),
    // `upgrade` is recreated with the list it reads; keeping it as the dependency
    // is what makes the row update when the job state does.
    [upgrade],
  );

  /// Runs one lookup over every ticked row.
  ///
  /// Sequential on purpose: both services are rate-limited by the caller's IP,
  /// and a burst of parallel requests is what gets a client blocked. The pass
  /// writes into the files as it goes, so an interrupted run keeps what it
  /// already found.
  const runBulk = async (kind: "meta" | "lyrics") => {
    const chosen = tracks.filter((track) => picked.has(track.id));
    if (!chosen.length) return;
    setBulk({ kind, done: 0, total: chosen.length });
    let changed = 0;
    let failed = 0;
    let done = 0;
    // Four lookups at a time. One at a time is why a selection of forty tracks
    // sat there for a minute: every track costs two round trips, and the
    // catalogues answer in parallel anyway. Four is far below what any of them
    // calls a burst, and the pass still writes each file as it goes, so an
    // interrupted run keeps what it already found.
    const cursor = { next: 0 };
    const worker = async () => {
      for (;;) {
        const index = cursor.next++;
        if (index >= chosen.length) return;
        const track = chosen[index];
        try {
          if (kind === "meta") {
            // `quick`: MusicBrainz is skipped when its one-per-second slot is
            // busy instead of queueing the whole pass behind it.
            const proposal = await api.trackMetadataPreview(track.id, "", true);
            if (proposal.diffs.length) {
              await api.libraryUpdate(track.id, proposal.patch);
              changed += 1;
            }
          } else {
            const text = await api.lookupLyrics(
              track.artist,
              track.title,
              track.album,
              track.durationMs,
            );
            if (text) {
              await api.libraryUpdate(track.id, { lyrics: text });
              changed += 1;
            }
          }
        } catch {
          failed += 1;
        }
        done += 1;
        setBulk({ kind, done, total: chosen.length });
      }
    };
    try {
      await Promise.all(Array.from({ length: Math.min(4, chosen.length) }, () => worker()));
      toast(
        t(kind === "meta" ? "lib.bulkMetaDone" : "lib.bulkLyricsDone", {
          count: changed,
          failed,
        }),
        changed ? "success" : "info",
      );
      clearPicked();
      await load();
    } finally {
      setBulk(null);
    }
  };

  /// The actions the menu offers for one row. Everything the row used to do
  /// with a button is here, plus the two panels that had no place in a list.
  const rowActions = (track: LibraryTrack): MenuAction[] => [
    {
      id: "play",
      label: t("menu.play"),
      icon: "play_arrow",
      onSelect: () => useApp.getState().setPlaying(track, tracks),
    },
    {
      id: "queue",
      label: t("menu.addToQueue"),
      icon: "queue_music",
      onSelect: () => {
        // The store answers whether it actually queued anything: a track that is
        // already in the queue is not a success to report.
        if (useApp.getState().addToQueue(track)) {
          toast(t("lib.queuedOne", { title: track.title }), "success");
        } else {
          toast(t("lib.alreadyQueued", { title: track.title }), "info");
        }
      },
    },
    {
      id: "metadata",
      label: t("menu.metadata"),
      icon: "edit",
      separated: true,
      onSelect: () => setEditing(track),
    },
    {
      id: "online",
      label: t("menu.metadataOnline"),
      icon: "auto_fix_high",
      onSelect: () => setMetadataOf(track),
    },
    {
      id: "lyrics",
      label: t("menu.lyrics"),
      icon: "subtitles",
      onSelect: () => setLyricsOf(track),
    },
    {
      id: "quality",
      label: t("menu.quality"),
      icon: "verified",
      separated: true,
      onSelect: () => setQualityOf(track),
    },
    {
      id: "upgrade",
      label: t("lib.upgrade"),
      icon: "system_update",
      disabled: busyId === track.id || Boolean(upgradeJob?.running),
      onSelect: () => void upgrade(track),
    },
    {
      id: "reveal",
      label: t("menu.reveal"),
      icon: "folder_open",
      separated: true,
      onSelect: () => void reveal(track),
    },
    {
      id: "delete",
      label: t("lib.delete"),
      icon: "delete",
      danger: true,
      // Deleting a file from disk is not undoable, so the menu asks first
      // instead of deleting on the click that opened it.
      onSelect: () => setDeleting(track),
    },
  ];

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
            <Button variant="tonal" size="compact" icon="search" onClick={() => void scan()}>
              {t("lib.scan")}
            </Button>
            <Button
              variant="tonal"
              size="compact"
              icon="folder_open"
              onClick={() => void api.openDownloadDir().catch((error) => toast(String(error), "error"))}
            >
              {t("lib.openFolder")}
            </Button>
          </div>
        </div>


        {bulk ? (
          <div className="lib-upgrade animate-in">
            <Progress value={(bulk.done / bulk.total) * 100} />
            <span className="md-body-sm muted grow truncate">
              {t(bulk.kind === "meta" ? "lib.bulkMeta" : "lib.bulkLyrics", {
                done: bulk.done,
                total: bulk.total,
              })}
            </span>
          </div>
        ) : null}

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

        {/* The three actions that work on a selection, always on screen: the
            bar that appears once something is ticked is where they used to
            live, and a button nobody can see is a button nobody uses. */}
        <div className="lib-bulk-bar">
          <Button
            variant="text"
            size="compact"
            icon={allPicked ? "deselect" : "select_all"}
            disabled={!tracks.length}
            onClick={() =>
              allPicked
                ? clearPicked()
                : useApp.setState({ picked: new Set(tracks.map((track) => track.id)) })
            }
          >
            {allPicked ? t("home.selectNone") : t("home.selectAll")}
          </Button>
          {/* These two stay live with an empty selection: a greyed row of the
              only buttons that do something read as a broken screen. Pressing
              one without a selection says what to do instead of doing nothing. */}
          <Button
            variant="tonal"
            size="compact"
            icon="auto_fix_high"
            disabled={Boolean(bulk) || Boolean(upgradeJob?.running)}
            onClick={() =>
              picked.size ? void runBulk("meta") : toast(t("lib.pickFirst"), "info")
            }
          >
            {t("lib.findMetaPicked")}
          </Button>
          <Button
            variant="tonal"
            size="compact"
            icon="subtitles"
            disabled={Boolean(bulk) || Boolean(upgradeJob?.running)}
            onClick={() =>
              picked.size ? void runBulk("lyrics") : toast(t("lib.pickFirst"), "info")
            }
          >
            {t("lib.findLyricsPicked")}
          </Button>
          {/* The quality pass belongs with the other work that runs over a
              selection: it is the same kind of action, and the header keeps
              only what acts on the whole library at once. */}
          <Button
            variant="tonal"
            size="compact"
            icon="system_update"
            disabled={Boolean(upgradeJob?.running) || !tracks.length}
            onClick={() => void startUpgradeAll()}
          >
            {t("lib.upgradeAll")}
          </Button>
          {/* Play, queue and delete are icons: three labelled buttons next to the
              four above pushed the row onto a second line. The label is the
              tooltip, and the trash keeps the danger colour. */}
          <span className="lib-bulk-actions">
            <IconButton
              icon="play_arrow"
              label={t("lib.playPicked")}
              variant="tonal"
              disabled={!picked.size}
              onClick={() => {
                const chosen = tracks.filter((track) => picked.has(track.id));
                if (chosen.length) useApp.getState().setPlaying(chosen[0], chosen);
                clearPicked();
              }}
            />
            <IconButton
              icon="queue_music"
              label={t("lib.addPickedToQueue")}
              variant="tonal"
              disabled={!picked.size}
              onClick={() => {
                const queue = useApp.getState();
                let added = 0;
                for (const track of tracks.filter((entry) => picked.has(entry.id))) {
                  if (queue.addToQueue(track)) added += 1;
                }
                toast(
                  added ? t("lib.queued", { count: added }) : t("lib.alreadyQueuedAll"),
                  added ? "success" : "info",
                );
                clearPicked();
              }}
            />
            <IconButton
              icon="delete"
              label={t("lib.deletePicked")}
              variant="tonal"
              className="danger"
              disabled={!picked.size}
              onClick={() => setDeletingMany(true)}
            />
          </span>
          <span className="lib-picked-count">
            {picked.size ? t("lib.picked", { count: picked.size }) : t("lib.pickedNone")}
          </span>
        </div>

        {loading && !tracks.length ? (
          <p className="lib-hint">{t("lib.loading")}</p>
        ) : tracks.length === 0 ? (
          // An empty answer to a search word is not an empty library: telling the
          // user to scan the folder when the folder is full is the wrong advice.
          filter.trim() ? (
            <div className="empty-state">
              <Icon name="search" size={30} />
              <div className="md-title">{t("lib.filterEmptyTitle")}</div>
              <p className="md-body-sm muted">{t("lib.filterEmptyBody", { word: filter.trim() })}</p>
              <Button variant="tonal" size="compact" onClick={() => setFilter("")}>
                {t("lib.clearFilter")}
              </Button>
            </div>
          ) : (
          <div className="empty-state">
            <Icon name="library_music" size={30} />
            <div className="md-title">{t("lib.emptyTitle")}</div>
            <p className="md-body-sm muted">{t("lib.emptyBody")}</p>
            <Button variant="tonal" size="compact" icon="search" onClick={() => void scan()}>
              {t("lib.scan")}
            </Button>
          </div>
          )
        ) : (
          <div className="library-list">
            {tracks.map((track) => (
              <LibraryRow
                key={track.id}
                track={track}
                busy={busyId === track.id || Boolean(upgradeJob?.running)}
                picked={picked.has(track.id)}
                playing={playingId === track.id}
                paused={playbackPaused}
                cover={covers[track.id]}
                onPlay={play}
                onPause={() => setPaused(!playbackPaused)}
                onPick={pick}
                onPickStart={pickStart}
                onPickEnter={pickEnter}
                dragged={dragged}
                onOpen={setDetails}
                onMenu={openMenu}
                onNotice={(track, anchor) => setNotice({ track, x: anchor.x, y: anchor.y })}
                onUpgrade={runUpgrade}
                onCover={setCoverOf}
              />
            ))}
          </div>
        )}
      </div>

      {matching ? (
        <TrackMatcher
          key={matching.id}
          track={matching}
          onClose={() => setMatching(null)}
          onDone={async () => {
            setMatching(null);
            await load();
          }}
        />
      ) : null}

      {details ? (
        <TrackDetails
          track={details}
          onClose={() => {
            // Closing shrinks the picture back into the row it came from.
            const from = takeCover();
            const row = document.querySelector('[data-cover-id="' + details.id + '"] .lib-cover');
            growFrom(row, from, 340);
            setDetails(null);
          }}
          onPlay={play}
          onEdit={(track) => setEditing(track)}
          onMetadata={(track) => setMetadataOf(track)}
          onMatch={(track) => setMatching(track)}
          onMenu={openMenu}
          onChanged={async () => {
            await load();
            // The page shows the row it was opened with: after the file was
            // rewritten it has to show the new values, not the old ones.
            setDetails((current) =>
              current
                ? useApp.getState().libraryTracks.find((entry) => entry.id === current.id) ?? current
                : current,
            );
          }}
        />
      ) : null}

      {menu ? (
        <TrackMenu
          anchor={{ x: menu.x, y: menu.y }}
          onClose={() => setMenu(null)}
          actions={rowActions(menu.track)}
        />
      ) : null}

      {notice ? (
        <TrackMenu
          anchor={{ x: notice.x, y: notice.y }}
          note={t("lib.notYandex")}
          onClose={() => setNotice(null)}
          actions={[
            {
              id: "find",
              label: t("lib.notYandexFind"),
              icon: "search",
              onSelect: () => setMatching(notice.track),
            },
            {
              id: "none",
              label: t("lib.notYandexNone"),
              icon: "deselect",
              onSelect: () => {
                const id = notice.track.id;
                void api.libraryMarkMissing(id).then(() => void load()).catch((error: Error) => {
                  toast(String(error.message), "error");
                });
              },
            },
          ]}
        />
      ) : null}

      {deletingMany ? (
        <Modal label={t("lib.deletePicked")} onClose={() => setDeletingMany(false)}>
          <div className="modal-head">
            <span className="md-title">{t("lib.deletePicked")}</span>
            <IconButton
              icon="close"
              label={t("lib.cancel")}
              size="small"
              onClick={() => setDeletingMany(false)}
            />
          </div>
          <div className="modal-body">
            <p className="lib-hint">{t("lib.deletePickedBody", { count: picked.size })}</p>
          </div>
          <div className="modal-foot">
            <Button variant="text" onClick={() => setDeletingMany(false)}>
              {t("lib.cancel")}
            </Button>
            <Button variant="danger-tonal" onClick={() => void removePicked()}>
              {t("lib.deleteConfirm")}
            </Button>
          </div>
        </Modal>
      ) : null}

      {deleting ? (
        <Modal label={t("lib.delete")} onClose={() => setDeleting(null)}>
          <div className="modal-head">
            <span className="md-title">{t("lib.delete")}</span>
            <IconButton icon="close" label={t("lib.cancel")} size="small" onClick={() => setDeleting(null)} />
          </div>
          <div className="modal-body">
            <p className="lib-hint">
              {t("lib.deleteBody", { title: deleting.title || t("lib.untitled") })}
            </p>
          </div>
          <div className="modal-foot">
            <Button variant="text" onClick={() => setDeleting(null)}>
              {t("lib.cancel")}
            </Button>
            <Button
              variant="danger-tonal"
              onClick={() => {
                const victim = deleting;
                setDeleting(null);
                void remove(victim);
              }}
            >
              {t("lib.deleteConfirm")}
            </Button>
          </div>
        </Modal>
      ) : null}

      {qualityOf ? (
        <QualitySheet track={qualityOf} onClose={() => setQualityOf(null)} />
      ) : null}

      {metadataOf ? (
        <MetadataSheet
          track={metadataOf}
          onClose={() => setMetadataOf(null)}
          onApplied={async () => {
            delete coversCache[metadataOf.id];
            await load();
          }}
        />
      ) : null}

      {lyricsOf ? (
        <LyricsPicker
          track={lyricsOf}
          onClose={() => setLyricsOf(null)}
          onPicked={async () => {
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
function CoverButton({
  track,
  cover,
  readOnly = false,
  onChanged,
}: {
  track: LibraryTrack;
  /// The picture as the list loaded it; empty string means "this file has none".
  cover: string | undefined;
  readOnly?: boolean;
  /// Called with the new picture after the file was rewritten.
  onChanged: (id: number, cover: string) => void;
}) {
  const t = useT();
  const toast = useApp((state) => state.toast);
  const [busy, setBusy] = useState(false);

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
      onChanged(track.id, fresh ?? "");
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
      onClick={() => {
        if (!readOnly) void pick();
      }}
      disabled={busy}
      // The picture still opens the picker from the menu and the track page; on
      // the playing row the click belongs to the player.
      tabIndex={readOnly ? -1 : undefined}
      aria-label={readOnly ? undefined : t("lib.changeCover")}
      aria-hidden={readOnly || undefined}
      title={readOnly ? undefined : t("lib.changeCover")}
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
          onError={() => onChanged(track.id, "")}
        />
      ) : (
        <Icon name="album" size={18} />
      )}
      {readOnly ? null : (
        <span className="lib-cover-edit">
          <Icon name="edit" size={14} />
        </span>
      )}
    </button>
  );
}

const LibraryRow = memo(function LibraryRow({
  track,
  busy,
  picked,
  playing,
  paused,
  cover,
  onPlay,
  onPause,
  onPick,
  onPickStart,
  onPickEnter,
  dragged,
  onOpen,
  onMenu,
  onNotice,
  onUpgrade,
  onCover,
}: {
  track: LibraryTrack;
  busy: boolean;
  picked: boolean;
  /// This row is the one in the player, which changes what a click on the name
  /// and the cover does and how the row is drawn.
  playing: boolean;
  paused: boolean;
  /// The picture the list loaded for this row; empty means the file has none.
  cover: string | undefined;
  // Every handler takes the row it acts on, so one function per action serves
  // the whole list: a fresh closure per row defeats the memo above.
  onPlay: (track: LibraryTrack) => void;
  onPause: () => void;
  onPick: (track: LibraryTrack) => void;
  /// Begins a drag run from this row; the value it sets is the opposite of the
  /// row's current state.
  onPickStart: (track: LibraryTrack) => void;
  /// Extends a run that is already in progress over this row.
  onPickEnter: (track: LibraryTrack) => void;
  /// Set once the pointer crossed into another row. The click that ends such a
  /// gesture belongs to it, not to the row it landed on.
  dragged: { current: boolean };
  /// Opens the track page, which is what a click on the row does.
  onOpen: (track: LibraryTrack) => void;
  /// Opens the actions menu at the pointer.
  onMenu: (track: LibraryTrack, anchor: { x: number; y: number }) => void;
  /// Opens the explanation of a file that was not downloaded here.
  onNotice: (track: LibraryTrack, anchor: { x: number; y: number }) => void;
  /// Opens the now-playing view; only the row that is playing answers it.
  onUpgrade: (track: LibraryTrack) => void;
  /// Called after a cover was written into the file.
  onCover: (id: number, cover: string) => void;
}) {
  const t = useT();
  const lang = useLang();

  return (
    <div
      className={
        "library-row" +
        (picked ? " picked" : "") +
        (playing ? " playing" : "") +
        (playing && paused ? " paused" : "")
      }
      // The row opens the track page; the checkbox strip, the play button and the
      // action buttons each stop the click and do their own thing.
      onClick={(event) => {
        // The click that ends a drag belongs to the gesture: opening the track
        // page because the mouse was released over a row would undo the work.
        if (dragged.current) return;
        // The page grows its cover out of this row's picture.
        rememberCoverFrom(event.currentTarget.querySelector(".lib-cover"));
        onOpen(track);
      }}
      // A pointer moving over a row during a run ticks it, which is what makes
      // selecting thirty files one gesture instead of thirty clicks.
      onPointerEnter={() => onPickEnter(track)}
      // A right click is the actions menu, the way it is in every file list. The
      // webview's own menu (reload, save as) has nothing to do with a track.
      onContextMenu={(event) => {
        event.preventDefault();
        onMenu(track, { x: event.clientX, y: event.clientY });
      }}
    >
      {/* The whole strip is the selection target, not the 20px box: a checkbox
          you have to hit exactly is a checkbox nobody uses. */}
      {/* The strip is a click target only: the checkbox inside is the control
          the keyboard and a screen reader reach, and two of them would be two
          stops on every row. */}
      <span
        className="lib-pick"
        // The press sets the row and arms a run; the click that follows it is
        // filtered out in `onPick` so the row is not toggled twice.
        onPointerDown={(event) => {
          if (event.button !== 0) return;
          event.stopPropagation();
          onPickStart(track);
        }}
        onClick={(event) => event.stopPropagation()}
      >
        <Checkbox checked={picked} onChange={() => onPick(track)} label={t("lib.pick")} />
      </span>
      <button
        type="button"
        className="lib-play"
        onClick={(event) => {
          event.stopPropagation();
          // The button is the transport for this row: on the track that is
          // already playing it pauses instead of restarting.
          if (playing) onPause();
          else onPlay(track);
        }}
        aria-label={playing && !paused ? t("lib.pause") : t("lib.play")}
      >
        <Icon name={playing && !paused ? "pause" : "play_arrow"} filled />
      </button>
      {/* The picture is a display here: replacing it is an edit, and edits live
          in the tag sheet, not on a click on a list row. */}
      <span data-cover-id={track.id} onClick={(event) => event.stopPropagation()}>
        <CoverButton track={track} cover={cover} readOnly onChanged={onCover} />
      </span>

      <div className="lib-names">
        <span className="lib-title">{track.title || t("lib.untitled")}</span>
        <span className="lib-meta">
          {[track.artist, track.album, track.year ? String(track.year) : ""]
            .filter(Boolean)
            .join(" · ")}
        </span>
      </div>
      {playing ? (
        <span className="lib-equalizer" aria-hidden>
          <i />
          <i />
          <i />
        </span>
      ) : null}

      {/* A file with no catalogue id cannot be compared with anything, so it
          says so and offers the lookup. The mark goes away once the user
          answers "my track is not there". */}
      {!track.trackId && !track.yandexMissing ? (
        <button
          type="button"
          className="lib-notice"
          aria-label={t("lib.notYandex")}
          title={t("lib.notYandex")}
          onClick={(event) => {
            event.stopPropagation();
            const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
            onNotice(track, { x: box.right, y: box.bottom + 6 });
          }}
        >
          <Icon name="error" size={18} />
        </button>
      ) : null}

      <Badge tone="neutral">
        {/* A tag block without a codec would leave a bare pill. */}
        {[track.codec, track.bitrate ? String(track.bitrate) : ""].filter(Boolean).join(" ") || "—"}
      </Badge>
      <span className="lib-duration">{clock(track.durationMs)}</span>
      <span className="lib-size">{formatSize(track.sizeBytes, lang)}</span>

      {/* The buttons act on the row, not on it: without this a click on one
          opens the row menu as well. */}
      <div className="lib-actions" onClick={(event) => event.stopPropagation()}>
        <IconButton
          icon="system_update"
          label={t("lib.upgrade")}
          size="small"
          disabled={busy}
          onClick={() => onUpgrade(track)}
        />
        {/* The same menu the right click opens: a right click is a shortcut, not
            the only way in. Without this the row's actions are unreachable from
            the keyboard and on a touch screen. */}
        <IconButton
          icon="more_vert"
          label={t("details.more")}
          size="small"
          onClick={(event) => {
            const box = (event.currentTarget as HTMLElement).getBoundingClientRect();
            onMenu(track, { x: box.right, y: box.bottom + 6 });
          }}
        />
      </div>
    </div>
  );
});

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
  // The list leaves the lyrics out and this editor writes the field back:
  // saving before the text arrives would replace the lyrics with nothing.
  const [lyricsLoaded, setLyricsLoaded] = useState(false);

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

  useEffect(() => {
    let alive = true;
    api
      .libraryLyrics(track.id)
      .then((text) => {
        if (!alive) return;
        setDraft((current) => ({ ...current, lyrics: text }));
        setLyricsLoaded(true);
      })
      .catch(() => {
        // A failed read must not lock the editor: the field stays empty and the
        // save proceeds, which is the behaviour before the lyrics were split out.
        if (alive) setLyricsLoaded(true);
      });
    return () => {
      alive = false;
    };
  }, [track.id]);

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
          {/* The picture is a tag like any other, and the row no longer rewrites
              the file on a click: this is where it is replaced. */}
          <CoverField track={track} onChanged={() => undefined} />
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
          <Button variant="filled" disabled={saving || !lyricsLoaded} onClick={() => void save()}>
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
  /// Closes the dialog without answering; the row keeps its warning mark.
  onClose: () => void;
  /// Called after the file was linked (and replaced, when a better copy exists).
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
      // The point of linking is the better copy, so the file is replaced right
      // away. One toast at the end says what actually happened; a pass that is
      // already running owns the writer, and that refusal is not a failed link.
      try {
        const outcome = await api.libraryUpgrade(track.id);
        if (outcome.status === "upgraded") {
          toast(t("lib.upgraded", { title: track.title, detail: outcome.detail }), "success");
        } else {
          toast(t("lib.alreadyBest", { detail: outcome.detail }), "info");
        }
      } catch {
        toast(t("lib.matchLinked", { title: candidate.title }), "info");
      }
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

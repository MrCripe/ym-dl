import { create } from "zustand";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { api, subscribe, type AccountInfo, type Batch, type HistoryEntry, type HistorySummary, type JobProgress, type LibraryTrack, type LibrarySort, type SearchTrack, type Settings, type SourceInfo, type TrackState, type UpgradeProgress } from "./api";

/// What a catalogue page holds: a track found by search, not a file on disk.
type CatalogRow = SearchTrack;
import { findUpdate, installUpdate, type AvailableUpdate } from "./update";
import { resolveLang, translate } from "./i18n";

export type Page = "home" | "library" | "downloads" | "settings";

/// One selection waiting in the download queue, with the label it shows.
///
/// The row describes itself: a whole album is an album, a whole artist page is
/// a discography, and anything else is the list of names it actually holds.
/// Without them a queue of five tracks and a queue of one album read the same.
export type QueuedBatch = {
  id: number;
  title: string;
  count: number;
  batch: Batch;
  /// What the selection came from: album, artist, playlist, likes or a track.
  kind: SourceInfo["kind"];
  subtitle: string;
  cover: string | null;
  /// The tracks themselves, for a selection that is not a whole release.
  names: { title: string; artist: string }[];
};
export type Toast = { id: number; text: string; tone: "info" | "error" | "success"; action?: string; page?: Page };

type LogLine = { level: string; message: string; time: number };

type State = {
  ready: boolean;
  initError: string;
  /** Heading for the boot-error screen: reading the settings and subscribing to
   *  the job events are different failures. */
  initErrorTitle: string;
  needsToken: boolean;
  settings: Settings | null;
  /** Unsaved edits. Lives in the store so leaving the page does not drop them. */
  settingsDraft: Settings | null;
  settingsDirty: boolean;
  account: AccountInfo | null;
  page: Page;
  source: SourceInfo | null;
  selected: Set<string>;
  loadingSource: boolean;
  resolveProgress: { done: number; total: number } | null;
  downloading: boolean;
  /// The job is paused, not stopped: it keeps its place in the queue.
  jobPaused: boolean;
  progress: JobProgress | null;
  tracks: TrackState[];
  logs: LogLine[];
  toasts: Toast[];
  /** The version the startup check found, so any screen can offer the update. */
  availableUpdate: AvailableUpdate | null;
  updateProgress: number | null;
  /** Portable unpack: the built-in updater cannot replace the binary in place. */
  portable: boolean;
  /** The library track currently in the player, if any. */
  playing: LibraryTrack | null;
  /**
   * What "next" and "previous" walk through: the list as the user sees it,
   * captured at the moment of the click. Keeping it separate from the screen
   * means a filter typed after playback started does not reshuffle the player.
   */
  playlist: LibraryTrack[];
  playIndex: number;
  playNext: () => void;
  playPrev: () => void;
  /// Plays catalogue rows — a search result, an album, an artist's tracks — in
  /// the same bar the library uses. The file is fetched on demand, so a page of
  /// fifty tracks costs one download, not fifty.
  playCatalog: (rows: CatalogRow[], index: number) => void;
  /// Whether a previous and a next track exist. One definition, so the bar and
  /// the full-screen player never disagree about what the arrows can do.
  canPrev: () => boolean;
  canNext: () => boolean;
  /// Kept in the store so the player bar survives navigation without restarting.
  paused: boolean;
  /// Whether the rest of the list plays in random order. The list itself is
  /// never reordered, so switching this off restores the order it started in.
  shuffle: boolean;
  /// The random order picked for what plays next, consumed one track at a time.
  shuffleOrder: LibraryTrack[];
  /// What shuffle already played, so "previous" walks back the way it came.
  shuffleHistory: LibraryTrack[];
  toggleShuffle: () => void;
  /// The full-screen now-playing view. Clicking the title or the cover of the
  /// track that is playing opens it from anywhere the track is shown.
  nowPlaying: boolean;
  setNowPlaying: (open: boolean) => void;
  /// Playback level, 0 to 1. Remembered between launches.
  volume: number;
  setVolume: (volume: number) => void;
  /// Playback position and length, in seconds. In the store because the bar,
  /// the full-screen player and the lyrics all read the same clock. Named apart
  /// from `progress`, which is the download job.
  playTime: number;
  playLength: number;
  setPlayTime: (seconds: number) => void;
  setPlayLength: (seconds: number) => void;
  /// Jumps to a moment, if the audio element is listening.
  seekTo: (seconds: number) => void;
  /// Whether the lyrics pane under the bar is open.
  lyricsOpen: boolean;
  toggleLyrics: () => void;
  /// Tracks the user explicitly queued after the current one. Kept apart from
  /// `playlist`, which is the list the current track was started from: mixing
  /// the two made "add to queue" a no-op on anything already on screen.
  playQueue: LibraryTrack[];
  /// Appends a track to the playback queue. Returns false when it is already
  /// there, so the caller can tell the user the truth instead of a false toast.
  addToQueue: (track: LibraryTrack) => boolean;
  /// Rows ticked in the library. Ids, not objects: the list is reloaded often.
  picked: Set<number>;
  togglePicked: (id: number) => void;
  /// Picks or unpicks one row outright. Dragging across the list sets the same
  /// value on every row it touches, which a toggle cannot do.
  setPicked: (id: number, picked: boolean) => void;
  clearPicked: () => void;
  /// Bumped on every "play this" click. Clicking the row that is already in the
  /// bar leaves `playing` unchanged, so the bar needs a second signal to restart.
  playNonce: number;
  /// Which way the last track change went: 1 for the next one, -1 for the
  /// previous, 0 when a track was picked outright. The full-screen player slides
  /// its content in from that side.
  playStep: number;
  /// The list starts over at the end instead of stopping.
  repeat: boolean;
  toggleRepeat: () => void;
  /// The last list the library loaded, so opening the screen paints rows at once
  /// and the fresh answer only replaces them.
  libraryTracks: LibraryTrack[];
  setLibraryTracks: (tracks: LibraryTrack[]) => void;
  /// Bumped after the startup scan, so an already open list reloads instead of
  /// showing what the folder held a moment ago.
  libraryRevision: number;
  /// How many tracks the censorship list holds; 0 until it is loaded.
  censorCount: number;
  /// How the library list is ordered and narrowed. Kept here because the shell
  /// remounts a page on every switch to replay its entrance animation.
  librarySort: LibrarySort;
  libraryDescending: boolean;
  libraryFilter: string;
  setLibrarySort: (sort: LibrarySort) => void;
  setLibraryDescending: (descending: boolean) => void;
  setLibraryFilter: (filter: string) => void;
  /// Selections added with "В очередь": remembered but not started until the
  /// user presses "Начать".
  queue: QueuedBatch[];
  /// Finished jobs, newest first. Loaded when the history view opens, not at
  /// startup: most launches never look at it.
  history: HistoryEntry[];
  historySummary: HistorySummary | null;
  historyLoading: boolean;
  /// The library-wide quality upgrade, kept here so leaving the library screen
  /// does not hide a job that keeps running in the background.
  upgrade: UpgradeProgress | null;
  upgradeAll: () => Promise<void>;
  enqueue: () => void;
  dequeue: (id: number) => void;
  clearQueue: () => void;
  moveQueueItem: (id: number, delta: number) => void;
  /// Drops a row at a position, which is what dragging one does: a swap of
  /// neighbours cannot express "move this album above the fourth one".
  reorderQueue: (id: number, index: number) => void;
  /// Resolves every link found in the pasted text and queues each one.
  addLinks: (text: string) => Promise<void>;
  loadHistory: () => Promise<void>;
  clearHistory: () => Promise<void>;
  setJobPaused: (paused: boolean) => void;
  setPlaying: (track: LibraryTrack | null, list?: LibraryTrack[]) => void;
  setPaused: (paused: boolean) => void;

  init: () => Promise<void>;
  setPage: (page: Page) => void;
  patchSettings: (values: Partial<Settings>) => void;
  saveSettingsDraft: () => Promise<void>;
  flushSettings: () => Promise<void>;
  finishWizard: (account: AccountInfo) => Promise<void>;
  resolve: (url: string) => Promise<void>;
  loadLikes: () => Promise<void>;
  toggleTrack: (id: string) => void;
  setAllTracks: (value: boolean) => void;
  /// Replaces the selection with exactly these ids: "select all" inside a filter.
  setSelected: (ids: string[]) => void;
  start: () => Promise<void>;
  stop: () => Promise<void>;
  openFolder: () => Promise<void>;
  installAvailableUpdate: () => Promise<void>;
  dismissUpdate: () => void;
  resetToken: () => Promise<void>;
  toast: (text: string, tone?: Toast["tone"], action?: string, page?: Page) => void;
  dismissToast: (id: number) => void;
};

/// A random order of the given tracks.
///
/// Fisher-Yates on a copy: the caller's list is the playback order and must not
/// be touched, or turning shuffle off could not restore it.
function shuffled(tracks: LibraryTrack[]): LibraryTrack[] {
  const order = [...tracks];
  for (let index = order.length - 1; index > 0; index -= 1) {
    const swap = Math.floor(Math.random() * (index + 1));
    [order[index], order[swap]] = [order[swap], order[index]];
  }
  return order;
}

/// The level the last session ended on, so the bar does not jump at startup.
function storedVolume(): number {
  try {
    const raw = window.localStorage.getItem("ymdl.volume");
    const level = raw === null ? Number.NaN : Number(raw);
    return Number.isFinite(level) ? Math.min(Math.max(level, 0), 1) : 0.8;
  } catch {
    return 0.8;
  }
}

/// The last seek request, and who is listening for it. The audio element lives
/// in the bar, so a slider in another component asks through here instead of
/// reaching into it.
const seekListeners = new Set<(seconds: number) => void>();

/// Subscribes to seek requests; returns the unsubscribe.
export function onSeek(listener: (seconds: number) => void): () => void {
  seekListeners.add(listener);
  return () => seekListeners.delete(listener);
}

let toastId = 0;
let saveTimer = 0;
/// The live event subscription, so `init` can replace it instead of stacking.
let unsubscribe: UnlistenFn | null = null;
/// Bumped by every init: a slower subscribe from an older call disposes its own
/// set instead of overwriting the newer one that the shell is already using.
let initGeneration = 0;
/// Order of settings writes: two overlapping saves must not land out of order.
let saveSequence = 0;
/// The startup scan runs once per launch, however many times init is called.
let scanStarted = false;

/**
 * Translation for code that runs outside a component.
 *
 * The store raises toasts from event handlers and timers, where a hook cannot be
 * used; it reads the current language from its own state instead.
 */
function tr(lang: string | undefined, key: string, vars?: Record<string, string | number>) {
  return translate(resolveLang(lang), key, vars);
}

export const useApp = create<State>((set, get) => ({
  ready: false,
  initError: "",
  initErrorTitle: "app.settingsError",
  needsToken: true,
  settings: null,
  settingsDraft: null,
  settingsDirty: false,
  account: null,
  page: "home",
  source: null,
  selected: new Set<string>(),
  loadingSource: false,
  resolveProgress: null,
  downloading: false,
  jobPaused: false,
  progress: null,
  tracks: [],
  logs: [],
  toasts: [],
  availableUpdate: null,
  updateProgress: null,
  portable: false,
  playing: null,
  playlist: [],
  playIndex: -1,
  paused: false,
  playTime: 0,
  playLength: 0,
  shuffle: false,
  shuffleOrder: [],
  shuffleHistory: [],
  nowPlaying: false,
  volume: storedVolume(),
  lyricsOpen: false,
  playQueue: [],
  picked: new Set<number>(),
  playNonce: 0,
  playStep: 0,
  repeat: false,
  queue: [],
  history: [],
  historySummary: null,
  historyLoading: false,
  upgrade: null,
  libraryTracks: [],
  libraryRevision: 0,
  censorCount: 0,
  librarySort: "added",
  libraryDescending: true,
  libraryFilter: "",

  init: async () => {
    // A second init (the retry button, or StrictMode running the effect twice)
    // must not leave the previous set of listeners behind: every log line and
    // every toast would then arrive twice.
    const generation = ++initGeneration;
    unsubscribe?.();
    unsubscribe = null;
    // Registered before anything can fail: the download page must hear the job
    // even when reading the settings below goes wrong. A rejected listener set
    // (the event plugin refusing to start) used to reject init itself, and the
    // shell then sat on the boot screen forever with no error and no retry: say
    // what happened instead, so the error screen offers its retry button.
    const dispose = await subscribe({
      onTrack: (state) =>
        set((current) => {
          const tracks = [...current.tracks];
          tracks[state.index] = state;
          return { tracks };
        }),
      onProgress: (progress) => set({ progress, downloading: progress.running }),
      onResolve: (resolveProgress) => set({ resolveProgress }),
      onLog: (log) =>
        set((current) => ({
          logs: [...current.logs.slice(-400), { ...log, time: Date.now() }],
        })),
      onFinished: (progress) => {
        set({ progress, downloading: false });
        const lang = get().settings?.language;
        get().toast(
          progress.error
            ? tr(lang, "toast.interrupted")
            : progress.cancelled
              ? tr(lang, "toast.stopped")
              : tr(lang, "toast.finished", {
                  ok: progress.ok,
                  skipped: progress.skipped,
                  failed: progress.failed,
                }),
          progress.error || progress.failed > 0
            ? "error"
            : progress.cancelled
              ? "info"
              : "success",
          tr(lang, "nav.downloads"),
          "downloads",
        );
      },
      onUpgrade: (progress) => set({ upgrade: progress }),
      onUpgradeFinished: (progress) => {
        set({ upgrade: progress });
        const lang = get().settings?.language;
        // Files with no catalogue id are not failures: they are named in their
        // own sentence, and only a real error paints the summary red.
        const key =
          progress.failed > 0
            ? "lib.upgradeAllDone"
            : progress.unmatched > 0
              ? "lib.upgradeAllDoneUnmatched"
              : "lib.upgradeAllDone";
        get().toast(
          tr(lang, key, {
            upgraded: progress.upgraded,
            best: progress.best,
            failed: progress.failed,
            unmatched: progress.unmatched,
          }),
          progress.failed > 0 ? "error" : "success",
        );
      },
    }).catch((error) => {
      set({
        ready: true,
        needsToken: false,
        initError: String((error as Error).message),
        initErrorTitle: "app.eventsError",
      });
      return null;
    });

    if (!dispose) return;

    // A newer init (StrictMode's second run, or a retry) already owns the
    // listeners: drop this duplicate set and leave the rest to that call.
    if (generation !== initGeneration) {
      dispose();
      return;
    }
    unsubscribe = dispose;

    let settings: Settings;
    let hasToken: boolean;
    try {
      [settings, hasToken] = await Promise.all([api.settings(), api.hasToken()]);
    } catch (error) {
      // Without this the shell stays on "Запускаю ym-dl…" forever.
      set({
        ready: true,
        needsToken: false,
        initError: String((error as Error).message),
        initErrorTitle: "app.settingsError",
      });
      return;
    }
    set({ settings, settingsDraft: settings, needsToken: !hasToken, ready: true });

    if (hasToken) {
      // account_info, not probeLossless: the probe asks for the whole likes list
      // and for one file's info, and none of that is on screen before the
      // settings page. It is a button there now.
      api
        .accountInfo()
        .then(async (account) => {
          set({ account, needsToken: false });
          // The backend fills the likes username from the account, so pull the
          // settings again or the field stays empty until a restart. A draft the
          // user is already editing wins: replacing it would erase their input.
          const fresh = await api.settings().catch(() => null);
          if (fresh) {
            set((current) =>
              current.settingsDirty
                ? { settings: fresh }
                : { settings: fresh, settingsDraft: fresh },
            );
          }
        })
        .catch((error) => {
          // A rejected token must send the user back to the token screen
          // instead of leaving an empty, unusable shell.
          if (String((error as Error).message).includes("401")) {
            set({ needsToken: true, account: null });
          }
        });
    }

    // Startup update check: a found update becomes a banner with its own button,
    // so the user does not have to hunt for "Проверить" in the settings to install
    // what the app already knows about.
    // Whether this is a portable unpack matters for the update banner regardless
    // of the auto-check setting.
    api
      .environment()
      .then((env) => set({ portable: env.portable }))
      .catch(() => undefined);

    // The index is rebuilt from the folder on every start: files appear and
    // disappear outside the app — a download finished in the browser, a folder
    // moved by hand — and a list that disagrees with the disk is worse than a
    // slow start. Silent on purpose: a toast on every launch is noise, and the
    // numbers are one click away in the library header.
    // The list of censored and blocked tracks is rebuilt on every start: the
    // catalogue adds entries every few days, and a track censored since the last
    // launch has to be covered without the user pressing anything.
    // Both passes are started a moment later, not now. They walk the music
    // folder and the database, and starting them on the same tick as the first
    // paint made the window feel stuck for the first second of every launch.
    // The window is up by then, and the list fills in behind it.
    if (!scanStarted) {
      scanStarted = true;
      window.setTimeout(() => {
        api
          // The cached list is reused when it is under a day old; a download on
          // every start was a megabyte for nothing.
          .censorRefresh()
          .then((count) => set({ censorCount: count }))
          .catch(() => undefined);
        api
          .libraryScan()
          .then(() => set((current) => ({ libraryRevision: current.libraryRevision + 1 })))
          .catch(() => undefined);
      }, 900);
    }

    if (settings.checkUpdates) {
      findUpdate()
        .then((update) => {
          if (update) set({ availableUpdate: update });
        })
        .catch(() => undefined);
    }
  },

  setPage: (page) => set({ page }),

  setPlaying: (track, list) => {
    // A new track always starts from the top, playing.
    set((current) => {
      // A row click hands over the list it was in; a close button passes no
      // list, and then the previous one is kept so "next" still works.
      const playlist = list ?? current.playlist;
      const playIndex = track ? playlist.findIndex((entry) => entry.id === track.id) : -1;
      // A new list means a new random order: keeping the old one would walk
      // tracks that are no longer on screen.
      const restart = playlist !== current.playlist;
      return {
        playing: track,
        playlist,
        playIndex,
        paused: false,
        // Stopping ends the session: a queue left over from it would start
        // playing the moment the next track is picked.
        ...(track ? {} : { playQueue: [], shuffleHistory: [], shuffleOrder: [] }),
        playNonce: current.playNonce + 1,
        // A track picked outright starts the view at rest: only stepping
        // through the list slides it.
        playStep: 0,
        shuffleOrder: current.shuffle
          ? (restart || current.shuffleOrder.length === 0
              ? shuffled(playlist.filter((entry) => entry.id !== track?.id))
              : current.shuffleOrder.filter((entry) => entry.id !== track?.id))
          : [],
        shuffleHistory: restart ? [] : current.shuffleHistory,
      };
    });
  },

  playCatalog: (rows, index) => {
    // A catalogue row becomes a player row: the same shape the library hands
    // over, with an empty path. The bar fetches the audio when it starts, and
    // the negative id keeps it out of the library, whose ids are positive.
    const list: LibraryTrack[] = rows.map((row, position) => ({
      id: -(position + 1),
      trackId: row.id,
      isrc: "",
      title: row.title,
      artist: row.artist,
      albumArtist: row.artist,
      album: row.album,
      genre: "",
      year: null,
      trackNumber: null,
      discNumber: null,
      label: "",
      composer: "",
      comment: "",
      lyrics: "",
      explicit: null,
      yandexMissing: false,
      durationMs: row.durationMs,
      codec: "",
      bitrate: 0,
      path: "",
      sizeBytes: 0,
      addedAt: 0,
      cover: row.cover,
    }));
    const track = list[Math.min(Math.max(index, 0), list.length - 1)];
    if (track) get().setPlaying(track, list);
  },

  playNext: () => {    const { playlist, playIndex, playQueue, playing, shuffle, shuffleOrder, shuffleHistory } = get();
    // A queued track comes before the rest of the list: that is what "add to
    // queue" promised the user.
    if (playQueue.length) {
      const [next, ...rest] = playQueue;
      // The queue plays over the list, it does not replace it: recomputing the
      // position against a list the queued track may not be in would lose it.
      set({
        playQueue: rest,
        playing: next,
        paused: false,
        playNonce: get().playNonce + 1,
        playStep: 1,
      });
      return;
    }
    if (shuffle) {
      // An exhausted order starts over instead of dropping into the linear one:
      // mixing the two modes plays the neighbour of a track the random walk
      // never reached.
      const order = shuffleOrder.length
        ? shuffleOrder
        : shuffled(playlist.filter((entry) => entry.id !== playing?.id));
      if (!order.length) return;
      const [next, ...rest] = order;
      // The current track goes on the history stack first, so "previous" can
      // walk the same random path backwards.
      set({
        shuffleOrder: rest,
        shuffleHistory: playing ? [...shuffleHistory, playing] : shuffleHistory,
      });
      get().setPlaying(next, playlist);
      set({ playStep: 1 });
      return;
    }
    // With repeat on, the end of the list wraps around instead of stopping.
    const next = playlist[playIndex + 1] ?? (get().repeat ? playlist[0] : undefined);
    // The end of the list is not an error: playback simply stops there.
    if (next) {
      get().setPlaying(next, playlist);
      set({ playStep: 1 });
    }
  },

  playPrev: () => {
    const { playlist, playIndex, playing, shuffle, shuffleHistory, shuffleOrder } = get();
    if (shuffle && shuffleHistory.length) {
      const previous = shuffleHistory[shuffleHistory.length - 1];
      set({
        shuffleHistory: shuffleHistory.slice(0, -1),
        // The track being left goes back to the front of the random order, so
        // "next" returns to it instead of skipping it.
        shuffleOrder: playing ? [playing, ...shuffleOrder] : shuffleOrder,
      });
      get().setPlaying(previous, playlist);
      set({ playStep: -1 });
      return;
    }
    if (shuffle) {
      // Nothing was played yet in this random walk: there is no "back" to take.
      return;
    }
    const previous = playlist[playIndex - 1];
    if (previous) {
      get().setPlaying(previous, playlist);
      set({ playStep: -1 });
    }
  },

  toggleShuffle: () => {
    const { shuffle, playlist, playing } = get();
    if (shuffle) {
      // Off restores the order the list was started in: `playlist` was never
      // touched, so dropping the random order is all it takes.
      set({ shuffle: false, shuffleOrder: [], shuffleHistory: [] });
      return;
    }
    set({
      shuffle: true,
      shuffleOrder: shuffled(playlist.filter((entry) => entry.id !== playing?.id)),
      shuffleHistory: [],
    });
  },

  toggleRepeat: () => set((current) => ({ repeat: !current.repeat })),

  // Closing the screen clears the direction: the slide belongs to the track
  // change that just happened, and a stale one replays when it is reopened.
  setNowPlaying: (nowPlaying) =>
    set(nowPlaying ? { nowPlaying } : { nowPlaying, playStep: 0 }),

  setPaused: (paused) => set({ paused }),

  setPlayTime: (playTime) => set({ playTime }),
  setPlayLength: (playLength) => set({ playLength }),

  seekTo: (seconds) => {
    // The element owns the playhead; the store only carries the request.
    seekListeners.forEach((listener) => listener(seconds));
  },

  canPrev: () => {
    const { playIndex, playQueue, shuffle, shuffleHistory } = get();
    if (playQueue.length) return true;
    if (shuffle) return shuffleHistory.length > 0;
    return playIndex > 0;
  },

  canNext: () => {
    const { playlist, playIndex, playQueue, shuffle, shuffleOrder } = get();
    if (playQueue.length) return true;
    if (shuffle) return shuffleOrder.length > 0;
    return playIndex >= 0 && playIndex + 1 < playlist.length;
  },

  setVolume: (volume) => {
    const level = Math.min(Math.max(volume, 0), 1);
    set({ volume: level });
    try {
      window.localStorage.setItem("ymdl.volume", String(level));
    } catch {
      // A blocked storage is not a reason to lose the volume for this session.
    }
  },

  toggleLyrics: () => set((current) => ({ lyricsOpen: !current.lyricsOpen })),

  addToQueue: (track) => {
    const state = get();
    // The same file twice in a row is a mistake, not a request.
    if (state.playQueue.some((entry) => entry.id === track.id)) {
      return false;
    }
    if (state.playing?.id === track.id) {
      return false;
    }
    set({ playQueue: [...state.playQueue, track] });
    return true;
  },

  togglePicked: (id) => {
    set((current) => {
      const picked = new Set(current.picked);
      if (picked.has(id)) {
        picked.delete(id);
      } else {
        picked.add(id);
      }
      return { picked };
    });
  },

  setPicked: (id, picked) =>
    set((current) => {
      if (current.picked.has(id) === picked) return {};
      const next = new Set(current.picked);
      if (picked) next.add(id);
      else next.delete(id);
      return { picked: next };
    }),

  clearPicked: () => set({ picked: new Set<number>() }),


  setLibraryTracks: (libraryTracks) => set({ libraryTracks }),
  setLibrarySort: (librarySort) => set({ librarySort }),
  setLibraryDescending: (libraryDescending) => set({ libraryDescending }),
  setLibraryFilter: (libraryFilter) => set({ libraryFilter }),

  enqueue: () => {
    const { source, selected } = get();
    if (!source || selected.size === 0) {
      get().toast(tr(get().settings?.language, "home.enqueueEmpty"), "info");
      return;
    }
    const chosen = source.tracks.filter((track) => selected.has(track.id));
    const trackIds = chosen.map((track) => track.id);
    const title = source.kind === "likes" ? tr(get().settings?.language, "home.likesOwn") : source.title;
    set((current) => ({
      queue: [
        ...current.queue,
        {
          id: Date.now() + current.queue.length,
          title,
          count: trackIds.length,
          kind: source.kind,
          subtitle: source.subtitle,
          cover: source.cover,
          names: chosen.map((track) => ({ title: track.title, artist: track.artist })),
          batch: {
            trackIds,
            sourceKind: source.kind,
            title,
            full: isFullSource(source, trackIds, bypassOn()),
          },
        },
      ],
    }));
    get().toast(tr(get().settings?.language, "home.enqueued", { title, count: trackIds.length }), "success");
  },

  dequeue: (id) => set((current) => ({ queue: current.queue.filter((item) => item.id !== id) })),

  clearQueue: () => set({ queue: [] }),

  reorderQueue: (id, index) =>
    set((current) => {
      const from = current.queue.findIndex((item) => item.id === id);
      if (from < 0) return {};
      const to = Math.min(Math.max(index, 0), current.queue.length - 1);
      if (to === from) return {};
      const queue = [...current.queue];
      const [moved] = queue.splice(from, 1);
      queue.splice(to, 0, moved);
      return { queue };
    }),

  moveQueueItem: (id, delta) =>
    set((current) => {
      const from = current.queue.findIndex((item) => item.id === id);
      const to = from + delta;
      // The ends are not errors: the arrow is simply already at the edge.
      if (from < 0 || to < 0 || to >= current.queue.length) return {};
      const queue = [...current.queue];
      [queue[from], queue[to]] = [queue[to], queue[from]];
      return { queue };
    }),

  addLinks: async (text) => {
    const urls = linksIn(text);
    const lang = get().settings?.language;
    if (!urls.length) {
      get().toast(tr(lang, "home.pasteNoLinks"), "info");
      return;
    }
    set({ loadingSource: true, resolveProgress: { done: 0, total: urls.length } });
    const added: QueuedBatch[] = [];
    const failed: string[] = [];
    for (const [index, url] of urls.entries()) {
      try {
        const source = await api.resolve(url);
        const chosen = source.tracks.filter((track) => track.available);
        const trackIds = chosen.map((track) => track.id);
        if (trackIds.length === 0) {
          failed.push(source.title || url);
        } else {
          const title = source.kind === "likes" ? tr(lang, "home.likesOwn") : source.title;
          added.push({
            id: Date.now() + index,
            title,
            count: trackIds.length,
            kind: source.kind,
            subtitle: source.subtitle,
            cover: source.cover,
            names: chosen.map((track) => ({ title: track.title, artist: track.artist })),
            batch: {
              trackIds,
              sourceKind: source.kind,
              title,
              full: isFullSource(source, trackIds, bypassOn()),
            },
          });
        }
      } catch {
        // One bad link must not throw away the others the user pasted with it.
        failed.push(url);
      }
      set({ resolveProgress: { done: index + 1, total: urls.length } });
    }
    set((current) => ({
      queue: [...current.queue, ...added],
      loadingSource: false,
      resolveProgress: null,
    }));
    if (added.length) {
      get().toast(tr(lang, "toast.linksQueued", { count: added.length }), "success");
    }
    if (failed.length) {
      get().toast(tr(lang, "toast.linksFailed", { count: failed.length }), "error");
    }
  },

  setJobPaused: (paused) => {
    set({ jobPaused: paused });
    void api.setPaused(paused).catch((error) => {
      // The backend refused: put the button back where it was rather than
      // showing a pause that is not happening.
      set({ jobPaused: !paused });
      get().toast(String((error as Error).message), "error");
    });
  },

  loadHistory: async () => {
    set({ historyLoading: true });
    try {
      const [history, historySummary] = await Promise.all([
        api.history(100),
        api.historySummary(),
      ]);
      set({ history, historySummary, historyLoading: false });
    } catch (error) {
      set({ historyLoading: false });
      get().toast(String((error as Error).message), "error");
    }
  },

  clearHistory: async () => {
    try {
      await api.clearHistory();
      set({ history: [], historySummary: null });
    } catch (error) {
      get().toast(String((error as Error).message), "error");
    }
  },

  upgradeAll: async () => {
    // Set before the first event arrives: the backend reads the library and asks
    // the service first, and a button that looks untouched for a second reads as
    // "the click did nothing".
    set({
      upgrade: {
        done: 0,
        total: 0,
        upgraded: 0,
        best: 0,
        failed: 0,
        unmatched: 0,
        title: "",
        running: true,
        cancelled: false,
      },
    });
    try {
      await api.libraryUpgradeAll();
    } catch (error) {
      set({ upgrade: null });
      get().toast(String((error as Error).message), "error");
    }
  },

  patchSettings: (values) => {
    set((current) => {
      const base = current.settingsDraft ?? current.settings;
      if (!base) return {};
      return { settingsDraft: { ...base, ...values }, settingsDirty: true };
    });
    // Autosave: one write shortly after the last change, so dragging a slider
    // does not hammer the disk but nothing is ever left unsaved.
    window.clearTimeout(saveTimer);
    saveTimer = window.setTimeout(() => {
      void get()
        .saveSettingsDraft()
        .catch((error) => get().toast(String((error as Error).message), "error"));
    }, 400);
  },

  saveSettingsDraft: async () => {
    const draft = get().settingsDraft ?? get().settings;
    if (!draft) return;
    const mine = ++saveSequence;
    const saved = await api.saveSettings(draft);
    // An autosave and a flush can overlap; only the newest write may decide what
    // is stored, otherwise the older answer rolls the settings back.
    if (mine !== saveSequence) return;
    // Keep edits made while the request was in flight: replacing the draft with
    // the saved copy would silently discard whatever the user typed meanwhile.
    set((current) =>
      current.settingsDraft === draft
        ? { settings: saved, settingsDraft: saved, settingsDirty: false }
        : { settings: saved },
    );
  },

  flushSettings: async () => {
    window.clearTimeout(saveTimer);
    if (!get().settingsDirty) return;
    await get().saveSettingsDraft();
  },

  finishWizard: async (account) => {
    set({ account, needsToken: false });
    const settings = await api.settings();
    set({ settings, settingsDraft: settings });
  },

  resolve: async (url) => {
    set({ loadingSource: true, resolveProgress: null });
    try {
      const source = await api.resolve(url);
      const bypass = bypassOn();
      set({
        source,
        selected: new Set(
          source.tracks
            .filter((track) => track.available || bypass)
            .map((track) => track.id),
        ),
        loadingSource: false,
        resolveProgress: null,
      });
      // Remember the link so the next launch starts where the user left off.
      // It goes through the draft: writing it straight to `settings` would be
      // undone by the next autosave, which persists the draft.
      const base = get().settingsDraft ?? get().settings;
      if (base && base.lastUrl !== url) {
        set({ settingsDraft: { ...base, lastUrl: url }, settingsDirty: true });
        void get()
          .flushSettings()
          .catch(() => undefined);
      }
    } catch (error) {
      set({ loadingSource: false, resolveProgress: null });
      get().toast(String((error as Error).message), "error");
    }
  },

  loadLikes: async () => {
    set({ loadingSource: true });
    try {
      const source = await api.likes();
      set({
        source,
        selected: new Set(source.tracks.filter((track) => track.available).map((track) => track.id)),
        loadingSource: false,
      });
    } catch (error) {
      set({ loadingSource: false });
      get().toast(String((error as Error).message), "error");
    }
  },

  toggleTrack: (id) =>
    set((current) => {
      const selected = new Set(current.selected);
      if (selected.has(id)) {
        selected.delete(id);
      } else {
        selected.add(id);
      }
      return { selected };
    }),

  setSelected: (ids) => set({ selected: new Set(ids) }),

  setAllTracks: (value) =>
    set((current) => {
      if (!current.source) return {};
      // With the bypass on, a blocked track is as selectable as any other: the
      // download takes it from the mirror instead of the catalogue.
      const bypass =
        (current.settingsDraft ?? current.settings)?.bypassCensorship ?? false;
      return {
        selected: value
          ? new Set(
              current.source.tracks
                .filter((track) => track.available || bypass)
                .map((track) => track.id),
            )
          : new Set<string>(),
      };
    }),

  start: async () => {
    const { selected, source, queue } = get();
    // The queue runs first, then whatever is selected right now. A track can sit
    // in both — it was added to the queue and left selected — so the second copy
    // is dropped instead of downloading the same file twice.
    const batches: Batch[] = queue.map((item) => item.batch);
    if (source && selected.size > 0) {
      const trackIds = source.tracks
        .filter((track) => selected.has(track.id))
        .map((track) => track.id);
      batches.push({
        trackIds,
        sourceKind: source.kind,
        // The history row and the playlist name come from here.
        title: source.kind === "likes" ? tr(get().settings?.language, "home.likesOwn") : source.title,
        full: isFullSource(source, trackIds, bypassOn()),
      });
    }
    const seen = new Set<string>();
    const unique: Batch[] = [];
    for (const batch of batches) {
      const trackIds = batch.trackIds.filter((id) => !seen.has(id));
      trackIds.forEach((id) => seen.add(id));
      if (trackIds.length > 0) {
        unique.push({
          sourceKind: batch.sourceKind,
          trackIds,
          title: batch.title,
          // Deduplication can shorten the batch; a shortened batch is no
          // longer the whole album and must not claim a playlist.
          full: batch.full && trackIds.length === batch.trackIds.length,
        });
      }
    }
    if (unique.length === 0) return;
    // The queue is emptied only once the backend accepted the job: a failed
    // start must not throw away selections the user spent time collecting.
    set({
      downloading: true,
      jobPaused: false,
      tracks: [],
      logs: [],
      page: "downloads",
      progress: null,
    });
    try {
      // The source kind picks the path template: likes, an album and a loose
      // track each has its own idea of where the file belongs.
      await api.start(unique);
      set({ queue: [] });
    } catch (error) {
      set({ downloading: false });
      get().toast(String((error as Error).message), "error");
    }
  },

  stop: async () => {
    let accepted: boolean;
    try {
      accepted = await api.stop();
    } catch (error) {
      // A rejected stop is not a stopped job: say so instead of pretending.
      get().toast(String((error as Error).message), "error");
      return;
    }
    if (!accepted) {
      // Nothing was running: saying "stopping" would be a lie.
      set({ downloading: false, jobPaused: false });
      get().toast(tr(get().settings?.language, "toast.alreadyStopped"), "info");
      return;
    }
    get().toast(tr(get().settings?.language, "toast.stopping"));
  },

  openFolder: async () => {
    await api.openDownloadDir();
  },

  installAvailableUpdate: async () => {
    // A second click must not start a second download of the same installer: the
    // button is disabled only after a re-render, so two clicks in one frame would
    // otherwise both reach downloadAndInstall.
    if (get().updateProgress !== null) return;
    const lang = get().settings?.language;
    set({ updateProgress: 0 });
    try {
      await installUpdate(({ downloaded, total }) => {
        set({
          updateProgress:
            total && total > 0 ? Math.min(100, Math.round((downloaded / total) * 100)) : 0,
        });
      });
      // installUpdate relaunches the app; reaching here means it did not.
      get().toast(tr(lang, "set.updateInstalled"), "success");
    } catch (error) {
      set({ updateProgress: null });
      get().toast(tr(lang, "set.updateError", { error: (error as Error).message }), "error");
    }
  },

  dismissUpdate: () => set({ availableUpdate: null }),


  resetToken: async () => {
    await api.clearToken();
    // Reset the in-memory state as well: reloading the webview used to be the
    // only trigger, and it left the old account and page behind when it failed.
    set({
      needsToken: true,
      account: null,
      source: null,
      selected: new Set<string>(),
      page: "home",
      downloading: false,
      progress: null,
      tracks: [],
      logs: [],
    });
    get().toast(tr(get().settings?.language, "toast.tokenCleared"), "success");
  },

  toast: (text, tone = "info", action, page) => {
    const id = ++toastId;
    set((current) => ({ toasts: [...current.toasts, { id, text, tone, action, page }] }));
    window.setTimeout(() => get().dismissToast(id), 6000);
  },

  dismissToast: (id) =>
    set((current) => ({ toasts: current.toasts.filter((toast) => toast.id !== id) })),
}));

/// Whether the user asked for blocked tracks to be taken from a mirror.
///
/// Read from the draft: the switch saves itself a moment later, and a batch
/// queued in that window must follow what the screen shows.
function bypassOn(): boolean {
  const { settingsDraft, settings } = useApp.getState();
  return (settingsDraft ?? settings)?.bypassCensorship ?? false;
}

/**
 * Whether the selection covers the whole source.
 *
 * A partial album saved as `.m3u8` claims to be the record and is missing
 * tracks, so only a complete one counts. A playlist is a list of tracks by
 * definition and is treated the same way when it is downloaded in full.
 * "Мне нравится" is not: it is an ever-changing collection, not a release.
 */
export function isFullSource(
  source: { kind: string; tracks: { id: string; available: boolean }[] },
  trackIds: string[],
  // With the bypass on, a blocked track is downloaded like any other, so a
  // collection that includes one is still complete.
  bypass = false,
): boolean {
  // "Мне нравится" is a list the user curates: downloaded whole, it is a playlist
  // like any other. A single track never is.
  if (!["album", "artist", "playlist", "likes"].includes(source.kind)) return false;
  // Unique ids: a playlist may list the same track twice, and counting rows
  // would then report a complete download as partial forever.
  const available = new Set(
    source.tracks
      .filter((track) => track.available || bypass)
      .map((track) => track.id),
  ).size;
  return available > 0 && new Set(trackIds).size === available;
}

/**
 * Every Yandex Music link in a pasted block, in order, without duplicates.
 *
 * The clipboard usually brings a wall of text with the link buried in it, and
 * people paste several at once, so splitting on whitespace is not enough:
 * anything between `music.yandex.` and the next whitespace is a candidate.
 */
export function linksIn(text: string): string[] {
  // The scheme is optional: a link pasted from a chat arrives as
  // "music.yandex.ru/album/…", and requiring "https://" silently dropped it.
  const found =
    text.match(/(?:https?:\/\/)?(?:www\.)?music\.yandex\.[a-z]+\/[^\s"'<>]*/g) ?? [];
  const seen = new Set<string>();
  const urls: string[] = [];
  for (const raw of found) {
    // Trailing punctuation comes along when the link sits in a sentence.
    const url = raw.replace(/[),.;!?]+$/, "");
    if (seen.has(url)) continue;
    seen.add(url);
    urls.push(url);
  }
  return urls;
}

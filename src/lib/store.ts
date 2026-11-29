import { create } from "zustand";
import type { UnlistenFn } from "@tauri-apps/api/event";
import { api, subscribe, type AccountInfo, type Batch, type HistoryEntry, type HistorySummary, type JobProgress, type LibraryTrack, type LibrarySort, type Settings, type SourceInfo, type TrackState, type UpgradeProgress } from "./api";
import { findUpdate, installUpdate, type AvailableUpdate } from "./update";
import { resolveLang, translate } from "./i18n";

export type Page = "home" | "library" | "downloads" | "settings";

/// One selection waiting in the download queue, with the label it shows.
export type QueuedBatch = { id: number; title: string; count: number; batch: Batch };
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
  /// Kept in the store so the player bar survives navigation without restarting.
  paused: boolean;
  /// Bumped on every "play this" click. Clicking the row that is already in the
  /// bar leaves `playing` unchanged, so the bar needs a second signal to restart.
  playNonce: number;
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
  /// Files the quality pass could not name, waiting for the user to pick the
  /// catalogue match. Kept here so the dialog survives leaving the screen.
  matchQueue: LibraryTrack[];
  dropMatch: (id: number) => void;
  /// The library-wide quality upgrade, kept here so leaving the library screen
  /// does not hide a job that keeps running in the background.
  upgrade: UpgradeProgress | null;
  upgradeAll: () => Promise<void>;
  enqueue: () => void;
  dequeue: (id: number) => void;
  clearQueue: () => void;
  moveQueueItem: (id: number, delta: number) => void;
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

let toastId = 0;
let saveTimer = 0;
/// The live event subscription, so `init` can replace it instead of stacking.
let unsubscribe: UnlistenFn | null = null;
/// Bumped by every init: a slower subscribe from an older call disposes its own
/// set instead of overwriting the newer one that the shell is already using.
let initGeneration = 0;
/// Order of settings writes: two overlapping saves must not land out of order.
let saveSequence = 0;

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
  playNonce: 0,
  queue: [],
  history: [],
  historySummary: null,
  historyLoading: false,
  upgrade: null,
  matchQueue: [],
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
      onNeedsMatch: (track) =>
        set((current) =>
          // One dialog per file: the pass can reach the same row twice only
          // if the user restarts it, and a duplicate would open two dialogs.
          current.matchQueue.some((queued) => queued.id === track.id)
            ? {}
            : { matchQueue: [...current.matchQueue, track] },
        ),
      onUpgradeFinished: (progress) => {
        set({ upgrade: progress });
        const lang = get().settings?.language;
        get().toast(
          tr(lang, "lib.upgradeAllDone", {
            upgraded: progress.upgraded,
            best: progress.best,
            failed: progress.failed,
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
      api
        .probeLossless()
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
      return {
        playing: track,
        playlist,
        playIndex,
        paused: false,
        playNonce: current.playNonce + 1,
      };
    });
  },

  playNext: () => {
    const { playlist, playIndex } = get();
    const next = playlist[playIndex + 1];
    // The end of the list is not an error: playback simply stops there.
    if (next) get().setPlaying(next, playlist);
  },

  playPrev: () => {
    const { playlist, playIndex } = get();
    const previous = playlist[playIndex - 1];
    if (previous) get().setPlaying(previous, playlist);
  },

  setPaused: (paused) => set({ paused }),

  setLibrarySort: (librarySort) => set({ librarySort }),
  setLibraryDescending: (libraryDescending) => set({ libraryDescending }),
  setLibraryFilter: (libraryFilter) => set({ libraryFilter }),

  enqueue: () => {
    const { source, selected } = get();
    if (!source || selected.size === 0) {
      get().toast(tr(get().settings?.language, "home.enqueueEmpty"), "info");
      return;
    }
    const trackIds = source.tracks
      .filter((track) => selected.has(track.id))
      .map((track) => track.id);
    const title = source.kind === "likes" ? tr(get().settings?.language, "home.likesOwn") : source.title;
    set((current) => ({
      queue: [
        ...current.queue,
        {
          id: Date.now() + current.queue.length,
          title,
          count: trackIds.length,
          batch: {
            trackIds,
            sourceKind: source.kind,
            title,
            full: isFullSource(source, trackIds),
          },
        },
      ],
    }));
    get().toast(tr(get().settings?.language, "home.enqueued", { title, count: trackIds.length }), "success");
  },

  dequeue: (id) => set((current) => ({ queue: current.queue.filter((item) => item.id !== id) })),

  clearQueue: () => set({ queue: [] }),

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
        const trackIds = source.tracks.filter((track) => track.available).map((track) => track.id);
        if (trackIds.length === 0) {
          failed.push(source.title || url);
        } else {
          const title = source.kind === "likes" ? tr(lang, "home.likesOwn") : source.title;
          added.push({
            id: Date.now() + index,
            title,
            count: trackIds.length,
            batch: { trackIds, sourceKind: source.kind, title, full: isFullSource(source, trackIds) },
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
      set({
        source,
        selected: new Set(source.tracks.filter((track) => track.available).map((track) => track.id)),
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
      return {
        selected: value
          ? new Set(current.source.tracks.filter((track) => track.available).map((track) => track.id))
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
        full: isFullSource(source, trackIds),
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

  dropMatch: (id) =>
    set((current) => ({ matchQueue: current.matchQueue.filter((track) => track.id !== id) })),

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

/**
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
): boolean {
  // "Мне нравится" is a list the user curates: downloaded whole, it is a playlist
  // like any other. A single track never is.
  if (!["album", "artist", "playlist", "likes"].includes(source.kind)) return false;
  // Unique ids: a playlist may list the same track twice, and counting rows
  // would then report a complete download as partial forever.
  const available = new Set(
    source.tracks.filter((track) => track.available).map((track) => track.id),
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

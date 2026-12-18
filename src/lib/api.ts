import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type Settings = {
  username: string;
  downloadDir: string;
  /// One template per source: likes, albums and single tracks differ.
  patternLikes: string;
  patternAlbum: string;
  patternSingle: string;
  /// The pre-1.4.0 single template. Only read by the backend migration.
  pathPattern: string;
  quality: number;
  /// Which numbering `quality` uses; 0 is a config written before 1.4.3.
  qualityScale: number;
  skipExisting: boolean;
  embedCover: boolean;
  coverOriginal: boolean;
  coverResolution: number;
  /// `lrc-file` keeps the timed text beside the audio instead of in the tag.
  lyricsFormat: "none" | "text" | "lrc" | "lrc-file";
  lyricsFallback: boolean;
  compatibilityLevel: number;
  onlyMusic: boolean;
  stickToArtist: boolean;
  unsafePath: boolean;
  delay: number;
  timeout: number;
  tries: number;
  retryDelay: number;
  extractFlac: boolean;
  theme: "system" | "light" | "dark";
  accent: string;
  language: "auto" | "ru" | "en";
  checkUpdates: boolean;
  lastUrl: string;
  concurrent: number;
  /// Write the cover as `cover.jpg` beside the audio file.
  sidecarCover: boolean;
  /// Write an `.m3u8` playlist for an album, a playlist or the likes list.
  writeM3u: boolean;
  /// Write an `.m3u8` only for a complete album or discography.
  m3uFullOnly: boolean;
  /// Write `explicit`, `label` and `composer` when the service provides them.
  extendedTags: boolean;
  /// Take tracks the catalogue refuses to serve from a community mirror.
  bypassCensorship: boolean;
};

export type AccountInfo = {
  uid: string;
  login: string;
  name: string;
  hasPlus: boolean;
  losslessOk: boolean | null;
  probeCodec: string;
  probeBitrate: number;
  note: string;
};

export type TrackItem = {
  id: string;
  title: string;
  artist: string;
  album: string;
  duration: string;
  available: boolean;
  year: number | null;
};

export type SourceInfo = {
  kind: "track" | "album" | "playlist" | "artist" | "likes";
  title: string;
  subtitle: string;
  tracks: TrackItem[];
  /// Preview shown before anything is downloaded.
  cover: string | null;
  year: number | null;
  quality: string;
};

/// One track row in the search results.
export type SearchTrack = {
  id: string;
  title: string;
  artist: string;
  album: string;
  durationMs: number;
  cover: string | null;
  link: string;
};

/// A card in one of the horizontal shelves.
export type SearchCard = {
  title: string;
  subtitle: string;
  cover: string | null;
  link: string;
  /// Artists are circles, albums and playlists squares.
  round: boolean;
};

export type SearchResults = {
  tracks: SearchTrack[];
  artists: SearchCard[];
  albums: SearchCard[];
  playlists: SearchCard[];
};

/// A catalogue page opened from a search result.
export type CatalogPage = {
  kind: "track" | "album" | "artist";
  id: string;
  title: string;
  subtitle: string;
  /// "Альбом", "Сингл", "Исполнитель" — the word above the title.
  label: string;
  cover: string | null;
  year: number | null;
  tracks: SearchTrack[];
  albums: SearchCard[];
  link: string;
};

export type TrackState = {
  index: number;
  id: string;
  title: string;
  artist: string;
  status: "pending" | "downloading" | "ok" | "failed" | "skipped" | "cancelled";
  doneBytes: number;
  totalBytes: number;
  path: string;
  message: string;
};

export type JobProgress = {
  done: number;
  total: number;
  ok: number;
  failed: number;
  skipped: number;
  running: boolean;
  stopping: boolean;
  cancelled: boolean;
  error: boolean;
};

export type JobLog = { level: "info" | "ok" | "warn" | "error"; message: string };

export type UpdateEntry = {
  kind: "app";
  name: string;
  installed: string;
  latest: string;
  newer: boolean;
  checked: boolean;
  detail: string;
};

export type EnvironmentInfo = {
  appVersion: string;
  configPath: string;
  portable: boolean;
  tokenFile: boolean;
  os: string;
};

/// One downloaded file as the local index knows it.
export type LibraryTrack = {
  id: number;
  trackId: string;
  isrc: string;
  title: string;
  artist: string;
  albumArtist: string;
  album: string;
  genre: string;
  year: number | null;
  trackNumber: number | null;
  discNumber: number | null;
  /// Everything the tag editor can change, read back from the file.
  label: string;
  composer: string;
  comment: string;
  lyrics: string;
  explicit: boolean | null;
  /// The quality pass could not find this file in the catalogue and the user
  /// said so: it is skipped instead of being asked about on every run.
  yandexMissing: boolean;
  /// Only a catalogue row carries one: a track found by search has no file yet,
  /// and its picture comes from the search response instead of a tag block.
  cover?: string | null;
  durationMs: number;
  codec: string;
  bitrate: number;
  path: string;
  sizeBytes: number;
  addedAt: number;
};

/// One field as the metadata sheet shows it: what the file has and what it would
/// get.
export type MetadataDiff = { field: string; before: string; after: string };

/// What the catalogues would change, and where the answers came from.
export type MetadataProposal = {
  diffs: MetadataDiff[];
  /// Exactly the fields in `diffs`, ready for `libraryUpdate`.
  patch: TagPatch;
  sources: string[];
  note: string;
};

/// One lyrics text on offer, or a source that had nothing.
export type LyricsCandidate = {
  source: string;
  synced: boolean;
  /// Non-empty lines: what tells a full text from a stub.
  lines: number;
  /// The first lines without their timings, for the row.
  preview: string;
  /// None when this source had nothing to offer.
  text: string | null;
};

/// What the analyzer measured on one file.
export type QualityReport = {
  verdict: "ok" | "suspicious" | "broken";
  /// Why the verdict came out that way, in the words the sheet shows.
  reasons: string[];
  codec: string;
  sampleRate: number;
  channels: number;
  /// What the file claims in STREAMINFO.
  bitsPerSample: number;
  /// What the samples can actually carry: a 16-bit master upscaled to 24 has 16.
  effectiveBits: number;
  durationMs: number;
  md5Streaminfo: string;
  md5Computed: string;
  /// `null` when there is nothing to compare against.
  md5Ok: boolean | null;
  peakDb: number;
  rmsDb: number;
  dynamicRangeDb: number;
  clippingSamples: number;
  clippingPercent: number;
  /// Where the spectrum ends, in Hz. `null` when it reaches Nyquist.
  spectralCutoffHz: number | null;
  analyzedAt: number;
};

export type TagPatch = {
  title?: string;
  artist?: string;
  albumArtist?: string;
  album?: string;
  genre?: string;
  /// `null` clears the tag, `undefined` leaves it as it is.
  year?: number | null;
  trackNumber?: number | null;
  discNumber?: number | null;
  isrc?: string;
  label?: string;
  composer?: string;
  comment?: string;
  lyrics?: string;
  explicit?: boolean;
};

export type ScanReport = {
  scanned: number;
  added: number;
  updated: number;
  skipped: number;
  removed: number;
};

export type UpgradeOutcome = {
  /// `upgraded`, `best` or `unavailable`.
  status: string;
  detail: string;
  path: string | null;
};

/// Progress of the library-wide quality upgrade.
export type UpgradeProgress = {
  done: number;
  total: number;
  upgraded: number;
  /// Tracks the service already gives at the best quality.
  best: number;
  failed: number;
  /// Files with no catalogue id: nothing to compare, nothing broken.
  unmatched: number;
  /// The track being re-downloaded right now.
  title: string;
  running: boolean;
  cancelled: boolean;
};

export type LibrarySort = "added" | "artist" | "album" | "year" | "title" | "duration";

/// One thing waiting in the download queue: a selection and where it came from.
/// The kind picks the path template, so it travels with the tracks.
/// `full` is what the playlist rule reads: only a complete album or the whole
/// discography earns an `.m3u8`, a partial selection does not.
export type Batch = { trackIds: string[]; sourceKind: string; title: string; full: boolean };

/// One finished download job, as the history screen shows it.
export type HistoryEntry = {
  id: number;
  title: string;
  sourceKind: string;
  total: number;
  ok: number;
  skipped: number;
  failed: number;
  /// Unix seconds.
  finishedAt: number;
};

/// Totals across every recorded job.
export type HistorySummary = {
  jobs: number;
  ok: number;
  skipped: number;
  failed: number;
  lastAt: number;
};

const call = <T>(command: string, args?: Record<string, unknown>) =>
  invoke<T>(command, args).catch((error) => {
    throw new Error(typeof error === "string" ? error : String(error));
  });

export const api = {
  settings: () => call<Settings>("get_settings"),
  saveSettings: (settings: Settings) => call<Settings>("save_settings", { settings }),
  hasToken: () => call<boolean>("has_token"),
  clearToken: () => call<void>("clear_token"),
  checkToken: (token: string) => call<AccountInfo>("check_token", { token }),
  /// Opens the Yandex sign-in window and resolves once the token is captured.
  loginYandex: () => call<AccountInfo>("login_yandex"),
  resolve: (url: string) => call<SourceInfo>("resolve_source", { url }),
  search: (text: string) => call<SearchResults>("search_music", { text }),
  /// A local copy of one catalogue track, for the preview player in the search
  /// sheet. Fetched once per track and reused afterwards.
  previewAudio: (id: string) => call<string>("preview_audio", { id }),
  /// A track, an album or an artist, as the search sheet shows it.
  catalogPage: (kind: string, id: string) =>
    call<CatalogPage>("catalog_page", { kind, id }),
  likes: () => call<SourceInfo>("load_likes"),
  start: (batches: Batch[]) => call<void>("start_download", { batches }),
  stop: () => call<boolean>("stop_download"),
  setPaused: (paused: boolean) => call<boolean>("pause_download", { paused }),
  history: (limit: number) => call<HistoryEntry[]>("history", { limit }),
  historySummary: () => call<HistorySummary>("history_summary"),
  clearHistory: () => call<void>("clear_history"),
  updates: () => call<UpdateEntry[]>("check_updates"),
  environment: () => call<EnvironmentInfo>("environment"),
  openDownloadDir: () => call<void>("open_download_dir"),
  /// Opens the file manager on the folder that holds the file, and falls back to
  /// the folder itself when the desktop cannot select a single file.
  revealInFolder: (path: string) => call<void>("reveal_in_folder", { path }),
  /// The whole file of one track, for playback from memory.
  trackAudio: (path: string) => call<ArrayBuffer>("track_audio", { path }),
  /// The account only: no lossless probe, so no extra round trips at startup.
  accountInfo: () => call<AccountInfo>("account_info"),
  probeLossless: () => call<AccountInfo>("probe_lossless"),
  /// Rebuilds the list of censored and blocked tracks; returns how many it holds.
  censorRefresh: (force = false) => call<number>("censor_refresh", { force }),
  libraryList: (sort: LibrarySort, descending: boolean, filter: string) =>
    call<LibraryTrack[]>("library_list", { sort, descending, filter }),
  libraryUpdate: (id: number, patch: TagPatch) =>
    call<LibraryTrack>("library_update", { id, patch }),
  libraryDelete: (id: number) => call<string>("library_delete", { id }),
  libraryScan: () => call<ScanReport>("library_scan"),
  libraryCover: (id: number) => call<string | null>("library_cover", { id }),
  /// Covers for many rows in one call: a request per row opened a database
  /// connection per row, and the slowest ones came back without a picture.
  libraryCovers: (ids: number[]) =>
    call<Record<string, string>>("library_covers", { ids }),
  librarySetCover: (id: number, path: string) =>
    call<void>("library_set_cover", { id, path }),
  libraryUpgrade: (id: number) => call<UpgradeOutcome>("library_upgrade", { id }),
  /// Starts the re-download of the whole library at the best quality on offer.
  libraryUpgradeAll: () => call<void>("library_upgrade_all"),
  /// Closest catalogue matches for a file that has no track id.
  libraryCandidates: (id: number) => call<SearchTrack[]>("library_candidates", { id }),
  /// Links a file to a catalogue track so the quality pass can use it.
  libraryLink: (id: number, trackId: string) => call<void>("library_link", { id, trackId }),
  /// Marks a file as absent from the catalogue; it is skipped from now on.
  libraryMarkMissing: (id: number) => call<void>("library_mark_missing", { id }),
  /// Lyrics from lrclib for the values currently in the editor.
  lookupLyrics: (artist: string, title: string, album: string, durationMs: number) =>
    call<string | null>("lookup_lyrics", { artist, title, album, durationMs }),
  /// Text of a `.lrc` file the user picked.
  readLrcFile: (path: string) => call<string>("read_lrc_file", { path }),
  /// Tags suggested by the free catalogues for these values.
  /// The lyrics of one file, read when the player opens it.
  libraryLyrics: (id: number) => call<string>("library_lyrics", { id }),
  /// Measures a file, or answers from the cache until the file changes size.
  libraryQuality: (id: number, refresh = false) =>
    call<QualityReport>("library_quality", { id, refresh }),
  /// What the catalogues would change. Reads only: nothing is written until
  /// the confirmed patch goes back through `libraryUpdate`.
  /// `source` is "" for every free catalogue, otherwise the one to ask.
  /// `quick` is for a pass over many files: MusicBrainz is then skipped when its
  /// rate-limit slot is busy instead of queueing a second per track.
  trackMetadataPreview: (id: number, source = "", quick = false) =>
    call<MetadataProposal>("track_metadata_preview", { id, source, quick }),
  /// Every lyrics text on offer for one file, with the sources that missed.
  lyricsCandidates: (id: number) => call<LyricsCandidate[]>("lyrics_candidates", { id }),
};

export type JobEvents = {
  onTrack: (state: TrackState) => void;
  onProgress: (progress: JobProgress) => void;
  onLog: (log: JobLog) => void;
  onFinished: (progress: JobProgress) => void;
  onResolve: (progress: { done: number; total: number }) => void;
  onUpgrade: (progress: UpgradeProgress) => void;
  onUpgradeFinished: (progress: UpgradeProgress) => void;
};

export async function subscribe(handlers: JobEvents): Promise<UnlistenFn> {
  const unlisteners = await Promise.all([
    listen<TrackState>("job://track", (event) => handlers.onTrack(event.payload)),
    listen<JobProgress>("job://progress", (event) => handlers.onProgress(event.payload)),
    listen<JobLog>("job://log", (event) => handlers.onLog(event.payload)),
    listen<JobProgress>("job://finished", (event) => handlers.onFinished(event.payload)),
    listen<{ done: number; total: number }>("job://resolve", (event) =>
      handlers.onResolve(event.payload),
    ),
    listen<UpgradeProgress>("library://upgrade", (event) => handlers.onUpgrade(event.payload)),
    listen<UpgradeProgress>("library://upgrade-finished", (event) =>
      handlers.onUpgradeFinished(event.payload),
    ),
  ]);
  return () => unlisteners.forEach((off) => off());
}

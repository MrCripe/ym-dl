//! Local index of downloaded tracks.
//!
//! One SQLite file next to the settings holds what was downloaded, where it
//! landed and what the file says about itself. It exists for three jobs:
//!
//! 1. The library screen: sorting, filtering, editing tags, deleting files.
//! 2. Not downloading the same track twice, even after the path template
//!    changes — the old check only looked at whether one expected file existed.
//! 3. Deciding whether a track can be replaced by a better quality version.
//!
//! The database is disposable: every field can be rebuilt by reading the tags of
//! the files themselves, which is what `scan` does.

use anyhow::{Context, Result};
use rusqlite::{params, Connection, Row};
use serde::{Deserialize, Serialize};
use std::path::{Path, PathBuf};
use std::sync::OnceLock;
use std::time::{SystemTime, UNIX_EPOCH};

/// Distinguishes a missing key from an explicit `null`.
///
/// `Option<Option<T>>` with `#[serde(default)]` alone folds both into `None`;
/// this keeps `null` as `Some(None)` so the caller can clear a tag.
fn double_option<'de, D, T>(deserializer: D) -> std::result::Result<Option<Option<T>>, D::Error>
where
    D: serde::Deserializer<'de>,
    T: serde::Deserialize<'de>,
{
    Option::<T>::deserialize(deserializer).map(Some)
}

/// One downloaded file.
#[derive(Debug, Clone, Default, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct LibraryTrack {
    /// Row id, not the Yandex id: two files of the same track are two rows.
    pub id: i64,
    pub track_id: String,
    pub isrc: String,
    /// Record label, composer and the page URL the downloader wrote: the tag
    /// editor shows them, so they have to survive a round trip through the row.
    pub label: String,
    pub composer: String,
    pub comment: String,
    /// Lyrics as they sit in the file: LRC text keeps its timings.
    pub lyrics: String,
    /// `Some(true)` is explicit, `Some(false)` is clean, `None` is unknown.
    pub explicit: Option<bool>,
    /// Set when a catalogue search said this file is not there. The quality
    /// pass skips such a row instead of asking again on every run.
    pub yandex_missing: bool,
    /// The audio came from the community mirror, not from the service. Such a
    /// file must never be replaced by a catalogue copy: the catalogue one is
    /// the censored version, and a lossless censored file is worse than the
    /// clean MP3 that is already there.
    pub from_mirror: bool,
    pub title: String,
    pub artist: String,
    pub album_artist: String,
    pub album: String,
    pub genre: String,
    pub year: Option<i32>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub duration_ms: u64,
    pub codec: String,
    pub bitrate: u32,
    pub path: String,
    pub size_bytes: u64,
    pub added_at: i64,
    // The quality measurement is not a field here: it is a kilobyte of JSON per
    // row that the list never shows, and it is read by `quality_of` when the
    // sheet actually opens.
}

/// Editable fields: only what the user can change in the tag editor.
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TagPatch {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album_artist: Option<String>,
    pub album: Option<String>,
    pub genre: Option<String>,
    /// `Some(None)` clears the tag, `None` keeps what the file has. A plain
    /// `Option` cannot tell "leave it" from "erase it", and the editor needs
    /// both: a cleared field must remove the value instead of keeping it.
    #[serde(default, deserialize_with = "double_option")]
    pub year: Option<Option<i32>>,
    #[serde(default, deserialize_with = "double_option")]
    pub track_number: Option<Option<u32>>,
    #[serde(default, deserialize_with = "double_option")]
    pub disc_number: Option<Option<u32>>,
    pub isrc: Option<String>,
    pub label: Option<String>,
    pub composer: Option<String>,
    /// The track page URL, stored in the comment tag.
    pub comment: Option<String>,
    /// LRC or plain text; written to the lyrics tag as it is.
    pub lyrics: Option<String>,
    pub explicit: Option<bool>,
}

#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ScanReport {
    pub scanned: usize,
    pub added: usize,
    pub updated: usize,
    pub skipped: usize,
    /// Files whose size and time matched the row: no tag read, no write.
    pub unchanged: usize,
    /// Rows dropped because the file they pointed at is gone.
    pub removed: usize,
}

/// Set once by a test so the registry does not touch the real library.
static DB_OVERRIDE: OnceLock<PathBuf> = OnceLock::new();

pub fn db_path() -> PathBuf {
    DB_OVERRIDE
        .get()
        .cloned()
        .unwrap_or_else(|| crate::config::config_dir().join("library.db"))
}

fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|span| span.as_secs() as i64)
        .unwrap_or(0)
}

/// Schema generation, stored in the database itself as `PRAGMA user_version`.
///
/// The table and its indexes used to be re-created on every `connect()`, which
/// means every row of a scan and every cover read paid for six DDL statements.
/// The marker lives in the file rather than in a process-wide flag: a deleted or
/// replaced database is then rebuilt on the next call instead of answering
/// `no such table` until the app is restarted, and a test that points the
/// registry at a fresh file gets a schema of its own.
const SCHEMA_VERSION: i64 = 3;

/// Opens the database, creating it on first use.
///
/// A connection per call rather than one shared handle: downloads record from
/// worker threads while the UI queries from the command thread, and SQLite
/// already serialises writers. WAL plus a busy timeout covers the overlap with no
/// shared state to lock.
pub fn connect() -> Result<Connection> {
    let path = db_path();
    if let Some(parent) = path.parent() {
        std::fs::create_dir_all(parent)
            .with_context(|| format!("не удалось создать {}", parent.display()))?;
    }
    let connection = Connection::open(&path)
        .with_context(|| format!("не удалось открыть {}", path.display()))?;
    connection.busy_timeout(std::time::Duration::from_secs(5))?;
    // `synchronous` is per connection and is not stored in the file, so it has
    // to be set on every open; only `journal_mode` persists.
    connection.execute_batch("PRAGMA synchronous = NORMAL;")?;
    // `journal_mode` writes to the database, so every connection used to take a
    // write lock just to open. The library screen asks for one cover per row,
    // and those concurrent opens made some of them time out — a missing cover
    // that looked random. The mode is persisted in the file, so setting it once
    // when the schema is created is enough.
    // A database restored from a backup can sit in rollback mode even though this
    // build created it in WAL; the check is a read, and the mode is stored in the
    // file, so setting it once here keeps the concurrent opens from timing out.
    let mode: String = connection.query_row("PRAGMA journal_mode", [], |row| row.get(0))?;
    if !mode.eq_ignore_ascii_case("wal") {
        connection.execute_batch("PRAGMA journal_mode = WAL;")?;
    }
    let version: i64 =
        connection.query_row("PRAGMA user_version", [], |row| row.get(0))?;
    if version >= SCHEMA_VERSION {
        // A column added after this schema version would never reach an existing
        // file if this returned early: the check is one PRAGMA and a no-op when
        // nothing is missing.
        add_missing_columns(&connection)?;
        return Ok(connection);
    }
    connection.execute_batch(
        "PRAGMA journal_mode = WAL;
         PRAGMA synchronous = NORMAL;
         CREATE TABLE IF NOT EXISTS tracks (
             id            INTEGER PRIMARY KEY AUTOINCREMENT,
             track_id      TEXT NOT NULL DEFAULT '',
             isrc          TEXT NOT NULL DEFAULT '',
             title         TEXT NOT NULL DEFAULT '',
             artist        TEXT NOT NULL DEFAULT '',
             album_artist  TEXT NOT NULL DEFAULT '',
             album         TEXT NOT NULL DEFAULT '',
             genre         TEXT NOT NULL DEFAULT '',
             year          INTEGER,
             track_number  INTEGER,
             disc_number   INTEGER,
             duration_ms   INTEGER NOT NULL DEFAULT 0,
             codec         TEXT NOT NULL DEFAULT '',
             bitrate       INTEGER NOT NULL DEFAULT 0,
             path          TEXT NOT NULL UNIQUE,
             size_bytes    INTEGER NOT NULL DEFAULT 0,
             added_at      INTEGER NOT NULL DEFAULT 0,
             label         TEXT NOT NULL DEFAULT '',
             composer      TEXT NOT NULL DEFAULT '',
             comment       TEXT NOT NULL DEFAULT '',
             lyrics        TEXT NOT NULL DEFAULT '',
             explicit      INTEGER,
             yandex_state  INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS tracks_track_id ON tracks(track_id);
         CREATE INDEX IF NOT EXISTS tracks_isrc ON tracks(isrc);
         CREATE INDEX IF NOT EXISTS tracks_artist ON tracks(artist);
         CREATE INDEX IF NOT EXISTS tracks_album ON tracks(album);
         CREATE INDEX IF NOT EXISTS tracks_year ON tracks(year);
         -- One row per finished download job. The tracks table answers what is
         -- on disk; this answers what was downloaded, which is what the download
         -- screen shows after a restart.
         CREATE TABLE IF NOT EXISTS history (
             id          INTEGER PRIMARY KEY AUTOINCREMENT,
             title       TEXT NOT NULL DEFAULT '',
             source_kind TEXT NOT NULL DEFAULT '',
             total       INTEGER NOT NULL DEFAULT 0,
             ok          INTEGER NOT NULL DEFAULT 0,
             skipped     INTEGER NOT NULL DEFAULT 0,
             failed      INTEGER NOT NULL DEFAULT 0,
             finished_at INTEGER NOT NULL DEFAULT 0
         );
         CREATE INDEX IF NOT EXISTS history_finished ON history(finished_at);",
    )?;
    // Columns added after the first release are not in the CREATE TABLE above
    // for an existing file, and CREATE TABLE IF NOT EXISTS does not touch a
    // table that is already there. Adding what is missing keeps one code path
    // for a fresh database and for an old one.
    add_missing_columns(&connection)?;
    connection.execute_batch(&format!("PRAGMA user_version = {SCHEMA_VERSION}"))?;
    Ok(connection)
}

/// Every column the current code reads, with the default a row written by an
/// older version needs. Adding them on open is what lets a database from the
/// first release keep working without a migration step of its own.
const LATE_COLUMNS: &[(&str, &str)] = &[
    ("label", "TEXT NOT NULL DEFAULT ''"),
    ("composer", "TEXT NOT NULL DEFAULT ''"),
    ("comment", "TEXT NOT NULL DEFAULT ''"),
    ("lyrics", "TEXT NOT NULL DEFAULT ''"),
    ("explicit", "INTEGER"),
    ("yandex_state", "INTEGER NOT NULL DEFAULT 0"),
    ("from_mirror", "INTEGER NOT NULL DEFAULT 0"),
    // The last quality measurement, as JSON, and the file size it described. A
    // rewritten file changes its size, which is what invalidates the cache.
    ("quality", "TEXT NOT NULL DEFAULT ''"),
    ("quality_size", "INTEGER NOT NULL DEFAULT 0"),
    ("quality_mtime", "INTEGER NOT NULL DEFAULT 0"),
    // When the file itself last changed. The scan compares it with the size to
    // skip a file whose tags are already indexed.
    ("file_mtime", "INTEGER NOT NULL DEFAULT 0"),
];

fn add_missing_columns(connection: &Connection) -> Result<()> {
    // The statement has to die before the ALTERs run: SQLite refuses a schema
    // change while a read on the same connection is still open.
    let existing: std::collections::HashSet<String> = {
        let mut statement = connection.prepare("PRAGMA table_info(tracks)")?;
        let names = statement
            .query_map([], |row| row.get::<_, String>(1))?
            .collect::<rusqlite::Result<_>>()?;
        names
    };
    for (name, definition) in LATE_COLUMNS {
        if existing.contains(*name) {
            continue;
        }
        connection.execute_batch(&format!("ALTER TABLE tracks ADD COLUMN {name} {definition}"))?;
    }
    Ok(())
}

const COLUMNS: &str = "id, track_id, isrc, title, artist, album_artist, album, genre, year,
                       track_number, disc_number, duration_ms, codec, bitrate, path,
                       size_bytes, added_at, label, composer, comment, lyrics, explicit,
                       yandex_state, from_mirror";

/// The list query, with the lyrics left behind.
///
/// A row carries the whole text of the song, and the list is reloaded on every
/// keystroke of the filter: only the player needs the words, and it asks for
/// them by id.
const LIST_COLUMNS: &str = "id, track_id, isrc, title, artist, album_artist, album, genre, year,
                       track_number, disc_number, duration_ms, codec, bitrate, path,
                       size_bytes, added_at, label, composer, comment, '' AS lyrics, explicit,
                       yandex_state, from_mirror";

fn to_track(row: &Row<'_>) -> rusqlite::Result<LibraryTrack> {
    Ok(LibraryTrack {
        id: row.get(0)?,
        track_id: row.get(1)?,
        isrc: row.get(2)?,
        title: row.get(3)?,
        artist: row.get(4)?,
        album_artist: row.get(5)?,
        album: row.get(6)?,
        genre: row.get(7)?,
        year: row.get(8)?,
        track_number: row.get(9)?,
        disc_number: row.get(10)?,
        duration_ms: row.get::<_, i64>(11)?.max(0) as u64,
        codec: row.get(12)?,
        bitrate: row.get(13)?,
        path: row.get(14)?,
        size_bytes: row.get::<_, i64>(15)?.max(0) as u64,
        added_at: row.get(16)?,
        label: row.get(17)?,
        composer: row.get(18)?,
        comment: row.get(19)?,
        lyrics: row.get(20)?,
        explicit: row.get::<_, Option<i64>>(21)?.map(|value| value != 0),
        yandex_missing: row.get::<_, i64>(22)? != 0,
        from_mirror: row.get::<_, i64>(23)? != 0,
    })
}

/// Inserts a file, or refreshes the row that already points at the same path.
pub fn record(entry: &LibraryTrack) -> Result<i64> {
    record_stamped(&connect()?, entry, mtime_of(std::path::Path::new(&entry.path)))
}

/// The same insert on a connection the caller owns, so a scan writes many
/// files on one connection instead of opening the database per file. It also
/// records when the file itself last changed.
///
/// A rescan compares that stamp with the one on the row: a file nobody touched
/// does not need its tags read again, which is what makes a second scan of a
/// large folder take a moment instead of a minute. Zero means "unknown" and
/// leaves whatever the row already carries.
pub fn record_stamped(connection: &Connection, entry: &LibraryTrack, file_mtime: i64) -> Result<i64> {
    let added = if entry.added_at > 0 { entry.added_at } else { now() };
    connection.execute(
        "INSERT INTO tracks (track_id, isrc, title, artist, album_artist, album, genre,
                             year, track_number, disc_number, duration_ms, codec, bitrate,
                             path, size_bytes, added_at, label, composer, comment, lyrics,
                             explicit, from_mirror, file_mtime)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16,
                 ?17, ?18, ?19, ?20, ?21, ?22, ?23)
         ON CONFLICT(path) DO UPDATE SET
             -- A scan reads the id out of the file's tags. A file the user linked
             -- by hand but could not be re-downloaded still carries no id in its
             -- tags, and rewriting the row with an empty one lost the link on
             -- every rescan. An empty id from the tags is no news, not a reason
             -- to drop the id the row already has.
             track_id = CASE WHEN excluded.track_id <> '' THEN excluded.track_id ELSE track_id END,
             isrc = excluded.isrc,
             title = excluded.title,
             artist = excluded.artist,
             album_artist = excluded.album_artist,
             album = excluded.album,
             genre = excluded.genre,
             year = excluded.year,
             track_number = excluded.track_number,
             disc_number = excluded.disc_number,
             duration_ms = excluded.duration_ms,
             codec = excluded.codec,
             bitrate = excluded.bitrate,
             size_bytes = excluded.size_bytes,
             yandex_state = CASE WHEN excluded.track_id <> '' THEN 0 ELSE yandex_state END,
             label = excluded.label,
             composer = excluded.composer,
             comment = excluded.comment,
             lyrics = excluded.lyrics,
             explicit = excluded.explicit,
             from_mirror = excluded.from_mirror,
             file_mtime = CASE WHEN ?23 <> 0 THEN ?23 ELSE file_mtime END",
        params![
            entry.track_id,
            entry.isrc,
            entry.title,
            entry.artist,
            entry.album_artist,
            entry.album,
            entry.genre,
            entry.year,
            entry.track_number,
            entry.disc_number,
            entry.duration_ms as i64,
            entry.codec,
            entry.bitrate,
            entry.path,
            entry.size_bytes as i64,
            added,
            entry.label,
            entry.composer,
            entry.comment,
            entry.lyrics,
            entry.explicit.map(i64::from),
            entry.from_mirror,
            file_mtime,
        ],
    )?;
    Ok(connection.query_row(
        "SELECT id FROM tracks WHERE path = ?1",
        params![entry.path],
        |row| row.get::<_, i64>(0),
    )?)
}

/// Column for each sort the interface offers.
///
/// The value arrives from the frontend, so it is a lookup rather than text pasted
/// into the query: an unknown name must never become SQL.
fn sort_column(sort: &str) -> &'static str {
    match sort {
        "artist" => "artist COLLATE NOCASE",
        "album" => "album COLLATE NOCASE",
        "year" => "year",
        "title" => "title COLLATE NOCASE",
        "duration" => "duration_ms",
        _ => "added_at",
    }
}

/// Everything in the library, ordered and optionally narrowed by a search word.
pub fn list(root: &Path, sort: &str, descending: bool, filter: &str) -> Result<Vec<LibraryTrack>> {
    let connection = connect()?;
    let column = sort_column(sort);
    let direction = if descending { "DESC" } else { "ASC" };
    // `IS NULL` first keeps tracks with no year or no album from piling up at the
    // top of an ascending sort, which is where SQLite would otherwise put them.
    let query = format!(
        "SELECT {LIST_COLUMNS} FROM tracks
         ORDER BY {column} IS NULL, {column} {direction}, title COLLATE NOCASE ASC"
    );
    let mut statement = connection.prepare(&query)?;
    let rows = statement.query_map([], to_track)?;
    // The word is matched here, not in SQL: `LIKE` and `COLLATE NOCASE` fold the
    // ASCII range only, so a Cyrillic title in capitals never matched a lowercase
    // query. Rust's `to_lowercase` is the full Unicode table, which is what a
    // person typing in the search box expects.
    let needle = filter.trim().to_lowercase();
    let mut result = Vec::new();
    for row in rows {
        let entry = row?;
        if !under(Path::new(&entry.path), root) {
            continue;
        }
        if needle.is_empty() || contains(&entry, &needle) {
            result.push(entry);
        }
    }
    Ok(result)
}

/// Whether a path sits inside the download folder.
///
/// The comparison is canonicalised first, because Windows reports one folder in
/// more than one spelling (drive case, 8.3 names, a symlinked profile) and a
/// plain string prefix test would then hide the user own library. When either
/// side has no file behind it — an offline network share, a folder moved away —
/// the recorded spellings are compared instead of dropping the row.
fn under(path: &Path, root: &Path) -> bool {
    fn flat(value: &Path) -> String {
        value
            .to_string_lossy()
            .replace('\\', "/")
            .trim_end_matches('/')
            .to_lowercase()
    }
    // The recorded spelling is compared first: it settles every ordinary row
    // without touching the disk, and a list of a few thousand rows must not
    // spend a syscall each.
    let (text, base) = (flat(path), flat(root));
    if text == base || text.starts_with(&format!("{base}/")) {
        return true;
    }
    // Only the rows the text could not place are canonicalised: Windows reports
    // one folder in more than one spelling (drive case, 8.3 names, a symlinked
    // profile), and that is the case this second look exists for.
    match (path.canonicalize(), root.canonicalize()) {
        (Ok(path), Ok(root)) => path.starts_with(root),
        // The root itself is unreachable (an offline share, a drive that is not
        // mounted): the library is a record of what was downloaded, and a
        // network hiccup must not empty it. Only a path that cannot be placed
        // while the root is fine is left out.
        (_, Err(_)) => true,
        (Err(_), Ok(_)) => false,
    }
}

/// Whether any of the three visible names contains the (lowercased) word.
fn contains(entry: &LibraryTrack, needle: &str) -> bool {
    [&entry.title, &entry.artist, &entry.album]
        .iter()
        .any(|value| value.to_lowercase().contains(needle))
}

pub fn get(id: i64) -> Result<Option<LibraryTrack>> {
    let connection = connect()?;
    let mut statement =
        connection.prepare(&format!("SELECT {COLUMNS} FROM tracks WHERE id = ?1"))?;
    let mut rows = statement.query_map(params![id], to_track)?;
    Ok(rows.next().transpose()?)
}

/// The first file already downloaded for a Yandex track id.
pub fn find_by_track_id(track_id: &str) -> Result<Option<LibraryTrack>> {
    if track_id.is_empty() {
        return Ok(None);
    }
    let connection = connect()?;
    let mut statement = connection.prepare(&format!(
        "SELECT {COLUMNS} FROM tracks WHERE track_id = ?1 LIMIT 1"
    ))?;
    let mut rows = statement.query_map(params![track_id], to_track)?;
    Ok(rows.next().transpose()?)
}

/// Applies an edited tag to the row and hands back the updated record.
pub fn update_metadata(id: i64, patch: &TagPatch) -> Result<Option<LibraryTrack>> {
    let Some(mut entry) = get(id)? else {
        return Ok(None);
    };
    if let Some(value) = &patch.title {
        entry.title = value.clone();
    }
    if let Some(value) = &patch.artist {
        entry.artist = value.clone();
    }
    if let Some(value) = &patch.album_artist {
        entry.album_artist = value.clone();
    }
    if let Some(value) = &patch.album {
        entry.album = value.clone();
    }
    if let Some(value) = &patch.genre {
        entry.genre = value.clone();
    }
    // `Some(None)` is an explicit clear, `None` leaves the column alone.
    if let Some(value) = patch.year {
        entry.year = value;
    }
    if let Some(value) = patch.track_number {
        entry.track_number = value;
    }
    if let Some(value) = patch.disc_number {
        entry.disc_number = value;
    }
    if let Some(value) = &patch.isrc {
        entry.isrc = value.clone();
    }
    if let Some(value) = &patch.label {
        entry.label = value.clone();
    }
    if let Some(value) = &patch.composer {
        entry.composer = value.clone();
    }
    if let Some(value) = &patch.comment {
        entry.comment = value.clone();
    }
    if let Some(value) = &patch.lyrics {
        entry.lyrics = value.clone();
    }
    if let Some(value) = patch.explicit {
        entry.explicit = Some(value);
    }
    connect()?.execute(
        "UPDATE tracks SET title = ?1, artist = ?2, album_artist = ?3, album = ?4,
                          genre = ?5, year = ?6, track_number = ?7, disc_number = ?8,
                          isrc = ?9, label = ?10, composer = ?11, comment = ?12,
                          lyrics = ?13, explicit = ?14
         WHERE id = ?15",
        params![
            entry.title,
            entry.artist,
            entry.album_artist,
            entry.album,
            entry.genre,
            entry.year,
            entry.track_number,
            entry.disc_number,
            entry.isrc,
            entry.label,
            entry.composer,
            entry.comment,
            entry.lyrics,
            entry.explicit.map(i64::from),
            id,
        ],
    )?;
    Ok(Some(entry))
}

/// Points a row at a catalogue track and clears the "not found" mark.
///
/// This is how a file added by hand joins the quality pass: once it has an id,
/// everything that works for downloaded tracks works for it too.
pub fn set_track_id(id: i64, track_id: &str) -> Result<()> {
    connect()?.execute(
        "UPDATE tracks SET track_id = ?1, yandex_state = 0 WHERE id = ?2",
        params![track_id, id],
    )?;
    Ok(())
}

/// Records that the catalogue has no match for this file.
///
/// The quality pass then skips it instead of asking again on every run, which
/// is what the user asked for by pressing "моего трека нет".
pub fn mark_missing(id: i64) -> Result<()> {
    connect()?.execute(
        "UPDATE tracks SET yandex_state = 1 WHERE id = ?1",
        params![id],
    )?;
    Ok(())
}

/// Removes the row and hands back the record it pointed at.
pub fn forget(id: i64) -> Result<Option<LibraryTrack>> {
    let entry = get(id)?;
    if entry.is_some() {
        connect()?.execute("DELETE FROM tracks WHERE id = ?1", params![id])?;
    }
    Ok(entry)
}

/// Audio files the library is allowed to index.
fn is_audio(path: &Path) -> bool {
    matches!(
        path.extension()
            .and_then(|ext| ext.to_str())
            .map(str::to_ascii_lowercase)
            .as_deref(),
        Some("mp3" | "flac" | "m4a" | "aac" | "ogg" | "opus" | "wav")
    )
}

/// How many files one transaction of a scan covers.
///
/// A commit per file is a disk sync per file; one transaction for the whole
/// walk holds the write lock for minutes on a large folder, which a download
/// recording a track would hit as "database is locked".
const SCAN_BATCH: usize = 200;

/// Seconds since the epoch for a file's last change, or 0 when it cannot be read.
///
/// The scan stores this next to the size: the pair is what "nobody touched this
/// file" means, and a match lets the next scan skip reading its tags.
fn mtime_of(path: &Path) -> i64 {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        .map(|since| since.as_secs() as i64)
        .unwrap_or(0)
}

/// Rebuilds the index from the files themselves.
///
/// This is both the first-run import of a folder filled before the library
/// existed, and the repair path when the database is lost. A file that cannot be
/// parsed counts as skipped instead of aborting the walk.
pub fn scan(root: &Path) -> Result<ScanReport> {
    let mut report = ScanReport::default();
    if !root.is_dir() {
        return Ok(report);
    }
    // Repair first: rows whose file is gone would otherwise stay in the library
    // forever, and the user would have to delete each one by hand.
    report.removed = prune()?;
    let mut stack = vec![root.to_path_buf()];
    // Each entry carries what a rescan compares: the path, its size and its time.
    let mut files: Vec<(PathBuf, u64, i64)> = Vec::new();
    while let Some(dir) = stack.pop() {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let path = entry.path();
            // `symlink_metadata` does not follow links, so a loop cannot make this
            // walk forever.
            let Ok(meta) = std::fs::symlink_metadata(&path) else {
                continue;
            };
            if meta.is_symlink() {
                continue;
            }
            if meta.is_dir() {
                let name = path.file_name().and_then(|n| n.to_str()).unwrap_or("");
                // The folders this app itself uses for leftovers and for its own
                // data are not part of the music library.
                if name != "_old_m4a" && name != "ym-dl-data" {
                    stack.push(path);
                }
                continue;
            }
            if is_audio(&path) {
                files.push((path.clone(), meta.len(), mtime_of(&path)));
            }
        }
    }

    let connection = connect()?;
    // Only the paths: reading every column of every row loaded lyrics and
    // comments this loop never looks at.
    // The path list doubles as the source of the one fact a scan cannot read
    // from a file: whether its audio came from the community mirror. Without
    // this the rewrite below would clear that flag on every start, and the
    // quality pass would hand a clean file back to the censored catalogue.
    //
    // Each row also brings the size and the time the last scan saw: a file with
    // the same pair has the same tags, and reading them again is the whole cost
    // of a rescan.
    let known: std::collections::HashMap<String, (bool, u64, i64)> = {
        let mut statement =
            connection.prepare("SELECT path, from_mirror, size_bytes, file_mtime FROM tracks")?;
        let rows = statement.query_map([], |row| {
            Ok((
                row.get::<_, String>(0)?,
                (
                    row.get::<_, i64>(1)? != 0,
                    row.get::<_, i64>(2)?.max(0) as u64,
                    row.get::<_, i64>(3)?,
                ),
            ))
        })?;
        rows.collect::<rusqlite::Result<_>>()?
    };
    let mut transaction = connection.unchecked_transaction()?;
    let mut pending = 0usize;
    let mut failure = None;

    for (path, size, mtime) in files {
        report.scanned += 1;
        let display = path.display().to_string();
        let row = known.get(&display).copied();
        // Same size and same modification time: nothing touched the file since
        // it was indexed, so its tags are already in the database.
        if let Some((_, seen_size, seen_mtime)) = row {
            if seen_mtime != 0 && seen_size == size && seen_mtime == mtime {
                report.unchanged += 1;
                continue;
            }
        }
        let Ok(metadata) = crate::audio::read_file_metadata(&path) else {
            report.skipped += 1;
            continue;
        };
        let entry = LibraryTrack {
            track_id: crate::audio::track_id_from_url(&metadata.comment).unwrap_or_default(),
            isrc: metadata.isrc,
            label: metadata.label,
            composer: metadata.composer,
            comment: metadata.comment,
            lyrics: metadata.lyrics,
            explicit: metadata.explicit,
            title: metadata.title,
            artist: metadata.artist,
            album_artist: metadata.album_artist,
            album: metadata.album,
            genre: metadata.genre,
            year: metadata.year,
            track_number: metadata.track_number,
            disc_number: metadata.disc_number,
            duration_ms: metadata.duration_ms,
            codec: metadata.codec,
            bitrate: metadata.bitrate,
            size_bytes: size,
            path: display.clone(),
            // Kept from the row: the tags say nothing about the origin.
            from_mirror: row.map(|(mirror, _, _)| mirror).unwrap_or(false),
            ..Default::default()
        };
        let existed = row.is_some();
        if let Err(error) = record_stamped(&transaction, &entry, mtime) {
            failure = Some(error);
            break;
        }
        if existed {
            report.updated += 1;
        } else {
            report.added += 1;
        }
        pending += 1;
        if pending >= SCAN_BATCH {
            transaction.commit()?;
            transaction = connection.unchecked_transaction()?;
            pending = 0;
        }
    }
    // Whatever was written before a failure stays in the index: an interrupted
    // scan must not throw away the files it already managed to record.
    match failure {
        Some(error) => {
            let _ = transaction.commit();
            Err(error)
        }
        None => {
            transaction.commit()?;
            Ok(report)
        }
    }
}

/// Stores lyrics on the row without touching the file; the tests use it, and a
/// future tag import would too.
#[cfg(test)]
fn set_lyrics(id: i64, text: &str) -> Result<()> {
    connect()?.execute(
        "UPDATE tracks SET lyrics = ?1 WHERE id = ?2",
        params![text, id],
    )?;
    Ok(())
}

/// The lyrics of one file, as they sit in its tag block.
///
/// Read on its own because the list leaves the text out: a library of a thousand
/// songs would otherwise ship a few megabytes of words on every search keystroke.
pub fn lyrics_of(id: i64) -> Result<Option<String>> {
    let connection = connect()?;
    let mut statement =
        connection.prepare("SELECT lyrics, path FROM tracks WHERE id = ?1")?;
    let mut rows = statement.query_map(params![id], |row| {
        Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
    })?;
    let Some(row) = rows.next().transpose()? else {
        return Ok(None);
    };
    let (text, path) = row;
    if !text.trim().is_empty() {
        return Ok(Some(text));
    }
    // A track can keep its words beside the file instead of inside it: the
    // "timings in a .lrc" mode writes nothing into the tag, and the player reads
    // this same function, so the sidecar has to be picked up here.
    let sidecar = std::path::Path::new(&path).with_extension("lrc");
    let Ok(bytes) = std::fs::read(&sidecar) else {
        return Ok(None);
    };
    let text = String::from_utf8_lossy(&bytes).trim_start_matches('\u{feff}').to_string();
    Ok((!text.trim().is_empty()).then_some(text))
}

/// The stored report for a row, with the size and time it described.
///
/// Read on its own rather than through the list: the JSON is a kilobyte per row
/// and nothing on the list screen looks at it.
pub fn quality_of(id: i64) -> Result<Option<(String, u64, i64)>> {
    let connection = connect()?;
    let mut statement = connection.prepare(
        "SELECT quality, quality_size, quality_mtime FROM tracks WHERE id = ?1",
    )?;
    let mut rows = statement.query_map(params![id], |row| {
        Ok((
            row.get::<_, String>(0)?,
            row.get::<_, i64>(1)?.max(0) as u64,
            row.get::<_, i64>(2)?,
        ))
    })?;
    Ok(rows.next().transpose()?)
}

/// Stores a quality measurement on the row, with the file size it described.
pub fn set_quality(id: i64, json: &str, size: u64, mtime: i64) -> Result<()> {
    connect()?.execute(
        "UPDATE tracks SET quality = ?1, quality_size = ?2, quality_mtime = ?3 WHERE id = ?4",
        params![json, size as i64, mtime, id],
    )?;
    Ok(())
}

/// Drops rows whose file is gone, so the library never offers a dead path.
pub fn prune() -> Result<usize> {
    let connection = connect()?;
    let mut statement = connection.prepare(&format!("SELECT {COLUMNS} FROM tracks"))?;
    let entries: Vec<LibraryTrack> = statement
        .query_map([], to_track)?
        .collect::<rusqlite::Result<Vec<_>>>()?;
    let gone: Vec<i64> = entries
        .into_iter()
        .filter(|entry| !Path::new(&entry.path).is_file())
        .map(|entry| entry.id)
        .collect();
    if gone.is_empty() {
        return Ok(0);
    }
    // One transaction for the whole sweep: a row per statement meant a disk sync
    // per missing file, which is the slowest part of scanning a big folder.
    let transaction = connection.unchecked_transaction()?;
    for id in &gone {
        transaction.execute("DELETE FROM tracks WHERE id = ?1", params![id])?;
    }
    transaction.commit()?;
    Ok(gone.len())
}

/// One finished download job, as the history screen shows it.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistoryEntry {
    pub id: i64,
    /// What the user resolved: an album title, a playlist, "Мне нравится".
    pub title: String,
    pub source_kind: String,
    pub total: usize,
    pub ok: usize,
    pub skipped: usize,
    pub failed: usize,
    /// Unix seconds.
    pub finished_at: i64,
}

/// Records a finished job. A job that did nothing is not recorded: an empty
/// entry in a history list is noise.
pub fn record_history(entry: &HistoryEntry) -> Result<i64> {
    if entry.total == 0 {
        return Ok(0);
    }
    let connection = connect()?;
    connection.execute(
        "INSERT INTO history (title, source_kind, total, ok, skipped, failed, finished_at)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
        params![
            entry.title,
            entry.source_kind,
            entry.total as i64,
            entry.ok as i64,
            entry.skipped as i64,
            entry.failed as i64,
            if entry.finished_at > 0 { entry.finished_at } else { now() },
        ],
    )?;
    Ok(connection.last_insert_rowid())
}

/// The newest jobs first, capped so a long history cannot fill the screen.
pub fn history(limit: usize) -> Result<Vec<HistoryEntry>> {
    let connection = connect()?;
    let mut statement = connection.prepare(
        "SELECT id, title, source_kind, total, ok, skipped, failed, finished_at
         FROM history ORDER BY finished_at DESC, id DESC LIMIT ?1",
    )?;
    let rows = statement.query_map(params![limit.clamp(1, 500) as i64], |row| {
        Ok(HistoryEntry {
            id: row.get(0)?,
            title: row.get(1)?,
            source_kind: row.get(2)?,
            total: row.get::<_, i64>(3)? as usize,
            ok: row.get::<_, i64>(4)? as usize,
            skipped: row.get::<_, i64>(5)? as usize,
            failed: row.get::<_, i64>(6)? as usize,
            finished_at: row.get(7)?,
        })
    })?;
    Ok(rows.collect::<rusqlite::Result<Vec<_>>>()?)
}

/// Totals across every recorded job, for the summary line.
#[derive(Debug, Clone, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct HistorySummary {
    pub jobs: usize,
    pub ok: usize,
    pub skipped: usize,
    pub failed: usize,
    pub last_at: i64,
}

pub fn history_summary() -> Result<HistorySummary> {
    let connection = connect()?;
    Ok(connection.query_row(
        "SELECT COUNT(*), COALESCE(SUM(ok), 0), COALESCE(SUM(skipped), 0),
                COALESCE(SUM(failed), 0), COALESCE(MAX(finished_at), 0)
         FROM history",
        [],
        |row| {
            Ok(HistorySummary {
                jobs: row.get::<_, i64>(0)? as usize,
                ok: row.get::<_, i64>(1)? as usize,
                skipped: row.get::<_, i64>(2)? as usize,
                failed: row.get::<_, i64>(3)? as usize,
                last_at: row.get(4)?,
            })
        },
    )?)
}

pub fn clear_history() -> Result<()> {
    connect()?.execute("DELETE FROM history", [])?;
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;

    /// One test drives the whole registry: the database is process-wide, so a
    /// second test would fight this one for the same file.
    #[test]
    fn the_registry_records_lists_edits_and_forgets() {
        let dir = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("target")
            .join("library-test");
        let _ = std::fs::remove_dir_all(&dir);
        std::fs::create_dir_all(&dir).unwrap();
        DB_OVERRIDE.set(dir.join("library.db")).ok();
        // Rows recorded below live under this folder; the list is scoped to it.
        let root = Path::new("/music");

        let first = LibraryTrack {
            track_id: "42".into(),
            title: "Song".into(),
            artist: "Band".into(),
            album: "Record".into(),
            year: Some(1991),
            codec: "FLAC".into(),
            bitrate: 900,
            path: "/music/Band/Record/Song.flac".into(),
            ..Default::default()
        };
        let id = record(&first).expect("a track must be recordable");
        assert!(id > 0);

        // Recording the same path twice refreshes instead of duplicating.
        record(&first).unwrap();
        assert_eq!(list(root, "added", true, "").unwrap().len(), 1);

        // The dedupe lookup is what stops a re-download after a template change.
        let found = find_by_track_id("42").unwrap().expect("track id must be found");
        assert_eq!(found.title, "Song");

        // A search word narrows the list, and an unknown sort must not reach SQL.
        assert_eq!(list(root, "artist", false, "ban").unwrap().len(), 1);
        assert!(list(root, "artist", false, "nothing").unwrap().is_empty());
        assert_eq!(list(root, "added_at; DROP TABLE tracks", true, "").unwrap().len(), 1);

        // Case is folded for Cyrillic as well: a capitalised title must answer to
        // a lowercase query, which is where SQLite's own folding gives up.
        let cyrillic = LibraryTrack {
            track_id: "43".into(),
            title: "БЛЭЙД".into(),
            artist: "Исполнитель".into(),
            path: "/music/БЛЭЙД.flac".into(),
            ..Default::default()
        };
        let cyrillic_id = record(&cyrillic).unwrap();
        assert_eq!(list(root, "added", true, "блэйд").unwrap().len(), 1);
        assert_eq!(list(root, "added", true, "исполн").unwrap().len(), 1);
        assert!(list(root, "added", true, "нет такого").unwrap().is_empty());
        forget(cyrillic_id).unwrap();

        let edited = update_metadata(
            id,
            &TagPatch {
                title: Some("Song (Remastered)".into()),
                ..Default::default()
            },
        )
        .unwrap()
        .expect("the row must exist");
        assert_eq!(edited.title, "Song (Remastered)");

        // A quality measurement rides on the row and carries the size it saw, so
        // a rewritten file can be told from an unchanged one.
        set_quality(id, "{\"verdict\":\"ok\"}", 1234, 99).unwrap();
        let (json, size, mtime) = quality_of(id).unwrap().expect("the row must exist");
        assert_eq!(json, "{\"verdict\":\"ok\"}");
        assert_eq!(size, 1234);
        assert_eq!(mtime, 99);
        // The list query leaves the lyrics behind: the player asks for them by id.
        set_lyrics(id, "первые строки").unwrap();
        let listed = list(root, "added", true, "").unwrap();
        assert!(
            listed.iter().all(|entry| entry.lyrics.is_empty()),
            "the list must not carry the text of every song"
        );
        assert_eq!(lyrics_of(id).unwrap().as_deref(), Some("первые строки"));

        // A track can keep its words beside the file: the "timings in a .lrc"
        // mode writes nothing into the tag, and the player reads this function.
        let sidecar = dir.join("sidecar.flac");
        std::fs::write(&sidecar, b"").unwrap();
        std::fs::write(dir.join("sidecar.lrc"), "[00:01.00] первая строка").unwrap();
        let sidecar_row = LibraryTrack {
            track_id: "44".into(),
            title: "Sidecar".into(),
            path: sidecar.display().to_string(),
            ..Default::default()
        };
        let sidecar_id = record(&sidecar_row).unwrap();
        assert_eq!(
            lyrics_of(sidecar_id).unwrap().as_deref(),
            Some("[00:01.00] первая строка"),
            "the .lrc beside the file is the text when the tag has none"
        );
        forget(sidecar_id).unwrap();

        // The verdict "my track is not on Yandex" belongs to the user, not to the
        // file: a rescan rewrites every row from the tags and used to ask the
        // same question again.
        mark_missing(id).unwrap();
        let mut local = first.clone();
        local.track_id = String::new();
        record(&local).unwrap();
        assert!(
            get(id).unwrap().expect("the row must exist").yandex_missing,
            "a rescan must keep the answer the user gave"
        );
        // Linking by hand has to survive the same rescan: the id lives in the
        // row, and the file's tags still say nothing about it.
        set_track_id(id, "777").unwrap();
        record(&local).unwrap();
        let linked = get(id).unwrap().expect("the row must exist");
        assert_eq!(linked.track_id, "777", "a rescan must not drop a linked id");
        assert!(!linked.yandex_missing);

        // A row that gained a catalogue id no longer needs the verdict: the
        // track is demonstrably there.
        record(&first).unwrap();
        assert!(!get(id).unwrap().expect("the row must exist").yandex_missing);

        // Forgetting returns the record so the caller knows which file to delete.
        let gone = forget(id).unwrap().expect("the row must exist");
        assert_eq!(gone.path, "/music/Band/Record/Song.flac");
        assert!(list(root, "added", true, "").unwrap().is_empty());

        // A scan commits in batches, so more files than one batch must all land
        // in the index — across the middle commit and the final one.
        let music = dir.join("music");
        std::fs::create_dir_all(&music).unwrap();
        let fixture = Path::new(env!("CARGO_MANIFEST_DIR"))
            .join("tests")
            .join("fixtures")
            .join("aac-front.m4a");
        for index in 0..=SCAN_BATCH {
            std::fs::copy(&fixture, music.join(format!("track-{index:03}.m4a"))).unwrap();
        }
        let report = scan(&music).unwrap();
        assert_eq!(report.scanned, SCAN_BATCH + 1);
        assert_eq!(report.added, SCAN_BATCH + 1);
        assert_eq!(list(&music, "added", true, "").unwrap().len(), SCAN_BATCH + 1);
        // A file replaced from the community mirror keeps that mark across a
        // rescan: the tags say nothing about where the audio came from, so the
        // scan has to carry the flag over from the row it is rewriting.
        let mirrored = list(&music, "added", true, "").unwrap();
        let mut first_row = mirrored[0].clone();
        first_row.from_mirror = true;
        record(&first_row).unwrap();
        scan(&music).unwrap();
        assert!(
            get(first_row.id).unwrap().expect("the row must exist").from_mirror,
            "a rescan must keep the origin of the audio"
        );

        // The library shows the folder it was pointed at, not every file it ever
        // indexed: a scan of a new folder must not resurrect the old one.
        // A folder that exists but holds none of these rows: an unreachable root
        // is a different case and must not empty the library.
        let other = dir.join("other");
        std::fs::create_dir_all(&other).unwrap();
        assert!(list(&other, "added", true, "").unwrap().is_empty());
        // The scope is a prefix, not an equality: a track in a subfolder of the
        // library belongs to it.
        assert_eq!(
            list(music.parent().unwrap(), "added", true, "").unwrap().len(),
            SCAN_BATCH + 1
        );
        // And going back to the folder that holds the rows shows them again: the
        // fix hides rows, it does not delete them.
        assert_eq!(list(&music, "added", true, "").unwrap().len(), SCAN_BATCH + 1);

        let _ = std::fs::remove_dir_all(&dir);
    }

    #[test]
    fn an_unknown_sort_falls_back_instead_of_reaching_the_query() {
        assert_eq!(sort_column("added_at; DROP TABLE tracks"), "added_at");
        assert_eq!(sort_column("artist"), "artist COLLATE NOCASE");
    }

    #[test]
    fn a_track_id_is_read_back_from_the_page_url() {
        assert_eq!(
            crate::audio::track_id_from_url("https://music.yandex.ru/album/1/track/42").as_deref(),
            Some("42")
        );
        assert_eq!(crate::audio::track_id_from_url("no url here"), None);
    }
}

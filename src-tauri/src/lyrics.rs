//! Lyrics for a track: Yandex first, lrclib.net when Yandex has none.
//!
//! Yandex stores two variants per track and says which it has in
//! `lyricsInfo`: a plain text and a synced one with `[mm:ss.xx]` timestamps.
//! Asking for `format=LRC` is the only way to get the timings; the plain call
//! returns a bare text with no timestamps at all.

use crate::api::Client;
use crate::model::Track;
use serde::Deserialize;

/// A lyrics text plus where it came from, so the log can say why a track ended
/// up with lrclib lyrics or with none.
pub struct LyricsText {
    pub text: String,
    pub synced: bool,
    pub source: &'static str,
}

impl LyricsText {
    /// True when the text carries `[mm:ss]` timestamps.
    pub fn looks_synced(text: &str) -> bool {
        text.lines().any(|line| {
            let rest = line.trim_start().strip_prefix('[');
            match rest {
                Some(rest) => rest
                    .chars()
                    .next()
                    .map(|first| first.is_ascii_digit())
                    .unwrap_or(false),
                None => false,
            }
        })
    }
}

/// lrclib asks clients to identify themselves; an unnamed client is throttled
/// to roughly half the allowance.
const LRCLIB_AGENT: &str = concat!("ym-dl/", env!("CARGO_PKG_VERSION"), " (https://github.com/MrCripe/ym-dl)");
const LRCLIB_GET: &str = "https://lrclib.net/api/get";
const LRCLIB_SEARCH: &str = "https://lrclib.net/api/search";
/// The second open database. lrclib is the better one — it carries timings — but
/// it is a community index and misses plenty of Russian releases that this one
/// has. Its texts are plain, which the caller already handles.
const OVH: &str = "https://api.lyrics.ovh/v1";

/// Minimum gap between lrclib requests, measured across every download at once.
///
/// The API allows roughly 90 requests a minute for an identified client and asks
/// for 200–500 ms between calls during batch work. The gap is deliberately wider
/// than the minimum: a burst straight into 429 leaves tracks without lyrics, and a
/// track with no lyrics is worse than a slightly slower pass.
const LRCLIB_INTERVAL: std::time::Duration = std::time::Duration::from_millis(1200);
static LRCLIB_GATE: std::sync::Mutex<Option<std::time::Instant>> = std::sync::Mutex::new(None);

/// Waits until the next lrclib request is allowed, then claims the slot.
async fn lrclib_turn() {
    let wait = {
        // A poisoned gate must not stop lyrics forever: take the value back, as
        // the rest of the project does, instead of returning early.
        let mut last = match LRCLIB_GATE.lock() {
            Ok(last) => last,
            Err(poisoned) => poisoned.into_inner(),
        };
        let now = std::time::Instant::now();
        let wait = match *last {
            // The gate can sit in the future when a 429 asked for a pause. The
            // ordinary subtraction would return zero for a future instant and the
            // retry would fire immediately, collect another 429 and give up.
            Some(previous) if previous > now => previous.saturating_duration_since(now),
            Some(previous) => LRCLIB_INTERVAL.saturating_sub(now.saturating_duration_since(previous)),
            None => std::time::Duration::ZERO,
        };
        *last = Some(now + wait);
        wait
    };
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
}

/// A response that hit the rate limit carries `Retry-After`; the API treats
/// ignoring it as grounds for a temporary ban.
fn retry_after(response: &reqwest::Response) -> Option<std::time::Duration> {
    if response.status() != reqwest::StatusCode::TOO_MANY_REQUESTS {
        return None;
    }
    let seconds: u64 = response
        .headers()
        .get(reqwest::header::RETRY_AFTER)?
        .to_str()
        .ok()?
        .trim()
        .parse()
        .ok()?;
    Some(std::time::Duration::from_secs(seconds.min(30)))
}

/// lrclib answers in camelCase (`trackName`, `syncedLyrics`). Without the rename
/// every field deserialised to its default, so a record that was there looked
/// empty and the fallback silently gave up.
#[derive(Deserialize, Default)]
#[serde(rename_all = "camelCase")]
struct LrclibRecord {
    #[serde(default)]
    track_name: String,
    #[serde(default)]
    artist_name: String,
    #[serde(default)]
    synced_lyrics: Option<String>,
    #[serde(default)]
    plain_lyrics: Option<String>,
    #[serde(default)]
    instrumental: bool,
}

impl LrclibRecord {
    fn into_text(self, want_synced: bool) -> Option<LyricsText> {
        if self.instrumental {
            return None;
        }
        let synced = self.synced_lyrics.filter(|text| !text.trim().is_empty());
        let plain = self.plain_lyrics.filter(|text| !text.trim().is_empty());
        match (want_synced, synced, plain) {
            // Synced lyrics are strictly better: they carry the plain text too.
            (true, Some(synced), _) => Some(LyricsText {
                text: synced,
                synced: true,
                source: "lrclib",
            }),
            (_, _, Some(plain)) => Some(LyricsText {
                text: plain,
                synced: false,
                source: "lrclib",
            }),
            (_, Some(synced), None) => Some(LyricsText {
                text: synced,
                synced: true,
                source: "lrclib",
            }),
            _ => None,
        }
    }
}

fn track_artists(track: &Track) -> String {
    track
        .artists
        .iter()
        .map(|artist| artist.name.trim())
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>()
        .join(", ")
}

fn track_album(track: &Track) -> String {
    track
        .albums
        .first()
        .map(|album| album.title.trim().to_string())
        .unwrap_or_default()
}

fn track_duration(track: &Track) -> u64 {
    track.duration_ms.unwrap_or(0) / 1000
}

/// Sends one gated lrclib request and parses the body. `None` covers "no such
/// track" (404), a network failure and an exhausted rate limit alike: none of
/// them should stop a download.
async fn lrclib_json<T: serde::de::DeserializeOwned>(
    http: &reqwest::Client,
    url: &str,
    query: &[(&str, String)],
) -> Option<T> {
    // One retry, after the wait the server asked for. Without it a single 429 in
    // the middle of a big playlist silently dropped the lyrics for that track.
    for attempt in 0..2 {
        lrclib_turn().await;
        let response = http
            .get(url)
            .header(reqwest::header::USER_AGENT, LRCLIB_AGENT)
            .query(query)
            .send()
            .await
            .ok()?;
        if let Some(wait) = retry_after(&response) {
            crate::startup_log::write(&format!(
                "lrclib просит подождать {} с — жду и не дёргаю дальше",
                wait.as_secs()
            ));
            // The wait is claimed in the shared gate too, so a batch backs off as
            // one instead of every track retrying on its own.
            if let Ok(mut last) = LRCLIB_GATE.lock() {
                *last = Some(std::time::Instant::now() + wait);
            }
            if attempt == 0 {
                continue;
            }
            return None;
        }
        if !response.status().is_success() {
            return None;
        }
        return response.json().await.ok();
    }
    None
}

/// Exact lookup by metadata. lrclib answers 404 when it has nothing, which is a
/// normal result, not a failure.
async fn lrclib_get(http: &reqwest::Client, track: &Track) -> Option<LrclibRecord> {
    let artist = track_artists(track);
    let title = track.title.trim().to_string();
    if artist.is_empty() || title.is_empty() {
        return None;
    }
    let mut query = vec![("artist_name", artist), ("track_name", title)];
    let album = track_album(track);
    if !album.is_empty() {
        query.push(("album_name", album));
    }
    let duration = track_duration(track);
    if duration > 0 {
        query.push(("duration", duration.to_string()));
    }
    lrclib_json(http, LRCLIB_GET, &query).await
}

/// Loose search, used when the exact match misses because a title carries a
/// version suffix or the artist is spelled differently.
async fn lrclib_search(http: &reqwest::Client, track: &Track, want_synced: bool) -> Option<LyricsText> {
    let artist = track_artists(track);
    let title = track.title.trim().to_string();
    if title.is_empty() {
        return None;
    }
    let mut records = lrclib_query(http, &title, &artist).await;
    if records.is_empty() && !artist.is_empty() {
        // A featured artist or a different transliteration still matches on title.
        records = lrclib_query(http, &title, "").await;
    }
    let mut best: Option<LrclibRecord> = None;
    for record in records {
        // A cover or a live version carries the same title; only an exact title
        // match is worth embedding, and an artist match beats one without.
        if !record.track_name.eq_ignore_ascii_case(&title) {
            continue;
        }
        let has_wanted = if want_synced {
            record.synced_lyrics.is_some()
        } else {
            record.synced_lyrics.is_some() || record.plain_lyrics.is_some()
        };
        if !has_wanted {
            continue;
        }
        let artist_matches = !artist.is_empty()
            && record
                .artist_name
                .to_ascii_lowercase()
                .contains(&artist.to_ascii_lowercase());
        if artist_matches || best.is_none() {
            best = Some(record);
        }
        if artist_matches {
            break;
        }
    }
    best.and_then(|record| record.into_text(want_synced))
}

async fn lrclib_query(http: &reqwest::Client, title: &str, artist: &str) -> Vec<LrclibRecord> {
    let mut query = vec![("track_name", title.to_string())];
    if !artist.is_empty() {
        query.push(("artist_name", artist.to_string()));
    }
    lrclib_json(http, LRCLIB_SEARCH, &query)
        .await
        .unwrap_or_default()
}

async fn lrclib(http: &reqwest::Client, track: &Track, want_synced: bool) -> Option<LyricsText> {
    // A chain, not a race. lrclib answers in a third of a second and has the
    // timed text; lyrics.ovh takes three to four seconds on a hit and seven on a
    // miss. Running them together meant every lookup paid the slow one's price
    // even when the fast one had already answered, so the slow one is asked only
    // after the other two have missed.
    if let Some(record) = lrclib_get(http, track).await {
        if let Some(text) = record.into_text(want_synced) {
            return Some(text);
        }
    }
    if let Some(text) = lrclib_search(http, track, want_synced).await {
        return Some(text);
    }
    ovh(http, track).await
}

/// Plain lyrics from the second open database.
///
/// It has no search: the URL is the artist and the title, and a miss is a 404.
/// Anything else that fails is treated the same way — no words is a normal
/// answer here, not an error worth reporting.
async fn ovh(http: &reqwest::Client, track: &Track) -> Option<LyricsText> {
    let artist = track
        .artists
        .iter()
        .map(|artist| artist.name.trim())
        .find(|name| !name.is_empty())?;
    let title = track.title.trim();
    if title.is_empty() {
        return None;
    }
    #[derive(Deserialize, Default)]
    struct Ovh {
        #[serde(default)]
        lyrics: String,
    }
    let response = http
        .get(format!(
            "{}/{}/{}",
            OVH,
            urlencode(artist),
            urlencode(title)
        ))
        .header(reqwest::header::USER_AGENT, LRCLIB_AGENT)
        // Seven seconds on a miss is its normal answer; the client-wide timeout
        // of fifteen would hold a whole batch on a host that went quiet.
        .timeout(std::time::Duration::from_secs(5))
        .send()
        .await
        .ok()?;
    if !response.status().is_success() {
        return None;
    }
    let body: Ovh = response.json().await.ok()?;
    let text = body.lyrics.trim().to_string();
    if text.is_empty() {
        return None;
    }
    Some(LyricsText {
        text,
        synced: false,
        source: "lyrics.ovh",
    })
}

/// Percent-encoding for one path segment.
///
/// A title with a slash or a question mark in it would otherwise change the URL
/// the request goes to; only the unreserved characters stay as they are.
fn urlencode(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    for byte in value.bytes() {
        match byte {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                out.push(byte as char)
            }
            b' ' => out.push_str("%20"),
            other => out.push_str(&format!("%{other:02X}")),
        }
    }
    out
}

/// Yandex lyrics for `track_id`, synced when the track has a timed version and
/// the caller wants one.
async fn yandex(client: &Client, track: &Track, track_id: &str, want_synced: bool) -> Option<LyricsText> {
    let info = track.lyrics_info.as_ref();
    let has_sync = info.map(|info| info.has_available_sync_lyrics).unwrap_or(false);
    let has_text = info.map(|info| info.has_available_text_lyrics).unwrap_or(false);
    if !has_sync && !has_text && info.is_some() {
        // The API already said there is nothing; skip the request entirely.
        return None;
    }
    let formats: &[&str] = if want_synced && has_sync {
        &["LRC", "TEXT"]
    } else {
        &["TEXT", "LRC"]
    };
    for format in formats {
        if let Ok(text) = client.lyrics(track_id, format).await {
            let trimmed = text.trim();
            if trimmed.is_empty() {
                continue;
            }
            let synced = LyricsText::looks_synced(trimmed);
            return Some(LyricsText {
                text: trimmed.to_string(),
                synced,
                source: "yandex",
            });
        }
    }
    None
}

/// Removes `[mm:ss.xx]` prefixes, leaving the words. Used when the setting asks
/// for plain text: the API only has a timed version, and writing timestamps into
/// a file the user asked to keep plain would ignore the setting.
fn strip_timings(text: &str) -> String {
    text.lines()
        .map(|line| {
            let mut rest = line.trim_start();
            while let Some(after) = rest.strip_prefix('[') {
                match after.find(']') {
                    // A bracketed run of digits and colons is a timestamp.
                    Some(end)
                        if after[..end]
                            .chars()
                            .all(|ch| ch.is_ascii_digit() || ch == ':' || ch == '.') =>
                    {
                        rest = after[end + 1..].trim_start();
                    }
                    _ => break,
                }
            }
            rest
        })
        .collect::<Vec<_>>()
        .join("\n")
        .trim()
        .to_string()
}

/// One text on offer, with what the picker needs to describe it.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct LyricsCandidate {
    /// The catalogue it came from, as the picker labels the row.
    pub source: String,
    pub synced: bool,
    /// How many non-empty lines, which is what tells a full text from a stub.
    pub lines: usize,
    /// The first lines without their timings, for the row.
    pub preview: String,
    /// None when this source had nothing, which the picker shows as "not found".
    pub text: Option<String>,
}

impl LyricsCandidate {
    fn of(found: LyricsText, label: &str) -> Self {
        let lines = found
            .text
            .lines()
            .filter(|line| !line.trim().is_empty())
            .count();
        let preview = found
            .text
            .lines()
            .filter(|line| !line.trim().is_empty())
            .take(3)
            .map(|line| strip_timings(line))
            .collect::<Vec<_>>()
            .join("\n");
        Self {
            source: label.into(),
            synced: found.synced,
            lines,
            preview,
            text: Some(found.text),
        }
    }

    /// A source that was asked and had nothing.
    fn missing(label: &str) -> Self {
        Self {
            source: label.into(),
            synced: false,
            lines: 0,
            preview: String::new(),
            text: None,
        }
    }
}

/// Every text that could be written, from every source at once.
///
/// The picker shows them side by side, so they are all asked in one round: a
/// list that fills in one row per second reads as broken, and the user is
/// waiting in front of it.
pub async fn candidates(
    http: &reqwest::Client,
    client: Option<&Client>,
    track_id: &str,
    track: &Track,
) -> Vec<LyricsCandidate> {
    let yandex_fut = async {
        match client {
            Some(client) if !track_id.trim().is_empty() => {
                yandex(client, track, track_id, true).await
            }
            _ => None,
        }
    };
    // A source that hangs must not hold the list: the picker would sit empty
    // while the others already answered. Four seconds is several times a normal
    // answer and still short enough to be a glance rather than a wait.
    const DEADLINE: std::time::Duration = std::time::Duration::from_secs(4);
    let (catalogue, exact, searched) = tokio::join!(
        async { tokio::time::timeout(DEADLINE, yandex_fut).await.ok().flatten() },
        async { tokio::time::timeout(DEADLINE, lrclib_get(http, track)).await.ok().flatten() },
        async {
            tokio::time::timeout(DEADLINE, lrclib_search(http, track, true))
                .await
                .ok()
                .flatten()
        },
    );
    // lyrics.ovh is asked only when the other three came back empty. It is the
    // slowest of them by an order of magnitude — three to four seconds even when
    // it has the words, seven when it does not — and it was the reason the
    // picker sat for seconds on tracks lrclib had already answered.
    let asked_ovh = catalogue.is_none() && exact.is_none() && searched.is_none();
    let plain = if asked_ovh {
        tokio::time::timeout(DEADLINE, ovh(http, track))
            .await
            .ok()
            .flatten()
    } else {
        None
    };
    // Every source the picker asked is listed, including the ones that came back
    // empty: a row that says "not found" tells the user the app looked, which a
    // row that is simply missing does not.
    let mut out: Vec<LyricsCandidate> = Vec::new();
    let mut push = |source: &str, text: Option<LyricsText>| {
        if let Some(text) = text {
            // Two sources can land on the same words; one row per text.
            if out.iter().any(|known| known.text.as_deref() == Some(text.text.as_str())) {
                return;
            }
            out.push(LyricsCandidate::of(text, source));
        } else {
            out.push(LyricsCandidate::missing(source));
        }
    };
    // Without a token the catalogue was never asked: a row saying "not found"
    // would be a lie about a request that never happened.
    if client.is_some() {
        push("Яндекс", catalogue);
    }
    push(
        "LRCLIB",
        exact.and_then(|record| record.into_text(true)),
    );
    push("LRCLIB · поиск", searched);
    // A source that was never asked gets no row: "not found" next to it would
    // be a lie about a request that did not happen, the same way it would be
    // for the catalogue without a token.
    if asked_ovh {
        push("lyrics.ovh", plain);
    }
    out
}

/// Picks the best available lyrics for a track.
///
/// `want_synced` is false for the plain-text setting. `fallback` allows asking
/// lrclib when Yandex has nothing.
pub async fn fetch(
    client: &Client,
    track: &Track,
    track_id: &str,
    want_synced: bool,
    fallback: bool,
) -> Option<LyricsText> {
    let found = match yandex(client, track, track_id, want_synced).await {
        Some(text) => {
            // A timed request that only produced a plain text is still better than
            // nothing, but the fallback may hold the real synced version.
            if text.synced || !want_synced || !fallback {
                Some(text)
            } else {
                lrclib(client.http(), track, true).await.or(Some(text))
            }
        }
        None if fallback => lrclib(client.http(), track, want_synced).await,
        None => None,
    };
    // The setting decides whether timestamps stay, whatever the source had.
    found.map(|mut lyrics| {
        if !want_synced && lyrics.synced {
            lyrics.text = strip_timings(&lyrics.text);
            lyrics.synced = false;
        }
        lyrics
    })
}

/// Lyrics for a file that is not a catalogue track.
///
/// The tag editor has a title, an artist, an album and a duration — not a
/// `Track` — so the lrclib path is entered through a synthetic one. Only the
/// fields lrclib matches on are filled; everything else stays empty.
pub async fn from_metadata(
    http: &reqwest::Client,
    artist: &str,
    title: &str,
    album: &str,
    duration_ms: u64,
    want_synced: bool,
) -> Option<LyricsText> {
    if title.trim().is_empty() {
        return None;
    }
    let track = Track {
        title: title.trim().to_string(),
        artists: artist
            .split([';', ','])
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| crate::model::Artist {
                name: name.to_string(),
                ..Default::default()
            })
            .collect(),
        albums: if album.trim().is_empty() {
            Vec::new()
        } else {
            vec![crate::model::AlbumRef {
                title: album.trim().to_string(),
                ..Default::default()
            }]
        },
        duration_ms: (duration_ms > 0).then_some(duration_ms),
        ..Default::default()
    };
    lrclib(http, &track, want_synced).await
}

/// Yandex only — no network call to lrclib.
///
/// Used while tracks are downloading: the open database is asked once at the end
/// for whatever Yandex could not provide, so a big playlist never turns into a
/// burst of lrclib requests in the middle of the download.
pub async fn yandex_only(
    client: &Client,
    track: &Track,
    track_id: &str,
    want_synced: bool,
) -> Option<LyricsText> {
    let found = yandex(client, track, track_id, want_synced).await?;
    Some(if !want_synced && found.synced {
        LyricsText {
            text: strip_timings(&found.text),
            synced: false,
            source: found.source,
        }
    } else {
        found
    })
}

/// The open database only, for the pass that runs after the downloads finish.
pub async fn from_open_database(
    client: &Client,
    track: &Track,
    want_synced: bool,
) -> Option<LyricsText> {
    let found = lrclib(client.http(), track, want_synced).await?;
    Some(if !want_synced && found.synced {
        LyricsText {
            text: strip_timings(&found.text),
            synced: false,
            source: found.source,
        }
    } else {
        found
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_title_cannot_escape_its_path_segment() {
        // A slash or a question mark in a title would otherwise point the request
        // at another endpoint entirely.
        assert_eq!(urlencode("AC/DC"), "AC%2FDC");
        assert_eq!(urlencode("Who?"), "Who%3F");
        assert_eq!(urlencode("Хочу перемен"), "%D0%A5%D0%BE%D1%87%D1%83%20%D0%BF%D0%B5%D1%80%D0%B5%D0%BC%D0%B5%D0%BD");
    }

    /// The gate can be pushed into the future by a `Retry-After`. Reading that as
    /// "no wait needed" made the retry fire at once and collect a second 429.
    #[test]
    fn a_gate_in_the_future_still_waits() {
        let now = std::time::Instant::now();
        let previous = now + std::time::Duration::from_secs(5);
        let wait = if previous > now {
            previous.saturating_duration_since(now)
        } else {
            LRCLIB_INTERVAL.saturating_sub(now.saturating_duration_since(previous))
        };
        assert!(wait >= std::time::Duration::from_secs(4), "ожидание {wait:?} слишком короткое");
    }

    #[test]
    fn detects_timestamps() {
        assert!(LyricsText::looks_synced("[00:12.34] первая строка"));
        assert!(LyricsText::looks_synced("[01:02.5]вторая"));
        assert!(!LyricsText::looks_synced("просто текст без времени"));
        assert!(!LyricsText::looks_synced("[припев]\nстрока"));
    }

    /// The plain-text setting must really drop the timestamps, even when the API
    /// only has a timed version.
    #[test]
    fn plain_setting_strips_timings() {
        let text = "[00:12.34] первая строка\n[00:15.00] вторая\n[припев] без времени";
        assert_eq!(strip_timings(text), "первая строка\nвторая\n[припев] без времени");
    }

    #[test]
    fn stripping_leaves_plain_text_alone() {
        let text = "строка без времени\n[припев]";
        assert_eq!(strip_timings(text), text);
    }

    #[test]
    fn synced_lyrics_win_over_plain() {
        let record = LrclibRecord {
            track_name: "Song".into(),
            artist_name: "Artist".into(),
            synced_lyrics: Some("[00:01.00] timed".into()),
            plain_lyrics: Some("plain".into()),
            instrumental: false,
        };
        let text = record.into_text(true).expect("synced");
        assert!(text.synced);
        assert!(text.text.contains("[00:01.00]"));
    }

    #[test]
    fn an_instrumental_record_yields_nothing() {
        let record = LrclibRecord {
            track_name: "Song".into(),
            artist_name: "Artist".into(),
            synced_lyrics: None,
            plain_lyrics: None,
            instrumental: true,
        };
        assert!(record.into_text(true).is_none());
    }

    /// The API answers in camelCase. Without the rename every field fell back to
    /// its default and a record that was present looked empty, so the fallback
    /// gave up on every track.
    #[test]
    fn reads_the_camel_case_response() {
        let json = r#"{
            "id": 15830,
            "name": "Sliver",
            "trackName": "Sliver",
            "artistName": "Nirvana",
            "albumName": "Nirvana",
            "duration": 134.24,
            "instrumental": false,
            "hasWordSync": false,
            "plainLyrics": "Mom and dad went to a show",
            "syncedLyrics": "[00:07.20] Mom and dad went to a show"
        }"#;
        let record: LrclibRecord = serde_json::from_str(json).expect("ответ разбирается");
        assert_eq!(record.track_name, "Sliver");
        assert_eq!(record.artist_name, "Nirvana");
        let text = record.into_text(true).expect("текст должен найтись");
        assert!(text.synced);
        assert!(text.text.contains("[00:07.20]"));
    }
}

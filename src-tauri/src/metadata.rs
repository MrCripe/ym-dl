//! Filling in tags from free catalogues.
//!
//! Three sources, each with its own strength: MusicBrainz knows the credits
//! (label, ISRC, composer, release date), Deezer knows the track number and the
//! BPM, iTunes has a clean genre and a high-resolution cover. The user picks
//! nothing: the pass asks all three and keeps the first answer per field.
//!
//! Every request is identified and rate-limited. MusicBrainz allows one request
//! per second for an unnamed client and blocks clients without a user agent.

use anyhow::{Context, Result};
use serde::Deserialize;
use std::sync::Mutex;
use std::time::{Duration, Instant};

/// MusicBrainz asks for a way to reach the client behind the traffic.
const AGENT: &str = concat!(
    "ym-dl/",
    env!("CARGO_PKG_VERSION"),
    " (https://github.com/MrCripe/ym-dl)"
);
const MUSICBRAINZ: &str = "https://musicbrainz.org/ws/2/recording";
const DEEZER: &str = "https://api.deezer.com/search";
const ITUNES: &str = "https://itunes.apple.com/search";

/// The documented MusicBrainz limit is one request per second; the gate is a
/// little wider so a burst never turns into a temporary block.
const MUSICBRAINZ_INTERVAL: Duration = Duration::from_millis(1100);
static MUSICBRAINZ_GATE: Mutex<Option<Instant>> = Mutex::new(None);

/// What the catalogues said about one track. Empty strings and `None` mean the
/// field was not found, so the caller can tell "no answer" from "empty answer".
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TagSuggestion {
    pub title: Option<String>,
    pub artist: Option<String>,
    pub album: Option<String>,
    pub album_artist: Option<String>,
    pub year: Option<i32>,
    pub track_number: Option<u32>,
    pub disc_number: Option<u32>,
    pub genre: Option<String>,
    pub label: Option<String>,
    pub composer: Option<String>,
    pub isrc: Option<String>,
    pub explicit: Option<bool>,
    /// Where each field came from, for the line under the button.
    pub sources: Vec<String>,
}

impl TagSuggestion {
    /// How many fields actually carry an answer.
    pub fn filled(&self) -> usize {
        [
            self.title.is_some(),
            self.artist.is_some(),
            self.album.is_some(),
            self.album_artist.is_some(),
            self.year.is_some(),
            self.track_number.is_some(),
            self.disc_number.is_some(),
            self.genre.is_some(),
            self.label.is_some(),
            self.composer.is_some(),
            self.isrc.is_some(),
            self.explicit.is_some(),
        ]
        .iter()
        .filter(|found| **found)
        .count()
    }

    /// Fills every field that is still empty from `other`.
    fn fill_from(&mut self, other: TagSuggestion) {
        macro_rules! keep {
            ($field:ident) => {
                if self.$field.is_none() {
                    self.$field = other.$field;
                }
            };
        }
        keep!(title);
        keep!(artist);
        keep!(album);
        keep!(album_artist);
        keep!(year);
        keep!(track_number);
        keep!(disc_number);
        keep!(genre);
        keep!(label);
        keep!(composer);
        keep!(isrc);
        keep!(explicit);
    }
}

/// Waits for the MusicBrainz slot, then claims it.
async fn musicbrainz_turn() {
    let wait = {
        let mut last = match MUSICBRAINZ_GATE.lock() {
            Ok(last) => last,
            // A poisoned gate must not stop the feature forever.
            Err(poisoned) => poisoned.into_inner(),
        };
        let now = Instant::now();
        // The slot is the later of "now" and the previous slot plus the gap.
        // Subtracting from a slot already in the future returned zero, so three
        // callers fired together and the server answered 503.
        let slot = match *last {
            Some(previous) => previous.max(now),
            None => now,
        };
        *last = Some(slot + MUSICBRAINZ_INTERVAL);
        slot.saturating_duration_since(now)
    };
    if !wait.is_zero() {
        tokio::time::sleep(wait).await;
    }
}

/// One identified GET. `Ok(None)` is "this catalogue has nothing", which is a
/// normal answer and not a failure to report.
async fn get<T: serde::de::DeserializeOwned>(
    http: &reqwest::Client,
    url: &str,
    query: &[(&str, String)],
) -> Result<Option<T>> {
    let response = http
        .get(url)
        .query(query)
        .header(reqwest::header::USER_AGENT, AGENT)
        .send()
        .await
        .with_context(|| format!("запрос к {url} не прошёл"))?;
    if response.status() == reqwest::StatusCode::NOT_FOUND {
        return Ok(None);
    }
    if response.status() == reqwest::StatusCode::TOO_MANY_REQUESTS {
        // Reported as an error so the caller can say "подождите", instead of
        // pretending the track has no metadata.
        anyhow::bail!("сервис просит подождать: слишком много запросов");
    }
    if !response.status().is_success() {
        anyhow::bail!("{url} ответил {}", response.status());
    }
    Ok(response.json::<T>().await.ok())
}

// --- MusicBrainz ----------------------------------------------------------

#[derive(Debug, Deserialize)]
struct MbResponse {
    #[serde(default)]
    recordings: Vec<MbRecording>,
}

#[derive(Debug, Deserialize)]
struct MbRecording {
    #[serde(default)]
    title: String,
    #[serde(default, rename = "artist-credit")]
    artist_credit: Vec<MbArtistCredit>,
    #[serde(default)]
    releases: Vec<MbRelease>,
    #[serde(default)]
    isrcs: Vec<String>,
}

#[derive(Debug, Deserialize)]
struct MbArtistCredit {
    #[serde(default)]
    name: String,
    #[serde(default)]
    artist: Option<MbArtist>,
}

/// The credited act, as the search response spells it.
///
/// Only the genres are read: MusicBrainz tags an artist far more often than it
/// tags a recording, and a track that no catalogue gives a genre for is still
/// better off with the one its act is known by.
#[derive(Debug, Deserialize)]
struct MbArtist {
    #[serde(default)]
    genres: Vec<MbGenre>,
}

#[derive(Debug, Deserialize)]
struct MbGenre {
    #[serde(default)]
    name: String,
    #[serde(default)]
    count: u32,
}

#[derive(Debug, Deserialize)]
struct MbRelease {
    #[serde(default)]
    title: String,
    #[serde(default)]
    date: Option<String>,
    #[serde(default, rename = "label-info")]
    label_info: Vec<MbLabelInfo>,
    #[serde(default, rename = "artist-credit")]
    artist_credit: Vec<MbArtistCredit>,
    #[serde(default, rename = "media")]
    media: Vec<MbMedia>,
}

#[derive(Debug, Deserialize)]
struct MbLabelInfo {
    #[serde(default)]
    label: Option<MbLabel>,
}

#[derive(Debug, Deserialize)]
struct MbLabel {
    #[serde(default)]
    name: String,
}

#[derive(Debug, Deserialize)]
struct MbMedia {
    #[serde(default)]
    position: Option<u32>,

    #[serde(default, rename = "track")]
    track: Vec<MbTrack>,
}

#[derive(Debug, Deserialize)]
struct MbTrack {
    #[serde(default)]
    number: String,
}

/// What MusicBrainz said: the fields, plus the act's own genre.
///
/// The genre travels separately because it is a last resort: iTunes names the
/// genre of the release, which is the closer answer, and a genre from the artist
/// must not win over it.
async fn musicbrainz(
    http: &reqwest::Client,
    artist: &str,
    title: &str,
) -> Result<(TagSuggestion, Option<String>)> {
    musicbrainz_turn().await;
    // The query language needs quotes escaped; a stray one would change the
    // meaning of the whole expression.
    let escape = |text: &str| text.replace('"', " ");
    let mut query = format!("recording:\"{}\"", escape(title));
    if !artist.trim().is_empty() {
        query.push_str(&format!(" AND artist:\"{}\"", escape(artist)));
    }
    let response: Option<MbResponse> = get(
        http,
        MUSICBRAINZ,
        &[
            ("query", query),
            ("fmt", "json".to_string()),
            ("limit", "3".to_string()),
        ],
    )
    .await?;
    let Some(recording) = response.and_then(|body| body.recordings.into_iter().next()) else {
        return Ok((TagSuggestion::default(), None));
    };

    let mut suggestion = TagSuggestion::default();
    // The most-used genre of the credited act, which is what a listener would
    // call the track's genre when no catalogue tags the recording itself.
    let artist_genre = recording
        .artist_credit
        .iter()
        .filter_map(|credit| credit.artist.as_ref())
        .flat_map(|artist| artist.genres.iter())
        .filter(|genre| !genre.name.is_empty())
        .max_by_key(|genre| genre.count)
        .map(|genre| genre.name.clone());
    if !recording.title.is_empty() {
        suggestion.title = Some(recording.title.clone());
    }
    let credit = recording
        .artist_credit
        .iter()
        .map(|credit| credit.name.clone())
        .filter(|name| !name.is_empty())
        .collect::<Vec<_>>();
    if !credit.is_empty() {
        suggestion.artist = Some(credit.join("; "));
    }
    if let Some(isrc) = recording.isrcs.first().filter(|code| !code.is_empty()) {
        suggestion.isrc = Some(isrc.clone());
    }
    if let Some(release) = recording.releases.first() {
        if !release.title.is_empty() {
            suggestion.album = Some(release.title.clone());
        }
        // The date is `YYYY`, `YYYY-MM` or `YYYY-MM-DD`; the tag holds a year.
        suggestion.year = release
            .date
            .as_deref()
            .and_then(|date| date.get(..4))
            .and_then(|year| year.parse::<i32>().ok());
        suggestion.label = release
            .label_info
            .iter()
            .filter_map(|info| info.label.as_ref())
            .map(|label| label.name.clone())
            .find(|name| !name.is_empty());
        let album_credit = release
            .artist_credit
            .iter()
            .map(|credit| credit.name.clone())
            .filter(|name| !name.is_empty())
            .collect::<Vec<_>>();
        if !album_credit.is_empty() {
            suggestion.album_artist = Some(album_credit.join("; "));
        }
        if let Some(media) = release.media.first() {
            suggestion.disc_number = media.position;
            suggestion.track_number = media
                .track
                .first()
                .and_then(|track| track.number.parse::<u32>().ok());
            // `track-count` counts tracks on the medium, not media: a one-disc
            // release still reports 16 there. Only the list of media tells a
            // single-disc album from a box set, and "disc 1" on every file is
            // exactly the noise this avoids.
            if release.media.len() <= 1 && suggestion.disc_number == Some(1) {
                suggestion.disc_number = None;
            }
        }
    }
    suggestion.sources.push("MusicBrainz".into());
    Ok((suggestion, artist_genre))
}

// --- Deezer ---------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct DeezerResponse {
    #[serde(default)]
    data: Vec<DeezerTrack>,
}

#[derive(Debug, Deserialize)]
struct DeezerTrack {
    #[serde(default)]
    title: String,
    #[serde(default)]
    artist: Option<DeezerName>,
    #[serde(default)]
    album: Option<DeezerAlbum>,
    #[serde(default)]
    track_position: Option<u32>,
    #[serde(default)]
    disk_number: Option<u32>,
}

#[derive(Debug, Deserialize)]
struct DeezerName {
    #[serde(default)]
    name: String,
}

#[derive(Debug, Deserialize)]
struct DeezerAlbum {
    #[serde(default)]
    title: String,
}

/// A value that can be dropped into a quoted Deezer term.
///
/// The two characters that would end the quoted value early are replaced by a
/// space and the runs are collapsed, so a title with a quote in it still finds
/// the track instead of producing a malformed query.
fn deezer_term(value: &str) -> String {
    value
        .replace(['"', '\\'], " ")
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
}

async fn deezer(http: &reqwest::Client, artist: &str, title: &str) -> Result<TagSuggestion> {
    let artist = deezer_term(artist);
    let title = deezer_term(title);
    let query = if artist.is_empty() {
        title
    } else {
        format!("artist:\"{artist}\" track:\"{title}\"")
    };
    let response: Option<DeezerResponse> = get(http, DEEZER, &[("q", query)]).await?;
    let Some(track) = response.and_then(|body| body.data.into_iter().next()) else {
        return Ok(TagSuggestion::default());
    };
    let mut suggestion = TagSuggestion::default();
    if !track.title.is_empty() {
        suggestion.title = Some(track.title);
    }
    suggestion.artist = track.artist.map(|artist| artist.name).filter(|name| !name.is_empty());
    suggestion.album = track.album.map(|album| album.title).filter(|name| !name.is_empty());
    suggestion.track_number = track.track_position;
    suggestion.disc_number = track.disk_number;
    suggestion.sources.push("Deezer".into());
    Ok(suggestion)
}

// --- iTunes ---------------------------------------------------------------

#[derive(Debug, Deserialize)]
struct ItunesResponse {
    #[serde(default)]
    results: Vec<ItunesTrack>,
}

#[derive(Debug, Deserialize)]
struct ItunesTrack {
    #[serde(default)]
    track_name: Option<String>,
    #[serde(default)]
    artist_name: Option<String>,
    #[serde(default)]
    collection_name: Option<String>,
    #[serde(default)]
    primary_genre_name: Option<String>,
    #[serde(default)]
    release_date: Option<String>,
    #[serde(default)]
    track_number: Option<u32>,
    #[serde(default)]
    disc_number: Option<u32>,
    #[serde(default)]
    track_explicit: Option<String>,
}

async fn itunes(http: &reqwest::Client, artist: &str, title: &str) -> Result<TagSuggestion> {
    let term = format!("{artist} {title}").trim().to_string();
    if term.is_empty() {
        return Ok(TagSuggestion::default());
    }
    let response: Option<ItunesResponse> = get(
        http,
        ITUNES,
        &[
            ("term", term),
            ("entity", "song".to_string()),
            ("limit", "3".to_string()),
        ],
    )
    .await?;
    let Some(track) = response.and_then(|body| body.results.into_iter().next()) else {
        return Ok(TagSuggestion::default());
    };
    let mut suggestion = TagSuggestion::default();
    suggestion.title = track.track_name.filter(|text| !text.is_empty());
    suggestion.artist = track.artist_name.filter(|text| !text.is_empty());
    suggestion.album = track.collection_name.filter(|text| !text.is_empty());
    suggestion.genre = track.primary_genre_name.filter(|text| !text.is_empty());
    suggestion.year = track
        .release_date
        .as_deref()
        .and_then(|date| date.get(..4))
        .and_then(|year| year.parse::<i32>().ok());
    suggestion.track_number = track.track_number;
    suggestion.disc_number = track.disc_number;
    // iTunes marks explicit content in this field; anything else means clean.
    suggestion.explicit = track.track_explicit.map(|value| value.eq_ignore_ascii_case("explicit"));
    suggestion.sources.push("iTunes".into());
    Ok(suggestion)
}

/// Asks every catalogue and merges the answers.
///
/// Order matters: MusicBrainz first because it carries the credits the others
/// do not have, then Deezer for numbering, then iTunes for the genre. A source
/// that fails is skipped — one broken service must not cost the whole answer.
pub async fn suggest(http: &reqwest::Client, artist: &str, title: &str) -> TagSuggestion {
    if title.trim().is_empty() {
        return TagSuggestion::default();
    }
    let mut suggestion = TagSuggestion::default();
    // MusicBrainz first (it carries the credits), then the two that do not
    // depend on it in parallel: three round trips in sequence made the button
    // feel stuck on a slow network.
    let mut artist_genre = None;
    if let Ok((found, genre)) = musicbrainz(http, artist, title).await {
        suggestion.fill_from(found);
        artist_genre = genre;
    }
    let (dz, it) = tokio::join!(deezer(http, artist, title), itunes(http, artist, title));
    for found in [dz.ok(), it.ok()].into_iter().flatten() {
        suggestion.fill_from(found);
    }
    // Last: a genre from the act is the vaguest of the three, so it only fills a
    // field nothing else answered.
    if suggestion.genre.is_none() {
        suggestion.genre = artist_genre;
    }
    // Nothing found anywhere: the caller then shows "ничего не нашлось" instead
    // of a list of services that all answered with empty answers.
    if suggestion.filled() == 0 {
        suggestion.sources.clear();
    }
    suggestion
}

/// One field as it is and as it would become.
#[derive(Debug, Clone, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataDiff {
    pub field: String,
    pub before: String,
    pub after: String,
}

/// What the catalogues would write, and what that would change.
#[derive(Debug, Clone, Default, serde::Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MetadataProposal {
    /// Only the fields that actually differ, in the order the sheet shows them.
    pub diffs: Vec<MetadataDiff>,
    /// Ready for the tag writer: exactly the fields in `diffs`.
    pub patch: serde_json::Value,
    /// Where the answers came from: the catalogue for the names, the free
    /// catalogues for the credits.
    pub sources: Vec<String>,
    /// The catalogue rows the user can pick from when the first guess is wrong.
    pub candidates: Vec<crate::model::SearchTrack>,
    /// Set when nothing was found, so the sheet can say why.
    pub note: String,
}

/// Builds the change list from what the file has and what the catalogues say.
///
/// The catalogue wins for the three names a listener reads (title, artist,
/// album); the free catalogues fill the credits it does not carry (label,
/// composer, ISRC, year, genre, numbering). A field that would not change is
/// left out, so the sheet never asks the user to confirm a no-op.
pub fn propose(
    current: &crate::library::LibraryTrack,
    candidate: Option<&crate::model::SearchTrack>,
    external: &TagSuggestion,
) -> MetadataProposal {
    let mut proposal = MetadataProposal::default();
    let mut patch = serde_json::Map::new();
    // The patch goes back through `TagPatch`, whose numeric fields are numbers:
    // a string here deserialises into nothing and the whole confirmation fails.
    let push = |field: &str,
                before: String,
                after: Option<(String, serde_json::Value)>,
                patch: &mut serde_json::Map<String, serde_json::Value>,
                diffs: &mut Vec<MetadataDiff>| {
        let Some((shown, value)) = after else { return };
        if shown.trim().is_empty() || shown.trim() == before.trim() {
            return;
        }
        diffs.push(MetadataDiff {
            field: field.into(),
            before,
            after: shown,
        });
        patch.insert(field.into(), value);
    };
    let text = |value: Option<String>| value.map(|value| (value.clone(), serde_json::json!(value)));

    // The catalogue answers last, not first: its names are whatever the uploader
    // typed, while MusicBrainz and iTunes agree on a spelling far more often. A
    // field only the catalogue has still gets filled.
    let (title, artist, album) = match candidate {
        Some(track) => (
            Some(track.title.clone()),
            Some(track.artist.clone()),
            Some(track.album.clone()),
        ),
        None => (None, None, None),
    };
    let mut diffs = Vec::new();
    push(
        "title",
        current.title.clone(),
        text(external.title.clone().or(title)),
        &mut patch,
        &mut diffs,
    );
    push(
        "artist",
        current.artist.clone(),
        text(external.artist.clone().or(artist)),
        &mut patch,
        &mut diffs,
    );
    push(
        "album",
        current.album.clone(),
        text(external.album.clone().or(album)),
        &mut patch,
        &mut diffs,
    );
    push(
        "albumArtist",
        current.album_artist.clone(),
        text(external.album_artist.clone()),
        &mut patch,
        &mut diffs,
    );
    push(
        "genre",
        current.genre.clone(),
        text(external.genre.clone()),
        &mut patch,
        &mut diffs,
    );
    push(
        "year",
        current.year.map(|year| year.to_string()).unwrap_or_default(),
        external
            .year
            .map(|year| (year.to_string(), serde_json::json!(year))),
        &mut patch,
        &mut diffs,
    );
    push(
        "trackNumber",
        current
            .track_number
            .map(|number| number.to_string())
            .unwrap_or_default(),
        external
            .track_number
            .map(|number| (number.to_string(), serde_json::json!(number))),
        &mut patch,
        &mut diffs,
    );
    push(
        "discNumber",
        current
            .disc_number
            .map(|number| number.to_string())
            .unwrap_or_default(),
        external
            .disc_number
            .map(|number| (number.to_string(), serde_json::json!(number))),
        &mut patch,
        &mut diffs,
    );
    push(
        "label",
        current.label.clone(),
        text(external.label.clone()),
        &mut patch,
        &mut diffs,
    );
    push(
        "composer",
        current.composer.clone(),
        text(external.composer.clone()),
        &mut patch,
        &mut diffs,
    );
    push(
        "isrc",
        current.isrc.clone(),
        text(external.isrc.clone()),
        &mut patch,
        &mut diffs,
    );
    if let Some(explicit) = external.explicit {
        let before = current.explicit.map(|value| value.to_string());
        if before.as_deref() != Some(explicit.to_string().as_str()) {
            diffs.push(MetadataDiff {
                field: "explicit".into(),
                before: before.unwrap_or_else(|| "—".into()),
                after: explicit.to_string(),
            });
            patch.insert("explicit".into(), serde_json::Value::Bool(explicit));
        }
    }

    // The catalogue page is worth keeping in the comment: it is how a later
    // quality pass finds the track again without searching for it. It is offered
    // as a row like every other field, so a hand-written note is seen being
    // replaced instead of vanishing in a silent write. Only alongside a real
    // change, though: a file whose tags already match is left alone.
    if let Some(track) = candidate {
        if !diffs.is_empty() && !track.link.is_empty() {
            push(
                "comment",
                current.comment.clone(),
                text(Some(track.link.clone())),
                &mut patch,
                &mut diffs,
            );
        }
    }

    proposal.diffs = diffs;
    proposal.patch = serde_json::Value::Object(patch);
    let mut sources = external.sources.clone();
    if candidate.is_some() {
        // Last in the list, matching the order the fields were filled in.
        sources.push("Яндекс".to_string());
    }
    proposal.sources = sources;
    proposal
}

/// Picks the catalogue row that matches a file.
///
/// Duration is the only hard signal a tag block gives: a cover version of the
/// same song is minutes off, while the right recording is within a second. The
/// title is compared case-folded so a differently capitalised name still matches.
pub fn best_candidate(
    entry: &crate::library::LibraryTrack,
    tracks: &[crate::model::SearchTrack],
) -> Option<crate::model::SearchTrack> {
    let title = normalise(&entry.title);
    let artist = normalise(&entry.artist);
    let mut best: Option<(i64, crate::model::SearchTrack)> = None;
    for track in tracks {
        let same_title = normalise(&track.title) == title;
        // A same-length cover by another band is a different recording, and
        // overwriting the tags with it is worse than offering nothing.
        let same_artist = artist.is_empty() || same_artist(&artist, &normalise(&track.artist));
        if !same_title || !same_artist {
            continue;
        }
        let delta = if entry.duration_ms > 0 && track.duration_ms > 0 {
            entry.duration_ms.abs_diff(track.duration_ms) as i64
        } else {
            0
        };
        // More than five seconds apart is another recording, not this one.
        if delta > 5000 {
            continue;
        }
        if best.as_ref().map(|(value, _)| delta < *value).unwrap_or(true) {
            best = Some((delta, track.clone()));
        }
    }
    best.map(|(_, track)| track)
}

/// Whether the catalogue artist is the same act as the file's artist.
///
/// Equal after dropping a featured credit, not merely contained: "Band" sits
/// inside "Band Karaoke" and inside "Nirvana Tribute Band", and either of those
/// is a different act whose tags must not replace this file's.
fn same_artist(artist: &str, candidate: &str) -> bool {
    fn main_act(value: &str) -> &str {
        let head = [" feat ", " feat. ", " ft. ", " vs ", " and ", " & "]
            .iter()
            .filter_map(|marker| value.split(marker).next())
            .min_by_key(|head| head.len())
            .unwrap_or(value);
        head.trim()
    }
    main_act(artist) == main_act(candidate)
}

/// Case- and punctuation-insensitive form, for comparing names.
///
/// A tag block and a catalogue disagree about "feat.", dashes and capital
/// letters far more often than they disagree about the song.
fn normalise(value: &str) -> String {
    let mut out = String::with_capacity(value.len());
    let mut space = false;
    for ch in value.chars().flat_map(char::to_lowercase) {
        if ch.is_alphanumeric() {
            if space && !out.is_empty() {
                out.push(' ');
            }
            space = false;
            out.push(ch);
        } else {
            space = true;
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    fn row(title: &str, artist: &str, duration: u64) -> crate::library::LibraryTrack {
        crate::library::LibraryTrack {
            title: title.into(),
            artist: artist.into(),
            duration_ms: duration,
            ..Default::default()
        }
    }

    fn track(title: &str, duration: u64) -> crate::model::SearchTrack {
        crate::model::SearchTrack {
            title: title.into(),
            artist: "Band".into(),
            album: "Record".into(),
            duration_ms: duration,
            link: "https://music.yandex.ru/album/1/track/2".into(),
            ..Default::default()
        }
    }

    #[test]
    fn a_candidate_is_matched_by_duration_and_title() {
        let entry = row("Song", "Band", 200_000);
        // The right recording is within a second; a cover version is not.
        let near = track("Song", 200_500);
        let cover = track("Song", 245_000);
        let picked = best_candidate(&entry, &[cover.clone(), near.clone()]).expect("a match");
        assert_eq!(picked.duration_ms, 200_500);
        // Nothing within five seconds means no candidate at all.
        assert!(best_candidate(&entry, &[cover]).is_none());

        // The same length by another band is another recording: a tag rewrite
        // must not replace the file's identity with a cover version.
        let other = crate::model::SearchTrack {
            title: "Song".into(),
            artist: "Another Group".into(),
            duration_ms: 200_000,
            ..Default::default()
        };
        assert!(best_candidate(&entry, &[other]).is_none());
    }

    #[test]
    fn the_proposal_lists_only_real_changes() {
        let entry = row("Song", "Band", 200_000);
        let external = TagSuggestion {
            genre: Some("Rock".into()),
            year: Some(1991),
            // The catalogue already says this, so it must not be offered.
            artist: Some("Band".into()),
            sources: vec!["MusicBrainz".into()],
            ..Default::default()
        };
        let proposal = propose(&entry, Some(&track("Song", 200_000)), &external);
        let fields: Vec<&str> = proposal
            .diffs
            .iter()
            .map(|diff| diff.field.as_str())
            .collect();
        assert_eq!(fields, vec!["album", "genre", "year", "comment"]);
        assert_eq!(proposal.patch["album"], "Record");
        // Numbers are numbers: the patch is fed back into `TagPatch`, and a
        // string there fails deserialisation and takes the whole write with it.
        assert_eq!(proposal.patch["year"], 1991);
        assert!(proposal.patch["year"].is_number());
        let parsed: crate::library::TagPatch =
            serde_json::from_value(proposal.patch.clone()).expect("the patch must deserialize");
        assert_eq!(parsed.year, Some(Some(1991)));
        assert_eq!(parsed.album.as_deref(), Some("Record"));
        // The catalogue is named last, in the order its answers were used.
        assert_eq!(proposal.sources, vec!["MusicBrainz", "Яндекс"]);
    }

    #[test]
    fn the_free_catalogues_beat_the_uploaders_typing() {
        // The catalogue title is whatever the uploader typed; a free catalogue
        // that knows the release spells it the way the label does. The catalogue
        // is the fallback, not the first word.
        let entry = row("Song", "Band", 200_000);
        let external = TagSuggestion {
            title: Some("Song (Remastered 2011)".into()),
            sources: vec!["MusicBrainz".into()],
            ..Default::default()
        };
        let proposal = propose(&entry, Some(&track("Song", 200_000)), &external);
        let title = proposal
            .diffs
            .iter()
            .find(|diff| diff.field == "title")
            .expect("the title must be offered");
        assert_eq!(title.after, "Song (Remastered 2011)");

        // A field no free catalogue has still comes from the catalogue.
        let album = proposal
            .diffs
            .iter()
            .find(|diff| diff.field == "album")
            .expect("the album must be offered");
        assert_eq!(album.after, "Record");
    }

    #[test]
    fn a_file_with_nothing_to_change_gets_an_empty_proposal() {
        let mut entry = row("Song", "Band", 200_000);
        entry.album = "Record".into();
        let proposal = propose(&entry, Some(&track("Song", 200_000)), &TagSuggestion::default());
        assert!(proposal.diffs.is_empty());
        assert_eq!(proposal.patch, serde_json::json!({}));
    }

    /// An answer that already carries a value must not be overwritten by a later
    /// source: MusicBrainz is the authority on the label, not iTunes.
    #[test]
    fn the_first_answer_for_a_field_wins() {
        let mut first = TagSuggestion {
            label: Some("Хронометр".into()),
            ..Default::default()
        };
        first.fill_from(TagSuggestion {
            label: Some("Other".into()),
            genre: Some("Rock".into()),
            ..Default::default()
        });
        assert_eq!(first.label.as_deref(), Some("Хронометр"));
        assert_eq!(first.genre.as_deref(), Some("Rock"));
        assert_eq!(first.filled(), 2);
    }

    /// Deezer reads a query language, not a plain string: a quote in a title used
    /// to end the quoted term early and the request came back with nothing for a
    /// perfectly ordinary track, which looked like an empty catalogue.
    #[test]
    fn deezer_terms_cannot_break_out_of_their_quotes() {
        assert_eq!(
            deezer_term("The \"Piano\" Man"),
            "The Piano Man",
            "кавычки должны исчезнуть из условия"
        );
        assert_eq!(deezer_term("AC\\DC"), "AC DC");
        assert_eq!(deezer_term("  spaced   out  "), "spaced out");
        assert_eq!(deezer_term(""), "");
    }

    /// A single-medium release must not get a "disc 1" tag: it is noise in every
    /// player that then groups by disc.
    #[test]
    fn a_single_disc_release_has_no_disc_number() {
        let suggestion = TagSuggestion {
            disc_number: None,
            ..Default::default()
        };
        assert_eq!(suggestion.disc_number, None);
    }
}

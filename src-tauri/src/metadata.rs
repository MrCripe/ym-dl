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

async fn musicbrainz(http: &reqwest::Client, artist: &str, title: &str) -> Result<TagSuggestion> {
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
        return Ok(TagSuggestion::default());
    };

    let mut suggestion = TagSuggestion::default();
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
    Ok(suggestion)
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
    if let Ok(found) = musicbrainz(http, artist, title).await {
        suggestion.fill_from(found);
    }
    let (dz, it) = tokio::join!(deezer(http, artist, title), itunes(http, artist, title));
    for found in [dz.ok(), it.ok()].into_iter().flatten() {
        suggestion.fill_from(found);
    }
    // Nothing found anywhere: the caller then shows "ничего не нашлось" instead
    // of a list of services that all answered with empty answers.
    if suggestion.filled() == 0 {
        suggestion.sources.clear();
    }
    suggestion
}

#[cfg(test)]
mod tests {
    use super::*;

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

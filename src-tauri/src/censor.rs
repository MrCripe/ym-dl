//! Tracks the catalogue refuses to hand out, taken from a community mirror.
//!
//! For a track it is not allowed to serve, the catalogue answers
//! `available: false` and no signed request changes that. A community project
//! keeps those ids next to a copy of the audio on GitHub; this module reads that
//! list and nothing else. The switch that turns it on lives in the settings,
//! because the copy is not the one the account paid for.

use anyhow::{bail, Context, Result};
use serde::Deserialize;
use std::collections::HashMap;
use std::path::PathBuf;
use std::time::{Duration, SystemTime};

const LIST_URL: &str =
    "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/list.json";
/// The mirror gains ids a few times a week; a day-old list is enough.
const MAX_AGE: Duration = Duration::from_secs(24 * 60 * 60);

#[derive(Deserialize)]
struct ListPayload {
    #[serde(default)]
    tracks: HashMap<String, String>,
}

#[derive(Clone, Default)]
pub struct Catalog {
    tracks: HashMap<String, String>,
}

impl Catalog {
    pub fn len(&self) -> usize {
        self.tracks.len()
    }

    /// The audio URL for a catalogue id, if the mirror has that track.
    pub fn lookup(&self, id: &str) -> Option<&str> {
        self.tracks.get(id).map(String::as_str)
    }
}

/// The list, from the cache while it is fresh and from the network otherwise.
///
/// A cached copy is used when the network fails: an offline run should keep
/// working with yesterday's list rather than fail every blocked track.
///
/// `refresh` skips the cache: the app asks for a fresh list on every start, so a
/// track the catalogue censored yesterday is already covered today.
pub async fn load(http: &reqwest::Client, refresh: bool) -> Result<Catalog> {
    let path = cache_path();
    let cached = std::fs::read_to_string(&path).ok();
    if !refresh {
        if let Some(text) = cached.as_deref() {
            if fresh(&path) {
                if let Ok(catalog) = parse(text) {
                    return Ok(catalog);
                }
            }
        }
    }
    match fetch(http).await {
        Ok(text) => match parse(&text) {
            Ok(catalog) => {
                // Written through a temporary file and renamed: a run killed
                // mid-write would otherwise leave half a JSON behind, and the
                // next start would treat that as "no cache" at best.
                if let Some(dir) = path.parent() {
                    let _ = std::fs::create_dir_all(dir);
                }
                let temp = path.with_extension("json.part");
                if std::fs::write(&temp, &text).is_ok() {
                    let _ = std::fs::rename(&temp, &path);
                }
                Ok(catalog)
            }
            // The answer arrived but is unusable: yesterday's list still covers
            // most of what the user has, which beats failing outright.
            Err(error) => match cached.as_deref().map(parse) {
                Some(Ok(catalog)) => Ok(catalog),
                _ => Err(error),
            },
        },
        Err(error) => match cached.as_deref().map(parse) {
            Some(Ok(catalog)) => Ok(catalog),
            _ => Err(error),
        },
    }
}

async fn fetch(http: &reqwest::Client) -> Result<String> {
    let response = http
        .get(LIST_URL)
        .timeout(Duration::from_secs(30))
        .send()
        .await
        .context("каталог обхода не открылся")?;
    if !response.status().is_success() {
        bail!("каталог обхода ответил HTTP {}", response.status().as_u16());
    }
    response.text().await.context("каталог обхода не прочитался")
}

/// Keeps only the entries this app is willing to request.
///
/// The list is external data: an entry pointing anywhere else would turn a
/// download into a request to an arbitrary host, so only a literal file under
/// the known mirror is accepted.
fn parse(text: &str) -> Result<Catalog> {
    let payload: ListPayload = serde_json::from_str(text).context("каталог обхода не разобран")?;
    let tracks = payload
        .tracks
        .into_iter()
        .filter(|(id, url)| id.chars().all(|c| c.is_ascii_digit()) && !id.is_empty() && trusted(url))
        .collect();
    Ok(Catalog { tracks })
}

fn trusted(url: &str) -> bool {
    let Some(rest) = url.strip_prefix("https://raw.githubusercontent.com/") else {
        return false;
    };
    !rest.contains(['?', '#'])
        && rest.starts_with("Hazzz895/FckCensorData/")
        && rest.contains("/tracks/")
}

fn cache_path() -> PathBuf {
    crate::config::portable_dir().join("censor-list.json")
}

fn fresh(path: &std::path::Path) -> bool {
    std::fs::metadata(path)
        .and_then(|meta| meta.modified())
        .map(|time| {
            SystemTime::now()
                .duration_since(time)
                .map(|age| age < MAX_AGE)
                .unwrap_or(false)
        })
        .unwrap_or(false)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn only_the_mirror_is_accepted() {
        assert!(trusted(
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/42"
        ));
        // Another host, another repository, a query string or a relative path is
        // not something this app downloads on the user's behalf.
        assert!(!trusted("https://example.com/tracks/42"));
        assert!(!trusted(
            "https://raw.githubusercontent.com/someone/Other/refs/heads/main/tracks/42"
        ));
        assert!(!trusted(
            "https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/42?x=1"
        ));
    }

    #[test]
    fn the_list_is_a_map_of_ids() {
        let catalog = parse(
            r#"{"tracks":{"42":"https://raw.githubusercontent.com/Hazzz895/FckCensorData/refs/heads/main/tracks/42","x":"https://example.com/1"}}"#,
        )
        .unwrap();
        assert_eq!(catalog.len(), 1);
        assert!(catalog.lookup("42").is_some());
        assert!(catalog.lookup("x").is_none());
    }
}

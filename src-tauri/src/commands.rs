//! Tauri commands: the whole surface the UI talks to.

use crate::api::{self, Client};
use crate::config::{self, Settings};
use crate::download::{Job, JobControl};
use crate::model::*;
use crate::startup_log;
use crate::updates;
use anyhow::Result;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::Mutex;
use tauri::{AppHandle, Manager, State};

pub struct AppState {
    settings: Mutex<Settings>,
    client: Mutex<Option<Client>>,
    job: Mutex<Option<JobControl>>,
    running: AtomicBool,
    /// Plain HTTP for the catalogues that need no account: lrclib, MusicBrainz,
    /// Deezer and iTunes. The Yandex client refuses to exist without a token,
    /// and the tag editor has to work before anyone signs in.
    external: reqwest::Client,
    /// The list of censored and blocked tracks, loaded once at startup. A
    /// download job reads it from here instead of fetching it again, and the
    /// switch on the home screen shows how many tracks it covers.
    censor: Mutex<Option<crate::censor::Catalog>>,
}

impl AppState {
    pub fn new(settings: Settings) -> Self {
        let external = reqwest::Client::builder()
            .timeout(std::time::Duration::from_secs(15))
            .connect_timeout(std::time::Duration::from_secs(10))
            // These services ask clients to identify themselves; an unnamed one
            // is throttled or refused outright.
            .user_agent(concat!(
                "ym-dl/",
                env!("CARGO_PKG_VERSION"),
                " (https://github.com/MrCripe/ym-dl)"
            ))
            .build()
            .expect("http client");
        Self {
            settings: Mutex::new(settings),
            client: Mutex::new(None),
            job: Mutex::new(None),
            running: AtomicBool::new(false),
            external,
            censor: Mutex::new(None),
        }
    }

    /// The track list, when it has already been loaded.
    pub fn censor(&self) -> Option<crate::censor::Catalog> {
        self.censor
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn set_censor(&self, catalog: crate::censor::Catalog) {
        if let Ok(mut slot) = self.censor.lock() {
            *slot = Some(catalog);
        }
    }

    /// The client for services that need no account.
    pub fn external(&self) -> &reqwest::Client {
        &self.external
    }

    pub fn settings(&self) -> Settings {
        // A poisoned lock must not take every later command down with it: the
        // release profile is panic = "abort", so the value is taken back instead
        // of unwrapped.
        self.settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner())
            .clone()
    }

    fn client(&self) -> Result<Client> {
        let token = config::read_token();
        if token.is_empty() {
            anyhow::bail!("Токен не задан. Вставьте токен Яндекс.Музыки.");
        }
        let settings = self.settings();
        let mut slot = self
            .client
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        if slot.is_none() {
            *slot = Some(Client::new(
                &token,
                settings.timeout,
                settings.tries,
                settings.retry_delay,
            )?);
        }
        Ok(slot.as_ref().expect("client just set").clone())
    }

    fn reset_client(&self) {
        if let Ok(mut slot) = self.client.lock() {
            *slot = None;
        }
    }
}

#[tauri::command]
pub fn get_settings(state: State<'_, AppState>) -> Settings {
    state.settings()
}

#[tauri::command]
pub async fn save_settings(
    app: AppHandle,
    state: State<'_, AppState>,
    settings: Settings,
) -> Result<Settings, String> {
    let mut sanitized = settings;
    sanitized.sanitize();
    // The lock is held across the write so an autosave and the username fill-in
    // cannot interleave: without it one of them writes a stale copy of the other
    // field and the edit is lost.
    {
        let mut slot = state
            .settings
            .lock()
            .unwrap_or_else(|poisoned| poisoned.into_inner());
        config::save_settings(&sanitized).map_err(|error| format!("{error:#}"))?;
        *slot = sanitized.clone();
    }
    state.reset_client();
    // A new download folder must also become readable for playback, or every
    // track in the library suddenly refuses to play.
    crate::grant_audio_scope(&app);
    Ok(sanitized)
}

#[tauri::command]
pub async fn has_token() -> bool {
    !config::read_token().is_empty()
}

#[tauri::command]
pub async fn clear_token(state: State<'_, AppState>) -> Result<(), String> {
    config::clear_token().map_err(|error| format!("{error:#}"))?;
    state.reset_client();
    Ok(())
}

#[tauri::command]
pub async fn check_token(state: State<'_, AppState>, token: String) -> Result<AccountInfo, String> {
    let trimmed = token.trim().to_string();
    if trimmed.is_empty() {
        return Err("Вставьте токен Яндекс.Музыки.".into());
    }
    let settings = state.settings();
    let client = Client::new(&trimmed, settings.timeout, settings.tries, settings.retry_delay)
        .map_err(|error| format!("{error:#}"))?;
    let info = api::check_token(&client)
        .await
        .map_err(|error| format!("{error:#}"))?;
    config::write_token(&trimmed).map_err(|error| format!("{error:#}"))?;
    state.reset_client();
    remember_username(&state, &info);
    Ok(info)
}

/// Yandex's own web client. A personal OAuth application cannot be registered
/// any more, so the implicit flow through this client id is the only way to sign
/// in without the user digging a token out of DevTools.
const OAUTH_CLIENT: &str = "23cabbbdc6cd418abb4b39c32c41195d";
const LOGIN_WINDOW: &str = "yandex-login";

/// Reads `access_token` out of the address Yandex lands on. The token arrives in
/// the URL fragment: `…/#access_token=AQAA…&token_type=bearer`.
fn token_from_url(url: &str) -> Option<String> {
    // Parsed rather than split by hand: the token is in the fragment, and only the
    // parser can tell a fragment from a query string or a path segment that
    // happens to contain the same text.
    let parsed = tauri::Url::parse(url).ok()?;
    let fragment = parsed.fragment()?;
    let token = fragment
        .split('&')
        .find_map(|pair| pair.strip_prefix("access_token="))?
        .trim();
    // Real tokens are long and URL-safe; anything else is a redirect we should
    // keep following.
    if token.len() > 30 && token.chars().all(|ch| ch.is_ascii_alphanumeric() || ch == '-' || ch == '_') {
        Some(token.to_string())
    } else {
        None
    }
}

/// Opens the Yandex sign-in page in its own window and finishes as soon as the
/// token appears in the address, so the user never copies anything.
#[tauri::command]
pub async fn login_yandex(app: AppHandle, state: State<'_, AppState>) -> Result<AccountInfo, String> {
    if let Some(existing) = app.get_webview_window(LOGIN_WINDOW) {
        let _ = existing.close();
    }
    let target = format!("https://oauth.yandex.ru/authorize?response_type=token&client_id={OAUTH_CLIENT}");
    let address: tauri::Url = target
        .parse()
        .map_err(|error| format!("адрес входа: {error}"))?;

    // A window has to be created on the main thread; this command runs on a
    // worker, so the build is handed over and its result comes back through a
    // channel.
    let (built, built_rx) = std::sync::mpsc::channel::<Result<(), String>>();
    let builder_app = app.clone();
    // The sign-in window must use the same WebView2 profile folder as the main
    // one. Without it WebView2 falls back to %LOCALAPPDATA%, which is refused on
    // machines with a redirected profile — the window then fails with os error 5.
    let profile = crate::profile_dir();
    app.run_on_main_thread(move || {
        let mut builder = tauri::WebviewWindowBuilder::new(
            &builder_app,
            LOGIN_WINDOW,
            tauri::WebviewUrl::External(address),
        )
        .title("Вход в Яндекс")
        .inner_size(520.0, 720.0)
        .min_inner_size(420.0, 560.0)
        .center();
        if let Some(profile) = profile {
            builder = builder.data_directory(profile.join("login"));
        }
        let result = builder
            .build()
            .map(|_| ())
            .map_err(|error| format!("окно входа не открылось: {error}"));
        let _ = built.send(result);
    })
    .map_err(|error| format!("не удалось открыть окно входа: {error}"))?;
    // The build happens on the main thread; a timeout keeps a stuck event loop
    // from leaving the button on "Жду вход в Яндекс…" forever.
    built_rx
        .recv_timeout(std::time::Duration::from_secs(15))
        .map_err(|_| "окно входа не создалось за 15 секунд".to_string())??;

    // The token lands in the fragment, which does not always raise a navigation
    // event, so the address is polled instead of hooked.
    let deadline = std::time::Instant::now() + std::time::Duration::from_secs(300);
    let token = loop {
        let Some(window) = app.get_webview_window(LOGIN_WINDOW) else {
            return Err("окно входа закрыто — вход не выполнен".into());
        };
        if std::time::Instant::now() > deadline {
            let _ = window.close();
            return Err("вход не завершён за 5 минут".into());
        }
        if let Ok(current) = window.url() {
            if let Some(token) = token_from_url(current.as_str()) {
                let _ = window.close();
                break token;
            }
        }
        tokio::time::sleep(std::time::Duration::from_millis(400)).await;
    };
    startup_log::write("вход через Яндекс: токен получен");

    // Stored before the account is verified: the sign-in window is already closed,
    // so a network hiccup during the check would otherwise throw away a token the
    // user did just obtain and make them log in again.
    config::write_token(&token).map_err(|error| format!("токен не сохранился: {error:#}"))?;

    let settings = state.settings();
    let client = Client::new(&token, settings.timeout, settings.tries, settings.retry_delay)
        .map_err(|error| format!("{error:#}"))?;
    let info = api::check_token(&client)
        .await
        .map_err(|error| format!("токен сохранён, но аккаунт не подтвердился: {error:#}"))?;
    state.reset_client();
    remember_username(&state, &info);
    Ok(info)
}

/// Fills the "Скачать любимые" username from the account, so the user does not
/// have to copy it by hand. A login is preferred; a token without one gets the
/// uid, which the likes endpoint accepts just as well.
fn remember_username(state: &State<'_, AppState>, info: &AccountInfo) {
    let name = if !info.login.is_empty() {
        info.login.clone()
    } else {
        info.uid.clone()
    };
    if name.is_empty() {
        return;
    }
    // Read, modify and write under one lock, otherwise a concurrent autosave
    // overwrites this with a copy taken before the username was known.
    let Ok(mut slot) = state.settings.lock() else {
        return;
    };
    if !slot.username.trim().is_empty() {
        return;
    }
    slot.username = name;
    if let Err(error) = config::save_settings(&slot) {
        startup_log::write(&format!("имя пользователя не сохранилось: {error:#}"));
    }
}

#[tauri::command]
pub async fn resolve_source(
    app: AppHandle,
    state: State<'_, AppState>,
    url: String,
) -> Result<SourceInfo, String> {
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    let settings = state.settings();
    // An artist link fetches one album at a time, which takes minutes on a big
    // catalogue; the UI needs to see that it is moving, not frozen.
    let progress_app = app.clone();
    let mut info = api::resolve_source(
        &client,
        &url,
        settings.only_music,
        settings.stick_to_artist,
        move |done, total| {
            let _ = tauri::Emitter::emit(
                &progress_app,
                "job://resolve",
                ResolveProgress { done, total },
            );
        },
    )
    .await
    .map_err(|error| format!("{error:#}"))?;

    // Preview before download: the cover, the year and what quality the service
    // actually answers for this account. One extra request per resolve is worth
    // it — otherwise the first sign of a problem is a finished download.
    if let Some(first) = info.tracks.first().cloned() {
        info.year = first.year;
        if let Ok(fresh) = client.tracks(std::slice::from_ref(&first.id)).await {
            if let Some(track) = fresh.first() {
                let uri = track
                    .albums
                    .first()
                    .and_then(|album| album.cover_uri.clone())
                    .or_else(|| track.cover_uri.clone());
                if let Some(uri) = uri {
                    if let Ok(bytes) = client.cover(&uri, "200x200").await {
                        info.cover = Some(crate::image::data_url(&bytes));
                    }
                }
                if let Ok(details) = client.download_info(&first.id, "lossless").await {
                    info.quality = details.codec;
                }
            }
        }
    }
    Ok(info)
}

/// Catalogue search, grouped the way the results screen shows it.
#[tauri::command]
pub async fn search_music(
    state: State<'_, AppState>,
    text: String,
) -> Result<SearchResults, String> {
    let trimmed = text.trim();
    if trimmed.is_empty() {
        return Ok(SearchResults::default());
    }
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    // Eight rows per section: the two track columns and one row of each shelf.
    // The cover budget has to cover all four sections — it used to stop short,
    // and the last cards of the shelves stayed grey with no picture at all.
    client.search(trimmed, 8, 8 * 4)
        .await
        .map_err(|error| format!("{error:#}"))
}

/// One catalogue page: a track, an album or an artist.
///
/// The search screen opens these as sheets instead of resolving a link, which
/// is what the reference client does: a result is something to look at and play
/// before it is something to download.
#[tauri::command]
pub async fn catalog_page(
    state: State<'_, AppState>,
    kind: String,
    id: String,
) -> Result<CatalogPage, String> {
    // The id goes into a request path, so only digits get through.
    let safe: String = id.chars().filter(|symbol| symbol.is_ascii_digit()).collect();
    if safe.is_empty() {
        return Err("неверный идентификатор".into());
    }
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    match kind.as_str() {
        "album" => {
            let album = client
                .album(&safe)
                .await
                .map_err(|error| format!("{error:#}"))?;
            let cover = match album.cover_uri.as_deref() {
                Some(uri) => client
                    .cover(uri, "400x400")
                    .await
                    .ok()
                    .map(|bytes| crate::image::data_url(&bytes)),
                None => None,
            };
            let title = album.title.clone();
            let artist = api::artist_line(&album.artists);
            let mut tracks = Vec::new();
            for volume in &album.volumes {
                for track in volume {
                    if let Some(row) = page_track(track, cover.clone(), &title) {
                        tracks.push(row);
                    }
                }
            }
            Ok(CatalogPage {
                kind: "album".into(),
                id: safe.clone(),
                title,
                subtitle: artist,
                label: album
                    .meta_type
                    .clone()
                    .filter(|kind| !kind.is_empty())
                    .map(|kind| release_label(&kind))
                    .unwrap_or_else(|| "Альбом".into()),
                cover,
                year: album.year,
                tracks,
                albums: Vec::new(),
                link: format!("https://music.yandex.ru/album/{safe}"),
            })
        }
        "artist" => {
            // The three requests go out together. One after another they cost
            // three round trips for a single screen, and the page is opened by a
            // click: that is the wait the user notices.
            let (brief, found_tracks, found_albums) = tokio::join!(
                client.artist_brief(&safe),
                client.artist_tracks(&safe, 10),
                client.artist_albums(&safe, 0),
            );
            let name = brief
                .as_ref()
                .map(|artist| artist.name.clone())
                .filter(|name| !name.is_empty())
                .unwrap_or_default();
            // The artist payload carries the picture in one of three fields,
            // and which one is filled depends on the artist: `coverUri` for
            // most, a `cover` object for the ones the search returns, an `op`
            // image for the rest. Trying them in order is what stops a circle
            // from staying empty for a well-known act.
            let mut candidates: Vec<String> = Vec::new();
            if let Some(artist) = brief.as_ref() {
                if let Some(uri) = artist.cover_uri.clone() {
                    candidates.push(uri);
                }
                if let Some(uri) = artist.cover.as_ref().and_then(|cover| cover.uri.clone()) {
                    candidates.push(uri);
                }
                if let Some(uri) = artist.op_image.clone() {
                    candidates.push(uri);
                }
            }
            let mut cover = None;
            for uri in candidates {
                match client.cover(&uri, "400x400").await {
                    Ok(bytes) => {
                        cover = Some(crate::image::data_url(&bytes));
                        break;
                    }
                    // The address that failed is worth a line in the log: a
                    // picture that never loads leaves no other trace.
                    Err(error) => crate::startup_log::write(&format!(
                        "обложка исполнителя {safe} не загрузилась с {uri}: {error:#}"
                    )),
                }
            }
            // Ten popular tracks, which is what the reference client shows
            // before "all tracks". Their own covers are the album covers, so
            // each row carries a picture of the release it belongs to.
            let found = found_tracks.unwrap_or_default();
            let uris: Vec<Option<String>> = found
                .iter()
                .map(|track| {
                    track
                        .albums
                        .first()
                        .and_then(|album| album.cover_uri.clone())
                        .or_else(|| track.cover_uri.clone())
                })
                .collect();
            let pictures = cover_batch(&client, &uris, "200x200").await;
            let mut tracks = Vec::new();
            for (index, track) in found.iter().enumerate() {
                // A row whose own picture did not arrive falls back to the
                // artist: a name with no square reads as a broken page.
                let own = pictures[index].clone().or_else(|| cover.clone());
                if let Some(row) = page_track(track, own, "") {
                    tracks.push(row);
                }
            }
            // Some artists have no picture of their own at all. The cover of
            // their best-known release is what the catalogue shows in that case,
            // and an empty circle reads as a broken image instead.
            let cover = cover.or_else(|| tracks.first().and_then(|row| row.cover.clone()));
            let found = found_albums.map(|found| found.albums).unwrap_or_default();
            let releases: Vec<_> = found.into_iter().take(12).collect();
            let uris: Vec<Option<String>> = releases
                .iter()
                .map(|album| {
                    album
                        .cover
                        .as_ref()
                        .and_then(|cover| cover.uri.clone())
                        .or_else(|| album.cover_uri.clone())
                })
                .collect();
            let pictures = cover_batch(&client, &uris, "200x200").await;
            let mut albums = Vec::new();
            for (index, album) in releases.iter().enumerate() {
                let Some(album_id) = api::value_to_id(&album.id) else {
                    continue;
                };
                // Nothing to fetch is worth a line: a grey square on the shelf
                // is otherwise a mystery.
                if uris[index].is_none() {
                    startup_log::write(&format!(
                        "у релиза {album_id} нет обложки: ни cover, ни coverUri"
                    ));
                }
                albums.push(SearchCard {
                    title: album.title.clone(),
                    subtitle: album
                        .year
                        .map(|year| year.to_string())
                        .unwrap_or_default(),
                    cover: pictures[index].clone(),
                    link: format!("https://music.yandex.ru/album/{album_id}"),
                    round: false,
                });
            }
            Ok(CatalogPage {
                kind: "artist".into(),
                id: safe.clone(),
                title: name,
                subtitle: String::new(),
                label: "Исполнитель".into(),
                cover,
                year: None,
                tracks,
                albums,
                link: format!("https://music.yandex.ru/artist/{safe}"),
            })
        }
        _ => {
            let found = client
                .tracks(std::slice::from_ref(&safe))
                .await
                .map_err(|error| format!("{error:#}"))?;
            let Some(track) = found.first() else {
                return Err("трек не найден".into());
            };
            let album = track.albums.first();
            let album_id = album
                .and_then(|album| api::value_to_id(&album.id))
                .unwrap_or_default();
            let cover = match album
                .and_then(|album| album.cover_uri.clone())
                .or_else(|| track.cover_uri.clone())
            {
                Some(uri) => client
                    .cover(&uri, "400x400")
                    .await
                    .ok()
                    .map(|bytes| crate::image::data_url(&bytes)),
                None => None,
            };
            let row = page_track(track, cover.clone(), "");
            Ok(CatalogPage {
                kind: "track".into(),
                id: safe.clone(),
                title: row.as_ref().map(|row| row.title.clone()).unwrap_or_default(),
                subtitle: api::artist_line(&track.artists),
                label: album
                    .and_then(|album| album.meta_type.clone())
                    .filter(|kind| !kind.is_empty())
                    .map(|kind| release_label(&kind))
                    .unwrap_or_else(|| "Трек".into()),
                cover,
                year: album.and_then(|album| album.year),
                tracks: row.into_iter().collect(),
                albums: Vec::new(),
                link: format!("https://music.yandex.ru/album/{album_id}/track/{safe}"),
            })
        }
    }
}

/// One picture per address, all at once.
///
/// A catalogue page is a dozen rows and every row carries a picture: fetched in
/// turn they cost a round trip each, which is the pause between the click and
/// the page. A failed address stays empty here, and the caller decides what to
/// show in its place.
async fn cover_batch(client: &Client, uris: &[Option<String>], size: &str) -> Vec<Option<String>> {
    let mut set = tokio::task::JoinSet::new();
    for (index, uri) in uris.iter().enumerate() {
        let Some(uri) = uri.clone() else { continue };
        let client = client.clone();
        let size = size.to_string();
        set.spawn(async move {
            let bytes = client.cover(&uri, &size).await.ok()?;
            Some((index, crate::image::data_url(&bytes)))
        });
    }
    let mut found: Vec<Option<String>> = vec![None; uris.len()];
    while let Some(joined) = set.join_next().await {
        if let Ok(Some((index, picture))) = joined {
            found[index] = Some(picture);
        }
    }
    found
}

/// One track of a catalogue page, with the picture the row shows.
fn page_track(track: &Track, cover: Option<String>, album: &str) -> Option<SearchTrack> {
    let id = api::value_to_id(&track.id)?;
    let album_title = if album.is_empty() {
        track
            .albums
            .first()
            .map(|album| album.title.clone())
            .unwrap_or_default()
    } else {
        album.to_string()
    };
    let album_id = track
        .albums
        .first()
        .and_then(|album| api::value_to_id(&album.id))
        .unwrap_or_default();
    Some(SearchTrack {
        id: id.clone(),
        title: api::full_title(&track.title, track.version.as_deref()),
        artist: api::artist_line(&track.artists),
        album: album_title,
        duration_ms: track.duration_ms.unwrap_or(0),
        cover,
        link: format!("https://music.yandex.ru/album/{album_id}/track/{id}"),
    })
}

/// What the catalogue calls a release, in the words the sheet shows.
fn release_label(meta_type: &str) -> String {
    match meta_type {
        "single" => "Сингл".into(),
        "compilation" => "Сборник".into(),
        "ep" => "EP".into(),
        "podcast" => "Подкаст".into(),
        _ => "Альбом".into(),
    }
}
/// The account without the lossless probe: what the app reads on every start.
///
/// The probe asks for the likes list and for one file's info, and only the
/// settings screen shows its result — so it is a command of its own now.
#[tauri::command]
pub async fn account_info(state: State<'_, AppState>) -> Result<AccountInfo, String> {
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    api::account_status(&client)
        .await
        .map_err(|error| format!("{error:#}"))
}

/// A local copy of one catalogue track, for the preview player.
///
/// Playback goes through the asset protocol, which streams local files only, and
/// the catalogue hands out an encrypted stream besides: the file is fetched,
/// decrypted once and reused for every later preview of the same track.
#[tauri::command]
pub async fn preview_audio(state: State<'_, AppState>, id: String) -> Result<String, String> {
    // The id becomes a file name, so only digits are allowed through: anything
    // else could point the write at another folder.
    let safe: String = id.chars().filter(|symbol| symbol.is_ascii_digit()).collect();
    if safe.is_empty() {
        return Err("неверный идентификатор трека".into());
    }
    let dir = crate::config::config_dir().join("preview");
    std::fs::create_dir_all(&dir).map_err(|error| format!("не удалось создать {}: {error}", dir.display()))?;
    // Already fetched: a preview is played again far more often than it is
    // fetched, and the second play must not cost a download.
    for extension in ["mp3", "m4a"] {
        let known = dir.join(format!("{safe}.{extension}"));
        if std::fs::metadata(&known).map(|meta| meta.len() > 0).unwrap_or(false) {
            return Ok(known.display().to_string());
        }
    }
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    // `lq` is the small lossy stream: a preview is checked for "is this the
    // right track", and the catalogue has no plain `mp3` quality to ask for.
    let info = client
        .download_info(&safe, "lq")
        .await
        .map_err(|error| format!("{error:#}"))?;
    let body = client
        .audio_stream(&info.urls, |_, _| true)
        .await
        .map_err(|error| format!("{error:#}"))?;
    let bytes = match info.key.as_deref().filter(|key| !key.is_empty()) {
        Some(key) => crate::audio::decrypt(body, key).map_err(|error| format!("{error:#}"))?,
        None => body,
    };
    // The container decides the extension, and the webview decides what it can
    // play by that extension: an MP4 stream saved as `.mp3` is silence.
    let extension = if bytes.get(4..8) == Some(b"ftyp") { "m4a" } else { "mp3" };
    let path = dir.join(format!("{safe}.{extension}"));
    let temp = path.with_extension("part");
    std::fs::write(&temp, &bytes).map_err(|error| format!("не удалось записать превью: {error}"))?;
    std::fs::rename(&temp, &path).map_err(|error| format!("не удалось переименовать превью: {error}"))?;
    // ponytail: previews are kept until the folder grows; a size cap with an
    // LRU sweep is the upgrade path if a long session ever fills the disk.
    Ok(path.display().to_string())
}

/// Refreshes the list of censored and blocked tracks and returns its size.
///
/// Called on every start: the list grows every few days, and a track censored
/// since the last launch has to be covered without the user pressing anything.
#[tauri::command]
pub async fn censor_refresh(
    state: State<'_, AppState>,
    // Startup reads yesterday's list when it is still fresh; the settings button
    // passes true and pays for a download.
    force: bool,
) -> Result<usize, String> {
    let catalog = crate::censor::load(state.external(), force)
        .await
        .map_err(|error| format!("{error:#}"))?;
    let count = catalog.len();
    state.set_censor(catalog);
    Ok(count)
}

#[tauri::command]
pub async fn load_likes(state: State<'_, AppState>) -> Result<SourceInfo, String> {
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    let settings = state.settings();
    api::likes_source(&client, &settings.username, |_, _| {})
        .await
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub fn start_download(
    app: AppHandle,
    state: State<'_, AppState>,
    batches: Vec<crate::download::Batch>,
) -> Result<(), String> {
    // The queue and the current selection arrive together: the user adds
    // everything first, then presses one button.
    let batches: Vec<crate::download::Batch> = batches
        .into_iter()
        .filter(|batch| !batch.track_ids.is_empty())
        .collect();
    if batches.is_empty() {
        return Err("Ничего не выбрано.".into());
    }
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("Загрузка уже идёт.".into());
    }
    let client = match state.client() {
        Ok(client) => client,
        Err(error) => {
            state.running.store(false, Ordering::SeqCst);
            return Err(format!("{error:#}"));
        }
    };
    let control = JobControl::default();
    if let Ok(mut slot) = state.job.lock() {
        *slot = Some(control.clone());
    }
    let settings = state.settings();
    // The list the startup refresh filled. Read here, before the job moves into
    // its own task: the state is not reachable from there.
    let catalog = state.censor();
    let running = app.clone();
    tauri::async_runtime::spawn(async move {
        let job = Job::new(app.clone(), client, settings, control, batches, catalog);
        if let Err(error) = job.run().await {
            let _ = tauri::Emitter::emit(
                &app,
                crate::download::EVENT_LOG,
                crate::download::JobLog {
                    level: "error".into(),
                    message: format!("{error:#}"),
                },
            );
            let _ = tauri::Emitter::emit(
                &app,
                crate::download::EVENT_FINISHED,
                JobProgress {
                    done: 0,
                    total: 0,
                    ok: 0,
                    failed: 0,
                    skipped: 0,
                    running: false,
                    stopping: false,
                    cancelled: false,
                    error: true,
                },
            );
        }
        if let Some(state) = running.try_state::<AppState>() {
            // The slot is cleared before `running`, not after: a new start that
            // slips in between would otherwise have its fresh control wiped by
            // this finishing job, leaving stop and pause without anything to
            // talk to. In this order that start sees `running` still set and is
            // refused cleanly instead.
            if let Ok(mut slot) = state.job.lock() {
                *slot = None;
            }
            state.running.store(false, Ordering::SeqCst);
        }
    });
    Ok(())
}

#[tauri::command]
pub fn stop_download(state: State<'_, AppState>) -> bool {
    match state.job.lock() {
        Ok(slot) => match slot.as_ref() {
            Some(control) => {
                control.stop();
                true
            }
            None => false,
        },
        Err(_) => false,
    }
}


#[tauri::command]
pub fn pause_download(state: State<'_, AppState>, paused: bool) -> bool {
    match state.job.lock() {
        Ok(slot) => match slot.as_ref() {
            Some(control) => {
                if paused {
                    control.pause();
                } else {
                    control.resume();
                }
                control.is_paused()
            }
            None => false,
        },
        Err(_) => false,
    }
}

#[tauri::command]
pub async fn history(limit: Option<usize>) -> std::result::Result<Vec<crate::library::HistoryEntry>, String> {
    let limit = limit.unwrap_or(50);
    tauri::async_runtime::spawn_blocking(move || crate::library::history(limit))
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn history_summary(
) -> std::result::Result<crate::library::HistorySummary, String> {
    tauri::async_runtime::spawn_blocking(crate::library::history_summary)
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn clear_history() -> std::result::Result<(), String> {
    tauri::async_runtime::spawn_blocking(crate::library::clear_history)
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))
}

#[tauri::command]
pub async fn check_updates() -> Vec<UpdateEntry> {
    // The running version is a compile-time constant; taking it from the UI meant
    // a check could run against the placeholder "0.0.0" before the UI had loaded.
    updates::check_updates(env!("CARGO_PKG_VERSION")).await
}

#[tauri::command]
pub fn environment() -> EnvironmentInfo {
    EnvironmentInfo {
        app_version: env!("CARGO_PKG_VERSION").to_string(),
        config_path: config::config_path().display().to_string(),
        portable: config::is_portable(),
        // Where the token actually ended up, so the settings screen can warn when
        // it is a file on disk rather than a system password store.
        token_file: config::token_home() == config::TokenHome::File,
        os: format!("{} {}", std::env::consts::OS, std::env::consts::ARCH),
    }
}

/// Opens the download folder in the system file manager.
///
/// Called from Rust rather than from the frontend: a path opened through the
/// webview would need a permission scope listing every possible folder, while the
/// backend already knows the configured one.
///
/// The opener plugin's `open_path` goes through `ShellExecute`, which is what a
/// double click does. Starting `explorer.exe` by hand looked equivalent and was
/// not: on a machine where the shell is already running, the second copy fails to
/// initialise its DLLs and Windows shows a 0xc0000142 error box instead of the
/// folder.
#[tauri::command]
pub async fn open_download_dir(state: State<'_, AppState>) -> Result<(), String> {
    let dir = state.settings().target_dir();
    std::fs::create_dir_all(&dir).map_err(|error| format!("не удалось создать папку: {error}"))?;
    tauri_plugin_opener::open_path(&dir, None::<&str>)
        .map_err(|error| format!("не удалось открыть папку {}: {error}", dir.display()))
}

/// Shows a file in the file manager, and opens its folder when the desktop
/// cannot select a single file.
///
/// The opener plugin asks `org.freedesktop.FileManager1` to select the item and
/// then the OpenURI portal to open the item's URI; both need a file manager that
/// implements them. On a desktop without one the call fails, and the UI used to
/// show the plugin's English error instead of the folder the file is in, so the
/// parent folder is opened here before giving up.
#[tauri::command]
pub async fn reveal_in_folder(path: String) -> Result<(), String> {
    let path = std::path::PathBuf::from(path);
    if !path.exists() {
        return Err(format!("файла больше нет: {}", path.display()));
    }
    if tauri_plugin_opener::reveal_item_in_dir(&path).is_ok() {
        return Ok(());
    }
    // A path without a parent is a filesystem root: there is no folder to open.
    let dir = path
        .parent()
        .map(std::path::Path::to_path_buf)
        .unwrap_or(path);
    tauri_plugin_opener::open_path(&dir, None::<&str>)
        .map_err(|error| format!("не удалось открыть папку {}: {error}", dir.display()))
}

/// The bytes of one track, for the player.
///
/// The player streamed these through the asset protocol, and WebKit's own source
/// stopped asking for the rest a few seconds into the track: the sound stalled
/// and never reached the end. Handing over the file in one piece costs the memory
/// of a single track and plays straight through, with seeking that works.
#[tauri::command]
pub async fn track_audio(
    state: State<'_, AppState>,
    path: String,
) -> Result<tauri::ipc::Response, String> {
    let requested = std::path::PathBuf::from(&path);
    // The prefix check compares components without touching the disk, so a path
    // with a parent step inside the folder still lands outside it: refused here.
    if requested
        .components()
        .any(|part| matches!(part, std::path::Component::ParentDir))
    {
        return Err(format!("недопустимый путь: {path}"));
    }
    let file = tokio::fs::canonicalize(&requested)
        .await
        .map_err(|error| format!("не удалось открыть {}: {error}", requested.display()))?;
    // Only the two folders the player ever reads from: a library track lives in
    // the download folder, a catalogue preview in the app own one.
    let downloads = state.settings().target_dir();
    let downloads = tokio::fs::canonicalize(&downloads).await.unwrap_or(downloads);
    let previews = crate::config::config_dir().join("preview");
    let previews = tokio::fs::canonicalize(&previews).await.unwrap_or(previews);
    if !file.starts_with(&downloads) && !file.starts_with(&previews) {
        return Err(format!("файл вне папки загрузок: {}", file.display()));
    }
    // A lossless track is tens of megabytes, and this read must not sit on the
    // async runtime every other command answers on.
    let bytes = tokio::fs::read(&file)
        .await
        .map_err(|error| format!("не удалось прочитать {}: {error}", file.display()))?;
    Ok(tauri::ipc::Response::new(bytes))
}

#[tauri::command]
pub async fn probe_lossless(state: State<'_, AppState>) -> Result<AccountInfo, String> {
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    let info = api::check_token(&client)
        .await
        .map_err(|error| format!("{error:#}"))?;
    // Startup runs this, so the username is filled even for an existing install.
    remember_username(&state, &info);
    Ok(info)
}

#[cfg(test)]
mod cache_tests {
    use super::*;

    /// The cache decides whether a measurement is reused, and a wrong answer here
    /// shows a stale verdict on a file that was rewritten. Five cases, one test:
    /// they are the same decision seen from five sides.
    #[test]
    fn a_cached_measurement_is_reused_only_for_the_same_file() {
        let report = crate::quality::QualityReport {
            verdict: "ok".into(),
            ..Default::default()
        };
        let json = serde_json::to_string(&report).unwrap();
        let stored = || Some((json.clone(), 100u64, 7i64));
        assert!(cached_report(stored(), 100, 7, false).is_some(), "same file");
        assert!(cached_report(stored(), 101, 7, false).is_none(), "size changed");
        assert!(cached_report(stored(), 100, 8, false).is_none(), "mtime changed");
        assert!(cached_report(stored(), 100, 7, true).is_none(), "refresh");
        assert!(cached_report(None, 100, 7, false).is_none(), "nothing stored");
        // A value written by an older build may not parse: that is a cache miss,
        // not an error the user should see.
        assert!(cached_report(Some(("not json".into(), 100, 7)), 100, 7, false).is_none());
    }
}

#[cfg(test)]
mod login_tests {
    use super::*;

    /// The token arrives in the fragment, which is why the address is parsed
    /// instead of a redirect callback being registered.
    #[test]
    fn reads_a_token_from_the_redirect_address() {
        let url = "https://music.yandex.ru/#access_token=AQAAAAYc1234567890abcdefghijklmnop&token_type=bearer&expires_in=31535645";
        assert_eq!(
            token_from_url(url).as_deref(),
            Some("AQAAAAYc1234567890abcdefghijklmnop")
        );
    }

    #[test]
    fn ignores_pages_that_are_not_the_redirect() {
        assert!(token_from_url("https://oauth.yandex.ru/authorize?response_type=token").is_none());
        assert!(token_from_url("https://music.yandex.ru/").is_none());
        // A truncated or placeholder value must not be treated as a token.
        assert!(token_from_url("https://x/#access_token=short").is_none());
        assert!(token_from_url("https://x/#access_token=/bad/path/aaaaaaaaaaaaaaaaaaaaaaaaaaaa").is_none());
    }
}

// --- library --------------------------------------------------------------

/// Everything already downloaded, ordered and optionally filtered.
#[tauri::command]
pub async fn library_list(
    state: State<'_, AppState>,
    sort: String,
    descending: bool,
    filter: String,
) -> Result<Vec<crate::library::LibraryTrack>, String> {
    // Async so the work leaves the window thread: a synchronous command runs
    // inside the IPC handler, and opening SQLite there stalls the interface.
    let root = state.settings().target_dir();
    tauri::async_runtime::spawn_blocking(move || {
        crate::library::list(&root, &sort, descending, &filter)
            .map_err(|error| format!("{error:#}"))
    })
    .await
    .map_err(|error| format!("{error}"))?
}

/// Applies edited tags to the file first and to the registry second.
///
/// The file is the source of truth: if writing it fails the row must not claim a
/// change that never reached disk.
#[tauri::command]
pub async fn library_update(
    state: State<'_, AppState>,
    id: i64,
    patch: crate::library::TagPatch,
) -> Result<crate::library::LibraryTrack, String> {
    let level = state.settings().compatibility_level;
    // Rewriting a tag copies the whole file and rewrites its container.
    tauri::async_runtime::spawn_blocking(move || update_tags_of(id, &patch, level))
        .await
        .map_err(|error| format!("{error}"))?
}

fn update_tags_of(
    id: i64,
    patch: &crate::library::TagPatch,
    compatibility_level: u8,
) -> Result<crate::library::LibraryTrack, String> {
    let entry = crate::library::get(id)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let path = std::path::PathBuf::from(&entry.path);
    if !path.is_file() {
        return Err(format!("файл не найден: {}", path.display()));
    }

    let current = crate::audio::read_file_metadata(&path).map_err(|error| format!("{error:#}"))?;
    let pick = |next: &Option<String>, previous: &str| {
        next.clone().unwrap_or_else(|| previous.to_string())
    };
    let patch = patch.clone();
    let payload = crate::audio::TagPayload {
        title: pick(&patch.title, &current.title),
        artist: vec![pick(&patch.artist, &current.artist)],
        album_artist: vec![pick(&patch.album_artist, &current.album_artist)],
        album: pick(&patch.album, &current.album),
        // `Some` is what the editor sent, including `Some(None)` for a cleared
        // field; `None` means the key was absent and the file's value stays.
        year: patch.year.clone().unwrap_or(current.year),
        track_number: patch.track_number.unwrap_or(current.track_number),
        disc_number: patch.disc_number.unwrap_or(current.disc_number),
        genre: Some(pick(&patch.genre, &current.genre)),
        // An empty string is what the editor sends for a cleared field, and it has
        // to reach the file: filtering it out here kept the old value in place.
        isrc: Some(pick(&patch.isrc, &current.isrc)),
        label: Some(pick(&patch.label, &current.label)),
        // `None` keeps what the file has, `Some` is what the editor sent.
        explicit: patch.explicit.or(current.explicit),
        composer: Some(pick(&patch.composer, &current.composer)),
        // Carried over from the file: a tag rewrite must not drop them.
        cover: crate::audio::read_cover(&path),
        lyrics: Some(pick(&patch.lyrics, &current.lyrics)),
        url: pick(&patch.comment, &current.comment),
        compatibility_level,
        _marker: std::marker::PhantomData,
    };
    crate::audio::write_tags(&path, &payload).map_err(|error| format!("{error:#}"))?;

    let updated = crate::library::update_metadata(id, &patch)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    Ok(updated)
}

/// Deletes the audio file, its `.lrc` sidecar and the registry row.
///
/// The file goes first: dropping the row before the file is gone leaves an
/// orphan the user cannot remove again, because the interface only knows rows.
#[tauri::command]
pub async fn library_delete(id: i64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || delete_file_of(id))
        .await
        .map_err(|error| format!("{error}"))?
}

fn delete_file_of(id: i64) -> Result<String, String> {
    let entry = crate::library::get(id)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let path = std::path::PathBuf::from(&entry.path);
    match std::fs::remove_file(&path) {
        Ok(()) => {}
        // Already gone: the row is stale, which is exactly what we want to clear.
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
        Err(error) => return Err(format!("не удалось удалить файл: {error}")),
    }
    let _ = std::fs::remove_file(path.with_extension("lrc"));
    crate::library::forget(id).map_err(|error| format!("{error:#}"))?;
    Ok(entry.path)
}

/// Rebuilds the index from the download folder.
#[tauri::command]
pub async fn library_scan(state: State<'_, AppState>) -> Result<crate::library::ScanReport, String> {
    // Walking the folder reads every file's tags; on the window thread that is a
    // visible freeze.
    let root = state.settings().target_dir();
    tauri::async_runtime::spawn_blocking(move || {
        crate::library::scan(&root).map_err(|error| format!("{error:#}"))
    })
    .await
    .map_err(|error| format!("{error}"))?
}

/// Suggested tags for a file, gathered from free catalogues.
///
/// The editor sends what it shows, not what is on disk: the user may have
/// corrected the title a second ago, and the search has to follow that.
/// Lyrics from lrclib for the tags currently in the editor.
///
/// The editor holds the text the user is about to save, which may already differ
/// from the file, so the search runs on the passed values rather than on disk.
#[tauri::command]
pub async fn lookup_lyrics(
    state: State<'_, AppState>,
    artist: String,
    title: String,
    album: String,
    duration_ms: u64,
) -> Result<Option<String>, String> {
    // One round, not two. Asking for the timed text and then again for the plain
    // one doubled the wait on a miss, and the fallback inside already answers
    // with a plain text when no timed one exists.
    let found = crate::lyrics::from_metadata(
        state.external(),
        &artist,
        &title,
        &album,
        duration_ms,
        true,
    )
    .await;
    Ok(found.map(|lyrics| lyrics.text))
}

/// Every lyrics text on offer for one library file.
///
/// The picker lists them with their source and a preview, so the user chooses
/// instead of accepting whatever the first lookup returned.
#[tauri::command]
pub async fn lyrics_candidates(
    state: State<'_, AppState>,
    id: i64,
) -> Result<Vec<crate::lyrics::LyricsCandidate>, String> {
    let entry = tauri::async_runtime::spawn_blocking(move || crate::library::get(id))
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let track = Track {
        title: entry.title.clone(),
        artists: entry
            .artist
            .split([',', ';'])
            .map(str::trim)
            .filter(|name| !name.is_empty())
            .map(|name| Artist {
                name: name.to_string(),
                ..Default::default()
            })
            .collect(),
        albums: if entry.album.trim().is_empty() {
            Vec::new()
        } else {
            vec![AlbumRef {
                title: entry.album.clone(),
                ..Default::default()
            }]
        },
        duration_ms: (entry.duration_ms > 0).then_some(entry.duration_ms),
        ..Default::default()
    };
    // The catalogue answers only when a token is there: without one the free
    // databases still fill the list.
    let client = state.client().ok();
    Ok(crate::lyrics::candidates(
        state.external(),
        client.as_ref(),
        &entry.track_id,
        &track,
    )
    .await)
}

/// Reads a `.lrc` file chosen by the user and hands back its text.
#[tauri::command]
pub async fn read_lrc_file(path: String) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || read_lrc(&path))
        .await
        .map_err(|error| format!("{error}"))?
}

fn read_lrc(path: &str) -> Result<String, String> {
    let meta = std::fs::metadata(path).map_err(|error| format!("не удалось открыть файл: {error}"))?;
    if !meta.is_file() {
        return Err("это не файл".into());
    }
    // A lyrics file is kilobytes; anything huge is a wrong pick, and reading it
    // into memory first would be the mistake.
    if meta.len() > 2 * 1024 * 1024 {
        return Err("файл больше 2 МБ — это не текст песни".into());
    }
    let bytes = std::fs::read(path).map_err(|error| format!("не удалось прочитать файл: {error}"))?;
    // `.lrc` in the wild is often Windows-1251 or UTF-16, not UTF-8. Losing a
    // character is better than refusing a file the user can read in Notepad.
    let text = String::from_utf8_lossy(&bytes);
    Ok(text.trim_start_matches('\u{feff}').to_string())
}

/// Closest catalogue matches for a file that has no track id.
///
/// The query is built from the tags the file already carries: for a file added
/// by hand that is the only thing to go on, and it is what the user would type.
#[tauri::command]
pub async fn library_candidates(
    state: State<'_, AppState>,
    id: i64,
) -> Result<Vec<crate::model::SearchTrack>, String> {
    let entry = crate::library::get(id)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let query = format!("{} {}", entry.artist.trim(), entry.title.trim());
    let query = query.trim().to_string();
    if query.is_empty() {
        return Err("у файла нет ни исполнителя, ни названия — искать нечего".into());
    }
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    let results = client
        .search(&query, 8, 8)
        .await
        .map_err(|error| format!("{error:#}"))?;
    Ok(results.tracks)
}

/// Links a library file to a catalogue track, so the quality pass can use it.
#[tauri::command]
pub async fn library_link(id: i64, track_id: String) -> Result<(), String> {
    let track_id = track_id.trim().to_string();
    if track_id.is_empty() {
        return Err("пустой идентификатор трека".into());
    }
    crate::library::set_track_id(id, &track_id).map_err(|error| format!("{error:#}"))
}

/// Records that the catalogue has nothing for this file; it is skipped from now on.
#[tauri::command]
pub async fn library_mark_missing(id: i64) -> Result<(), String> {
    crate::library::mark_missing(id).map_err(|error| format!("{error:#}"))
}

/// Re-downloads one track at the best quality the account is offered.
#[tauri::command]
pub async fn library_upgrade(
    state: State<'_, AppState>,
    id: i64,
) -> Result<crate::download::UpgradeOutcome, String> {
    let entry = crate::library::get(id)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    let settings = state.settings();
    // One writer at a time, like the download job and the whole-library pass: two
    // upgrades running together would rewrite and then delete each other's file.
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("Загрузка уже идёт.".into());
    }
    // The stop button reads this slot. Without it a single upgrade was the one
    // long operation the interface could not cancel.
    let control = JobControl::default();
    if let Ok(mut slot) = state.job.lock() {
        *slot = Some(control.clone());
    }
    // The community copy, when the switch is on and the list has this track:
    // a censored FLAC is worth less than an uncensored MP3.
    let mirror = state
        .censor()
        .filter(|_| settings.bypass_censorship)
        .and_then(|catalog| catalog.lookup(&entry.track_id).map(str::to_string));
    let outcome = crate::download::upgrade_track(
        &client,
        &settings,
        &entry,
        &control,
        mirror.as_deref(),
    )
    .await
    .map_err(|error| format!("{error:#}"));
    if let Ok(mut slot) = state.job.lock() {
        *slot = None;
    }
    state.running.store(false, Ordering::SeqCst);
    outcome
}

/// Measures one file and caches the answer in its row.
///
/// The measurement decodes the whole file, so it runs off the window thread and
/// only when asked: a library of a thousand tracks must not spend a minute
/// decoding itself at startup. A cached answer is reused until the file changes
/// size, which is what a re-download or a tag rewrite does.
#[tauri::command]
pub async fn library_quality(
    id: i64,
    refresh: bool,
) -> Result<crate::quality::QualityReport, String> {
    // One blocking closure for the whole read side: the row, the stat and the
    // stored answer share a connection, and none of it belongs on the async
    // pool, where a stalled network share would hold up other commands.
    let (target, size, mtime, cached) = tauri::async_runtime::spawn_blocking(move || {
        let entry = crate::library::get(id)?;
        let path = entry.as_ref().map(|entry| std::path::PathBuf::from(&entry.path));
        let meta = path.as_ref().and_then(|path| std::fs::metadata(path).ok());
        let size = meta.as_ref().map(|meta| meta.len()).unwrap_or(0);
        let mtime = meta
            .as_ref()
            .and_then(|meta| meta.modified().ok())
            .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
            .map(|span| span.as_secs() as i64)
            .unwrap_or(0);
        let cached = crate::library::quality_of(id)?;
        anyhow::Ok((path, size, mtime, cached))
    })
    .await
    .map_err(|error| format!("{error}"))?
    .map_err(|error| format!("{error:#}"))?;
    let target = target.ok_or_else(|| "запись не найдена".to_string())?;
    if let Some(report) = cached_report(cached, size, mtime, refresh) {
        return Ok(report);
    }
    let report = tauri::async_runtime::spawn_blocking(move || crate::quality::analyze(&target))
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))?;
    let json = serde_json::to_string(&report).map_err(|error| format!("{error}"))?;
    tauri::async_runtime::spawn_blocking(move || crate::library::set_quality(id, &json, size, mtime))
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))?;
    Ok(report)
}

/// The lyrics of one file, fetched when the player opens it.
#[tauri::command]
pub async fn library_lyrics(id: i64) -> Result<String, String> {
    tauri::async_runtime::spawn_blocking(move || crate::library::lyrics_of(id))
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))
        .map(|value| value.unwrap_or_default())
}
/// The cached report, if it still describes this file.
///
/// A measurement is reused only while the file it described is the same file:
/// a changed size or a changed modification time means the tags or the audio
/// were rewritten and the old verdict no longer applies. `refresh` skips the
/// cache outright, and an unreadable stored value counts as no cache at all.
fn cached_report(
    stored: Option<(String, u64, i64)>,
    size: u64,
    mtime: i64,
    refresh: bool,
) -> Option<crate::quality::QualityReport> {
    if refresh {
        return None;
    }
    let (json, cached_size, cached_mtime) = stored?;
    if json.is_empty() || cached_size != size || cached_mtime != mtime {
        return None;
    }
    serde_json::from_str(&json).ok()
}
/// What the catalogues would change about a file, without touching it.
///
/// The catalogue answers the three names a listener reads and the free
/// catalogues fill in the credits; the result is a list of differences the user
/// confirms before anything is written. Nothing here writes a tag: the sheet
/// hands the confirmed patch back to the same command the tag editor uses.
#[tauri::command]
pub async fn track_metadata_preview(
    state: State<'_, AppState>,
    id: i64,
    // Which catalogue to ask: "" for all of them, otherwise the id the sheet's
    // dropdown names.
    source: String,
    // Set by a pass over many files: MusicBrainz is skipped when its rate-limit
    // slot is busy, so a batch never queues a second per track on the gate.
    quick: bool,
) -> Result<crate::metadata::MetadataProposal, String> {
    let entry = tauri::async_runtime::spawn_blocking(move || crate::library::get(id))
        .await
        .map_err(|error| format!("{error}"))?
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    // The catalogue is not asked at all. A file in this library was downloaded
    // from it, so its title and artist are the ones the service gave: searching
    // there answers with the very values the file already carries, and the round
    // trip was half the wait. Free catalogues are the only source here.
    let external =
        crate::metadata::suggest(state.external(), &entry.artist, &entry.title, &source, quick)
        .await;
    let mut proposal = crate::metadata::propose(&entry, &external);
    if proposal.diffs.is_empty() {
        proposal.note = if external.filled() == 0 {
            "внешние каталоги ничего не нашли".into()
        } else {
            "теги уже совпадают с найденным".into()
        };
    }
    Ok(proposal)
}
/// Re-downloads every library track at the best quality the account is offered.
///
/// Runs as a job: it takes the same `running` flag and control slot a download
/// uses, so the two never rewrite files at the same time and the existing stop
/// command ends either one. Progress is pushed as `library://upgrade` events.
#[tauri::command]
pub async fn library_upgrade_all(
    app: AppHandle,
    state: State<'_, AppState>,
) -> Result<(), String> {
    let client = state.client().map_err(|error| format!("{error:#}"))?;
    let root = state.settings().target_dir();
    let entries = tauri::async_runtime::spawn_blocking(move || {
        crate::library::list(&root, "added", false, "")
    })
    .await
    .map_err(|error| format!("{error}"))?
    .map_err(|error| format!("{error:#}"))?;
    if entries.is_empty() {
        return Err("Библиотека пуста.".into());
    }
    if state.running.swap(true, Ordering::SeqCst) {
        return Err("Загрузка уже идёт.".into());
    }
    let control = JobControl::default();
    if let Ok(mut slot) = state.job.lock() {
        *slot = Some(control.clone());
    }
    let settings = state.settings();
    // Read before the job moves into its own task: the state is not reachable
    // from there.
    let catalog = state.censor();
    let handle = app.clone();
    tauri::async_runtime::spawn(async move {
        crate::download::upgrade_library(handle.clone(), client, settings, control, entries, catalog)
            .await;
        if let Some(state) = handle.try_state::<AppState>() {
            // Slot before flag, same as the download job: a start that slips in
            // between must see `running` still set and be refused cleanly.
            if let Ok(mut slot) = state.job.lock() {
                *slot = None;
            }
            state.running.store(false, Ordering::SeqCst);
        }
    });
    Ok(())
}

/// The embedded cover of one library file, as a data URL.
///
/// Read lazily per row instead of shipping 50 images with the list: only the
/// visible rows ask, and the frontend keeps the answer for the session.
#[tauri::command]
pub async fn library_cover(id: i64) -> Result<Option<String>, String> {
    // Called once per visible row, and each call parses a whole tag block: the
    // one command that must never run on the window thread.
    tauri::async_runtime::spawn_blocking(move || cover_of(id))
        .await
        .map_err(|error| format!("{error}"))?
}

/// Covers for many rows at once.
///
/// One IPC call for the whole batch: the per-row design sent one request per
/// visible track, and a slow answer left the row on a placeholder. The database
/// is still opened per row inside `cover_of`, which is why this runs on the
/// blocking pool.
#[tauri::command]
pub async fn library_covers(
    ids: Vec<i64>,
) -> Result<std::collections::HashMap<i64, String>, String> {
    tauri::async_runtime::spawn_blocking(move || {
        let mut found = std::collections::HashMap::new();
        for id in ids {
            match cover_of(id) {
                Ok(Some(cover)) => {
                    found.insert(id, cover);
                }
                // A file without a picture, or one that vanished between the
                // list and this call: the row shows its placeholder.
                _ => continue,
            }
        }
        found
    })
    .await
    .map_err(|error| format!("{error}"))
}
/// Covers already read in this run, keyed by path with the file's size and
/// modification time.
///
/// Every library row asks for its cover, and each miss parses a whole tag block
/// and base64-encodes the picture. Without this, scrolling the same list twice
/// pays for the same files twice; the timestamp makes a replaced cover visible.
static COVER_CACHE: std::sync::Mutex<Option<std::collections::HashMap<String, Option<String>>>> =
    std::sync::Mutex::new(None);

/// The cache key: a different file or a rewritten one gets a different key.
fn cover_key(path: &std::path::Path) -> Option<String> {
    let meta = std::fs::metadata(path).ok()?;
    let modified = meta
        .modified()
        .ok()
        .and_then(|time| time.duration_since(std::time::UNIX_EPOCH).ok())
        // Nanoseconds, not seconds: a file rewritten inside the same second with
        // the same size would otherwise be measured as the old one.
        .map(|span| span.as_nanos() as i64)
        .unwrap_or(0);
    Some(format!("{}|{}|{modified}", path.display(), meta.len()))
}

fn cover_of(id: i64) -> Result<Option<String>, String> {
    let entry = crate::library::get(id)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let path = std::path::PathBuf::from(&entry.path);
    if !path.is_file() {
        return Ok(None);
    }
    let key = cover_key(&path);
    if let Some(key) = &key {
        if let Ok(slot) = COVER_CACHE.lock() {
            if let Some(cached) = slot.as_ref().and_then(|cache| cache.get(key)) {
                return Ok(cached.clone());
            }
        }
    }
    let found = read_cover_file(&path);
    if let Some(key) = key {
        if let Ok(mut slot) = COVER_CACHE.lock() {
            // Bounded: a huge library must not turn into an unbounded picture
            // store. Clearing wholesale is fine, the next pass refills it.
            let cache = slot.get_or_insert_with(std::collections::HashMap::new);
            if cache.len() > 4000 {
                cache.clear();
            }
            cache.insert(key, found.clone());
        }
    }
    Ok(found)
}

/// Reads the cover from the tag block, then from a picture beside the file.
fn read_cover_file(path: &std::path::Path) -> Option<String> {
    if let Some(bytes) = crate::audio::read_cover(path) {
        return Some(crate::image::data_url(&bytes));
    }
    // No picture in the tag block: a `cover.jpg` beside the file is what many
    // downloads leave, and it is the same picture the players use.
    // Bounded like a user-picked cover: the row asks for this on every scroll,
    // and a 40 MB file named cover.jpg would become a 55 MB data URL.
    for name in [crate::sidecar::COVER_NAME, "folder.jpg", "Folder.jpg"] {
        let sidecar = path.with_file_name(name);
        let Ok(meta) = std::fs::metadata(&sidecar) else {
            continue;
        };
        if !meta.is_file() || meta.len() > 12 * 1024 * 1024 {
            continue;
        }
        let Ok(bytes) = std::fs::read(&sidecar) else {
            continue;
        };
        let is_picture = bytes.starts_with(&[0x89, b'P', b'N', b'G'])
            || bytes.starts_with(&[0xFF, 0xD8])
            || bytes.starts_with(b"GIF8")
            || (bytes.starts_with(b"RIFF") && bytes.get(8..12) == Some(b"WEBP"));
        if is_picture && !bytes.is_empty() {
            return Some(crate::image::data_url(&bytes));
        }
    }
    None
}

/// Replaces the embedded cover with the image at `path`.
#[tauri::command]
pub async fn library_set_cover(
    state: State<'_, AppState>,
    id: i64,
    path: String,
) -> Result<(), String> {
    let level = state.settings().compatibility_level;
    // Copying the file and rewriting its tag block is not work for the window thread.
    tauri::async_runtime::spawn_blocking(move || set_cover_of(id, &path, level))
        .await
        .map_err(|error| format!("{error}"))?
}

fn set_cover_of(id: i64, path: &str, compatibility_level: u8) -> Result<(), String> {
    let entry = crate::library::get(id)
        .map_err(|error| format!("{error:#}"))?
        .ok_or_else(|| "запись не найдена".to_string())?;
    let file = std::path::PathBuf::from(&entry.path);
    if !file.is_file() {
        return Err(format!("файл не найден: {}", file.display()));
    }
    // The size is checked before reading: a path chosen by mistake (an ISO, a
    // video) must not be loaded into memory first and rejected afterwards.
    let size = std::fs::metadata(path)
        .map_err(|error| format!("не удалось прочитать картинку: {error}"))?
        .len();
    if size > 12 * 1024 * 1024 {
        return Err("картинка больше 12 МБ".to_string());
    }
    let image = std::fs::read(path)
        .map_err(|error| format!("не удалось прочитать картинку: {error}"))?;
    // Anything that is not a picture would be stored as a broken cover and shown
    // back through `library_cover`, so the format is checked by its magic bytes.
    let is_picture = image.starts_with(&[0x89, b'P', b'N', b'G'])
        || image.starts_with(&[0xFF, 0xD8])
        || image.starts_with(b"GIF8")
        || (image.starts_with(b"RIFF") && image.get(8..12) == Some(b"WEBP"));
    if !is_picture {
        return Err("это не картинка: нужен PNG, JPEG, GIF или WebP".to_string());
    }

    // Everything else in the tag is read back from the file and written again:
    // the tag block is replaced as a whole, so an unread field would be lost.
    let current = crate::audio::read_file_metadata(&file).map_err(|error| format!("{error:#}"))?;
    let payload = crate::audio::TagPayload {
        title: current.title,
        artist: vec![current.artist],
        album_artist: vec![current.album_artist],
        album: current.album,
        year: current.year,
        track_number: current.track_number,
        disc_number: current.disc_number,
        genre: Some(current.genre),
        isrc: Some(current.isrc).filter(|code| !code.is_empty()),
        label: Some(current.label).filter(|text| !text.is_empty()),
        explicit: current.explicit,
        composer: Some(current.composer).filter(|text| !text.is_empty()),
        cover: Some(image),
        lyrics: Some(current.lyrics).filter(|text| !text.is_empty()),
        url: current.comment,
        compatibility_level,
        _marker: std::marker::PhantomData,
    };
    crate::audio::write_tags(&file, &payload).map_err(|error| format!("{error:#}"))
}

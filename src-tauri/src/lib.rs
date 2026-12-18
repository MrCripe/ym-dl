mod api;
mod audio;
mod censor;
mod commands;
mod config;
mod download;
mod mp4;
mod sidecar;
mod transcode;
mod image;
mod library;
pub mod live;
mod lyrics;
mod metadata;
mod model;
mod quality;
mod sign;
mod startup_log;
mod updates;

use commands::AppState;
use std::path::PathBuf;
use tauri::{Manager, WebviewUrl, WebviewWindowBuilder};
use tauri_plugin_dialog::{DialogExt, MessageDialogKind};

/// Allows the webview to stream audio out of the download folder.
///
/// Called at startup and again after the folder setting changes: the scope is a
/// runtime allow-list, not a config glob, precisely so it can follow the user's
/// choice without opening the whole filesystem.
pub fn grant_audio_scope(app: &tauri::AppHandle) {
    use tauri::Manager;
    if let Some(state) = app.try_state::<AppState>() {
        let dir = state.settings().target_dir();
        let scope = app.asset_protocol_scope();
        // The preview player reads short copies of catalogue tracks from the
        // app's own folder, so that one is opened too — and only that one.
        let preview = crate::config::config_dir().join("preview");
        let _ = std::fs::create_dir_all(&preview);
        let _ = scope.allow_directory(&preview, true);
        if let Err(error) = scope.allow_directory(&dir, true) {
            startup_log::write(&format!(
                "не удалось открыть доступ к {} для прослушивания: {error}",
                dir.display()
            ));
        }
    }
}

/// Every folder worth trying as the WebView2 profile, in portable-first order:
/// next to the exe so the whole app travels as one folder, then the profile, then
/// temp. The first one that both accepts a probe write and yields a window wins.
fn data_dirs(app: &tauri::App) -> Vec<PathBuf> {
    let mut dirs = Vec::new();
    if let Some(dir) = config::exe_dir() {
        dirs.push(dir.join("ym-dl-data").join("webview"));
    }
    if let Ok(dir) = app.path().app_local_data_dir() {
        dirs.push(dir.join("webview"));
    }
    dirs.push(std::env::temp_dir().join("ym-dl-webview"));
    dirs
}

/// Surface colour of the window before the UI paints. Matches `--surface` in the
/// stylesheet, so the frame between window creation and the first paint is the
/// app colour instead of the default white.
fn surface_color(dark: bool) -> tauri::window::Color {
    if dark {
        tauri::window::Color(0x14, 0x12, 0x18, 0xff)
    } else {
        tauri::window::Color(0xfe, 0xf7, 0xff, 0xff)
    }
}

/// The profile folder the main window ended up using. Every later window has to
/// reuse it: a window created without one falls back to `%LOCALAPPDATA%`, which is
/// exactly the folder that is refused on this kind of machine.
static PROFILE_DIR: std::sync::OnceLock<PathBuf> = std::sync::OnceLock::new();

/// Folder for the Yandex sign-in window, or `None` when the app has not resolved
/// one yet.
pub fn profile_dir() -> Option<PathBuf> {
    PROFILE_DIR.get().cloned()
}

/// WebKitGTK keeps a page's updates near 60 FPS unless its own feature flag is
/// cleared, which on a 120 Hz display reads as a steady stutter. The flag is not
/// part of the typed settings binding, so it is looked up in the raw list and
/// switched off there. An older WebKit without the flag keeps its default.
#[cfg(target_os = "linux")]
fn lift_60fps_cap(window: &tauri::WebviewWindow) {
    use webkit2gtk::glib::translate::ToGlibPtr;
    use webkit2gtk::WebViewExt;

    const FEATURE: &[u8] = b"PreferPageRenderingUpdatesNear60FPS";

    let applied = window.with_webview(|platform| {
        let Some(settings) = platform.inner().settings() else {
            startup_log::write("кадры: у окна нет настроек WebKit");
            return;
        };
        // SAFETY: every pointer comes from WebKit; the list is released once and
        // the settings object is borrowed from the live web view.
        unsafe {
            let list = webkit2gtk::ffi::webkit_settings_get_all_features();
            if list.is_null() {
                startup_log::write("кадры: WebKit не вернул список возможностей");
                return;
            }
            let mut cleared = false;
            for index in 0..webkit2gtk::ffi::webkit_feature_list_get_length(list) {
                let feature = webkit2gtk::ffi::webkit_feature_list_get(list, index);
                if feature.is_null() {
                    continue;
                }
                let identifier = webkit2gtk::ffi::webkit_feature_get_identifier(feature);
                if identifier.is_null() || std::ffi::CStr::from_ptr(identifier).to_bytes() != FEATURE {
                    continue;
                }
                let raw: *mut webkit2gtk::ffi::WebKitSettings = settings.to_glib_none().0;
                webkit2gtk::ffi::webkit_settings_set_feature_enabled(raw, feature, 0);
                cleared = true;
            }
            webkit2gtk::ffi::webkit_feature_list_unref(list);
            startup_log::write(if cleared {
                "кадры: ограничение 60 FPS в WebKit снято"
            } else {
                "кадры: WebKit не знает PreferPageRenderingUpdatesNear60FPS"
            });
        }
    });
    if let Err(error) = applied {
        startup_log::write(&format!("кадры: до окна не добраться: {error}"));
    }
}

/// Builds the single app window.
///
/// WebView2 keeps its profile in a user-data folder and refuses to start when
/// that folder cannot be written — which happens on machines with a redirected
/// or permission-damaged `%LOCALAPPDATA%`. Each candidate is probed first, so a
/// refused folder is skipped instead of aborting the launch.
///
/// The window stays hidden until the page has painted its boot screen: showing it
/// earlier is what produced the white flash before the dark UI appeared.
fn create_window(app: &tauri::App, theme: &str) -> Result<(), String> {
    let mut failures = Vec::new();
    // Only an explicit choice is pushed into the page: `system` must stay
    // undecided so the boot screen follows the OS, not a guess made here.
    let script = match theme {
        "dark" | "light" => format!("window.__YMDL_THEME = \"{theme}\";"),
        _ => "window.__YMDL_THEME = null;".to_string(),
    };
    for data_dir in data_dirs(app) {
        if !config::dir_writable(&data_dir) {
            startup_log::report_dir("profile (not writable)", &data_dir);
            failures.push(format!("{} — нет прав на запись", data_dir.display()));
            continue;
        }
        startup_log::report_dir("profile", &data_dir);
        match WebviewWindowBuilder::new(app, "main", WebviewUrl::default())
            // Shown in the taskbar and the window switcher, where a bare "ym-dl"
            // tells the user nothing about what the window is.
            .title("ym-dl — Яндекс.Музыка")
            .inner_size(1180.0, 780.0)
            .min_inner_size(960.0, 640.0)
            .center()
            .decorations(false)
            .visible(false)
            .background_color(surface_color(theme == "dark"))
            .initialization_script(&script)
            .data_directory(data_dir.clone())
            .on_page_load(|window, payload| {
                if payload.event() == tauri::webview::PageLoadEvent::Finished {
                    let _ = window.show();
                }
            })
            .build()
        {
            Ok(window) => {
                startup_log::write("window created");
                #[cfg(target_os = "linux")]
                lift_60fps_cap(&window);
                let _ = PROFILE_DIR.set(data_dir.clone());
                // The OS preference is only readable once the window exists. Doing
                // it here, before the first show, keeps a dark desktop from getting
                // a light frame at startup.
                if theme == "system" {
                    if let Ok(tauri::Theme::Dark) = window.theme() {
                        let _ = window.set_background_color(Some(surface_color(true)));
                    }
                }
                // A page that never finishes loading must not leave an invisible
                // window behind: show it anyway after a short grace period.
                let fallback = window.clone();
                std::thread::spawn(move || {
                    std::thread::sleep(std::time::Duration::from_secs(3));
                    let _ = fallback.show();
                });
                return Ok(());
            }
            Err(error) => {
                startup_log::write(&format!("window failed at {}: {error}", data_dir.display()));
                failures.push(format!("{} — {error}", data_dir.display()));
            }
        }
    }
    Err(failures.join("\n"))
}

pub fn run() {
    startup_log::write("--- start ---");
    // The GDK GL renderer holds the GTK3 surface at 60 fps on this stack
    // even when WebKit may go above it; with GL off the window follows the
    // display, and a 120 Hz screen really gets 120 frames. The toolkit reads
    // this before it starts, so it has to be set here, at the top of the
    // process. An explicit value from the outside wins.
    #[cfg(target_os = "linux")]
    if std::env::var_os("GDK_GL").is_none() {
        std::env::set_var("GDK_GL", "disable");
    }
    // Before anything is read: after an in-app update the binary lives in a new
    // folder, and this is what brings the old settings and token across.
    config::adopt_previous_data_dir();
    config::remember_data_dir();
    let settings = config::load_settings();
    let theme = settings.theme.clone();
    startup_log::write(&format!("config: {}", config::config_path().display()));
    // The closure has to own its copy: the builder keeps it for the app lifetime.
    let setup_theme = theme.clone();
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_updater::Builder::new().build())
        .plugin(tauri_plugin_process::init())
        // Reading the clipboard through the webview makes WebView2 show a
        // permission bubble ("Сайт http://tauri.localhost хочет…"), which looks
        // alarming in a desktop app. The native plugin reads it silently.
        .plugin(tauri_plugin_clipboard_manager::init())
        .manage(AppState::new(settings))
        .setup(move |app| {
            // Playback reads the audio file through the asset protocol, which
            // refuses every path outside its scope. The scope is granted here for
            // the download folder only, and widened whenever the folder changes,
            // so a compromised page cannot read the rest of the disk.
            grant_audio_scope(app.handle());
            // A window that never opens must not look like a silent crash: the
            // user gets the real reasons and the path of the log file.
            if let Err(error) = create_window(app, &setup_theme) {
                let log = startup_log::path()
                    .map(|path| path.display().to_string())
                    .unwrap_or_else(|| "ym-dl.log".into());
                app.dialog()
                    .message(format!(
                        "Не удалось открыть окно.\n\n{error}\n\nПодробности в файле:\n{log}"
                    ))
                    .kind(MessageDialogKind::Error)
                    .title("ym-dl не запустился")
                    .blocking_show();
                std::process::exit(1);
            }
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            commands::get_settings,
            commands::save_settings,
            commands::has_token,
            commands::clear_token,
            commands::check_token,
            commands::login_yandex,
            commands::resolve_source,
            commands::search_music,
            commands::load_likes,
            commands::censor_refresh,
            commands::preview_audio,
            commands::account_info,
            commands::catalog_page,
            commands::start_download,
            commands::stop_download,            commands::pause_download,
            commands::history,
            commands::history_summary,
            commands::clear_history,
            commands::check_updates,
            commands::environment,
            commands::open_download_dir,
            commands::reveal_in_folder,
            commands::track_audio,
            commands::probe_lossless,
            commands::library_list,
            commands::library_update,
            commands::library_delete,
            commands::library_scan,
            commands::library_cover,
            commands::library_covers,
            commands::library_set_cover,
    commands::lookup_lyrics,
    commands::lyrics_candidates,
    commands::read_lrc_file,
    commands::library_candidates,
    commands::library_link,
    commands::library_mark_missing,
    commands::library_upgrade,
            commands::library_upgrade_all,
            commands::library_quality,
            commands::library_lyrics,
            commands::track_metadata_preview,
        ])
        .run(tauri::generate_context!())
        .expect("не удалось запустить приложение");
}

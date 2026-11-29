pub mod api;
pub mod commands;
pub mod error;
pub mod model;
pub mod net;
pub mod plugins;
pub mod providers;
pub mod request;
pub mod secrets;
pub mod service;
pub mod settings;
pub mod store;
pub mod windows;

use std::sync::Arc;

use tauri::{Manager, WindowEvent};

use crate::store::Store;
use crate::windows::popout::POPOUT_LABEL_PREFIX;

/// Name of the DuckDB file inside the app data dir.
const STORE_FILE: &str = "hbt.duckdb";

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .plugin(tauri_plugin_dialog::init())
        .plugin(tauri_plugin_store::Builder::default().build())
        .manage(windows::LinkHub::new())
        .manage(windows::PopoutRegistry::new())
        .manage(commands::layout::LayoutState::default())
        .manage(settings::SettingsState::default())
        .manage(plugins::PluginRegistry::new())
        .setup(|app| {
            let store = open_store(app.handle());
            // One keychain-backed store serves both roles: the registry asks it "is this key
            // present" on every query, and the settings commands write to it.
            let keychain = Arc::new(secrets::KeychainSecretStore::new());
            // Keychain reads can block (or prompt), so do the first ones off the async workers.
            let warm = Arc::clone(&keychain);
            tauri::async_runtime::spawn_blocking(move || warm.warm_presence());
            let keys: Arc<dyn providers::KeyPresence> = keychain.clone();
            let secret_store: Arc<dyn secrets::SecretStore> = keychain;
            app.manage(commands::settings::SecretsState(secret_store));
            // Nothing in the app works without the HTTP client, so failing startup beats
            // launching a window whose every panel errors.
            let service = Arc::new(service::build_default_service(Some(store), keys)?);
            app.manage(Arc::clone(&service));
            start_api(app.handle(), service);
            Ok(())
        })
        .on_window_event(|window, event| {
            // Pop-outs belong to the main window's layout; left open after it closes they'd
            // be orphans that keep the app alive with nothing to re-dock into.
            if window.label() == "main" && matches!(event, WindowEvent::Destroyed) {
                for (label, popout) in window.app_handle().webview_windows() {
                    if label.starts_with(POPOUT_LABEL_PREFIX)
                        && let Err(e) = popout.close()
                    {
                        eprintln!("hbt windows: could not close pop-out {label}: {e}");
                    }
                }
            }
        })
        .invoke_handler(tauri::generate_handler![
            commands::data::query,
            commands::data::list_capabilities,
            commands::export::export_data,
            commands::layout::layout_get,
            commands::layout::layout_set,
            commands::layout::layout_delete,
            commands::layout::layout_keys,
            commands::settings::key_status,
            commands::settings::set_api_key,
            commands::settings::delete_api_key,
            commands::settings::get_settings,
            commands::settings::update_settings,
            commands::plugins::list_plugins,
            windows::link::set_link_symbol,
            windows::link::get_link_state,
            windows::popout::open_panel_window,
            windows::popout::get_popout_state,
            windows::popout::update_popout_state,
            windows::popout::close_popout,
            windows::popout::close_main_window,
        ])
        .build(tauri::generate_context!())
        .expect("error while building tauri application")
        .run(|app, event| {
            // Only a running app may advertise a token; a crash leaves a stale file, which the
            // SDK reports as "not running" (connection refused) and the next launch overwrites.
            if matches!(event, tauri::RunEvent::Exit)
                && let Ok(dir) = app.path().app_data_dir()
                && let Err(e) = api::discovery::remove_discovery(&dir)
            {
                eprintln!("hbt api: could not remove the discovery file: {e}");
            }
        });
}

/// Starts the local API (docs/CONTRACTS.md, Local API) on the port from settings.json. A port
/// in use (say, a second instance) disables the API for this session, logged, and leaves the
/// other instance's api.json alone: the file is written only after the bind succeeds.
fn start_api(app: &tauri::AppHandle, service: Arc<service::DataService>) {
    let Ok(dir) = app.path().app_data_dir() else {
        eprintln!("hbt api: no app data dir; local API disabled");
        return;
    };
    let port = settings::SettingsStore::open(dir.join(settings::SETTINGS_FILE))
        .map(|s| s.get().api_port)
        .unwrap_or_else(|e| {
            eprintln!("hbt api: could not read settings ({e}); using the default port");
            None
        })
        .unwrap_or(settings::DEFAULT_API_PORT);
    let version = app.package_info().version.to_string();
    tauri::async_runtime::spawn(async move {
        let listener = match api::bind(port).await {
            Ok(l) => l,
            Err(e) => {
                eprintln!("hbt api: cannot listen on 127.0.0.1:{port} ({e}); local API disabled");
                return;
            }
        };
        let token = api::discovery::new_token();
        // The bound port, not the configured one: port 0 means the OS picked.
        let bound = listener.local_addr().map_or(port, |a| a.port());
        if let Err(e) = api::discovery::write_discovery(&dir, bound, &token) {
            eprintln!("hbt api: could not write the discovery file ({e}); local API disabled");
            return;
        }
        let state = api::ApiState::new(service, token, version);
        if let Err(e) = api::serve(listener, state, std::future::pending()).await {
            eprintln!("hbt api: server stopped: {e}");
        }
    });
}

/// Opens `<app data>/hbt.duckdb`. If that fails (unwritable dir, a second instance holding
/// DuckDB's single-writer lock), fall back to an in-memory store: the session still gets
/// caching and export, and the reason is logged instead of hidden. The cache is only a speed-up,
/// so it never blocks startup.
fn open_store(app: &tauri::AppHandle) -> Arc<Store> {
    let opened = app
        .path()
        .app_data_dir()
        .map_err(|e| format!("no app data dir: {e}"))
        .and_then(|dir| Store::open(&dir.join(STORE_FILE)).map_err(|e| e.to_string()));
    match opened {
        Ok(store) => Arc::new(store),
        Err(reason) => {
            eprintln!("hbt store: {reason}; using an in-memory store for this session");
            match Store::open_in_memory() {
                Ok(store) => Arc::new(store),
                // An in-memory DuckDB failing means the engine itself is broken.
                Err(e) => panic!("hbt store: in-memory store failed too: {e}"),
            }
        }
    }
}

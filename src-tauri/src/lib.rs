pub mod commands;
pub mod error;
pub mod model;
pub mod net;
pub mod providers;
pub mod request;
pub mod service;

#[cfg_attr(mobile, tauri::mobile_entry_point)]
pub fn run() {
    // Nothing in the app works without the HTTP client, so failing loudly at startup beats
    // launching a window whose every panel errors.
    let service = service::build_default_service()
        .expect("failed to build the data service (HTTP client / provider registry)");
    tauri::Builder::default()
        .plugin(tauri_plugin_opener::init())
        .manage(service)
        .invoke_handler(tauri::generate_handler![
            commands::data::query,
            commands::data::list_capabilities
        ])
        .run(tauri::generate_context!())
        .expect("error while running tauri application");
}

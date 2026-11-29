use tauri::State;

use crate::plugins::{PluginRegistry, PluginStatus};

/// One status per plug-in kind; v1 ships no implementations, so all are `not_connected`.
#[tauri::command]
pub fn list_plugins(registry: State<'_, PluginRegistry>) -> Vec<PluginStatus> {
    registry.status()
}

//! Saved layouts. The webview has no store-plugin permission (the plugin's commands would let it
//! read and write any path), so it reaches the one layouts file only through these commands.
//! They use the plugin from Rust on the same file and in the same format the frontend wrote
//! before, so existing saved layouts keep loading.

use std::sync::Arc;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, WebviewWindow, Wry};
use tauri_plugin_store::{Store, StoreExt};

use crate::error::{HbtError, HbtResult};
use crate::windows::popout::ensure_main_window;

/// Relative, so the plugin resolves it inside the app data dir (src/workspace/tauriLayoutBackend.ts
/// used the same name).
pub const LAYOUTS_FILE: &str = "layouts.json";
/// Real keys are under 50 chars (`named:` + a 40-char name, or a backup key with a timestamp).
pub const MAX_LAYOUT_KEY_CHARS: usize = 64;
/// Real layouts are a few KB; the cap only stops a runaway value from bloating the file.
pub const MAX_LAYOUT_VALUE_BYTES: usize = 1024 * 1024;

/// The autosave slot (src/workspace/layoutStore.ts).
const CURRENT_KEY: &str = "current";
/// Key prefixes layoutStore.ts writes: named layouts and backups of an unreadable autosave.
const KEY_PREFIXES: [&str; 2] = ["named:", "current.unreadable-"];

/// Result of `layout_get` when the key exists. Wrapped so a stored `null` stays distinct from a
/// missing key, which the command returns as `null`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StoredLayout {
    pub value: Value,
}

pub fn validate_layout_key(key: &str) -> HbtResult<()> {
    let chars = key.chars().count();
    if chars > MAX_LAYOUT_KEY_CHARS {
        return Err(HbtError::InvalidRequest(format!(
            "layout key is {chars} characters; the limit is {MAX_LAYOUT_KEY_CHARS}"
        )));
    }
    let known = key == CURRENT_KEY
        || KEY_PREFIXES
            .iter()
            .any(|p| key.strip_prefix(p).is_some_and(|rest| !rest.is_empty()));
    if !known || key.chars().any(char::is_control) {
        return Err(HbtError::InvalidRequest(format!(
            "{key:?} is not a layout key"
        )));
    }
    Ok(())
}

pub fn validate_layout_value(value: &Value) -> HbtResult<()> {
    let bytes = serde_json::to_vec(value)?.len();
    if bytes > MAX_LAYOUT_VALUE_BYTES {
        return Err(HbtError::InvalidRequest(format!(
            "layout is {bytes} bytes; the limit is {MAX_LAYOUT_VALUE_BYTES}"
        )));
    }
    Ok(())
}

/// Auto-save off: every mutation saves explicitly, so a failed write rejects to the caller
/// instead of failing in a background timer.
fn layouts(app: &AppHandle) -> HbtResult<Arc<Store<Wry>>> {
    app.store_builder(LAYOUTS_FILE)
        .disable_auto_save()
        .build()
        .map_err(|e| HbtError::Internal(format!("could not open the layouts file: {e}")))
}

fn save(store: &Store<Wry>) -> HbtResult<()> {
    store
        .save()
        .map_err(|e| HbtError::Internal(format!("could not write the layouts file: {e}")))
}

/// Only main owns the layout; pop-outs have no reason to read or change it.
#[tauri::command]
pub async fn layout_get(
    app: AppHandle,
    caller: WebviewWindow,
    key: String,
) -> Result<Option<StoredLayout>, HbtError> {
    ensure_main_window(caller.label())?;
    validate_layout_key(&key)?;
    Ok(layouts(&app)?.get(&key).map(|value| StoredLayout { value }))
}

#[tauri::command]
pub async fn layout_set(
    app: AppHandle,
    caller: WebviewWindow,
    key: String,
    value: Value,
) -> Result<(), HbtError> {
    ensure_main_window(caller.label())?;
    validate_layout_key(&key)?;
    validate_layout_value(&value)?;
    let store = layouts(&app)?;
    store.set(key, value);
    save(&store)
}

/// Resolves true if the key existed; the file is only rewritten then.
#[tauri::command]
pub async fn layout_delete(
    app: AppHandle,
    caller: WebviewWindow,
    key: String,
) -> Result<bool, HbtError> {
    ensure_main_window(caller.label())?;
    validate_layout_key(&key)?;
    let store = layouts(&app)?;
    let existed = store.delete(&key);
    if existed {
        save(&store)?;
    }
    Ok(existed)
}

#[tauri::command]
pub async fn layout_keys(app: AppHandle, caller: WebviewWindow) -> Result<Vec<String>, HbtError> {
    ensure_main_window(caller.label())?;
    Ok(layouts(&app)?.keys())
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn accepts_every_key_the_layout_store_writes() {
        let name_40 = "n".repeat(40);
        let keys = [
            "current".to_owned(),
            "named:Morning".to_owned(),
            "named:with spaces / and ../dots".to_owned(),
            format!("named:{name_40}"),
            "current.unreadable-2026-11-29T10:15:30.123Z".to_owned(),
        ];
        for key in &keys {
            assert!(validate_layout_key(key).is_ok(), "key {key:?}");
        }
    }

    #[test]
    fn rejects_unknown_empty_and_oversize_keys() {
        let long = format!("named:{}", "x".repeat(MAX_LAYOUT_KEY_CHARS));
        for key in [
            "",
            "named:",
            "current.unreadable-",
            "Current",
            "current2",
            "/etc/passwd",
            "../layouts.json",
            "other:thing",
            "named:a\nb",
            long.as_str(),
        ] {
            assert_eq!(
                validate_layout_key(key).unwrap_err().kind(),
                "invalid_request",
                "key {key:?}"
            );
        }
    }

    #[test]
    fn key_limit_counts_characters_not_bytes() {
        let at_limit = format!(
            "named:{}",
            "é".repeat(MAX_LAYOUT_KEY_CHARS - "named:".len())
        );
        assert!(validate_layout_key(&at_limit).is_ok());
        let over = format!("{at_limit}é");
        assert!(validate_layout_key(&over).is_err());
    }

    #[test]
    fn value_size_is_capped_at_the_boundary() {
        // A JSON string serializes as its contents plus two quotes.
        let at_limit = json!("a".repeat(MAX_LAYOUT_VALUE_BYTES - 2));
        assert!(validate_layout_value(&at_limit).is_ok());
        let over = json!("a".repeat(MAX_LAYOUT_VALUE_BYTES - 1));
        assert_eq!(
            validate_layout_value(&over).unwrap_err().kind(),
            "invalid_request"
        );
    }

    #[test]
    fn stored_layout_shape() {
        let found = Some(StoredLayout {
            value: json!({"version": 1}),
        });
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            json!({"value": {"version": 1}})
        );
        assert_eq!(
            serde_json::to_value(Some(StoredLayout { value: Value::Null })).unwrap(),
            json!({"value": null})
        );
        assert_eq!(
            serde_json::to_value(None::<StoredLayout>).unwrap(),
            Value::Null
        );
    }
}

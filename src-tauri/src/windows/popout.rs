//! Pop-out panels: each popped-out panel is its own native `WebviewWindow` (multi-monitor),
//! booted with `?mode=popout&id=<label>`. Its state lives here rather than in the URL so it
//! has no size or escaping limits and survives a webview reload.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindowBuilder, WindowEvent};

use crate::error::{HbtError, HbtResult};

pub const POPOUT_LABEL_PREFIX: &str = "panel-";
/// Upper bound for one panel's serialized state; real states are a few hundred bytes.
pub const MAX_POPOUT_STATE_BYTES: usize = 64 * 1024;
pub const MAX_POPOUT_TITLE_CHARS: usize = 120;
pub const POPOUT_CLOSED_EVENT: &str = "hbt://popout-closed";
pub const POPOUT_UPDATED_EVENT: &str = "hbt://popout-updated";
/// The window that owns the layout and re-docks closed pop-outs.
pub const MAIN_WINDOW_LABEL: &str = "main";
const DEFAULT_TITLE: &str = "Hyper Bloom Terminal";

/// Payload of `hbt://popout-closed` and `hbt://popout-updated`: `{ "label": "...", "state": {...} }`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PopoutStateEvent {
    pub label: String,
    pub state: Value,
}

#[derive(Debug, Default)]
pub struct PopoutRegistry {
    states: Mutex<HashMap<String, Value>>,
}

impl PopoutRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, label: &str, state_json: &str) -> HbtResult<()> {
        let state = parse_state(state_json)?;
        self.lock().insert(label.to_owned(), state);
        Ok(())
    }

    pub fn get(&self, label: &str) -> HbtResult<Value> {
        self.lock()
            .get(label)
            .cloned()
            .ok_or_else(|| unknown_label(label))
    }

    /// Replaces the state of an open pop-out; unknown labels are rejected so a stale window
    /// can't resurrect an entry that was already closed.
    pub fn update(&self, label: &str, state_json: &str) -> HbtResult<Value> {
        let state = parse_state(state_json)?;
        let mut states = self.lock();
        let slot = states.get_mut(label).ok_or_else(|| unknown_label(label))?;
        *slot = state.clone();
        Ok(state)
    }

    pub fn remove(&self, label: &str) -> Option<Value> {
        self.lock().remove(label)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, Value>> {
        // Every mutation is a single map operation, so a poisoned lock still holds a
        // consistent map.
        self.states.lock().unwrap_or_else(|e| e.into_inner())
    }
}

fn unknown_label(label: &str) -> HbtError {
    HbtError::NotFound(format!("no open pop-out window {label:?}"))
}

fn parse_state(state_json: &str) -> HbtResult<Value> {
    if state_json.len() > MAX_POPOUT_STATE_BYTES {
        return Err(HbtError::InvalidRequest(format!(
            "pop-out state is {} bytes; the limit is {MAX_POPOUT_STATE_BYTES}",
            state_json.len()
        )));
    }
    serde_json::from_str(state_json)
        .map_err(|e| HbtError::InvalidRequest(format!("pop-out state is not valid JSON: {e}")))
}

pub fn new_popout_label() -> String {
    format!("{POPOUT_LABEL_PREFIX}{}", uuid::Uuid::new_v4().simple())
}

pub fn popout_url(label: &str) -> String {
    format!("index.html?mode=popout&id={label}")
}

fn window_title(raw: &str) -> String {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return DEFAULT_TITLE.to_owned();
    }
    trimmed.chars().take(MAX_POPOUT_TITLE_CHARS).collect()
}

/// Async on purpose: creating a window from a sync command blocks the main thread the window
/// needs, which deadlocks on Windows.
#[tauri::command]
pub async fn open_panel_window(
    app: AppHandle,
    registry: State<'_, PopoutRegistry>,
    state_json: String,
    title: String,
) -> Result<String, HbtError> {
    let label = new_popout_label();
    // Registered before the window exists so its boot-time `get_popout_state` always finds it.
    registry.insert(&label, &state_json)?;

    let built = WebviewWindowBuilder::new(&app, &label, WebviewUrl::App(popout_url(&label).into()))
        .title(window_title(&title))
        .inner_size(800.0, 560.0)
        .min_inner_size(360.0, 240.0)
        .build();
    let window = match built {
        Ok(window) => window,
        Err(e) => {
            registry.remove(&label);
            return Err(HbtError::Internal(format!(
                "could not open pop-out window: {e}"
            )));
        }
    };

    let handle = app.clone();
    let closed_label = label.clone();
    window.on_window_event(move |event| {
        // Destroyed rather than CloseRequested: a close request can still be cancelled, and
        // Destroyed fires exactly once whichever way the window goes away.
        if matches!(event, WindowEvent::Destroyed) {
            notify_closed(&handle, &closed_label);
        }
    });
    Ok(label)
}

fn notify_closed(app: &AppHandle, label: &str) {
    let Some(registry) = app.try_state::<PopoutRegistry>() else {
        return;
    };
    let Some(state) = registry.remove(label) else {
        return;
    };
    let payload = PopoutStateEvent {
        label: label.to_owned(),
        state,
    };
    // A window-event callback has no caller to return an error to, so report it on stderr
    // instead of dropping it.
    if let Err(e) = app.emit_to(MAIN_WINDOW_LABEL, POPOUT_CLOSED_EVENT, payload) {
        eprintln!("hbt: failed to emit {POPOUT_CLOSED_EVENT} for {label}: {e}");
    }
}

#[tauri::command]
pub fn get_popout_state(
    registry: State<'_, PopoutRegistry>,
    label: String,
) -> Result<Value, HbtError> {
    registry.get(&label)
}

/// Stores the pop-out's new state and forwards it to main, which persists it in the layout.
#[tauri::command]
pub async fn update_popout_state(
    app: AppHandle,
    registry: State<'_, PopoutRegistry>,
    label: String,
    state_json: String,
) -> Result<(), HbtError> {
    let state = registry.update(&label, &state_json)?;
    app.emit_to(
        MAIN_WINDOW_LABEL,
        POPOUT_UPDATED_EVENT,
        PopoutStateEvent { label, state },
    )
    .map_err(|e| {
        HbtError::Internal(format!(
            "pop-out state stored but notifying main failed: {e}"
        ))
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn label_has_prefix_and_simple_uuid() {
        let label = new_popout_label();
        let id = label.strip_prefix(POPOUT_LABEL_PREFIX).expect("prefix");
        assert_eq!(id.len(), 32);
        assert!(id.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(new_popout_label(), label);
    }

    #[test]
    fn url_routes_by_label_only() {
        assert_eq!(
            popout_url("panel-abc"),
            "index.html?mode=popout&id=panel-abc"
        );
    }

    #[test]
    fn insert_then_get_returns_parsed_state() {
        let reg = PopoutRegistry::new();
        reg.insert(
            "panel-1",
            r#"{"panelId":"quote","panelParams":{"symbol":"AAPL"}}"#,
        )
        .unwrap();
        assert_eq!(
            reg.get("panel-1").unwrap(),
            json!({"panelId": "quote", "panelParams": {"symbol": "AAPL"}})
        );
        // get is non-destructive so a reloaded pop-out can fetch its state again.
        assert!(reg.get("panel-1").is_ok());
    }

    #[test]
    fn get_unknown_label_is_not_found() {
        let reg = PopoutRegistry::new();
        assert_eq!(reg.get("panel-missing").unwrap_err().kind(), "not_found");
    }

    #[test]
    fn update_replaces_state_of_known_label_only() {
        let reg = PopoutRegistry::new();
        reg.insert("panel-1", r#"{"v":1}"#).unwrap();
        assert_eq!(
            reg.update("panel-1", r#"{"v":2}"#).unwrap(),
            json!({"v": 2})
        );
        assert_eq!(reg.get("panel-1").unwrap(), json!({"v": 2}));
        assert_eq!(
            reg.update("panel-gone", r#"{"v":3}"#).unwrap_err().kind(),
            "not_found"
        );
        assert!(reg.get("panel-gone").is_err());
    }

    #[test]
    fn remove_returns_last_state_once() {
        let reg = PopoutRegistry::new();
        reg.insert("panel-1", r#"{"v":1}"#).unwrap();
        assert_eq!(reg.remove("panel-1"), Some(json!({"v": 1})));
        assert_eq!(reg.remove("panel-1"), None);
    }

    #[test]
    fn invalid_json_is_rejected() {
        let reg = PopoutRegistry::new();
        let err = reg.insert("panel-1", "{not json").unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert!(reg.get("panel-1").is_err());

        reg.insert("panel-2", "{}").unwrap();
        assert_eq!(
            reg.update("panel-2", "").unwrap_err().kind(),
            "invalid_request"
        );
        assert_eq!(reg.get("panel-2").unwrap(), json!({}));
    }

    #[test]
    fn oversize_state_is_rejected_at_the_boundary() {
        let reg = PopoutRegistry::new();
        // A JSON string literal: two quotes plus the filler.
        let at_limit = format!("\"{}\"", "a".repeat(MAX_POPOUT_STATE_BYTES - 2));
        assert_eq!(at_limit.len(), MAX_POPOUT_STATE_BYTES);
        reg.insert("panel-1", &at_limit).unwrap();

        let over = format!("\"{}\"", "a".repeat(MAX_POPOUT_STATE_BYTES - 1));
        let err = reg.insert("panel-2", &over).unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert_eq!(
            reg.update("panel-1", &over).unwrap_err().kind(),
            "invalid_request"
        );
    }

    #[test]
    fn title_is_trimmed_defaulted_and_capped() {
        assert_eq!(window_title("  Quote AAPL "), "Quote AAPL");
        assert_eq!(window_title("   "), DEFAULT_TITLE);
        assert_eq!(
            window_title(&"x".repeat(500)).chars().count(),
            MAX_POPOUT_TITLE_CHARS
        );
    }

    #[test]
    fn event_payload_shape() {
        let payload = PopoutStateEvent {
            label: "panel-1".into(),
            state: json!({"panelId": "quote"}),
        };
        assert_eq!(
            serde_json::to_value(payload).unwrap(),
            json!({"label": "panel-1", "state": {"panelId": "quote"}})
        );
    }
}

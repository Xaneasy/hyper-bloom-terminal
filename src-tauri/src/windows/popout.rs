//! Pop-out panels: each popped-out panel is its own native `WebviewWindow` (multi-monitor),
//! booted with `?mode=popout&id=<label>`. Its state lives here rather than in the URL so it
//! has no size or escaping limits and survives a webview reload.

use std::collections::HashMap;
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{
    AppHandle, Emitter, Manager, State, WebviewUrl, WebviewWindow, WebviewWindowBuilder,
    WindowEvent,
};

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

/// Result of `get_popout_state`: `{ "state": {...}, "seq": 3 }`. `seq` is the last update
/// applied (0 before any), so a reloaded pop-out continues numbering above it.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct PopoutSnapshot {
    pub state: Value,
    pub seq: u64,
}

#[derive(Debug, Default)]
pub struct PopoutRegistry {
    states: Mutex<HashMap<String, PopoutSnapshot>>,
}

impl PopoutRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn insert(&self, label: &str, state_json: &str) -> HbtResult<()> {
        let state = parse_state(state_json)?;
        self.lock()
            .insert(label.to_owned(), PopoutSnapshot { state, seq: 0 });
        Ok(())
    }

    pub fn get(&self, label: &str) -> HbtResult<PopoutSnapshot> {
        self.lock()
            .get(label)
            .cloned()
            .ok_or_else(|| unknown_label(label))
    }

    /// Replaces the state of an open pop-out. Unknown labels are rejected so a stale window
    /// can't resurrect an entry that was already closed. The pop-out sends updates without
    /// waiting for each one, so they can arrive out of order: one whose `seq` is not above the
    /// last applied one is older than what is stored and is dropped (`Ok(None)`).
    pub fn update(&self, label: &str, seq: u64, state_json: &str) -> HbtResult<Option<Value>> {
        let state = parse_state(state_json)?;
        let mut states = self.lock();
        let slot = states.get_mut(label).ok_or_else(|| unknown_label(label))?;
        if seq <= slot.seq {
            return Ok(None);
        }
        *slot = PopoutSnapshot {
            state: state.clone(),
            seq,
        };
        Ok(Some(state))
    }

    pub fn remove(&self, label: &str) -> Option<Value> {
        self.lock().remove(label).map(|slot| slot.state)
    }

    fn lock(&self) -> std::sync::MutexGuard<'_, HashMap<String, PopoutSnapshot>> {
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

/// Only main manages other windows and the layout. A pop-out is a single panel and closes
/// only itself, through its native close button.
pub fn ensure_main_window(caller: &str) -> HbtResult<()> {
    if caller == MAIN_WINDOW_LABEL {
        Ok(())
    } else {
        Err(HbtError::InvalidRequest(format!(
            "window {caller:?} may not do this; only the main window can"
        )))
    }
}

/// A pop-out may only update its own state. Otherwise any window could push a huge `seq` for
/// another pop-out and make every later real update of it look stale.
pub fn ensure_own_label(caller: &str, label: &str) -> HbtResult<()> {
    if caller == label {
        Ok(())
    } else {
        Err(HbtError::InvalidRequest(format!(
            "window {caller:?} may not update pop-out {label:?}; only that pop-out can"
        )))
    }
}

/// Keeps `close_popout` from ever destroying main or any other non-pop-out window.
pub fn ensure_popout_label(label: &str) -> HbtResult<()> {
    match label.strip_prefix(POPOUT_LABEL_PREFIX) {
        Some(id) if !id.is_empty() => Ok(()),
        _ => Err(HbtError::InvalidRequest(format!(
            "{label:?} is not a pop-out window label"
        ))),
    }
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
) -> Result<PopoutSnapshot, HbtError> {
    registry.get(&label)
}

/// Stores the pop-out's new state and forwards it to main, which persists it in the layout.
/// A stale (out-of-order) update resolves without storing or forwarding anything.
#[tauri::command]
pub async fn update_popout_state(
    app: AppHandle,
    caller: WebviewWindow,
    registry: State<'_, PopoutRegistry>,
    label: String,
    seq: u64,
    state_json: String,
) -> Result<(), HbtError> {
    ensure_own_label(caller.label(), &label)?;
    let Some(state) = registry.update(&label, seq, &state_json)? else {
        return Ok(());
    };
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

/// Main closes a pop-out without re-docking it (loading a layout, Reset). Done in Rust so no
/// webview needs the window `destroy` permission. Destroy rather than close: main has already
/// decided, so nothing should intercept it. `hbt://popout-closed` still fires; main ignores it
/// for windows it closed on purpose.
#[tauri::command]
pub async fn close_popout(
    app: AppHandle,
    caller: WebviewWindow,
    label: String,
) -> Result<(), HbtError> {
    ensure_main_window(caller.label())?;
    ensure_popout_label(&label)?;
    let window = app
        .get_webview_window(&label)
        .ok_or_else(|| unknown_label(&label))?;
    window
        .destroy()
        .map_err(|e| HbtError::Internal(format!("could not close pop-out {label:?}: {e}")))
}

/// Main intercepts its close request to flush the layout, then calls this to finish closing.
/// It only ever destroys the calling window, and only when that is main.
#[tauri::command]
pub async fn close_main_window(caller: WebviewWindow) -> Result<(), HbtError> {
    ensure_main_window(caller.label())?;
    caller
        .destroy()
        .map_err(|e| HbtError::Internal(format!("could not close the main window: {e}")))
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
            PopoutSnapshot {
                state: json!({"panelId": "quote", "panelParams": {"symbol": "AAPL"}}),
                seq: 0,
            }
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
            reg.update("panel-1", 1, r#"{"v":2}"#).unwrap(),
            Some(json!({"v": 2}))
        );
        assert_eq!(reg.get("panel-1").unwrap().state, json!({"v": 2}));
        assert_eq!(
            reg.update("panel-gone", 1, r#"{"v":3}"#)
                .unwrap_err()
                .kind(),
            "not_found"
        );
        assert!(reg.get("panel-gone").is_err());
    }

    #[test]
    fn out_of_order_updates_never_overwrite_a_newer_state() {
        let reg = PopoutRegistry::new();
        reg.insert("panel-1", r#"{"v":0}"#).unwrap();
        // Sent as 1, 2, 3 but processed as 1, 3, 2.
        assert!(reg.update("panel-1", 1, r#"{"v":1}"#).unwrap().is_some());
        assert!(reg.update("panel-1", 3, r#"{"v":3}"#).unwrap().is_some());
        assert_eq!(reg.update("panel-1", 2, r#"{"v":2}"#).unwrap(), None);
        // A repeated seq is stale too.
        assert_eq!(reg.update("panel-1", 3, r#"{"v":33}"#).unwrap(), None);
        assert_eq!(
            reg.get("panel-1").unwrap(),
            PopoutSnapshot {
                state: json!({"v": 3}),
                seq: 3,
            }
        );
        // Seq 0 is "nothing applied yet", so it can never win either.
        reg.insert("panel-2", "{}").unwrap();
        assert_eq!(reg.update("panel-2", 0, r#"{"v":1}"#).unwrap(), None);
        // Gaps are fine: only the order matters.
        assert!(reg.update("panel-2", 10, r#"{"v":10}"#).unwrap().is_some());
        assert_eq!(reg.get("panel-2").unwrap().seq, 10);
    }

    #[test]
    fn stale_update_is_still_validated() {
        let reg = PopoutRegistry::new();
        reg.insert("panel-1", "{}").unwrap();
        reg.update("panel-1", 5, r#"{"v":5}"#).unwrap();
        assert_eq!(
            reg.update("panel-1", 1, "{bad").unwrap_err().kind(),
            "invalid_request"
        );
    }

    #[test]
    fn snapshot_shape() {
        let snap = PopoutSnapshot {
            state: json!({"panelId": "quote"}),
            seq: 4,
        };
        assert_eq!(
            serde_json::to_value(snap).unwrap(),
            json!({"state": {"panelId": "quote"}, "seq": 4})
        );
    }

    #[test]
    fn only_main_may_manage_windows() {
        assert!(ensure_main_window(MAIN_WINDOW_LABEL).is_ok());
        for caller in ["panel-abc", "Main", "", "main2"] {
            assert_eq!(
                ensure_main_window(caller).unwrap_err().kind(),
                "invalid_request",
                "caller {caller:?}"
            );
        }
    }

    #[test]
    fn only_the_popout_itself_may_update_its_state() {
        assert!(ensure_own_label("panel-a", "panel-a").is_ok());
        for (caller, label) in [
            ("panel-b", "panel-a"),
            (MAIN_WINDOW_LABEL, "panel-a"),
            ("panel-a", "panel-A"),
            ("panel-a", "panel-a "),
            ("", "panel-a"),
        ] {
            assert_eq!(
                ensure_own_label(caller, label).unwrap_err().kind(),
                "invalid_request",
                "caller {caller:?} label {label:?}"
            );
        }
    }

    #[test]
    fn close_popout_accepts_only_popout_labels() {
        assert!(ensure_popout_label(&new_popout_label()).is_ok());
        assert!(ensure_popout_label("panel-x").is_ok());
        for label in ["main", "panel-", "", "Panel-abc", "xpanel-abc"] {
            assert_eq!(
                ensure_popout_label(label).unwrap_err().kind(),
                "invalid_request",
                "label {label:?}"
            );
        }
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
            reg.update("panel-2", 1, "").unwrap_err().kind(),
            "invalid_request"
        );
        assert_eq!(reg.get("panel-2").unwrap().state, json!({}));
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
            reg.update("panel-1", 1, &over).unwrap_err().kind(),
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

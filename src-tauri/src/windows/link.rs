//! Link groups: panels sharing a colour follow one ticker. Rust owns the state so every window
//! (main and pop-outs) agrees on it; the frontend mirrors it from `hbt://link-changed`.

use std::collections::BTreeMap;
use std::sync::Mutex;

use serde::{Deserialize, Serialize};
use tauri::{AppHandle, Emitter, State};

use crate::error::{HbtError, HbtResult};
use crate::request::DataRequest;

pub const LINK_CHANGED_EVENT: &str = "hbt://link-changed";

#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum LinkGroup {
    Red,
    Green,
    Blue,
    Yellow,
}

/// Payload of `hbt://link-changed`: `{ "group": "red", "symbol": "AAPL" }`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkChanged {
    pub group: LinkGroup,
    pub symbol: String,
}

/// Serializes as `{ "red": "AAPL", ... }`; groups never set are absent.
pub type LinkState = BTreeMap<LinkGroup, String>;

#[derive(Debug, Default)]
pub struct LinkHub {
    groups: Mutex<LinkState>,
}

impl LinkHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Normalizes and stores the symbol, returning the change to broadcast.
    pub fn set(&self, group: LinkGroup, raw_symbol: &str) -> HbtResult<LinkChanged> {
        let symbol = normalize_link_symbol(raw_symbol)?;
        // Each write is a single insert, so a poisoned lock still holds a consistent map.
        let mut groups = self.groups.lock().unwrap_or_else(|e| e.into_inner());
        groups.insert(group, symbol.clone());
        Ok(LinkChanged { group, symbol })
    }

    pub fn get(&self, group: LinkGroup) -> Option<String> {
        let groups = self.groups.lock().unwrap_or_else(|e| e.into_inner());
        groups.get(&group).cloned()
    }

    pub fn snapshot(&self) -> LinkState {
        self.groups
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .clone()
    }
}

/// Same rules as a data request (trim, uppercase, non-empty, no inner whitespace, bounded
/// length), reused through `DataRequest::validate` so a linked ticker is always queryable.
fn normalize_link_symbol(raw: &str) -> HbtResult<String> {
    let req = DataRequest::Quote {
        symbol: raw.to_owned(),
    }
    .validate()?;
    Ok(req.symbol().to_owned())
}

/// Async so the emit never runs on the main thread, where it would wait on webview evals.
#[tauri::command]
pub async fn set_link_symbol(
    app: AppHandle,
    hub: State<'_, LinkHub>,
    group: LinkGroup,
    symbol: String,
) -> Result<LinkChanged, HbtError> {
    let change = hub.set(group, &symbol)?;
    app.emit(LINK_CHANGED_EVENT, &change)
        .map_err(|e| HbtError::Internal(format!("link stored but broadcasting it failed: {e}")))?;
    Ok(change)
}

#[tauri::command]
pub fn get_link_state(hub: State<'_, LinkHub>) -> LinkState {
    hub.snapshot()
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::request::MAX_SYMBOL_LEN;
    use serde_json::json;

    #[test]
    fn set_normalizes_and_stores() {
        let hub = LinkHub::new();
        let change = hub.set(LinkGroup::Red, "  aapl ").unwrap();
        assert_eq!(
            change,
            LinkChanged {
                group: LinkGroup::Red,
                symbol: "AAPL".into()
            }
        );
        assert_eq!(hub.get(LinkGroup::Red).as_deref(), Some("AAPL"));
        assert_eq!(hub.get(LinkGroup::Blue), None);
    }

    #[test]
    fn set_overwrites_only_its_group() {
        let hub = LinkHub::new();
        hub.set(LinkGroup::Red, "AAPL").unwrap();
        hub.set(LinkGroup::Green, "MSFT").unwrap();
        hub.set(LinkGroup::Red, "nvda").unwrap();
        assert_eq!(hub.get(LinkGroup::Red).as_deref(), Some("NVDA"));
        assert_eq!(hub.get(LinkGroup::Green).as_deref(), Some("MSFT"));
    }

    #[test]
    fn invalid_symbols_are_rejected_and_leave_state_untouched() {
        let hub = LinkHub::new();
        hub.set(LinkGroup::Yellow, "SPY").unwrap();
        let too_long = "A".repeat(MAX_SYMBOL_LEN + 1);
        for bad in ["", "   ", "BRK B", "A\tB", too_long.as_str()] {
            let err = hub.set(LinkGroup::Yellow, bad).unwrap_err();
            assert_eq!(err.kind(), "invalid_request", "input {bad:?}");
        }
        assert_eq!(hub.get(LinkGroup::Yellow).as_deref(), Some("SPY"));
    }

    #[test]
    fn max_length_symbol_is_accepted() {
        let hub = LinkHub::new();
        let max = "B".repeat(MAX_SYMBOL_LEN);
        assert_eq!(hub.set(LinkGroup::Blue, &max).unwrap().symbol, max);
    }

    #[test]
    fn snapshot_serializes_as_group_map() {
        let hub = LinkHub::new();
        assert_eq!(serde_json::to_value(hub.snapshot()).unwrap(), json!({}));
        hub.set(LinkGroup::Blue, "btc-usd").unwrap();
        hub.set(LinkGroup::Red, "AAPL").unwrap();
        assert_eq!(
            serde_json::to_value(hub.snapshot()).unwrap(),
            json!({"red": "AAPL", "blue": "BTC-USD"})
        );
    }

    #[test]
    fn event_payload_shape() {
        let change = LinkChanged {
            group: LinkGroup::Green,
            symbol: "QQQ".into(),
        };
        assert_eq!(
            serde_json::to_value(change).unwrap(),
            json!({"group": "green", "symbol": "QQQ"})
        );
    }

    #[test]
    fn group_deserializes_from_frontend_strings() {
        let g: LinkGroup = serde_json::from_value(json!("yellow")).unwrap();
        assert_eq!(g, LinkGroup::Yellow);
        assert!(serde_json::from_value::<LinkGroup>(json!("purple")).is_err());
    }
}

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

/// Payload of `hbt://link-changed` and the result of `set_link_symbol`:
/// `{ "group": "red", "symbol": "AAPL", "seq": 7 }`.
///
/// The hub stores a change and broadcasts it in two steps, so two concurrent sets can be
/// delivered in the opposite order to the one they were stored in. `seq` is the order they
/// were stored in (hub-wide, strictly increasing, starting at 1), so a window can drop any
/// change for a group whose `seq` is not above the last one it applied.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct LinkChanged {
    pub group: LinkGroup,
    pub symbol: String,
    pub seq: u64,
}

/// Serializes as `{ "red": "AAPL", ... }`; groups never set are absent.
pub type LinkState = BTreeMap<LinkGroup, String>;

#[derive(Debug, Default)]
struct Inner {
    groups: LinkState,
    /// The `seq` of the last stored change; 0 before any.
    last_seq: u64,
}

#[derive(Debug, Default)]
pub struct LinkHub {
    inner: Mutex<Inner>,
}

impl LinkHub {
    pub fn new() -> Self {
        Self::default()
    }

    /// Normalizes and stores the symbol, returning the change to broadcast.
    pub fn set(&self, group: LinkGroup, raw_symbol: &str) -> HbtResult<LinkChanged> {
        let symbol = normalize_link_symbol(raw_symbol)?;
        // Nothing in the critical section can panic between the two writes, so a poisoned
        // lock still holds a consistent map and counter.
        let mut inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        // Assigned under the same lock as the insert, so seq order is storage order.
        inner.last_seq += 1;
        let seq = inner.last_seq;
        inner.groups.insert(group, symbol.clone());
        Ok(LinkChanged { group, symbol, seq })
    }

    pub fn get(&self, group: LinkGroup) -> Option<String> {
        let inner = self.inner.lock().unwrap_or_else(|e| e.into_inner());
        inner.groups.get(&group).cloned()
    }

    pub fn snapshot(&self) -> LinkState {
        self.inner
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .groups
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
                symbol: "AAPL".into(),
                seq: 1,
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
            seq: 7,
        };
        assert_eq!(
            serde_json::to_value(change).unwrap(),
            json!({"group": "green", "symbol": "QQQ", "seq": 7})
        );
    }

    #[test]
    fn seq_is_hub_wide_and_skips_rejected_sets() {
        let hub = LinkHub::new();
        assert_eq!(hub.set(LinkGroup::Red, "AAPL").unwrap().seq, 1);
        assert_eq!(hub.set(LinkGroup::Blue, "MSFT").unwrap().seq, 2);
        assert!(hub.set(LinkGroup::Red, "   ").is_err());
        assert_eq!(hub.set(LinkGroup::Red, "NVDA").unwrap().seq, 3);
    }

    #[test]
    fn highest_seq_matches_final_state_under_concurrent_sets() {
        let hub = std::sync::Arc::new(LinkHub::new());
        let handles: Vec<_> = (0..8)
            .map(|i| {
                let hub = std::sync::Arc::clone(&hub);
                std::thread::spawn(move || {
                    (0..50)
                        .map(|j| hub.set(LinkGroup::Red, &format!("S{i}X{j}")).unwrap())
                        .collect::<Vec<_>>()
                })
            })
            .collect();
        let changes: Vec<LinkChanged> = handles
            .into_iter()
            .flat_map(|h| h.join().unwrap())
            .collect();

        let mut seqs: Vec<u64> = changes.iter().map(|c| c.seq).collect();
        seqs.sort_unstable();
        assert_eq!(seqs, (1..=400).collect::<Vec<_>>(), "unique and gapless");
        // A window that keeps only the highest seq ends up where the hub is.
        let latest = changes.iter().max_by_key(|c| c.seq).unwrap();
        assert_eq!(hub.get(LinkGroup::Red), Some(latest.symbol.clone()));
    }

    #[test]
    fn group_deserializes_from_frontend_strings() {
        let g: LinkGroup = serde_json::from_value(json!("yellow")).unwrap();
        assert_eq!(g, LinkGroup::Yellow);
        assert!(serde_json::from_value::<LinkGroup>(json!("purple")).is_err());
    }
}

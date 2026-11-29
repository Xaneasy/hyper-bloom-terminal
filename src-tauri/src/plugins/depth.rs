//! Equity Level 2: the order book for a symbol, as a snapshot followed by deltas.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use super::{EventSink, PluginMeta};
use crate::error::HbtResult;
use crate::model::Envelope;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BookSide {
    Bid,
    Ask,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BookLevel {
    pub price: f64,
    pub size: f64,
    /// Number of orders at this level, if the feed says.
    pub orders: Option<u32>,
    /// Market maker or venue, for feeds that break levels out by venue.
    pub venue: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BookSnapshot {
    pub symbol: String,
    /// Best bid first (descending price).
    pub bids: Vec<BookLevel>,
    /// Best ask first (ascending price).
    pub asks: Vec<BookLevel>,
    /// Feed sequence number; the first delta after this snapshot has `sequence + 1`.
    pub sequence: u64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct LevelChange {
    pub side: BookSide,
    /// Replaces the level at `level.price` (and `level.venue`); `size` 0 removes it.
    pub level: BookLevel,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BookDelta {
    pub symbol: String,
    pub sequence: u64,
    pub changes: Vec<LevelChange>,
}

/// A stream always starts with a `Snapshot`. A gap in `sequence` means the consumer missed
/// deltas; the plug-in then sends a fresh `Snapshot` rather than leaving a wrong book.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum BookEvent {
    Snapshot(BookSnapshot),
    Delta(BookDelta),
}

#[async_trait]
pub trait DepthPlugin: PluginMeta {
    /// The top `levels` per side right now.
    async fn snapshot(&self, symbol: &str, levels: usize) -> HbtResult<Envelope<BookSnapshot>>;

    /// Resolves once the book stream for `symbol` is live; events go to `sink` until it closes.
    async fn subscribe_book(
        &self,
        symbol: &str,
        levels: usize,
        sink: EventSink<Envelope<BookEvent>>,
    ) -> HbtResult<()>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trait_is_object_safe() {
        fn takes(_: Option<Box<dyn DepthPlugin>>) {}
        takes(None);
    }

    #[test]
    fn event_shape_is_tagged_inline() {
        let v = serde_json::to_value(BookEvent::Delta(BookDelta {
            symbol: "AAPL".into(),
            sequence: 2,
            changes: vec![],
        }))
        .unwrap();
        assert_eq!(
            v,
            json!({"kind": "delta", "symbol": "AAPL", "sequence": 2, "changes": []})
        );
        assert!(matches!(
            serde_json::from_value::<BookEvent>(v).unwrap(),
            BookEvent::Delta(_)
        ));
    }
}

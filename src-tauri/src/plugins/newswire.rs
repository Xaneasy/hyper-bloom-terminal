//! Paid news wires: headline search, a live headline stream and full story bodies.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::{EventSink, PluginMeta};
use crate::error::HbtResult;
use crate::model::Envelope;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Headline {
    pub id: String,
    /// Which wire it came from, e.g. the service's own wire code.
    pub wire: String,
    pub headline: String,
    pub published_at: DateTime<Utc>,
    /// Tickers the wire tagged the story with.
    pub symbols: Vec<String>,
    /// False for headline-only flashes that have no body to fetch.
    pub has_story: bool,
}

/// Empty lists mean "any". All set filters must match.
#[derive(Debug, Clone, PartialEq, Eq, Default, Serialize, Deserialize)]
pub struct HeadlineQuery {
    pub symbols: Vec<String>,
    pub wires: Vec<String>,
    pub text: Option<String>,
    pub since: Option<DateTime<Utc>>,
    pub limit: usize,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Story {
    pub headline: Headline,
    /// Plain text; the panel never renders it as HTML.
    pub body: String,
}

#[async_trait]
pub trait NewsWirePlugin: PluginMeta {
    /// Newest first, at most `query.limit`.
    async fn headlines(&self, query: &HeadlineQuery) -> HbtResult<Envelope<Vec<Headline>>>;

    /// New headlines matching `query` (its `limit` and `since` are ignored) until the sink
    /// closes. Resolves once the stream is live.
    async fn subscribe_headlines(
        &self,
        query: &HeadlineQuery,
        sink: EventSink<Envelope<Headline>>,
    ) -> HbtResult<()>;

    /// `NotFound` for an unknown id or a headline with `has_story: false`.
    async fn story(&self, headline_id: &str) -> HbtResult<Envelope<Story>>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trait_is_object_safe() {
        fn takes(_: Option<Box<dyn NewsWirePlugin>>) {}
        takes(None);
    }

    #[test]
    fn default_query_shape() {
        assert_eq!(
            serde_json::to_value(HeadlineQuery::default()).unwrap(),
            json!({"symbols": [], "wires": [], "text": null, "since": null, "limit": 0})
        );
    }
}

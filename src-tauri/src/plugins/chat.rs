//! Chat (the Bloomberg IB equivalent): conversations, message history, sending, live events.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::{EventSink, PluginMeta};
use crate::error::HbtResult;
use crate::model::Envelope;

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Participant {
    pub id: String,
    pub display_name: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Conversation {
    pub id: String,
    pub title: String,
    pub participants: Vec<Participant>,
    pub unread: u32,
    pub last_message_at: Option<DateTime<Utc>>,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ChatMessage {
    pub id: String,
    pub conversation_id: String,
    pub sender: Participant,
    pub sent_at: DateTime<Utc>,
    /// Plain text; the panel never renders it as HTML.
    pub body: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ChatEvent {
    Message {
        message: ChatMessage,
    },
    ConversationUpdated {
        conversation: Conversation,
    },
    Presence {
        participant_id: String,
        online: bool,
    },
}

#[async_trait]
pub trait ChatPlugin: PluginMeta {
    async fn conversations(&self) -> HbtResult<Envelope<Vec<Conversation>>>;

    /// Newest first, at most `limit`. `before` is a message id to page back from.
    async fn messages(
        &self,
        conversation_id: &str,
        before: Option<&str>,
        limit: usize,
    ) -> HbtResult<Envelope<Vec<ChatMessage>>>;

    /// Resolves with the message as the service stored it (its id and `sent_at`).
    async fn send_message(
        &self,
        conversation_id: &str,
        body: &str,
    ) -> HbtResult<Envelope<ChatMessage>>;

    /// Resolves once the subscription is live; events then go to `sink` until it closes.
    async fn subscribe(&self, sink: EventSink<Envelope<ChatEvent>>) -> HbtResult<()>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trait_is_object_safe() {
        fn takes(_: Option<Box<dyn ChatPlugin>>) {}
        takes(None);
    }

    #[test]
    fn event_shape() {
        let v = serde_json::to_value(ChatEvent::Presence {
            participant_id: "u1".into(),
            online: true,
        })
        .unwrap();
        assert_eq!(
            v,
            json!({"kind": "presence", "participant_id": "u1", "online": true})
        );
    }
}

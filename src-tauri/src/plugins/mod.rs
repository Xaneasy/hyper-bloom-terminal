//! Plug-in interfaces for services HBT does not ship: chat, order execution, Level 2 depth,
//! paid news wires, bonds/credit and ESG. Each is a trait a real service can implement later;
//! the panels already render the "not connected" state from `PluginRegistry::status`, so
//! adding an implementation needs no UI change. See docs/PLUGINS.md.
//!
//! Rules every implementation follows:
//! - Every value returned or streamed is an `Envelope<T>` (data + `Provenance`), like providers.
//! - Errors are `HbtError`s; a service that is down is `Network`/`Provider`, a bad id `NotFound`.
//! - Streams push into an `EventSink`. The subscription lives until the receiver is dropped:
//!   the implementation stops when `send` fails or `EventSink::closed` resolves.

pub mod chat;
pub mod credit;
pub mod depth;
pub mod esg;
pub mod execution;
pub mod newswire;

use std::sync::Arc;

use serde::{Deserialize, Serialize};

use crate::error::{HbtError, HbtResult};

pub use chat::ChatPlugin;
pub use credit::CreditPlugin;
pub use depth::DepthPlugin;
pub use esg::EsgPlugin;
pub use execution::ExecutionPlugin;
pub use newswire::NewsWirePlugin;

/// Where a plug-in pushes stream events. Bounded, so a slow consumer applies backpressure
/// instead of growing memory without limit.
pub type EventSink<T> = tokio::sync::mpsc::Sender<T>;

/// Identity every plug-in reports, shown in the panel once it is connected.
pub trait PluginMeta: Send + Sync {
    /// Stable id, also used as `Provenance::source`, e.g. "acme-chat".
    fn id(&self) -> &str;
    /// Human-readable name for the UI, e.g. "Acme Chat".
    fn name(&self) -> &str;
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginKind {
    Chat,
    Execution,
    Depth,
    Newswire,
    Credit,
    Esg,
}

impl PluginKind {
    /// Declaration order, which is also the order `PluginRegistry::status` reports.
    pub const ALL: [PluginKind; 6] = [
        PluginKind::Chat,
        PluginKind::Execution,
        PluginKind::Depth,
        PluginKind::Newswire,
        PluginKind::Credit,
        PluginKind::Esg,
    ];

    /// Same wording as the panel's empty state (src/panels/plugins), so both say the same thing.
    pub fn purpose(self) -> &'static str {
        match self {
            PluginKind::Chat => "Chat and instant messages with other market participants (IB)",
            PluginKind::Execution => "Order entry and execution: accounts, positions and orders",
            PluginKind::Depth => "Level 2 order book",
            PluginKind::Newswire => "Headlines and stories from paid news wires",
            PluginKind::Credit => "Bond lookup by ISIN or CUSIP, bond quotes and credit curves",
            PluginKind::Esg => "ESG scores for a security",
        }
    }

    pub fn needs(self) -> &'static str {
        match self {
            PluginKind::Chat => "Needs a chat service plug-in.",
            PluginKind::Execution => "Needs a broker execution plug-in.",
            PluginKind::Depth => "Needs a depth-data (Level 2) provider.",
            PluginKind::Newswire => "Needs a paid news-wire provider.",
            PluginKind::Credit => "Needs a bonds and credit data provider.",
            PluginKind::Esg => "Needs an ESG data provider.",
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum PluginState {
    NotConnected,
    Connected,
}

/// What the frontend needs to render a plug-in panel's state.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PluginStatus {
    pub kind: PluginKind,
    pub state: PluginState,
    /// The connected implementation's `PluginMeta::id`, `None` while not connected.
    pub provider_id: Option<String>,
    pub provider_name: Option<String>,
    pub purpose: String,
    pub needs: String,
}

/// Holds at most one implementation per plug-in kind. Empty by default: v1 ships none.
#[derive(Default)]
pub struct PluginRegistry {
    chat: Option<Arc<dyn ChatPlugin>>,
    execution: Option<Arc<dyn ExecutionPlugin>>,
    depth: Option<Arc<dyn DepthPlugin>>,
    newswire: Option<Arc<dyn NewsWirePlugin>>,
    credit: Option<Arc<dyn CreditPlugin>>,
    esg: Option<Arc<dyn EsgPlugin>>,
}

/// The error a caller gets for a kind with nothing registered. `NoProvider` (not `MissingKey`)
/// because no key the user could add would fix it; a plug-in has to be installed.
fn not_connected(kind: PluginKind) -> HbtError {
    HbtError::NoProvider(format!(
        "not connected: {} {}",
        kind.purpose(),
        kind.needs()
    ))
}

fn connected<T: ?Sized + PluginMeta>(kind: PluginKind, slot: &Option<Arc<T>>) -> HbtResult<Arc<T>> {
    slot.clone().ok_or_else(|| not_connected(kind))
}

impl PluginRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    pub fn set_chat(&mut self, plugin: Arc<dyn ChatPlugin>) {
        self.chat = Some(plugin);
    }
    pub fn set_execution(&mut self, plugin: Arc<dyn ExecutionPlugin>) {
        self.execution = Some(plugin);
    }
    pub fn set_depth(&mut self, plugin: Arc<dyn DepthPlugin>) {
        self.depth = Some(plugin);
    }
    pub fn set_newswire(&mut self, plugin: Arc<dyn NewsWirePlugin>) {
        self.newswire = Some(plugin);
    }
    pub fn set_credit(&mut self, plugin: Arc<dyn CreditPlugin>) {
        self.credit = Some(plugin);
    }
    pub fn set_esg(&mut self, plugin: Arc<dyn EsgPlugin>) {
        self.esg = Some(plugin);
    }

    pub fn chat(&self) -> HbtResult<Arc<dyn ChatPlugin>> {
        connected(PluginKind::Chat, &self.chat)
    }
    pub fn execution(&self) -> HbtResult<Arc<dyn ExecutionPlugin>> {
        connected(PluginKind::Execution, &self.execution)
    }
    pub fn depth(&self) -> HbtResult<Arc<dyn DepthPlugin>> {
        connected(PluginKind::Depth, &self.depth)
    }
    pub fn newswire(&self) -> HbtResult<Arc<dyn NewsWirePlugin>> {
        connected(PluginKind::Newswire, &self.newswire)
    }
    pub fn credit(&self) -> HbtResult<Arc<dyn CreditPlugin>> {
        connected(PluginKind::Credit, &self.credit)
    }
    pub fn esg(&self) -> HbtResult<Arc<dyn EsgPlugin>> {
        connected(PluginKind::Esg, &self.esg)
    }

    /// `(id, name)` of the connected implementation, if any.
    fn identity(&self, kind: PluginKind) -> Option<(String, String)> {
        fn of<T: ?Sized + PluginMeta>(slot: &Option<Arc<T>>) -> Option<(String, String)> {
            slot.as_deref()
                .map(|p| (p.id().to_owned(), p.name().to_owned()))
        }
        match kind {
            PluginKind::Chat => of(&self.chat),
            PluginKind::Execution => of(&self.execution),
            PluginKind::Depth => of(&self.depth),
            PluginKind::Newswire => of(&self.newswire),
            PluginKind::Credit => of(&self.credit),
            PluginKind::Esg => of(&self.esg),
        }
    }

    pub fn status_of(&self, kind: PluginKind) -> PluginStatus {
        let identity = self.identity(kind);
        let state = if identity.is_some() {
            PluginState::Connected
        } else {
            PluginState::NotConnected
        };
        let (provider_id, provider_name) = identity.unzip();
        PluginStatus {
            kind,
            state,
            provider_id,
            provider_name,
            purpose: kind.purpose().to_owned(),
            needs: kind.needs().to_owned(),
        }
    }

    /// One status per kind, in `PluginKind::ALL` order.
    pub fn status(&self) -> Vec<PluginStatus> {
        PluginKind::ALL.iter().map(|&k| self.status_of(k)).collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Envelope;
    use async_trait::async_trait;
    use serde_json::json;

    #[test]
    fn empty_registry_reports_all_six_not_connected() {
        let statuses = PluginRegistry::new().status();
        let kinds: Vec<_> = statuses.iter().map(|s| s.kind).collect();
        assert_eq!(kinds, PluginKind::ALL);
        for s in &statuses {
            assert_eq!(s.state, PluginState::NotConnected);
            assert_eq!(s.provider_id, None);
            assert_eq!(s.provider_name, None);
            assert!(!s.purpose.is_empty(), "{:?} has no purpose", s.kind);
            assert!(s.needs.starts_with("Needs "), "{:?}: {}", s.kind, s.needs);
        }
    }

    #[test]
    fn getters_on_empty_registry_fail_with_no_provider() {
        let r = PluginRegistry::new();
        let errors = [
            r.chat().err(),
            r.execution().err(),
            r.depth().err(),
            r.newswire().err(),
            r.credit().err(),
            r.esg().err(),
        ];
        for e in errors {
            let e = e.expect("an empty registry must not hand out a plug-in");
            assert_eq!(e.kind(), "no_provider");
            assert!(e.message().starts_with("not connected: "), "{e}");
            assert!(!e.retryable());
        }
    }

    #[test]
    fn kind_wire_strings() {
        let wire: Vec<_> = PluginKind::ALL
            .iter()
            .map(|k| serde_json::to_value(k).unwrap())
            .collect();
        assert_eq!(
            wire,
            [
                json!("chat"),
                json!("execution"),
                json!("depth"),
                json!("newswire"),
                json!("credit"),
                json!("esg")
            ]
        );
    }

    #[test]
    fn status_shape_and_round_trip() {
        let s = PluginRegistry::new().status_of(PluginKind::Depth);
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(
            v,
            json!({
                "kind": "depth",
                "state": "not_connected",
                "provider_id": null,
                "provider_name": null,
                "purpose": "Level 2 order book",
                "needs": "Needs a depth-data (Level 2) provider."
            })
        );
        assert_eq!(serde_json::from_value::<PluginStatus>(v).unwrap(), s);
    }

    /// Only exists to check that registering flips the status; it serves nothing.
    struct UnreachableEsg;

    impl PluginMeta for UnreachableEsg {
        fn id(&self) -> &str {
            "test-esg"
        }
        fn name(&self) -> &str {
            "Test ESG"
        }
    }

    #[async_trait]
    impl EsgPlugin for UnreachableEsg {
        async fn scores(&self, _symbol: &str) -> HbtResult<Envelope<esg::EsgScores>> {
            Err(HbtError::Network("test plug-in has no service".into()))
        }
    }

    #[test]
    fn registering_a_plugin_marks_only_its_kind_connected() {
        let mut r = PluginRegistry::new();
        r.set_esg(Arc::new(UnreachableEsg));
        let esg = r.status_of(PluginKind::Esg);
        assert_eq!(esg.state, PluginState::Connected);
        assert_eq!(esg.provider_id.as_deref(), Some("test-esg"));
        assert_eq!(esg.provider_name.as_deref(), Some("Test ESG"));
        assert!(r.esg().is_ok());
        let others = r
            .status()
            .into_iter()
            .filter(|s| s.kind != PluginKind::Esg)
            .filter(|s| s.state == PluginState::Connected)
            .count();
        assert_eq!(others, 0);
    }

    #[tokio::test]
    async fn connected_plugin_errors_pass_through() {
        let mut r = PluginRegistry::new();
        r.set_esg(Arc::new(UnreachableEsg));
        let err = r.esg().unwrap().scores("AAPL").await.unwrap_err();
        assert_eq!(err.kind(), "network");
    }
}

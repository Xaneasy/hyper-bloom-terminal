//! Data providers: each one adapts a single upstream source to `DataRequest` / `DataResponse`.

pub mod registry;
pub mod yahoo;

use async_trait::async_trait;

use crate::error::HbtResult;
use crate::model::Capability;
use crate::request::{DataRequest, DataResponse};

pub use registry::ProviderRegistry;

#[async_trait]
pub trait Provider: Send + Sync {
    /// Stable id, used in provenance `source` and as the registry key, e.g. "yahoo".
    fn id(&self) -> &'static str;
    /// Human-readable name for the UI, e.g. "Yahoo Finance".
    fn name(&self) -> &'static str;
    fn capabilities(&self) -> &[Capability];
    /// Keychain entry name this provider needs, or `None` if it works without a key.
    fn required_key(&self) -> Option<&'static str> {
        None
    }
    /// Callers pass an already validated request (see `DataRequest::validate`).
    async fn fetch(&self, req: &DataRequest) -> HbtResult<DataResponse>;
}

/// Answers "is this API key stored?" without exposing the key itself, so the registry can gate
/// providers while keys stay in the keychain layer.
pub trait KeyPresence: Send + Sync {
    fn has_key(&self, key_name: &str) -> bool;
}

/// Reports every key as absent. For tests; the app uses the keychain-backed store.
#[derive(Debug, Clone, Copy, Default)]
pub struct NoKeys;

impl KeyPresence for NoKeys {
    fn has_key(&self, _key_name: &str) -> bool {
        false
    }
}

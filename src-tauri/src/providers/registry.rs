use std::sync::Arc;

use crate::error::{HbtError, HbtResult};
use crate::model::{Capability, CapabilityStatus, ProviderStatus};
use crate::providers::{KeyPresence, Provider};

struct Entry {
    provider: Arc<dyn Provider>,
    priority: i32,
}

/// All known providers with their priority. Higher priority is tried first; ties keep
/// registration order so the outcome never depends on hashing or sort instability.
#[derive(Default)]
pub struct ProviderRegistry {
    // Kept in registration order; `sort_by_key` is stable, which gives the tie-break for free.
    entries: Vec<Entry>,
}

impl ProviderRegistry {
    pub fn new() -> Self {
        Self::default()
    }

    /// Adds a provider. Ids must be unique because provenance and status refer to them.
    pub fn register(&mut self, provider: Arc<dyn Provider>, priority: i32) -> HbtResult<()> {
        let id = provider.id();
        if self.entries.iter().any(|e| e.provider.id() == id) {
            return Err(HbtError::Internal(format!(
                "provider {id:?} is already registered"
            )));
        }
        self.entries.push(Entry { provider, priority });
        Ok(())
    }

    /// Providers able to serve `cap` right now, in the order they should be tried.
    pub fn resolve(&self, cap: Capability, keys: &dyn KeyPresence) -> Vec<Arc<dyn Provider>> {
        self.offering(cap)
            .into_iter()
            .filter(|e| key_present(e.provider.as_ref(), keys))
            .map(|e| Arc::clone(&e.provider))
            .collect()
    }

    /// One entry per capability that any registered provider offers, in `Capability` order.
    /// Unlike `resolve`, this lists key-gated providers too, so the UI can say which key to add.
    pub fn status(&self, keys: &dyn KeyPresence) -> Vec<CapabilityStatus> {
        Capability::ALL
            .into_iter()
            .filter_map(|cap| {
                let providers: Vec<ProviderStatus> = self
                    .offering(cap)
                    .into_iter()
                    .map(|e| ProviderStatus {
                        id: e.provider.id().to_string(),
                        name: e.provider.name().to_string(),
                        needs_key: e.provider.required_key().map(str::to_string),
                        key_present: key_present(e.provider.as_ref(), keys),
                    })
                    .collect();
                if providers.is_empty() {
                    return None;
                }
                Some(CapabilityStatus {
                    capability: cap,
                    available: providers.iter().any(|p| p.key_present),
                    providers,
                })
            })
            .collect()
    }

    fn offering(&self, cap: Capability) -> Vec<&Entry> {
        let mut found: Vec<&Entry> = self
            .entries
            .iter()
            .filter(|e| e.provider.capabilities().contains(&cap))
            .collect();
        found.sort_by_key(|e| std::cmp::Reverse(e.priority));
        found
    }
}

fn key_present(provider: &dyn Provider, keys: &dyn KeyPresence) -> bool {
    provider.required_key().is_none_or(|k| keys.has_key(k))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::providers::NoKeys;
    use crate::request::{DataRequest, DataResponse};
    use async_trait::async_trait;

    /// Test-only provider: never returns data, it only exists to exercise ordering and gating.
    struct StubProvider {
        id: &'static str,
        caps: Vec<Capability>,
        key: Option<&'static str>,
    }

    #[async_trait]
    impl Provider for StubProvider {
        fn id(&self) -> &'static str {
            self.id
        }
        fn name(&self) -> &'static str {
            "Stub"
        }
        fn capabilities(&self) -> &[Capability] {
            &self.caps
        }
        fn required_key(&self) -> Option<&'static str> {
            self.key
        }
        async fn fetch(&self, _req: &DataRequest) -> HbtResult<DataResponse> {
            Err(HbtError::Internal("stub provider has no data".into()))
        }
    }

    fn stub(id: &'static str, caps: &[Capability], key: Option<&'static str>) -> Arc<dyn Provider> {
        Arc::new(StubProvider {
            id,
            caps: caps.to_vec(),
            key,
        })
    }

    struct Keys(&'static [&'static str]);

    impl KeyPresence for Keys {
        fn has_key(&self, key_name: &str) -> bool {
            self.0.contains(&key_name)
        }
    }

    fn ids(providers: &[Arc<dyn Provider>]) -> Vec<&'static str> {
        providers.iter().map(|p| p.id()).collect()
    }

    #[test]
    fn resolve_orders_by_priority_desc() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("low", &[Capability::Quote], None), 1)
            .unwrap();
        reg.register(stub("high", &[Capability::Quote], None), 10)
            .unwrap();
        reg.register(stub("mid", &[Capability::Quote], None), 5)
            .unwrap();
        assert_eq!(
            ids(&reg.resolve(Capability::Quote, &NoKeys)),
            ["high", "mid", "low"]
        );
    }

    #[test]
    fn resolve_ties_keep_registration_order() {
        let mut reg = ProviderRegistry::new();
        for id in ["a", "b", "c"] {
            reg.register(stub(id, &[Capability::Bars], None), 0)
                .unwrap();
        }
        reg.register(stub("top", &[Capability::Bars], None), 1)
            .unwrap();
        assert_eq!(
            ids(&reg.resolve(Capability::Bars, &NoKeys)),
            ["top", "a", "b", "c"]
        );
    }

    #[test]
    fn resolve_filters_by_capability() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("quotes", &[Capability::Quote], None), 0)
            .unwrap();
        reg.register(
            stub("both", &[Capability::Quote, Capability::Bars], None),
            0,
        )
        .unwrap();
        assert_eq!(ids(&reg.resolve(Capability::Bars, &NoKeys)), ["both"]);
    }

    #[test]
    fn resolve_skips_providers_missing_their_key() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("keyed", &[Capability::Quote], Some("finnhub")), 10)
            .unwrap();
        reg.register(stub("free", &[Capability::Quote], None), 0)
            .unwrap();
        assert_eq!(ids(&reg.resolve(Capability::Quote, &NoKeys)), ["free"]);
        assert_eq!(
            ids(&reg.resolve(Capability::Quote, &Keys(&["finnhub"]))),
            ["keyed", "free"]
        );
    }

    #[test]
    fn resolve_on_empty_registry_is_empty() {
        assert!(
            ProviderRegistry::new()
                .resolve(Capability::Quote, &NoKeys)
                .is_empty()
        );
    }

    #[test]
    fn duplicate_id_is_rejected() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("yahoo", &[Capability::Quote], None), 0)
            .unwrap();
        let err = reg
            .register(stub("yahoo", &[Capability::Bars], None), 5)
            .unwrap_err();
        assert_eq!(err.kind(), "internal");
        assert_eq!(
            ids(&reg.resolve(Capability::Bars, &NoKeys)),
            Vec::<&str>::new()
        );
    }

    #[test]
    fn status_lists_offered_capabilities_in_order() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("keyed", &[Capability::Bars], Some("polygon")), 10)
            .unwrap();
        reg.register(
            stub("free", &[Capability::Bars, Capability::Quote], None),
            0,
        )
        .unwrap();

        let status = reg.status(&NoKeys);
        assert_eq!(status.len(), 2);

        assert_eq!(status[0].capability, Capability::Quote);
        assert!(status[0].available);
        assert_eq!(status[0].providers.len(), 1);

        let bars = &status[1];
        assert_eq!(bars.capability, Capability::Bars);
        assert!(bars.available);
        assert_eq!(
            bars.providers,
            vec![
                ProviderStatus {
                    id: "keyed".into(),
                    name: "Stub".into(),
                    needs_key: Some("polygon".into()),
                    key_present: false,
                },
                ProviderStatus {
                    id: "free".into(),
                    name: "Stub".into(),
                    needs_key: None,
                    key_present: true,
                },
            ]
        );
    }

    #[test]
    fn status_unavailable_when_only_keyed_providers_lack_keys() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("keyed", &[Capability::Quote], Some("finnhub")), 0)
            .unwrap();
        let status = reg.status(&NoKeys);
        assert_eq!(status.len(), 1);
        assert!(!status[0].available);

        let status = reg.status(&Keys(&["finnhub"]));
        assert!(status[0].available);
        assert!(status[0].providers[0].key_present);
    }

    #[test]
    fn status_omits_capabilities_nobody_offers() {
        assert!(ProviderRegistry::new().status(&NoKeys).is_empty());
    }

    #[tokio::test]
    async fn resolved_provider_is_callable() {
        let mut reg = ProviderRegistry::new();
        reg.register(stub("s", &[Capability::Quote], None), 0)
            .unwrap();
        let p = &reg.resolve(Capability::Quote, &NoKeys)[0];
        let req = DataRequest::Quote {
            symbol: "AAPL".into(),
        };
        assert_eq!(p.fetch(&req).await.unwrap_err().kind(), "internal");
    }
}

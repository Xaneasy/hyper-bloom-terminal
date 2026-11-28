use serde::{Deserialize, Serialize};

/// A kind of data a provider can serve. Declaration order is the display order in
/// `list_capabilities`, which is why this derives `Ord`.
#[derive(Debug, Clone, Copy, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Capability {
    Quote,
    Bars,
}

impl Capability {
    pub const ALL: [Capability; 2] = [Capability::Quote, Capability::Bars];

    pub fn as_str(self) -> &'static str {
        match self {
            Capability::Quote => "quote",
            Capability::Bars => "bars",
        }
    }
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct ProviderStatus {
    pub id: String,
    pub name: String,
    /// Name of the key the provider needs, if any.
    pub needs_key: Option<String>,
    /// True when no key is needed or the needed key is stored.
    pub key_present: bool,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CapabilityStatus {
    pub capability: Capability,
    /// At least one provider for this capability is usable right now.
    pub available: bool,
    pub providers: Vec<ProviderStatus>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn capability_wire_strings() {
        for c in Capability::ALL {
            assert_eq!(serde_json::to_value(c).unwrap(), json!(c.as_str()));
            assert_eq!(
                serde_json::from_value::<Capability>(json!(c.as_str())).unwrap(),
                c
            );
        }
        assert!(Capability::Quote < Capability::Bars);
    }

    #[test]
    fn capability_status_shape_and_round_trip() {
        let s = CapabilityStatus {
            capability: Capability::Bars,
            available: true,
            providers: vec![ProviderStatus {
                id: "yahoo".into(),
                name: "Yahoo Finance".into(),
                needs_key: None,
                key_present: true,
            }],
        };
        let v = serde_json::to_value(&s).unwrap();
        assert_eq!(
            v,
            json!({
                "capability": "bars",
                "available": true,
                "providers": [{"id": "yahoo", "name": "Yahoo Finance", "needs_key": null, "key_present": true}]
            })
        );
        assert_eq!(serde_json::from_value::<CapabilityStatus>(v).unwrap(), s);
    }
}

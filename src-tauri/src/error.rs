//! The one error type the backend returns. Tauri commands reject with its serialized form
//! (`{ kind, message, retryable }`, see docs/CONTRACTS.md), so the frontend can branch on `kind`.

use serde::ser::{Serialize, SerializeStruct, Serializer};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum HbtError {
    #[error("network error: {0}")]
    Network(String),
    #[error("rate limited: {message}")]
    RateLimited {
        message: String,
        retry_after_secs: Option<u64>,
    },
    #[error("not found: {0}")]
    NotFound(String),
    #[error("invalid request: {0}")]
    InvalidRequest(String),
    #[error("parse error: {0}")]
    Parse(String),
    #[error("provider error: {0}")]
    Provider(String),
    #[error("no provider: {0}")]
    NoProvider(String),
    #[error("missing API key: {0}")]
    MissingKey(String),
    #[error("internal error: {0}")]
    Internal(String),
}

pub type HbtResult<T> = Result<T, HbtError>;

impl HbtError {
    /// Stable snake_case tag; must match the `HbtError.kind` union in docs/CONTRACTS.md.
    pub fn kind(&self) -> &'static str {
        match self {
            HbtError::Network(_) => "network",
            HbtError::RateLimited { .. } => "rate_limited",
            HbtError::NotFound(_) => "not_found",
            HbtError::InvalidRequest(_) => "invalid_request",
            HbtError::Parse(_) => "parse",
            HbtError::Provider(_) => "provider",
            HbtError::NoProvider(_) => "no_provider",
            HbtError::MissingKey(_) => "missing_key",
            HbtError::Internal(_) => "internal",
        }
    }

    /// Whether trying again (or the next provider) could succeed. `Provider` covers upstream
    /// 5xx-style failures, which are usually transient; bad input or a missing key never heals.
    pub fn retryable(&self) -> bool {
        matches!(
            self,
            HbtError::Network(_) | HbtError::RateLimited { .. } | HbtError::Provider(_)
        )
    }

    /// The human-readable detail without the kind prefix that `Display` adds.
    pub fn message(&self) -> &str {
        match self {
            HbtError::Network(m)
            | HbtError::NotFound(m)
            | HbtError::InvalidRequest(m)
            | HbtError::Parse(m)
            | HbtError::Provider(m)
            | HbtError::NoProvider(m)
            | HbtError::MissingKey(m)
            | HbtError::Internal(m) => m,
            HbtError::RateLimited { message, .. } => message,
        }
    }
}

impl Serialize for HbtError {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut s = serializer.serialize_struct("HbtError", 3)?;
        s.serialize_field("kind", self.kind())?;
        s.serialize_field("message", self.message())?;
        s.serialize_field("retryable", &self.retryable())?;
        s.end()
    }
}

impl From<serde_json::Error> for HbtError {
    fn from(err: serde_json::Error) -> Self {
        HbtError::Parse(err.to_string())
    }
}

impl From<reqwest::Error> for HbtError {
    fn from(err: reqwest::Error) -> Self {
        if err.is_timeout() {
            HbtError::Network(format!("request timed out: {err}"))
        } else if err.is_decode() {
            HbtError::Parse(err.to_string())
        } else {
            HbtError::Network(err.to_string())
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn all_variants() -> Vec<HbtError> {
        vec![
            HbtError::Network("n".into()),
            HbtError::RateLimited {
                message: "r".into(),
                retry_after_secs: Some(5),
            },
            HbtError::NotFound("nf".into()),
            HbtError::InvalidRequest("ir".into()),
            HbtError::Parse("p".into()),
            HbtError::Provider("pr".into()),
            HbtError::NoProvider("np".into()),
            HbtError::MissingKey("mk".into()),
            HbtError::Internal("i".into()),
        ]
    }

    #[test]
    fn kinds_match_contract() {
        let kinds: Vec<_> = all_variants().iter().map(HbtError::kind).collect();
        assert_eq!(
            kinds,
            [
                "network",
                "rate_limited",
                "not_found",
                "invalid_request",
                "parse",
                "provider",
                "no_provider",
                "missing_key",
                "internal"
            ]
        );
    }

    #[test]
    fn retryable_only_for_transient_kinds() {
        let retryable: Vec<_> = all_variants()
            .iter()
            .filter(|e| e.retryable())
            .map(HbtError::kind)
            .collect();
        assert_eq!(retryable, ["network", "rate_limited", "provider"]);
    }

    #[test]
    fn serializes_to_contract_shape() {
        let v = serde_json::to_value(HbtError::NotFound("no such symbol: ZZZZ".into())).unwrap();
        assert_eq!(
            v,
            json!({"kind": "not_found", "message": "no such symbol: ZZZZ", "retryable": false})
        );

        let v = serde_json::to_value(HbtError::RateLimited {
            message: "slow down".into(),
            retry_after_secs: Some(30),
        })
        .unwrap();
        assert_eq!(
            v,
            json!({"kind": "rate_limited", "message": "slow down", "retryable": true})
        );
    }

    #[test]
    fn display_includes_detail() {
        assert_eq!(
            HbtError::MissingKey("finnhub".into()).to_string(),
            "missing API key: finnhub"
        );
    }

    #[test]
    fn serde_json_error_maps_to_parse() {
        let err = serde_json::from_str::<serde_json::Value>("{not json").unwrap_err();
        assert_eq!(HbtError::from(err).kind(), "parse");
    }
}

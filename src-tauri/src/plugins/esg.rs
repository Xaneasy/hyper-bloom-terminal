//! ESG: environmental, social and governance scores for a security.

use async_trait::async_trait;
use serde::{Deserialize, Serialize};

use super::PluginMeta;
use crate::error::HbtResult;
use crate::model::Envelope;

/// Scores from different vendors aren't comparable, so each result says how to read its numbers.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
pub struct ScoreScale {
    pub min: f64,
    pub max: f64,
    /// False for risk-style scores, where lower is better.
    pub higher_is_better: bool,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EsgScores {
    pub symbol: String,
    pub scale: ScoreScale,
    /// Any score the source doesn't publish for this security is `None`, never zero.
    pub overall: Option<f64>,
    pub environmental: Option<f64>,
    pub social: Option<f64>,
    pub governance: Option<f64>,
    /// The source's controversy level, on its own scale, as text, e.g. "moderate".
    pub controversy: Option<String>,
}

#[async_trait]
pub trait EsgPlugin: PluginMeta {
    async fn scores(&self, symbol: &str) -> HbtResult<Envelope<EsgScores>>;
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn trait_is_object_safe() {
        fn takes(_: Option<Box<dyn EsgPlugin>>) {}
        takes(None);
    }
}

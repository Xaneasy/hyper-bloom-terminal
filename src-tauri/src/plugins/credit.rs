//! Bonds and credit: reference data by ISIN/CUSIP, an issuer's bonds, quotes and curves.

use async_trait::async_trait;
use chrono::NaiveDate;
use serde::{Deserialize, Serialize};

use super::PluginMeta;
use crate::error::HbtResult;
use crate::model::Envelope;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum BondIdScheme {
    Isin,
    Cusip,
}

#[derive(Debug, Clone, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub struct BondId {
    pub scheme: BondIdScheme,
    /// Upper-case, no separators, e.g. a 12-character ISIN.
    pub value: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Bond {
    pub isin: Option<String>,
    pub cusip: Option<String>,
    pub issuer: String,
    /// The issuer's equity ticker, when it has one; how a linked panel finds its bonds.
    pub issuer_symbol: Option<String>,
    /// Annual coupon in percent, e.g. 4.25 means 4.25%. `None` for floaters the source can't fix.
    pub coupon_pct: Option<f64>,
    pub maturity: Option<NaiveDate>,
    pub currency: String,
    pub seniority: Option<String>,
    /// As the source states it, including which agency.
    pub rating: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct BondQuote {
    pub id: BondId,
    /// Clean prices per 100 face.
    pub bid_price: Option<f64>,
    pub ask_price: Option<f64>,
    /// Yields in percent.
    pub bid_yield_pct: Option<f64>,
    pub ask_yield_pct: Option<f64>,
    /// Spread to the source's benchmark, in basis points.
    pub spread_bp: Option<f64>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct CurvePoint {
    pub tenor_years: f64,
    pub yield_pct: f64,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Curve {
    /// The source's curve id, as listed by `CreditPlugin::curves`.
    pub id: String,
    pub name: String,
    pub currency: String,
    /// Ascending by `tenor_years`.
    pub points: Vec<CurvePoint>,
}

#[async_trait]
pub trait CreditPlugin: PluginMeta {
    async fn lookup(&self, id: &BondId) -> HbtResult<Envelope<Bond>>;

    /// Outstanding bonds of the issuer whose equity ticker is `symbol`.
    async fn issuer_bonds(&self, symbol: &str) -> HbtResult<Envelope<Vec<Bond>>>;

    async fn quote(&self, id: &BondId) -> HbtResult<Envelope<BondQuote>>;

    /// Curves this source offers, without points.
    async fn curves(&self) -> HbtResult<Envelope<Vec<Curve>>>;

    async fn curve(&self, curve_id: &str) -> HbtResult<Envelope<Curve>>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trait_is_object_safe() {
        fn takes(_: Option<Box<dyn CreditPlugin>>) {}
        takes(None);
    }

    #[test]
    fn bond_id_shape() {
        let id = BondId {
            scheme: BondIdScheme::Cusip,
            value: "037833DX5".into(),
        };
        let v = serde_json::to_value(&id).unwrap();
        assert_eq!(v, json!({"scheme": "cusip", "value": "037833DX5"}));
        assert_eq!(serde_json::from_value::<BondId>(v).unwrap(), id);
    }
}

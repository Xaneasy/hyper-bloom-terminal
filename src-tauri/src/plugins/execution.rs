//! Order execution (the EMSX equivalent): accounts, positions, order entry and order updates.
//! HBT implements none of it; a broker plug-in owns every order it is handed.

use async_trait::async_trait;
use chrono::{DateTime, Utc};
use serde::{Deserialize, Serialize};

use super::{EventSink, PluginMeta};
use crate::error::HbtResult;
use crate::model::Envelope;

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Side {
    Buy,
    Sell,
    SellShort,
    BuyToCover,
}

/// Prices live on the variant that needs them, so a market order can't carry a stray limit.
#[derive(Debug, Clone, Copy, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OrderType {
    Market,
    Limit { limit_price: f64 },
    Stop { stop_price: f64 },
    StopLimit { stop_price: f64, limit_price: f64 },
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TimeInForce {
    Day,
    /// Good till cancelled.
    Gtc,
    /// Immediate or cancel.
    Ioc,
    /// Fill or kill.
    Fok,
    /// At the opening auction.
    Opg,
    /// At the closing auction.
    Cls,
    /// Good till date.
    Gtd {
        expires_at: DateTime<Utc>,
    },
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum OrderStatus {
    PendingNew,
    New,
    PartiallyFilled,
    Filled,
    PendingCancel,
    Cancelled,
    PendingReplace,
    Replaced,
    Rejected { reason: String },
    Expired,
}

#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct Account {
    pub id: String,
    pub name: String,
    pub currency: String,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Position {
    pub account_id: String,
    pub symbol: String,
    /// Negative for a short position. Fractional for brokers that allow it.
    pub quantity: f64,
    pub avg_cost: Option<f64>,
    pub market_value: Option<f64>,
    pub currency: Option<String>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct OrderRequest {
    pub account_id: String,
    pub symbol: String,
    pub side: Side,
    /// Always positive; direction comes from `side`.
    pub quantity: f64,
    pub order_type: OrderType,
    pub time_in_force: TimeInForce,
    /// Caller-chosen id so a retried place can be deduplicated by the broker.
    pub client_order_id: Option<String>,
}

/// Fields to change on a working order; `None` keeps the current value.
#[derive(Debug, Clone, PartialEq, Default, Serialize, Deserialize)]
pub struct OrderReplace {
    pub quantity: Option<f64>,
    pub order_type: Option<OrderType>,
    pub time_in_force: Option<TimeInForce>,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct Order {
    /// The broker's id.
    pub order_id: String,
    pub client_order_id: Option<String>,
    pub account_id: String,
    pub symbol: String,
    pub side: Side,
    pub quantity: f64,
    pub filled_quantity: f64,
    pub avg_fill_price: Option<f64>,
    pub order_type: OrderType,
    pub time_in_force: TimeInForce,
    pub status: OrderStatus,
    pub updated_at: DateTime<Utc>,
}

#[async_trait]
pub trait ExecutionPlugin: PluginMeta {
    async fn accounts(&self) -> HbtResult<Envelope<Vec<Account>>>;

    async fn positions(&self, account_id: &str) -> HbtResult<Envelope<Vec<Position>>>;

    /// Resolves with the order as the broker acknowledged it. A broker-side rejection is an
    /// `Ok` order with `OrderStatus::Rejected`; `Err` means it may never have reached the broker.
    async fn place_order(&self, order: &OrderRequest) -> HbtResult<Envelope<Order>>;

    async fn cancel_order(&self, order_id: &str) -> HbtResult<Envelope<Order>>;

    async fn replace_order(
        &self,
        order_id: &str,
        changes: &OrderReplace,
    ) -> HbtResult<Envelope<Order>>;

    async fn order(&self, order_id: &str) -> HbtResult<Envelope<Order>>;

    /// Every change to any order in `account_id`, as the full updated `Order`, until the
    /// sink closes. Resolves once the stream is live.
    async fn subscribe_orders(
        &self,
        account_id: &str,
        sink: EventSink<Envelope<Order>>,
    ) -> HbtResult<()>;
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    #[test]
    fn trait_is_object_safe() {
        fn takes(_: Option<Box<dyn ExecutionPlugin>>) {}
        takes(None);
    }

    #[test]
    fn enum_shapes_round_trip() {
        let cases = [
            (
                serde_json::to_value(Side::SellShort).unwrap(),
                json!("sell_short"),
            ),
            (
                serde_json::to_value(OrderType::StopLimit {
                    stop_price: 10.5,
                    limit_price: 10.0,
                })
                .unwrap(),
                json!({"kind": "stop_limit", "stop_price": 10.5, "limit_price": 10.0}),
            ),
            (
                serde_json::to_value(TimeInForce::Gtc).unwrap(),
                json!({"kind": "gtc"}),
            ),
            (
                serde_json::to_value(OrderStatus::Rejected {
                    reason: "halted".into(),
                })
                .unwrap(),
                json!({"kind": "rejected", "reason": "halted"}),
            ),
        ];
        for (got, want) in cases {
            assert_eq!(got, want);
        }
        let tif = TimeInForce::Gtd {
            expires_at: "2026-12-31T21:00:00Z".parse().unwrap(),
        };
        let v = serde_json::to_value(tif).unwrap();
        assert_eq!(
            v,
            json!({"kind": "gtd", "expires_at": "2026-12-31T21:00:00Z"})
        );
        assert_eq!(serde_json::from_value::<TimeInForce>(v).unwrap(), tif);
    }

    #[test]
    fn unknown_order_type_is_rejected() {
        assert!(serde_json::from_value::<OrderType>(json!({"kind": "trailing"})).is_err());
    }
}

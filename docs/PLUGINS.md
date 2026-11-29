# Plug-ins

HBT does not ship chat, broker execution, Level 2 depth, paid news wires, bonds/credit or ESG
data. Each is a Rust trait in `src-tauri/src/plugins/` that a real service can implement later.
Until one is registered, its panel shows an honest "Not connected" state naming what it is for
and what would connect it. The panel reads this from the backend's `list_plugins` command (and
shows "Connected" with the provider's name once one is registered); the static text in
`src/panels/plugins/defs.ts` is the fallback while that loads or if it fails. No panel ever shows made-up data.

| Panel id           | Mnemonics     | Trait             | Source file                                |
| ------------------ | ------------- | ----------------- | ------------------------------------------ |
| `plugin-chat`      | IB, CHAT      | `ChatPlugin`      | `src-tauri/src/plugins/chat.rs`            |
| `plugin-execution` | EMSX, EXEC    | `ExecutionPlugin` | `src-tauri/src/plugins/execution.rs`       |
| `plugin-depth`     | L2, DEPTH     | `DepthPlugin`     | `src-tauri/src/plugins/depth.rs`           |
| `plugin-newswire`  | NEWSWIRE, WIRE | `NewsWirePlugin` | `src-tauri/src/plugins/newswire.rs`        |
| `plugin-credit`    | BOND, CRED    | `CreditPlugin`    | `src-tauri/src/plugins/credit.rs`          |
| `plugin-esg`       | ESG           | `EsgPlugin`       | `src-tauri/src/plugins/esg.rs`             |

## Rules every implementation follows

- Every trait extends `PluginMeta` (`id()`, `name()`). The `id` is also the `Provenance::source`.
- Every value returned or streamed is an `Envelope<T>`: the data plus `Provenance` (source,
  fetched_at, as_of, delayed/real-time). See `docs/CONTRACTS.md`.
- Errors are `HbtError`: a service that is down is `Network` or `Provider`, a bad id is
  `NotFound`. Timestamps are RFC 3339 UTC strings on the wire.
- Streams push into an `EventSink<T>` (a bounded `tokio::sync::mpsc::Sender`). The subscription
  lives until the receiver is dropped: stop when `send` fails or the sink is closed. The method
  resolves once the stream is live.
- Text from a service (chat bodies, story bodies) is plain text. Panels never render it as HTML.
- Enums on the wire are snake_case; tagged enums put `kind` next to their fields.

## The interfaces

### Chat (`ChatPlugin`, IB)

- `conversations() -> Envelope<Vec<Conversation>>`: `{id, title, participants[{id, display_name}], unread, last_message_at}`.
- `messages(conversation_id, before: Option<&str>, limit) -> Envelope<Vec<ChatMessage>>`: newest
  first; `before` is a message id to page back from. `ChatMessage` is `{id, conversation_id, sender, sent_at, body}`.
- `send_message(conversation_id, body) -> Envelope<ChatMessage>`: the message as the service stored it.
- `subscribe(sink: EventSink<Envelope<ChatEvent>>)`: `ChatEvent` is `message`, `conversation_updated` or `presence`.

### Execution (`ExecutionPlugin`, EMSX)

HBT implements no order logic; the broker plug-in owns every order it is handed.

- `accounts() -> Envelope<Vec<Account>>` and `positions(account_id) -> Envelope<Vec<Position>>`.
- `place_order(&OrderRequest) -> Envelope<Order>`. `OrderRequest` has `account_id`, `symbol`,
  `side` (`buy`, `sell`, `sell_short`, `buy_to_cover`), positive `quantity`, `order_type`
  (`market`, `limit`, `stop`, `stop_limit`, with prices on the variant), `time_in_force`
  (`day`, `gtc`, `ioc`, `fok`, `opg`, `cls`, `gtd`) and an optional `client_order_id` for dedup.
  A broker-side rejection is an `Ok` order with status `rejected`; `Err` means it may never have reached the broker.
- `cancel_order(order_id)`, `replace_order(order_id, &OrderReplace)`, `order(order_id)`: all return the updated `Order`.
- `subscribe_orders(account_id, sink: EventSink<Envelope<Order>>)`: the full updated `Order` on every change.

### Level 2 depth (`DepthPlugin`)

- `snapshot(symbol, levels) -> Envelope<BookSnapshot>`: `{symbol, bids, asks, sequence}`, best level
  first on each side; a `BookLevel` is `{price, size, orders, venue}`.
- `subscribe_book(symbol, levels, sink: EventSink<Envelope<BookEvent>>)`: `BookEvent` is
  `snapshot` or `delta` (`{symbol, sequence, changes[{side, level}]}`; size 0 removes a level).
  A stream starts with a snapshot; on a `sequence` gap the plug-in sends a fresh snapshot.

### News wire (`NewsWirePlugin`)

- `headlines(&HeadlineQuery) -> Envelope<Vec<Headline>>`: newest first. The query has `symbols`,
  `wires`, `text`, `since`, `limit`; empty lists mean "any". `Headline` is `{id, wire, headline, published_at, symbols, has_story}`.
- `subscribe_headlines(&HeadlineQuery, sink: EventSink<Envelope<Headline>>)`: new matches only (`limit` and `since` ignored).
- `story(headline_id) -> Envelope<Story>`: `{headline, body}`; `NotFound` for an unknown id or `has_story: false`.

### Bonds and credit (`CreditPlugin`)

- `lookup(&BondId) -> Envelope<Bond>`; `BondId` is `{scheme: "isin" | "cusip", value}`.
- `issuer_bonds(symbol) -> Envelope<Vec<Bond>>`: bonds of the issuer whose equity ticker is `symbol`
  (how a linked panel finds them).
- `quote(&BondId) -> Envelope<BondQuote>`: clean prices per 100, yields in percent, `spread_bp`.
- `curves() -> Envelope<Vec<Curve>>` (no points) and `curve(curve_id) -> Envelope<Curve>` (points ascending by `tenor_years`).

### ESG (`EsgPlugin`)

- `scores(symbol) -> Envelope<EsgScores>`: `{symbol, scale{min, max, higher_is_better}, overall,
  environmental, social, governance, controversy}`. A score the source does not publish is `None`, never zero.

## Registering an implementation

`PluginRegistry` (`src-tauri/src/plugins/mod.rs`) holds at most one implementation per kind and is
empty by default.

```rust
let mut registry = PluginRegistry::new();
registry.set_depth(Arc::new(MyDepthPlugin::new(config)));
```

`registry.status()` returns a `PluginStatus` per kind: `{kind, state: "not_connected" | "connected",
provider_id, provider_name, purpose, needs}`. `registry.depth()` and friends return the plug-in or a
`no_provider` error reading "not connected: ...".

## What the UI does today

All six panels are one shared component (`src/panels/plugins/PluginPanel.tsx`) driven by a table
(`src/panels/plugins/defs.ts`). Their `purpose` and `needs` text repeats `PluginKind::purpose()` and
`needs()` word for word. Today they always render the not-connected state, because v1 ships no
implementations. The `list_plugins` command already returns `registry.status()` to the webview, but
the panels do not read it yet.

Connecting a service is two steps, neither of which changes how the panels are registered or laid out:

1. Implement the trait and call `set_*` on the registry (Rust).
2. Expose the trait calls to the webview as Tauri commands (`list_plugins` already reports status);
   the panel then switches from the empty state to a connected view for that kind. The per-kind
   connected view is the only new UI, and it consumes the `Envelope` shapes above, so provenance
   badges come for free.

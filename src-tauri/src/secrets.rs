//! API keys. Values live only in the OS keychain (or memory, in tests) and in `SecretValue`,
//! which cannot be serialized and redacts itself in `Debug`, so no command result, log line or
//! error message can carry one by accident. Everything else sees presence booleans.

use std::collections::HashMap;
use std::fmt;
use std::sync::{Mutex, MutexGuard};

use serde::{Deserialize, Serialize};

use crate::error::{HbtError, HbtResult};
use crate::providers::KeyPresence;

/// Keychain service name; the Tauri bundle identifier, so entries are easy to find and remove.
pub const KEYCHAIN_SERVICE: &str = "com.hyperbloom.terminal";
/// Real provider keys are 20-60 characters; the cap only stops pasted garbage.
pub const MAX_SECRET_CHARS: usize = 256;

/// Every key the app knows. The snake_case names double as keychain accounts and as the
/// `Provider::required_key()` strings the registry gates on.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum KeyName {
    Finnhub,
    Fred,
    AlpacaKeyId,
    AlpacaSecretKey,
}

impl KeyName {
    /// Display order in Settings.
    pub const ALL: [KeyName; 4] = [
        KeyName::Finnhub,
        KeyName::Fred,
        KeyName::AlpacaKeyId,
        KeyName::AlpacaSecretKey,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            KeyName::Finnhub => "finnhub",
            KeyName::Fred => "fred",
            KeyName::AlpacaKeyId => "alpaca_key_id",
            KeyName::AlpacaSecretKey => "alpaca_secret_key",
        }
    }

    pub fn parse(name: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|k| k.as_str() == name)
    }

    pub fn label(self) -> &'static str {
        match self {
            KeyName::Finnhub => "Finnhub API key",
            KeyName::Fred => "FRED API key",
            KeyName::AlpacaKeyId => "Alpaca API key ID",
            KeyName::AlpacaSecretKey => "Alpaca secret key",
        }
    }

    /// Where to get a free key.
    pub fn help_url(self) -> &'static str {
        match self {
            KeyName::Finnhub => "https://finnhub.io/register",
            KeyName::Fred => "https://fred.stlouisfed.org/docs/api/api_key.html",
            KeyName::AlpacaKeyId | KeyName::AlpacaSecretKey => {
                "https://docs.alpaca.markets/docs/getting-started"
            }
        }
    }
}

impl fmt::Display for KeyName {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str(self.as_str())
    }
}

/// A key value. Deliberately not `Serialize` and not `Clone`-to-string: the only way out is
/// `expose`, which callers use at the moment they build an upstream request.
pub struct SecretValue(String);

impl SecretValue {
    /// Validates user input: trimmed, non-empty, at most `MAX_SECRET_CHARS`, and no inner
    /// whitespace or control characters (no real key has them; they mean a bad paste). Error
    /// messages never include the value.
    pub fn parse(raw: &str) -> HbtResult<Self> {
        let value = raw.trim();
        if value.is_empty() {
            return Err(HbtError::InvalidRequest("the API key is empty".into()));
        }
        let chars = value.chars().count();
        if chars > MAX_SECRET_CHARS {
            return Err(HbtError::InvalidRequest(format!(
                "the API key is {chars} characters; the limit is {MAX_SECRET_CHARS}"
            )));
        }
        if value.chars().any(|c| c.is_whitespace() || c.is_control()) {
            return Err(HbtError::InvalidRequest(
                "the API key must not contain spaces or control characters".into(),
            ));
        }
        Ok(Self(value.to_owned()))
    }

    pub fn expose(&self) -> &str {
        &self.0
    }
}

impl fmt::Debug for SecretValue {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        f.write_str("SecretValue(<redacted>)")
    }
}

/// Storage for API keys. `has` must be cheap: the registry calls it on every query.
pub trait SecretStore: Send + Sync {
    fn get(&self, name: KeyName) -> HbtResult<Option<SecretValue>>;
    fn set(&self, name: KeyName, value: SecretValue) -> HbtResult<()>;
    /// True if a value existed and was removed.
    fn delete(&self, name: KeyName) -> HbtResult<bool>;
    fn has(&self, name: KeyName) -> bool;
}

/// Unknown names (a provider asking for a key this build doesn't model) are absent.
fn has_named(store: &dyn SecretStore, key_name: &str) -> bool {
    KeyName::parse(key_name).is_some_and(|name| store.has(name))
}

/// Locks that only ever guard plain maps stay usable after a panic elsewhere.
fn lock<T>(m: &Mutex<T>) -> MutexGuard<'_, T> {
    m.lock().unwrap_or_else(|e| e.into_inner())
}

/// In-memory store for tests; the app always uses `KeychainSecretStore`.
#[derive(Default)]
pub struct MemorySecretStore {
    values: Mutex<HashMap<KeyName, SecretValue>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl fmt::Debug for MemorySecretStore {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        let mut present: Vec<_> = lock(&self.values).keys().copied().collect();
        present.sort();
        f.debug_struct("MemorySecretStore")
            .field("present", &present)
            .finish()
    }
}

impl SecretStore for MemorySecretStore {
    fn get(&self, name: KeyName) -> HbtResult<Option<SecretValue>> {
        Ok(lock(&self.values)
            .get(&name)
            .map(|v| SecretValue(v.0.clone())))
    }

    fn set(&self, name: KeyName, value: SecretValue) -> HbtResult<()> {
        lock(&self.values).insert(name, value);
        Ok(())
    }

    fn delete(&self, name: KeyName) -> HbtResult<bool> {
        Ok(lock(&self.values).remove(&name).is_some())
    }

    fn has(&self, name: KeyName) -> bool {
        lock(&self.values).contains_key(&name)
    }
}

impl KeyPresence for MemorySecretStore {
    fn has_key(&self, key_name: &str) -> bool {
        has_named(self, key_name)
    }
}

/// The OS credential store (macOS Keychain, Windows Credential Manager, Secret Service) via
/// `keyring`, one entry per key: service `KEYCHAIN_SERVICE`, account `KeyName::as_str()`.
///
/// Presence is cached per key: filled the first time a key is asked about (one keychain read)
/// and updated by every successful set/delete, so the per-query `has` never touches the
/// keychain again. The lock is held across keychain writes so the cache can't disagree with
/// the keychain after concurrent set/delete. Keys changed outside the app are seen on restart.
#[derive(Debug)]
pub struct KeychainSecretStore {
    service: String,
    presence: Mutex<HashMap<KeyName, bool>>,
    /// Serializes cache-miss keychain reads; never held together with a keychain write.
    read_gate: Mutex<()>,
}

impl Default for KeychainSecretStore {
    fn default() -> Self {
        Self::new()
    }
}

impl KeychainSecretStore {
    /// Does no keychain I/O; the platform store is opened on first use.
    pub fn new() -> Self {
        Self::with_service(KEYCHAIN_SERVICE)
    }

    /// A separate service name, so the ignored keychain test can't touch the app's entries.
    pub fn with_service(service: impl Into<String>) -> Self {
        Self {
            service: service.into(),
            presence: Mutex::new(HashMap::new()),
            read_gate: Mutex::new(()),
        }
    }

    /// Fills the presence cache for every key (blocking keychain reads), so later `has` calls
    /// never touch the keychain. Call from a blocking thread at startup.
    pub fn warm_presence(&self) {
        for name in KeyName::ALL {
            self.has(name);
        }
    }

    fn entry(&self, name: KeyName) -> HbtResult<keyring::Entry> {
        keyring::Entry::new(&self.service, name.as_str())
            .map_err(|e| keychain_error("open the keychain entry for", name, &e))
    }

    fn read(&self, name: KeyName) -> HbtResult<Option<SecretValue>> {
        match self.entry(name)?.get_password() {
            // Not re-validated: whatever is stored is what the provider should send.
            Ok(value) => Ok(Some(SecretValue(value))),
            Err(keyring::Error::NoEntry) => Ok(None),
            Err(e) => Err(keychain_error("read", name, &e)),
        }
    }
}

/// `BadEncoding` and `BadDataFormat` carry the raw stored bytes; their `Display` doesn't print
/// them today, but a fixed message keeps that true whatever keyring does later.
fn keychain_error(action: &str, name: KeyName, err: &keyring::Error) -> HbtError {
    let detail = match err {
        keyring::Error::BadEncoding(_) | keyring::Error::BadDataFormat(..) => {
            "the stored value is unreadable".to_owned()
        }
        other => other.to_string(),
    };
    HbtError::Internal(format!(
        "could not {action} {name} in the keychain: {detail}"
    ))
}

impl SecretStore for KeychainSecretStore {
    fn get(&self, name: KeyName) -> HbtResult<Option<SecretValue>> {
        let mut presence = lock(&self.presence);
        let value = self.read(name)?;
        presence.insert(name, value.is_some());
        Ok(value)
    }

    fn set(&self, name: KeyName, value: SecretValue) -> HbtResult<()> {
        let mut presence = lock(&self.presence);
        self.entry(name)?
            .set_password(value.expose())
            .map_err(|e| keychain_error("save", name, &e))?;
        presence.insert(name, true);
        Ok(())
    }

    fn delete(&self, name: KeyName) -> HbtResult<bool> {
        let mut presence = lock(&self.presence);
        let existed = match self.entry(name)?.delete_credential() {
            Ok(()) => true,
            Err(keyring::Error::NoEntry) => false,
            Err(e) => return Err(keychain_error("delete", name, &e)),
        };
        presence.insert(name, false);
        Ok(existed)
    }

    fn has(&self, name: KeyName) -> bool {
        // A failed read (locked keychain, denied prompt) is cached as absent rather than
        // retried on every query; saving the key again in Settings fixes it.
        self.has_with(name, || match self.read(name) {
            Ok(value) => value.is_some(),
            Err(e) => {
                eprintln!("hbt secrets: {}; treating {name} as absent", e.message());
                false
            }
        })
    }
}

impl KeychainSecretStore {
    /// Cache lookup with `read` on a miss. The read runs without the presence lock so a slow or
    /// prompting keychain can't block other callers (app setup warms the cache off the async
    /// workers, see `warm_presence`), but under `read_gate` so concurrent misses for a key don't
    /// each hit the keychain and raise duplicate prompts.
    fn has_with(&self, name: KeyName, read: impl FnOnce() -> bool) -> bool {
        if let Some(&present) = lock(&self.presence).get(&name) {
            return present;
        }
        let _gate = lock(&self.read_gate);
        // Another caller may have filled the cache while this one waited.
        if let Some(&present) = lock(&self.presence).get(&name) {
            return present;
        }
        let present = read();
        // A set/delete may have landed during the read; its entry is newer, so keep it.
        *lock(&self.presence).entry(name).or_insert(present)
    }
}

impl KeyPresence for KeychainSecretStore {
    fn has_key(&self, key_name: &str) -> bool {
        has_named(self, key_name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    const SECRET: &str = "sk_test_9f8e7d6c5b4a";

    #[test]
    fn key_names_serialize_snake_case_and_parse_back() {
        let names: Vec<_> = KeyName::ALL.iter().map(|k| k.as_str()).collect();
        assert_eq!(
            names,
            ["finnhub", "fred", "alpaca_key_id", "alpaca_secret_key"]
        );
        for name in KeyName::ALL {
            assert_eq!(serde_json::to_value(name).unwrap(), json!(name.as_str()));
            assert_eq!(
                serde_json::from_value::<KeyName>(json!(name.as_str())).unwrap(),
                name
            );
            assert_eq!(KeyName::parse(name.as_str()), Some(name));
            assert!(!name.label().is_empty());
            assert!(name.help_url().starts_with("https://"));
        }
        assert_eq!(KeyName::parse("Finnhub"), None);
        assert_eq!(KeyName::parse("alpaca"), None);
        assert!(serde_json::from_value::<KeyName>(json!("polygon")).is_err());
    }

    #[test]
    fn parse_trims_and_accepts_the_limit() {
        assert_eq!(
            SecretValue::parse(&format!("  {SECRET}\n"))
                .unwrap()
                .expose(),
            SECRET
        );
        let at_limit = "k".repeat(MAX_SECRET_CHARS);
        assert!(SecretValue::parse(&at_limit).is_ok());
        // The limit counts characters, not bytes.
        assert!(SecretValue::parse(&"é".repeat(MAX_SECRET_CHARS)).is_ok());
    }

    #[test]
    fn parse_rejects_bad_values_without_echoing_them() {
        let over = format!("{SECRET}{}", "k".repeat(MAX_SECRET_CHARS));
        let inner_space = format!("{SECRET} {SECRET}");
        let inner_tab = format!("{SECRET}\t{SECRET}");
        let control = format!("{SECRET}\u{7}");
        let nbsp = format!("{SECRET}\u{a0}{SECRET}");
        for bad in [
            "",
            "   ",
            "\n\t",
            over.as_str(),
            inner_space.as_str(),
            inner_tab.as_str(),
            control.as_str(),
            nbsp.as_str(),
        ] {
            let err = SecretValue::parse(bad).unwrap_err();
            assert_eq!(err.kind(), "invalid_request", "{bad:?}");
            assert!(!err.message().contains(SECRET), "{}", err.message());
            let wire = serde_json::to_string(&err).unwrap();
            assert!(!wire.contains(SECRET), "{wire}");
        }
    }

    #[test]
    fn debug_never_prints_the_value() {
        let value = SecretValue::parse(SECRET).unwrap();
        assert_eq!(format!("{value:?}"), "SecretValue(<redacted>)");

        let store = MemorySecretStore::new();
        store.set(KeyName::Fred, value).unwrap();
        let debug = format!("{store:?}");
        assert!(!debug.contains(SECRET), "{debug}");
        assert!(debug.contains("Fred"), "{debug}");

        let keychain = KeychainSecretStore::with_service("test");
        assert!(!format!("{keychain:?}").contains(SECRET));
    }

    #[test]
    fn memory_store_set_get_delete() {
        let store = MemorySecretStore::new();
        assert!(!store.has(KeyName::Finnhub));
        assert!(store.get(KeyName::Finnhub).unwrap().is_none());

        store
            .set(KeyName::Finnhub, SecretValue::parse(SECRET).unwrap())
            .unwrap();
        assert!(store.has(KeyName::Finnhub));
        assert!(!store.has(KeyName::Fred));
        assert_eq!(
            store.get(KeyName::Finnhub).unwrap().unwrap().expose(),
            SECRET
        );

        assert!(store.delete(KeyName::Finnhub).unwrap());
        assert!(!store.delete(KeyName::Finnhub).unwrap());
        assert!(!store.has(KeyName::Finnhub));
    }

    #[test]
    fn key_presence_follows_the_store() {
        let store = MemorySecretStore::new();
        let presence: &dyn KeyPresence = &store;
        assert!(!presence.has_key("alpaca_key_id"));
        store
            .set(KeyName::AlpacaKeyId, SecretValue::parse(SECRET).unwrap())
            .unwrap();
        assert!(presence.has_key("alpaca_key_id"));
        assert!(!presence.has_key("alpaca_secret_key"));
        assert!(!presence.has_key("unknown_provider"));
        store.delete(KeyName::AlpacaKeyId).unwrap();
        assert!(!presence.has_key("alpaca_key_id"));
    }

    #[test]
    fn concurrent_cache_misses_read_the_keychain_once() {
        use std::sync::atomic::{AtomicUsize, Ordering};
        let store = KeychainSecretStore::with_service("com.hyperbloom.terminal.unused");
        let reads = AtomicUsize::new(0);
        std::thread::scope(|s| {
            for _ in 0..8 {
                s.spawn(|| {
                    let present = store.has_with(KeyName::Fred, || {
                        reads.fetch_add(1, Ordering::SeqCst);
                        std::thread::sleep(std::time::Duration::from_millis(50));
                        true
                    });
                    assert!(present);
                });
            }
        });
        assert_eq!(reads.load(Ordering::SeqCst), 1);
    }

    #[test]
    fn a_set_during_a_slow_read_wins() {
        let store = KeychainSecretStore::with_service("com.hyperbloom.terminal.unused");
        let present = store.has_with(KeyName::Fred, || {
            // Stands in for a set() that lands while the keychain read is in flight.
            lock(&store.presence).insert(KeyName::Fred, true);
            false
        });
        assert!(present);
    }

    /// Touches the real OS keychain, which on macOS can show a prompt and hang an unattended
    /// run. Run by hand: `cargo test --manifest-path src-tauri/Cargo.toml keychain_round_trip
    /// -- --ignored`. Uses its own service name so the app's entries are never touched.
    #[test]
    #[ignore = "uses the real OS keychain"]
    fn keychain_round_trip() {
        let store = KeychainSecretStore::with_service("com.hyperbloom.terminal.test");
        store.delete(KeyName::Fred).unwrap();
        assert!(!store.has(KeyName::Fred));
        store
            .set(KeyName::Fred, SecretValue::parse(SECRET).unwrap())
            .unwrap();
        assert!(store.has(KeyName::Fred));
        assert_eq!(store.get(KeyName::Fred).unwrap().unwrap().expose(), SECRET);
        // A fresh store (empty cache) reads presence from the keychain.
        let fresh = KeychainSecretStore::with_service("com.hyperbloom.terminal.test");
        assert!(fresh.has(KeyName::Fred));
        assert!(store.delete(KeyName::Fred).unwrap());
        assert!(!store.has(KeyName::Fred));
        assert!(!store.delete(KeyName::Fred).unwrap());
    }
}

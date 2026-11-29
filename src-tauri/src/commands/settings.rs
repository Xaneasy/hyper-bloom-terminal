//! Settings and API-key commands. Keys go in through `set_api_key` and are never read back out:
//! every command here returns presence booleans or non-secret settings only.
//!
//! Provider gating needs no explicit refresh: the registry asks the same store (as
//! `KeyPresence`) on every query and capability listing, so a saved key counts immediately.
//! The commands still emit `hbt://capabilities-changed` so open windows re-list capabilities.

use std::sync::Arc;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State, WebviewWindow};

use crate::error::{HbtError, HbtResult};
use crate::secrets::{KeyName, SecretStore, SecretValue};
use crate::settings::{SETTINGS_FILE, Settings, SettingsPatch, SettingsState, SettingsStore};
use crate::windows::popout::ensure_main_window;

/// Sent to every window, no payload. Keep in sync with src/lib/useCapabilities.ts.
pub const CAPABILITIES_CHANGED_EVENT: &str = "hbt://capabilities-changed";

/// Managed state: the app's secret store (keychain at runtime, memory in tests).
pub struct SecretsState(pub Arc<dyn SecretStore>);

/// What the frontend may know about a key: never its value.
#[derive(Debug, Clone, PartialEq, Eq, Serialize)]
pub struct KeyStatus {
    pub name: KeyName,
    pub label: &'static str,
    pub help_url: &'static str,
    pub present: bool,
}

pub fn key_statuses(store: &dyn SecretStore) -> Vec<KeyStatus> {
    KeyName::ALL
        .into_iter()
        .map(|name| KeyStatus {
            name,
            label: name.label(),
            help_url: name.help_url(),
            present: store.has(name),
        })
        .collect()
}

pub fn store_key(store: &dyn SecretStore, name: KeyName, value: &str) -> HbtResult<Vec<KeyStatus>> {
    store.set(name, SecretValue::parse(value)?)?;
    Ok(key_statuses(store))
}

pub fn remove_key(store: &dyn SecretStore, name: KeyName) -> HbtResult<Vec<KeyStatus>> {
    store.delete(name)?;
    Ok(key_statuses(store))
}

fn notify_capabilities_changed(app: &AppHandle) {
    // The key is already saved; a failed notification only means windows refresh late.
    if let Err(e) = app.emit(CAPABILITIES_CHANGED_EVENT, ()) {
        eprintln!("hbt settings: could not emit {CAPABILITIES_CHANGED_EVENT}: {e}");
    }
}

/// Keychain calls block (and on macOS may wait on a prompt), so they run off the async runtime.
async fn blocking<T: Send + 'static>(
    f: impl FnOnce() -> HbtResult<T> + Send + 'static,
) -> HbtResult<T> {
    tauri::async_runtime::spawn_blocking(f)
        .await
        .map_err(|e| HbtError::Internal(format!("settings task failed: {e}")))?
}

#[tauri::command]
pub async fn key_status(secrets: State<'_, SecretsState>) -> Result<Vec<KeyStatus>, HbtError> {
    let store = Arc::clone(&secrets.0);
    blocking(move || Ok(key_statuses(store.as_ref()))).await
}

#[tauri::command]
pub async fn set_api_key(
    app: AppHandle,
    caller: WebviewWindow,
    secrets: State<'_, SecretsState>,
    name: KeyName,
    value: String,
) -> Result<Vec<KeyStatus>, HbtError> {
    ensure_main_window(caller.label())?;
    let store = Arc::clone(&secrets.0);
    let statuses = blocking(move || store_key(store.as_ref(), name, &value)).await?;
    notify_capabilities_changed(&app);
    Ok(statuses)
}

#[tauri::command]
pub async fn delete_api_key(
    app: AppHandle,
    caller: WebviewWindow,
    secrets: State<'_, SecretsState>,
    name: KeyName,
) -> Result<Vec<KeyStatus>, HbtError> {
    ensure_main_window(caller.label())?;
    let store = Arc::clone(&secrets.0);
    let statuses = blocking(move || remove_key(store.as_ref(), name)).await?;
    notify_capabilities_changed(&app);
    Ok(statuses)
}

/// Runs `f` on the settings file under the lock, loading it on first use.
fn with_settings<T>(
    app: &AppHandle,
    f: impl FnOnce(&mut SettingsStore) -> HbtResult<T>,
) -> HbtResult<T> {
    let state = app.state::<SettingsState>();
    let mut guard = state.store.lock().unwrap_or_else(|e| e.into_inner());
    let store = match &mut *guard {
        Some(store) => store,
        slot @ None => {
            let dir = app.path().app_data_dir().map_err(|e| {
                HbtError::Internal(format!("could not resolve the app data dir: {e}"))
            })?;
            slot.insert(SettingsStore::open(dir.join(SETTINGS_FILE))?)
        }
    };
    f(store)
}

#[tauri::command]
pub async fn get_settings(app: AppHandle) -> Result<Settings, HbtError> {
    with_settings(&app, |s| Ok(s.get()))
}

#[tauri::command]
pub async fn update_settings(
    app: AppHandle,
    caller: WebviewWindow,
    patch: SettingsPatch,
) -> Result<Settings, HbtError> {
    ensure_main_window(caller.label())?;
    with_settings(&app, |s| s.update(patch))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::Capability;
    use crate::providers::{Provider, ProviderRegistry};
    use crate::request::{DataRequest, DataResponse};
    use crate::secrets::MemorySecretStore;
    use crate::service::DataService;
    use serde_json::json;

    const SECRET: &str = "fh_live_Zx81QpLm0aaVv3";

    fn status_of(statuses: &[KeyStatus], name: KeyName) -> bool {
        statuses.iter().find(|s| s.name == name).unwrap().present
    }

    #[test]
    fn key_status_shape_matches_the_frontend_contract() {
        let store = MemorySecretStore::new();
        let v = serde_json::to_value(key_statuses(&store)).unwrap();
        assert_eq!(
            v[0],
            json!({
                "name": "finnhub",
                "label": "Finnhub API key",
                "help_url": "https://finnhub.io/register",
                "present": false
            })
        );
        let names: Vec<_> = v
            .as_array()
            .unwrap()
            .iter()
            .map(|k| k["name"].clone())
            .collect();
        assert_eq!(
            names,
            ["finnhub", "fred", "alpaca_key_id", "alpaca_secret_key"]
        );
    }

    struct Keyed;

    #[async_trait::async_trait]
    impl Provider for Keyed {
        fn id(&self) -> &'static str {
            "keyed"
        }
        fn name(&self) -> &'static str {
            "Keyed"
        }
        fn capabilities(&self) -> &[Capability] {
            &[Capability::Quote]
        }
        fn required_key(&self) -> Option<&'static str> {
            Some("finnhub")
        }
        async fn fetch(&self, _req: &DataRequest) -> HbtResult<DataResponse> {
            Err(HbtError::Network("test provider has no service".into()))
        }
    }

    fn quote_available(svc: &DataService) -> bool {
        svc.capabilities()
            .iter()
            .find(|c| c.capability == Capability::Quote)
            .is_some_and(|c| c.available)
    }

    #[test]
    fn saving_and_removing_a_key_changes_capabilities_live() {
        let store = Arc::new(MemorySecretStore::new());
        let mut registry = ProviderRegistry::new();
        registry.register(Arc::new(Keyed), 10).unwrap();
        let svc = DataService::new(registry, store.clone());
        assert!(!quote_available(&svc));
        store_key(store.as_ref(), KeyName::Finnhub, SECRET).unwrap();
        assert!(quote_available(&svc));
        remove_key(store.as_ref(), KeyName::Finnhub).unwrap();
        assert!(!quote_available(&svc));
    }

    #[test]
    fn set_and_delete_flip_presence() {
        let store = Arc::new(MemorySecretStore::new());
        assert!(!status_of(&key_statuses(store.as_ref()), KeyName::Finnhub));

        let after = store_key(store.as_ref(), KeyName::Finnhub, &format!(" {SECRET}\n")).unwrap();
        assert!(status_of(&after, KeyName::Finnhub));
        assert!(!status_of(&after, KeyName::Fred));
        // What the provider would send is the trimmed value, in the store only.
        assert_eq!(
            store.get(KeyName::Finnhub).unwrap().unwrap().expose(),
            SECRET
        );

        let after = remove_key(store.as_ref(), KeyName::Finnhub).unwrap();
        assert!(!status_of(&after, KeyName::Finnhub));
        // Deleting an absent key is fine.
        assert!(remove_key(store.as_ref(), KeyName::Finnhub).is_ok());
    }

    #[test]
    fn no_command_output_contains_the_secret() {
        let store = Arc::new(MemorySecretStore::new());
        let svc = DataService::new(ProviderRegistry::new(), store.clone());
        let settings_dir = tempfile::tempdir().unwrap();
        let mut settings = SettingsStore::open(settings_dir.path().join(SETTINGS_FILE)).unwrap();

        let json = |v: &dyn erased_serde_free::Json| v.json();
        // Success path.
        let mut outputs: Vec<String> = vec![
            json(&store_key(store.as_ref(), KeyName::Finnhub, SECRET).unwrap()),
            json(&key_statuses(store.as_ref())),
            json(&settings.update(SettingsPatch::default()).unwrap()),
            json(&svc.capabilities()),
        ];
        // Error paths: values containing the secret that fail validation, and a debug view.
        for bad in [
            format!("{SECRET} {SECRET}"),
            format!("{SECRET}\u{7}"),
            format!("{SECRET}{}", "k".repeat(300)),
        ] {
            let err = store_key(store.as_ref(), KeyName::Fred, &bad).unwrap_err();
            outputs.push(serde_json::to_string(&err).unwrap());
            outputs.push(format!("{err} {err:?}"));
        }
        outputs.push(format!("{store:?}"));
        outputs.push(
            serde_json::to_string(
                &settings
                    .update(SettingsPatch {
                        edgar_contact: Some(Some(SECRET.into())),
                    })
                    .unwrap_err(),
            )
            .unwrap(),
        );

        assert!(!status_of(&key_statuses(store.as_ref()), KeyName::Fred));
        for out in &outputs {
            assert!(!out.contains(SECRET), "secret leaked in: {out}");
        }
        assert!(outputs.len() >= 9);
    }

    /// Lets the leak test record differently typed command results in one list.
    mod erased_serde_free {
        pub trait Json {
            fn json(&self) -> String;
        }
        impl<T: serde::Serialize> Json for T {
            fn json(&self) -> String {
                serde_json::to_string(self).unwrap()
            }
        }
    }
}

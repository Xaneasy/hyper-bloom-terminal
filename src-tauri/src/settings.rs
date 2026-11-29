//! Non-secret settings, persisted as one JSON file in the app data dir. API keys are not here:
//! they live in the OS keychain (`secrets.rs`) and never touch a file.
//!
//! Written by Rust only (atomic temp file + rename, like the layouts file), so the webview
//! needs no store-plugin permission.

use std::fs;
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::{Deserialize, Deserializer, Serialize};

use crate::commands::layout::write_atomically;
use crate::error::{HbtError, HbtResult};

/// Inside the app data dir.
pub const SETTINGS_FILE: &str = "settings.json";
/// The longest valid email address (RFC 5321).
pub const MAX_EMAIL_CHARS: usize = 254;

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub struct Settings {
    /// Contact email for the SEC EDGAR User-Agent, which SEC requires of automated clients.
    pub edgar_contact: Option<String>,
    /// Local API port (default `DEFAULT_API_PORT`). Edited in the file only; read at startup.
    #[serde(skip_serializing_if = "Option::is_none")]
    pub api_port: Option<u16>,
}

/// The local API's port when `api_port` is unset (docs/CONTRACTS.md, Local API).
pub const DEFAULT_API_PORT: u16 = 8765;

/// Absent field = unchanged; `null` or `""` = clear.
#[derive(Debug, Clone, Default, PartialEq, Eq, Deserialize)]
pub struct SettingsPatch {
    #[serde(default, deserialize_with = "present_or_null")]
    pub edgar_contact: Option<Option<String>>,
}

/// Tells "field absent" (`None`, via `default`) from "field is null" (`Some(None)`).
fn present_or_null<'de, D: Deserializer<'de>>(d: D) -> Result<Option<Option<String>>, D::Error> {
    Option::<String>::deserialize(d).map(Some)
}

/// Checks the shape of an email without pretending to verify it: one `@`, a local part, a
/// dotted domain, no spaces or control characters. Returns the trimmed address.
pub fn validate_email(raw: &str) -> HbtResult<String> {
    let email = raw.trim();
    let bad = |why: &str| HbtError::InvalidRequest(format!("not a valid email address: {why}"));
    if email.chars().count() > MAX_EMAIL_CHARS {
        return Err(bad("too long"));
    }
    if email.chars().any(|c| c.is_whitespace() || c.is_control()) {
        return Err(bad("contains spaces or control characters"));
    }
    let (local, domain) = email.split_once('@').ok_or_else(|| bad("missing the @"))?;
    if local.is_empty() || domain.contains('@') {
        return Err(bad("expected name@example.com"));
    }
    let labels: Vec<&str> = domain.split('.').collect();
    if labels.len() < 2 || labels.iter().any(|l| l.is_empty()) {
        return Err(bad("the domain needs a dot, as in example.com"));
    }
    Ok(email.to_owned())
}

/// The settings file, cached in memory; a failed write leaves both file and cache unchanged.
#[derive(Debug)]
pub struct SettingsStore {
    path: PathBuf,
    current: Settings,
}

impl SettingsStore {
    /// A missing file is the defaults. An unreadable or invalid one is moved aside (logged) and
    /// replaced by the defaults on the next write, so a bad file never blocks the app and is
    /// never silently destroyed.
    pub fn open(path: impl Into<PathBuf>) -> HbtResult<Self> {
        let path = path.into();
        let current = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice(&bytes) {
                Ok(settings) => settings,
                Err(e) => {
                    let aside = move_aside(&path)?;
                    eprintln!(
                        "hbt settings: {} is not valid ({e}); kept as {} and starting from defaults",
                        path.display(),
                        aside.display()
                    );
                    Settings::default()
                }
            },
            Err(e) if e.kind() == std::io::ErrorKind::NotFound => Settings::default(),
            Err(e) => {
                return Err(HbtError::Internal(format!(
                    "could not read the settings file {}: {e}",
                    path.display()
                )));
            }
        };
        Ok(Self { path, current })
    }

    pub fn get(&self) -> Settings {
        self.current.clone()
    }

    /// Applies `patch` after validating all of it; nothing changes if any field is invalid.
    pub fn update(&mut self, patch: SettingsPatch) -> HbtResult<Settings> {
        let mut next = self.current.clone();
        if let Some(contact) = patch.edgar_contact {
            next.edgar_contact = match contact.as_deref().map(str::trim) {
                None | Some("") => None,
                Some(email) => Some(validate_email(email)?),
            };
        }
        if next != self.current {
            let bytes = serde_json::to_vec_pretty(&next)?;
            write_atomically(&self.path, &bytes).map_err(|e| {
                HbtError::Internal(format!(
                    "could not write the settings file {}: {e}",
                    self.path.display()
                ))
            })?;
            self.current = next;
        }
        Ok(self.current.clone())
    }
}

fn move_aside(path: &Path) -> HbtResult<PathBuf> {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".corrupt-{stamp}"));
    let aside = path.with_file_name(name);
    fs::rename(path, &aside).map_err(|e| {
        HbtError::Internal(format!(
            "the settings file {} is not valid and could not be moved aside: {e}",
            path.display()
        ))
    })?;
    Ok(aside)
}

/// Loaded on first use, because the app data dir is only known from a running app. A failed
/// load leaves it empty so the next command retries.
#[derive(Debug, Default)]
pub struct SettingsState {
    pub(crate) store: Mutex<Option<SettingsStore>>,
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn patch(v: serde_json::Value) -> SettingsPatch {
        serde_json::from_value(v).unwrap()
    }

    #[test]
    fn patch_tells_absent_from_null() {
        assert_eq!(patch(json!({})).edgar_contact, None);
        assert_eq!(
            patch(json!({"edgar_contact": null})).edgar_contact,
            Some(None)
        );
        assert_eq!(
            patch(json!({"edgar_contact": "a@b.co"})).edgar_contact,
            Some(Some("a@b.co".into()))
        );
    }

    #[test]
    fn email_validation() {
        assert_eq!(
            validate_email("  me@example.com ").unwrap(),
            "me@example.com"
        );
        for bad in [
            "",
            "me",
            "me@",
            "@example.com",
            "me@example",
            "me@@example.com",
            "me@exa mple.com",
            "me@example..com",
            "me@.com",
            "me@example.",
            "a@b@c.com",
        ] {
            assert_eq!(
                validate_email(bad).unwrap_err().kind(),
                "invalid_request",
                "{bad:?}"
            );
        }
        let long = format!("{}@example.com", "a".repeat(MAX_EMAIL_CHARS));
        assert!(validate_email(&long).is_err());
    }

    #[test]
    fn api_port_is_read_from_the_file_and_kept_by_updates() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        std::fs::write(&path, r#"{"api_port": 9001}"#).unwrap();
        let mut store = SettingsStore::open(&path).unwrap();
        assert_eq!(store.get().api_port, Some(9001));
        store
            .update(patch(json!({"edgar_contact": "me@example.com"})))
            .unwrap();
        assert_eq!(
            SettingsStore::open(&path).unwrap().get().api_port,
            Some(9001)
        );
        // Unset stays out of the JSON, so the settings command's shape is unchanged.
        assert_eq!(
            serde_json::to_value(Settings::default()).unwrap(),
            json!({"edgar_contact": null})
        );
    }

    #[test]
    fn set_persist_clear_and_reload() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        let mut store = SettingsStore::open(&path).unwrap();
        assert_eq!(store.get(), Settings::default());

        let s = store
            .update(patch(json!({"edgar_contact": " me@example.com "})))
            .unwrap();
        assert_eq!(s.edgar_contact.as_deref(), Some("me@example.com"));
        assert_eq!(
            SettingsStore::open(&path)
                .unwrap()
                .get()
                .edgar_contact
                .as_deref(),
            Some("me@example.com")
        );

        // Absent leaves it alone; "" and null clear it.
        assert!(
            store
                .update(patch(json!({})))
                .unwrap()
                .edgar_contact
                .is_some()
        );
        assert!(
            store
                .update(patch(json!({"edgar_contact": ""})))
                .unwrap()
                .edgar_contact
                .is_none()
        );
        store
            .update(patch(json!({"edgar_contact": "me@example.com"})))
            .unwrap();
        assert!(
            store
                .update(patch(json!({"edgar_contact": null})))
                .unwrap()
                .edgar_contact
                .is_none()
        );
        assert!(
            SettingsStore::open(&path)
                .unwrap()
                .get()
                .edgar_contact
                .is_none()
        );
    }

    #[test]
    fn invalid_update_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        let mut store = SettingsStore::open(&path).unwrap();
        store
            .update(patch(json!({"edgar_contact": "me@example.com"})))
            .unwrap();
        let err = store
            .update(patch(json!({"edgar_contact": "nope"})))
            .unwrap_err();
        assert_eq!(err.kind(), "invalid_request");
        assert_eq!(store.get().edgar_contact.as_deref(), Some("me@example.com"));
        assert_eq!(
            SettingsStore::open(&path)
                .unwrap()
                .get()
                .edgar_contact
                .as_deref(),
            Some("me@example.com")
        );
    }

    #[test]
    fn corrupt_file_is_moved_aside_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(SETTINGS_FILE);
        fs::write(&path, b"{ not json").unwrap();
        let store = SettingsStore::open(&path).unwrap();
        assert_eq!(store.get(), Settings::default());
        assert!(!path.exists());
        let kept: Vec<_> = fs::read_dir(dir.path())
            .unwrap()
            .map(|e| e.unwrap().file_name().to_string_lossy().into_owned())
            .filter(|n| n.contains(".corrupt-"))
            .collect();
        assert_eq!(kept.len(), 1);
    }

    #[test]
    fn failed_write_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let blocker = dir.path().join("blocker");
        let mut store = SettingsStore::open(blocker.join(SETTINGS_FILE)).unwrap();
        // The parent "directory" becomes a file, so the write cannot land.
        fs::write(&blocker, b"x").unwrap();
        let err = store
            .update(patch(json!({"edgar_contact": "me@example.com"})))
            .unwrap_err();
        assert_eq!(err.kind(), "internal");
        assert_eq!(store.get(), Settings::default());
    }
}

//! Saved layouts. The webview has no store-plugin permission (the plugin's commands would let it
//! read and write any path), so it reaches the one layouts file only through these commands.
//!
//! The file is read and written here directly rather than through tauri-plugin-store: the
//! plugin broadcasts every `set`/`delete` as `store://change` to every webview, which would hand
//! each layout to pop-outs that may not read it. The format is still the plugin's (a top-level
//! object of key to value, `serde_json::to_vec_pretty`), so layouts saved before keep loading.

use std::collections::BTreeMap;
use std::fs;
use std::io::{self, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;

use serde::Serialize;
use serde_json::Value;
use tauri::{AppHandle, Manager, State, WebviewWindow};

use crate::error::{HbtError, HbtResult};
use crate::windows::popout::ensure_main_window;

/// Inside the app data dir; the same name the store plugin (and before it the frontend) used.
pub const LAYOUTS_FILE: &str = "layouts.json";
/// Real keys are under 50 chars (`named:` + a 40-char name, or a backup key with a timestamp).
pub const MAX_LAYOUT_KEY_CHARS: usize = 64;
/// Real layouts are a few KB; the cap only stops a runaway value from bloating the file.
pub const MAX_LAYOUT_VALUE_BYTES: usize = 1024 * 1024;

/// The autosave slot (src/workspace/layoutStore.ts).
const CURRENT_KEY: &str = "current";
const NAMED_PREFIX: &str = "named:";
/// Key prefixes layoutStore.ts writes: named layouts and backups of an unreadable autosave.
const KEY_PREFIXES: [&str; 2] = [NAMED_PREFIX, "current.unreadable-"];

/// Result of `layout_get` when the key exists. Wrapped so a stored `null` stays distinct from a
/// missing key, which the command returns as `null`.
#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct StoredLayout {
    pub value: Value,
}

fn check_key_length(key: &str) -> HbtResult<()> {
    let chars = key.chars().count();
    if chars > MAX_LAYOUT_KEY_CHARS {
        return Err(HbtError::InvalidRequest(format!(
            "layout key is {chars} characters; the limit is {MAX_LAYOUT_KEY_CHARS}"
        )));
    }
    Ok(())
}

/// The rule for keys being written.
pub fn validate_layout_key(key: &str) -> HbtResult<()> {
    check_key_length(key)?;
    let known = key == CURRENT_KEY
        || KEY_PREFIXES
            .iter()
            .any(|p| key.strip_prefix(p).is_some_and(|rest| !rest.is_empty()));
    if !known || key.chars().any(char::is_control) {
        return Err(HbtError::InvalidRequest(format!(
            "{key:?} is not a layout key"
        )));
    }
    Ok(())
}

/// The rule for keys being read or deleted. Older builds allowed control characters in names,
/// so a layout key already in the file stays reachable as long as it has a layout prefix;
/// otherwise the write rule applies.
fn validate_existing_key(key: &str, file: &LayoutFile) -> HbtResult<()> {
    check_key_length(key)?;
    let legacy = (key.starts_with(NAMED_PREFIX) || key.starts_with(CURRENT_KEY))
        && file.entries.contains_key(key);
    if legacy {
        Ok(())
    } else {
        validate_layout_key(key)
    }
}

pub fn validate_layout_value(value: &Value) -> HbtResult<()> {
    let bytes = serde_json::to_vec(value)?.len();
    if bytes > MAX_LAYOUT_VALUE_BYTES {
        return Err(HbtError::InvalidRequest(format!(
            "layout is {bytes} bytes; the limit is {MAX_LAYOUT_VALUE_BYTES}"
        )));
    }
    Ok(())
}

/// The layouts file, cached in memory. Every mutation writes the whole file atomically before
/// it touches the cache, so the cache only ever holds what is on disk.
#[derive(Debug)]
pub struct LayoutFile {
    path: PathBuf,
    entries: BTreeMap<String, Value>,
}

impl LayoutFile {
    /// Loads `path`; a missing file is an empty one. A file that isn't a JSON object of
    /// layouts is renamed to `<name>.corrupt-<UTC timestamp>` and logged, so the next write
    /// can't destroy whatever it holds; if that rename fails, opening fails. A file that can't
    /// be read at all (permissions) also fails, since its contents are unknown.
    pub fn open(path: impl Into<PathBuf>) -> HbtResult<Self> {
        let path = path.into();
        let entries = match fs::read(&path) {
            Ok(bytes) => match serde_json::from_slice::<BTreeMap<String, Value>>(&bytes) {
                Ok(entries) => entries,
                Err(e) => {
                    let aside = move_aside(&path)?;
                    eprintln!(
                        "hbt layouts: {} is not valid ({e}); moved it to {} and starting empty",
                        path.display(),
                        aside.display()
                    );
                    BTreeMap::new()
                }
            },
            Err(e) if e.kind() == io::ErrorKind::NotFound => BTreeMap::new(),
            Err(e) => {
                return Err(HbtError::Internal(format!(
                    "could not read the layouts file {}: {e}",
                    path.display()
                )));
            }
        };
        Ok(Self { path, entries })
    }

    pub fn get(&self, key: &str) -> Option<&Value> {
        self.entries.get(key)
    }

    pub fn keys(&self) -> Vec<String> {
        self.entries.keys().cloned().collect()
    }

    pub fn set(&mut self, key: String, value: Value) -> HbtResult<()> {
        let mut next = self.entries.clone();
        next.insert(key, value);
        self.commit(next)
    }

    /// True if the key existed; the file is only rewritten then.
    pub fn delete(&mut self, key: &str) -> HbtResult<bool> {
        if !self.entries.contains_key(key) {
            return Ok(false);
        }
        let mut next = self.entries.clone();
        next.remove(key);
        self.commit(next)?;
        Ok(true)
    }

    fn commit(&mut self, next: BTreeMap<String, Value>) -> HbtResult<()> {
        let bytes = serde_json::to_vec_pretty(&next)?;
        write_atomically(&self.path, &bytes).map_err(|e| {
            HbtError::Internal(format!(
                "could not write the layouts file {}: {e}",
                self.path.display()
            ))
        })?;
        self.entries = next;
        Ok(())
    }
}

fn move_aside(path: &Path) -> HbtResult<PathBuf> {
    let stamp = chrono::Utc::now().format("%Y%m%dT%H%M%S%.3fZ");
    let mut name = path.file_name().unwrap_or_default().to_os_string();
    name.push(format!(".corrupt-{stamp}"));
    let aside = path.with_file_name(name);
    fs::rename(path, &aside).map_err(|e| {
        HbtError::Internal(format!(
            "the layouts file {} is not valid and could not be moved aside: {e}",
            path.display()
        ))
    })?;
    Ok(aside)
}

/// Temp file in the same directory, then rename, so a crash mid-write leaves either the old
/// file or the new one, never a truncated one.
pub(crate) fn write_atomically(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let dir = path
        .parent()
        .ok_or_else(|| io::Error::other("the path has no parent directory"))?;
    fs::create_dir_all(dir)?;
    let mut tmp_name = path.file_name().unwrap_or_default().to_os_string();
    tmp_name.push(format!(".{}.tmp", std::process::id()));
    let tmp = path.with_file_name(tmp_name);
    let written = (|| {
        let mut file = fs::File::create(&tmp)?;
        file.write_all(bytes)?;
        file.sync_all()?;
        fs::rename(&tmp, path)
    })();
    if written.is_err() {
        // Best effort: the write error is what the caller needs, not a cleanup error.
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Loaded on first use, because the app data dir is only known from a running app. A failed
/// load leaves it empty, so the next command retries.
#[derive(Debug, Default)]
pub struct LayoutState {
    file: Mutex<Option<LayoutFile>>,
}

/// Registered in `lib.rs` with the rest of the app state.
fn layout_state(app: &AppHandle) -> State<'_, LayoutState> {
    app.state::<LayoutState>()
}

/// Runs `f` on the loaded file under the lock, so every read-modify-write is serialized.
fn with_layouts<T>(
    app: &AppHandle,
    f: impl FnOnce(&mut LayoutFile) -> HbtResult<T>,
) -> HbtResult<T> {
    let state = layout_state(app);
    // Every mutation swaps the cache only after a successful write, so a poisoned lock still
    // holds a cache that matches the file.
    let mut guard = state.file.lock().unwrap_or_else(|e| e.into_inner());
    let file = match &mut *guard {
        Some(file) => file,
        slot @ None => {
            let dir = app.path().app_data_dir().map_err(|e| {
                HbtError::Internal(format!("could not resolve the app data dir: {e}"))
            })?;
            slot.insert(LayoutFile::open(dir.join(LAYOUTS_FILE))?)
        }
    };
    f(file)
}

/// Only main owns the layout; pop-outs have no reason to read or change it.
#[tauri::command]
pub async fn layout_get(
    app: AppHandle,
    caller: WebviewWindow,
    key: String,
) -> Result<Option<StoredLayout>, HbtError> {
    ensure_main_window(caller.label())?;
    with_layouts(&app, |file| {
        validate_existing_key(&key, file)?;
        Ok(file.get(&key).cloned().map(|value| StoredLayout { value }))
    })
}

#[tauri::command]
pub async fn layout_set(
    app: AppHandle,
    caller: WebviewWindow,
    key: String,
    value: Value,
) -> Result<(), HbtError> {
    ensure_main_window(caller.label())?;
    validate_layout_key(&key)?;
    validate_layout_value(&value)?;
    with_layouts(&app, |file| file.set(key, value))
}

/// Resolves true if the key existed; the file is only rewritten then.
#[tauri::command]
pub async fn layout_delete(
    app: AppHandle,
    caller: WebviewWindow,
    key: String,
) -> Result<bool, HbtError> {
    ensure_main_window(caller.label())?;
    with_layouts(&app, |file| {
        validate_existing_key(&key, file)?;
        file.delete(&key)
    })
}

#[tauri::command]
pub async fn layout_keys(app: AppHandle, caller: WebviewWindow) -> Result<Vec<String>, HbtError> {
    ensure_main_window(caller.label())?;
    with_layouts(&app, |file| Ok(file.keys()))
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::json;

    fn layouts_in(dir: &tempfile::TempDir) -> PathBuf {
        dir.path().join(LAYOUTS_FILE)
    }

    fn corrupt_copies(dir: &Path) -> Vec<PathBuf> {
        fs::read_dir(dir)
            .unwrap()
            .map(|e| e.unwrap().path())
            .filter(|p| {
                p.file_name()
                    .unwrap()
                    .to_string_lossy()
                    .starts_with("layouts.json.corrupt-")
            })
            .collect()
    }

    #[test]
    fn accepts_every_key_the_layout_store_writes() {
        let name_40 = "n".repeat(40);
        let keys = [
            "current".to_owned(),
            "named:Morning".to_owned(),
            "named:with spaces / and ../dots".to_owned(),
            format!("named:{name_40}"),
            "current.unreadable-2026-11-29T10:15:30.123Z".to_owned(),
        ];
        for key in &keys {
            assert!(validate_layout_key(key).is_ok(), "key {key:?}");
        }
    }

    #[test]
    fn rejects_unknown_empty_and_oversize_keys() {
        let long = format!("named:{}", "x".repeat(MAX_LAYOUT_KEY_CHARS));
        for key in [
            "",
            "named:",
            "current.unreadable-",
            "Current",
            "current2",
            "/etc/passwd",
            "../layouts.json",
            "other:thing",
            "named:a\nb",
            long.as_str(),
        ] {
            assert_eq!(
                validate_layout_key(key).unwrap_err().kind(),
                "invalid_request",
                "key {key:?}"
            );
        }
    }

    #[test]
    fn key_limit_counts_characters_not_bytes() {
        let at_limit = format!(
            "named:{}",
            "é".repeat(MAX_LAYOUT_KEY_CHARS - "named:".len())
        );
        assert!(validate_layout_key(&at_limit).is_ok());
        let over = format!("{at_limit}é");
        assert!(validate_layout_key(&over).is_err());
    }

    #[test]
    fn value_size_is_capped_at_the_boundary() {
        // A JSON string serializes as its contents plus two quotes.
        let at_limit = json!("a".repeat(MAX_LAYOUT_VALUE_BYTES - 2));
        assert!(validate_layout_value(&at_limit).is_ok());
        let over = json!("a".repeat(MAX_LAYOUT_VALUE_BYTES - 1));
        assert_eq!(
            validate_layout_value(&over).unwrap_err().kind(),
            "invalid_request"
        );
    }

    #[test]
    fn stored_layout_shape() {
        let found = Some(StoredLayout {
            value: json!({"version": 1}),
        });
        assert_eq!(
            serde_json::to_value(found).unwrap(),
            json!({"value": {"version": 1}})
        );
        assert_eq!(
            serde_json::to_value(Some(StoredLayout { value: Value::Null })).unwrap(),
            json!({"value": null})
        );
        assert_eq!(
            serde_json::to_value(None::<StoredLayout>).unwrap(),
            Value::Null
        );
    }

    #[test]
    fn round_trips_through_the_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = layouts_in(&dir);
        let mut file = LayoutFile::open(&path).unwrap();
        assert!(file.keys().is_empty());
        file.set("current".into(), json!({"version": 1})).unwrap();
        file.set("named:Morning".into(), json!(null)).unwrap();

        let reopened = LayoutFile::open(&path).unwrap();
        assert_eq!(reopened.keys(), ["current", "named:Morning"]);
        assert_eq!(reopened.get("current"), Some(&json!({"version": 1})));
        assert_eq!(reopened.get("named:Morning"), Some(&Value::Null));
        // Pretty-printed like the plugin, so a hand-inspected file looks the same as before.
        let text = fs::read_to_string(&path).unwrap();
        assert!(text.starts_with("{\n  \""), "{text}");
        // No temp file left behind.
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn loads_a_file_in_the_store_plugin_format() {
        let dir = tempfile::tempdir().unwrap();
        let path = layouts_in(&dir);
        // Exactly what tauri-plugin-store's default serializer writes for its HashMap cache.
        let mut cache = std::collections::HashMap::new();
        cache.insert("current".to_owned(), json!({"version": 1, "popouts": []}));
        cache.insert("named:Morning".to_owned(), json!({"version": 1}));
        fs::write(&path, serde_json::to_vec_pretty(&cache).unwrap()).unwrap();

        let file = LayoutFile::open(&path).unwrap();
        assert_eq!(file.keys(), ["current", "named:Morning"]);
        assert_eq!(
            file.get("current"),
            Some(&json!({"version": 1, "popouts": []}))
        );
    }

    #[test]
    fn a_failed_write_changes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let app_dir = dir.path().join("app");
        fs::create_dir(&app_dir).unwrap();
        let mut file = LayoutFile::open(app_dir.join(LAYOUTS_FILE)).unwrap();
        file.set("named:A".into(), json!(1)).unwrap();

        // The data dir becomes a plain file, so neither the temp file nor the rename can land.
        fs::remove_dir_all(&app_dir).unwrap();
        fs::write(&app_dir, b"not a directory").unwrap();

        assert_eq!(
            file.set("named:A".into(), json!(2)).unwrap_err().kind(),
            "internal"
        );
        assert_eq!(
            file.set("named:B".into(), json!(3)).unwrap_err().kind(),
            "internal"
        );
        assert_eq!(file.delete("named:A").unwrap_err().kind(), "internal");
        assert_eq!(file.get("named:A"), Some(&json!(1)));
        assert_eq!(file.keys(), ["named:A"]);
    }

    #[test]
    fn a_corrupt_file_is_moved_aside_not_overwritten() {
        let dir = tempfile::tempdir().unwrap();
        let path = layouts_in(&dir);
        for (i, bad) in [&b"{ not json"[..], b"[1, 2]", b"\"a string\""]
            .into_iter()
            .enumerate()
        {
            fs::write(&path, bad).unwrap();
            let mut file = LayoutFile::open(&path).unwrap();
            assert!(file.keys().is_empty());
            assert!(!path.exists(), "the bad file is gone from its old name");
            let copies = corrupt_copies(dir.path());
            assert!(!copies.is_empty(), "case {i}");
            assert!(
                copies.iter().any(|c| fs::read(c).unwrap() == bad),
                "case {i}: the bad bytes are kept"
            );

            file.set("current".into(), json!({"v": i})).unwrap();
            assert_eq!(
                LayoutFile::open(&path).unwrap().get("current"),
                Some(&json!({"v": i}))
            );
            fs::remove_file(&path).unwrap();
            for copy in copies {
                fs::remove_file(copy).unwrap();
            }
        }
    }

    #[test]
    fn deleting_a_missing_key_is_false_and_writes_nothing() {
        let dir = tempfile::tempdir().unwrap();
        let path = layouts_in(&dir);
        let mut file = LayoutFile::open(&path).unwrap();
        assert!(!file.delete("named:Nope").unwrap());
        assert!(!path.exists());

        file.set("named:Yes".into(), json!(1)).unwrap();
        assert!(!file.delete("named:Nope").unwrap());
        assert!(file.delete("named:Yes").unwrap());
        assert!(LayoutFile::open(&path).unwrap().keys().is_empty());
    }

    #[test]
    fn legacy_keys_with_control_characters_stay_readable_and_deletable() {
        let dir = tempfile::tempdir().unwrap();
        let path = layouts_in(&dir);
        fs::write(
            &path,
            serde_json::to_vec_pretty(&json!({"named:a\tb": {"version": 1}})).unwrap(),
        )
        .unwrap();
        let mut file = LayoutFile::open(&path).unwrap();

        assert!(validate_existing_key("named:a\tb", &file).is_ok());
        // Not present, or not a layout key: the write rule still applies.
        for key in ["named:c\td", "other:a\tb", "named:x\ny"] {
            assert_eq!(
                validate_existing_key(key, &file).unwrap_err().kind(),
                "invalid_request",
                "key {key:?}"
            );
        }
        // New writes keep rejecting it.
        assert!(validate_layout_key("named:a\tb").is_err());

        assert!(file.delete("named:a\tb").unwrap());
        assert!(validate_existing_key("named:a\tb", &file).is_err());
    }

    #[test]
    fn legacy_keys_are_still_length_capped() {
        let dir = tempfile::tempdir().unwrap();
        let path = layouts_in(&dir);
        let long = format!("named:\t{}", "x".repeat(MAX_LAYOUT_KEY_CHARS));
        fs::write(
            &path,
            serde_json::to_vec_pretty(&json!({ long.clone(): 1 })).unwrap(),
        )
        .unwrap();
        let file = LayoutFile::open(&path).unwrap();
        assert_eq!(
            validate_existing_key(&long, &file).unwrap_err().kind(),
            "invalid_request"
        );
    }
}

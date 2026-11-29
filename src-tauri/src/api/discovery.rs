//! `<app data>/api.json`: how the SDK finds the running app's port and token.

use std::fs;
use std::io::{self, Write};
use std::path::Path;

use serde_json::json;

pub const DISCOVERY_FILE: &str = "api.json";

/// A fresh 32-hex token (uuid v4, simple form), generated on every launch.
pub fn new_token() -> String {
    uuid::Uuid::new_v4().simple().to_string()
}

/// Writes `<dir>/api.json` atomically (temp file + rename). The temp file is created with mode
/// 0600 so the token is never readable by other users, not even briefly.
pub fn write_discovery(dir: &Path, port: u16, token: &str) -> io::Result<()> {
    fs::create_dir_all(dir)?;
    let body = serde_json::to_vec_pretty(&json!({
        "version": 1,
        "url": format!("http://127.0.0.1:{port}"),
        "port": port,
        "token": token,
        "pid": std::process::id(),
    }))
    .map_err(io::Error::other)?;

    let path = dir.join(DISCOVERY_FILE);
    let tmp = dir.join(format!("{DISCOVERY_FILE}.{}.tmp", std::process::id()));
    // A leftover from a crash could have looser permissions, and mode only applies on creation.
    match fs::remove_file(&tmp) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => return Err(e),
        _ => {}
    }
    let written = (|| {
        let mut opts = fs::OpenOptions::new();
        opts.write(true).create_new(true);
        #[cfg(unix)]
        std::os::unix::fs::OpenOptionsExt::mode(&mut opts, 0o600);
        let mut file = opts.open(&tmp)?;
        file.write_all(&body)?;
        file.sync_all()?;
        fs::rename(&tmp, &path)
    })();
    if written.is_err() {
        let _ = fs::remove_file(&tmp);
    }
    written
}

/// Removes `<dir>/api.json` if this process wrote it; already gone is fine. A second instance
/// (API disabled, port taken) must not delete the running instance's file on its way out.
pub fn remove_discovery(dir: &Path) -> io::Result<()> {
    let path = dir.join(DISCOVERY_FILE);
    let bytes = match fs::read(&path) {
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
        other => other?,
    };
    let pid = serde_json::from_slice::<serde_json::Value>(&bytes)
        .ok()
        .and_then(|v| v["pid"].as_u64());
    if pid != Some(u64::from(std::process::id())) {
        return Ok(());
    }
    match fs::remove_file(path) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use serde_json::Value;

    #[test]
    fn tokens_are_32_hex_and_unique() {
        let (a, b) = (new_token(), new_token());
        assert_eq!(a.len(), 32);
        assert!(a.chars().all(|c| c.is_ascii_hexdigit()));
        assert_ne!(a, b);
    }

    #[test]
    fn writes_the_contract_shape() {
        let dir = tempfile::tempdir().unwrap();
        write_discovery(dir.path(), 8765, "abc").unwrap();
        let v: Value =
            serde_json::from_slice(&fs::read(dir.path().join(DISCOVERY_FILE)).unwrap()).unwrap();
        assert_eq!(v["version"], 1);
        assert_eq!(v["url"], "http://127.0.0.1:8765");
        assert_eq!(v["port"], 8765);
        assert_eq!(v["token"], "abc");
        assert_eq!(v["pid"], std::process::id());
    }

    #[cfg(unix)]
    #[test]
    fn file_is_private_and_no_temp_file_is_left() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        write_discovery(dir.path(), 1, "t").unwrap();
        let mode = fs::metadata(dir.path().join(DISCOVERY_FILE))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
        assert_eq!(fs::read_dir(dir.path()).unwrap().count(), 1);
    }

    #[test]
    fn rewrite_replaces_and_creates_missing_dirs() {
        let dir = tempfile::tempdir().unwrap();
        let nested = dir.path().join("a").join("b");
        write_discovery(&nested, 1, "old").unwrap();
        write_discovery(&nested, 2, "new").unwrap();
        let v: Value =
            serde_json::from_slice(&fs::read(nested.join(DISCOVERY_FILE)).unwrap()).unwrap();
        assert_eq!(
            (v["port"].as_u64(), v["token"].as_str()),
            (Some(2), Some("new"))
        );
    }

    #[test]
    fn remove_is_idempotent() {
        let dir = tempfile::tempdir().unwrap();
        write_discovery(dir.path(), 1, "t").unwrap();
        remove_discovery(dir.path()).unwrap();
        assert!(!dir.path().join(DISCOVERY_FILE).exists());
        remove_discovery(dir.path()).unwrap();
    }

    #[test]
    fn remove_leaves_another_processes_file() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join(DISCOVERY_FILE);
        fs::write(&path, r#"{"pid": 1, "token": "theirs"}"#).unwrap();
        remove_discovery(dir.path()).unwrap();
        assert!(path.exists());
    }
}
